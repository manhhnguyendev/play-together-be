import { and, eq, sql } from 'drizzle-orm';
import { rankingPointsOf } from '../common/money/money';
import type { AppDatabase } from './client';
import { behaviorPoints, FINISHED_ORDER_STATUSES, orders, ratings, users } from './schema';

/**
 * Rewrites the denormalised player counters so they equal the rows the cluster actually holds.
 *
 * `users.rating_sum … ranking_points` are a cache: the API maintains them through
 * `StatsService.recompute` whenever a session or a rating moves, and the profile reads them without
 * joining. A cluster built by writing tables directly — the seeder's static counter plus a sample that
 * generates orders afterwards — can therefore disagree with its own data, and every screen then shows a
 * number the audit calls wrong. This derives them the same way the service does, for every player at once.
 *
 * Usage: npm run db:stats   (the API must be stopped first — PGlite is a single-writer engine)
 */

const finished = FINISHED_ORDER_STATUSES as unknown as string[];

type Aggregate = {
  playerId: string;
  ordersCount: number;
  completedOrdersCount: number;
  totalHours: number;
  onTimeCount: number;
};

export async function recomputePlayerStats(db: AppDatabase): Promise<number> {
  const orderAgg: Aggregate[] = await db
    .select({
      playerId: orders.playerId,
      ordersCount: sql<number>`count(*)::int`,
      completedOrdersCount: sql<number>`count(*) filter (where ${orders.status} in (${sql.join(
        finished.map((status) => sql`${status}`),
        sql`, `,
      )}))::int`,
      totalHours: sql<number>`coalesce(sum(${orders.hours}) filter (where ${orders.status} in (${sql.join(
        finished.map((status) => sql`${status}`),
        sql`, `,
      )})), 0)::int`,
      onTimeCount: sql<number>`count(*) filter (where ${orders.status} = 'SETTLED' and ${orders.endedAt} is not null
        and ${orders.scheduledEndAt} is not null and ${orders.endedAt} <= ${orders.scheduledEndAt})::int`,
    })
    .from(orders)
    .groupBy(orders.playerId);

  const ratingAgg = await db
    .select({
      rateeId: ratings.rateeId,
      ratingSum: sql<number>`coalesce(sum(${ratings.rate}), 0)::int`,
      ratingCount: sql<number>`count(*)::int`,
    })
    .from(ratings)
    .where(and(eq(ratings.isActive, true)))
    .groupBy(ratings.rateeId);

  const behaviorAgg = await db
    .select({ userId: behaviorPoints.userId, points: behaviorPoints.points })
    .from(behaviorPoints);

  const byOrder = new Map(orderAgg.map((row) => [row.playerId, row]));
  const byRating = new Map(ratingAgg.map((row) => [row.rateeId, row]));
  const byBehavior = new Map(behaviorAgg.map((row) => [row.userId, row]));

  const players = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.isPlayer, true));

  let repaired = 0;
  for (const player of players) {
    const order = byOrder.get(player.id);
    const rating = byRating.get(player.id);
    const ratingSum = rating?.ratingSum ?? 0;
    const ratingCount = rating?.ratingCount ?? 0;
    const completedOrdersCount = order?.completedOrdersCount ?? 0;
    const onTimeCount = order?.onTimeCount ?? 0;

    const patch = {
      ratingSum,
      ratingCount,
      ordersCount: order?.ordersCount ?? 0,
      completedOrdersCount,
      totalHours: order?.totalHours ?? 0,
      onTimeCount,
      rankingPoints: rankingPointsOf({
        ratingSum,
        ratingCount,
        completedOrders: completedOrdersCount,
        onTimeCount,
        behaviorPoints: byBehavior.get(player.id)?.points ?? 100,
      }),
    };

    const [current] = await db
      .select({
        ratingSum: users.ratingSum,
        ratingCount: users.ratingCount,
        ordersCount: users.ordersCount,
        completedOrdersCount: users.completedOrdersCount,
        totalHours: users.totalHours,
        onTimeCount: users.onTimeCount,
        rankingPoints: users.rankingPoints,
      })
      .from(users)
      .where(eq(users.id, player.id))
      .limit(1);

    if (Object.entries(patch).every(([key, value]) => current?.[key as keyof typeof patch] === value)) continue;

    await db.update(users).set(patch).where(eq(users.id, player.id));
    repaired += 1;
  }

  return repaired;
}
