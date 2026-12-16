import 'dotenv/config';
import { and, eq, isNull, like } from 'drizzle-orm';
import { validateEnv } from '../common/config/env';
import { LocalImageStorage } from '../common/storage/local-image.storage';
import { connectDatabase } from './client';
import { charities, users, userImages } from './schema';

/**
 * Fills in the 320px copy for pictures that were stored before the upload pipeline started making one.
 *
 * Every write path added this release resolves the copy from storage, so a fresh upload always has one.
 * Rows that predate it — and the demo avatars, which the seeder places into the upload folder without
 * going through `saveImage` — point at an original with nothing beside it, which leaves the list screens
 * loading the full file. `ensureThumbnail` is a no-op for a picture that gains nothing, so re-running this
 * over data that already has its copies costs nothing.
 *
 * Usage: npm run db:thumbs   (the API must be stopped first — PGlite is a single-writer engine)
 */

const HEALTH_URL = process.env.SELF_CHECK_URL ?? 'http://127.0.0.1:3000/api/v2/health';

async function refuseIfApiIsRunning(): Promise<void> {
  try {
    // Any answer at all — 200 or 503 — means a process holds the data directory.
    await fetch(HEALTH_URL, { signal: AbortSignal.timeout(2000) });
    throw new Error(
      `The API is answering on ${HEALTH_URL}. Stop it before writing: PGlite allows one writer per data directory.`,
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('The API is answering')) throw error;
  }
}

type Counts = { scanned: number; made: number; reused: number; notWorthIt: number };

const freshCounts = (): Counts => ({ scanned: 0, made: 0, reused: 0, notWorthIt: 0 });

async function main(): Promise<void> {
  await refuseIfApiIsRunning();

  const env = validateEnv(process.env);
  const storage = new LocalImageStorage({
    get: <T>(key: string): T | undefined => env[key] as T | undefined,
  } as never);

  const connection = await connectDatabase({
    driver: String(env.DATABASE_DRIVER),
    pgliteDir: String(env.PGLITE_DIR),
    databaseUrl: typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL : undefined,
    logging: false,
    migrate: true,
  });

  const totals = { users: freshCounts(), charities: freshCounts(), gallery: freshCounts() };

  try {
    const db = connection.db;

    const people = await db
      .select({ id: users.id, url: users.avatarUrl, thumb: users.avatarThumbUrl })
      .from(users)
      .where(like(users.avatarUrl, '/uploads/%'));
    for (const row of people) {
      const counts = totals.users;
      counts.scanned += 1;
      if (row.thumb) {
        counts.reused += 1;
        continue;
      }
      const made = await storage.ensureThumbnail(row.url ?? '');
      if (!made) {
        counts.notWorthIt += 1;
        continue;
      }
      await db.update(users).set({ avatarThumbUrl: made }).where(eq(users.id, row.id));
      counts.made += 1;
    }

    const orgs = await db
      .select({ id: charities.id, url: charities.avatarUrl, thumb: charities.avatarThumbUrl })
      .from(charities)
      .where(like(charities.avatarUrl, '/uploads/%'));
    for (const row of orgs) {
      const counts = totals.charities;
      counts.scanned += 1;
      if (row.thumb) {
        counts.reused += 1;
        continue;
      }
      const made = await storage.ensureThumbnail(row.url ?? '');
      if (!made) {
        counts.notWorthIt += 1;
        continue;
      }
      await db.update(charities).set({ avatarThumbUrl: made }).where(eq(charities.id, row.id));
      counts.made += 1;
    }

    const gallery = await db
      .select({ id: userImages.id, url: userImages.url, thumb: userImages.thumbUrl })
      .from(userImages)
      .where(and(like(userImages.url, '/uploads/%'), isNull(userImages.thumbUrl)));
    for (const row of gallery) {
      const counts = totals.gallery;
      counts.scanned += 1;
      const made = await storage.ensureThumbnail(row.url);
      if (!made) {
        counts.notWorthIt += 1;
        continue;
      }
      await db.update(userImages).set({ thumbUrl: made }).where(eq(userImages.id, row.id));
      counts.made += 1;
    }
  } finally {
    await connection.close();
  }

  console.log('Grid copies:');
  console.table(totals);
}

main().catch((error: unknown) => {
  console.error('Thumbnail backfill failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
