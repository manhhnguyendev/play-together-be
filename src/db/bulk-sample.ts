import * as bcrypt from 'bcryptjs';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { SQL } from 'drizzle-orm';

import {
  MIN_DONATION,
  MIN_WITHDRAWAL,
} from '../common/money/money';
import type { AppDatabase } from './client';
import { ensureDemoHistory } from './demo-history';
import {
  adminAuditLogs,
  availabilityWindows,
  behaviorHistory,
  behaviorPoints,
  chats,
  charities,
  charityWithdrawals,
  donations,
  deposits,
  feedback,
  gameRanks,
  games,
  ledgerEntries,
  orders,
  pendingCredits,
  reports,
  searchHistory,
  userBlocks,
  userFavorites,
  userHobbies,
  userImages,
  userSkills,
  users,
  wallets,
  withdrawals,
  type User,
} from './schema';
import { ensureAccount, SEED_DEMO_PASSWORD } from './seed';

const MS_HOUR = 3_600_000;
const MS_DAY = 86_400_000;
const PLAYER_TARGET = 36;
const HIRER_TARGET = 52;
const CHARITY_TARGET = 3;

const SAMPLE_TABLES = [
  'system_configs', 'games', 'game_types', 'game_ranks', 'game_type_links',
  'users', 'wallets', 'behavior_points', 'admin_audit_logs',
  'user_skills', 'user_hobbies', 'user_favorites', 'user_images', 'availability_windows',
  'orders', 'order_games', 'order_status_history',
  'charities', 'donations', 'charity_withdrawals',
  'deposits', 'withdrawals', 'ledger_entries', 'escrow_holds', 'pending_credits',
  'ratings', 'reports', 'behavior_history', 'notifications',
  'chats', 'search_history', 'feedback', 'user_blocks',
] as const;

const LAST_NAMES = ['Nguyễn', 'Trần', 'Lê', 'Phạm', 'Hoàng', 'Huỳnh', 'Phan', 'Vũ', 'Võ', 'Đặng', 'Bùi', 'Đỗ', 'Hồ', 'Ngô', 'Dương', 'Lý'];
const MIDDLE_NAMES = ['Văn', 'Thị', 'Minh', 'Quốc', 'Thanh', 'Gia', 'Khánh', 'Ngọc', 'Bảo', 'Huy', 'Tuấn', 'Hương'];
const FIRST_NAMES = ['An', 'Bình', 'Cường', 'Dũng', 'Hải', 'Khoa', 'Long', 'Nam', 'Phong', 'Quân', 'Sơn', 'Tuấn', 'Vy', 'Hà', 'Hương', 'Linh', 'Nhi', 'Phương', 'Thảo', 'Trang'];
const CITIES = ['Hà Nội', 'Hồ Chí Minh', 'Đà Nẵng', 'Hải Phòng', 'Cần Thơ', 'Huế', 'Nha Trang', 'Vũng Tàu'];
const PLAYER_BIOS = [
  'Nhận leo rank buổi tối, giao tiếp vui vẻ và đúng giờ.',
  'Thích chơi couple, có thể hướng dẫn người mới.',
  'Chuyên solo top, nhận kèo ranked và thường.',
  'Chơi khuya tốt, ưu tiên team giao tiếp lịch sự.',
  'Hay chia sẻ chiến thuật, nhận guide từng kỹ năng.',
];
const CHAT_MESSAGES = [
  'Chào bạn, tối nay còn trống không?',
  'Mình vào kèo lúc 20 giờ nhé.',
  'Bạn chơi tướng nào sở trường?',
  'Đợi mình 5 phút nha.',
  'Ván vừa rồi cảm ơn bạn nhé.',
  'Lần sau mình hẹn lại khung giờ này.',
];
const SEARCH_QUERIES = [
  'Liên Quân', 'LMHT', 'PUBG', 'Free Fire', 'Valorant', 'Genshin', 'Minecraft', 'Đế Chế',
  'thợ game Hà Nội', 'nhận couple', 'leo rank thuê', 'chơi khuya', 'giá rẻ', 'đúng giờ',
];
const FEEDBACK_ITEMS = [
  { title: 'Gợi ý danh sách thợ game', message: 'Nên thêm bộ lọc giờ online để tìm nhanh hơn.', type: 'FEATURE' as const },
  { title: 'Lỗi hiển thị ảnh', message: 'Ảnh hồ sơ tải chậm trên mạng di động.', type: 'BUG' as const },
  { title: 'Đóng góp phí', message: 'Mình mong phí nền tảng hiển thị rõ hơn trước khi xác nhận.', type: 'OTHER' as const },
];
const REPORT_MESSAGES = [
  'Bạn ấy hẹn giờ không đúng.',
  'Cuộc chơi thiếu nghiêm túc.',
  'Nội dung chat không phù hợp.',
];

function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * MS_HOUR);
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * MS_DAY);
}

function earlierOf(left: Date, right: Date): Date {
  return left.getTime() <= right.getTime() ? left : right;
}

function randomStream(seedValue: number): () => number {
  let state = seedValue;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickDistinct<T>(list: T[], count: number, nextInt: (min: number, max: number) => number): T[] {
  const picked = new Set<T>();
  let guard = 0;
  while (picked.size < Math.min(count, list.length) && guard < count * 12) {
    picked.add(list[nextInt(0, list.length - 1)]);
    guard += 1;
  }
  return [...picked];
}

async function scalarCount(db: AppDatabase, query: SQL): Promise<number> {
  const result = await db.execute(query);
  const rows = (result as unknown as { rows: Array<Record<string, unknown>> }).rows;
  return Number(rows[0]?.n ?? 0);
}

async function tableCount(db: AppDatabase, table: string): Promise<number> {
  return scalarCount(db, sql`select count(*)::int as n from ${sql.identifier(table)}`);
}

async function totalSampleRows(db: AppDatabase): Promise<number> {
  let total = 0;
  for (const table of SAMPLE_TABLES) total += await tableCount(db, table);
  return total;
}

export type BulkSampleResult = {
  targetTotalRows: number;
  rowsBefore: number;
  rowsAfter: number;
};

export async function seedBulkSample(
  db: AppDatabase,
  options: { targetTotalRows?: number; now?: Date; timeZone?: string } = {},
): Promise<BulkSampleResult> {
  const now = options.now ?? new Date();
  const targetTotalRows = Math.max(1000, options.targetTotalRows ?? 5000);
  const rowsBefore = await totalSampleRows(db);

  const passwordHash = await bcrypt.hash(SEED_DEMO_PASSWORD, 12);
  await ensureBulkAccounts(db, { now, passwordHash });
  await ensureBulkCharities(db, { now });
  await ensureBulkProfiles(db, { now });

  const players = await db.select().from(users).where(and(eq(users.role, 'USER'), eq(users.isPlayer, true)));
  const hirers = await db.select().from(users).where(and(eq(users.role, 'USER'), eq(users.isPlayer, false)));
  if (players.length > 0 && hirers.length > 0) {
    await ensureDemoHistory(db, { players, hirers, now, timeZone: options.timeZone ?? 'Asia/Ho_Chi_Minh' });
  }

  await ensureFeatureSampleRows(db, { targetTotalRows, now });
  await reconcileSampleWallets(db, now);

  return { targetTotalRows, rowsBefore, rowsAfter: await totalSampleRows(db) };
}

async function ensureBulkAccounts(
  db: AppDatabase,
  input: { now: Date; passwordHash: string },
): Promise<void> {
  const existingPlayers = await countUsers(db, true);
  const existingHirers = await countUsers(db, false);
  const rand = randomStream(500005);
  const nextInt = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));

  for (let index = existingPlayers; index < PLAYER_TARGET; index += 1) {
    const createdAt = addDays(input.now, -((index * 7 + 5) % 68) - 1);
    await ensureAccount(db, {
      email: `bulk.player${index + 1}@playtogether.local`,
      name: makeName(index),
      passwordHash: input.passwordHash,
      role: 'USER',
      isPlayer: true,
      city: CITIES[index % CITIES.length],
      gender: index % 3 === 0 ? 'FEMALE' : index % 3 === 1 ? 'MALE' : 'OTHER',
      dateOfBirth: `${2000 - (index % 8)}-${String((index % 12) + 1).padStart(2, '0')}-${String((index % 27) + 1).padStart(2, '0')}`,
      bio: PLAYER_BIOS[index % PLAYER_BIOS.length],
      pricePerHour: (30 + (index % 10) * 10) * 1000,
      maxHoursPerHire: Math.min(12, nextInt(2, 5)),
      now: input.now,
      createdAt,
    });
  }

  for (let index = existingHirers; index < HIRER_TARGET; index += 1) {
    const createdAt = addDays(input.now, -((index * 11 + 3) % 64) - 2);
    await ensureAccount(db, {
      email: `bulk.hirer${index + 1}@playtogether.local`,
      name: makeName(index + 800),
      passwordHash: input.passwordHash,
      role: 'USER',
      city: CITIES[(index + 2) % CITIES.length],
      gender: index % 2 === 0 ? 'MALE' : 'FEMALE',
      dateOfBirth: `${1994 - (index % 12)}-${String((index % 9) + 2).padStart(2, '0')}-${String((index % 25) + 3).padStart(2, '0')}`,
      availableBalance: 300_000 + (index % 16) * 250_000,
      now: input.now,
      createdAt,
    });
  }
}

async function countUsers(db: AppDatabase, isPlayer: boolean): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(users)
    .where(and(eq(users.role, 'USER'), eq(users.isPlayer, isPlayer)));
  return Number(row?.n ?? 0);
}

function makeName(index: number): string {
  return `${LAST_NAMES[index % LAST_NAMES.length]} ${MIDDLE_NAMES[(index * 7) % MIDDLE_NAMES.length]} ${FIRST_NAMES[(index * 11) % FIRST_NAMES.length]}`;
}

async function ensureBulkCharities(db: AppDatabase, input: { now: Date }): Promise<void> {
  const [existing] = await db.select({ n: sql<number>`count(*)::int` }).from(charities);
  const target = Math.max(CHARITY_TARGET, Number(existing?.n ?? 0));
  const rand = randomStream(91007);
  for (let index = Number(existing?.n ?? 0); index < target; index += 1) {
    const createdAt = addDays(input.now, -((index * 13 + 6) % 55) - 4);
    const account = await ensureAccount(db, {
      email: `bulk.charity${index + 1}@playtogether.local`,
      name: `Quỹ Mẫu ${index + 1}`,
      passwordHash: await bcrypt.hash(SEED_DEMO_PASSWORD, 12),
      role: 'CHARITY',
      city: CITIES[index % CITIES.length],
      now: input.now,
      createdAt,
    });
    await db.insert(charities).values({
      userId: account.user.id,
      organizationName: [
        'Quỹ Vì Trẻ Em Bản Làng',
        'Quỹ Sáng kiến Cộng đồng',
        'Quỹ Nắng Mai',
        'Quỹ Vòng Tay Yêu Thương',
      ][index % 4],
      information: 'Tổ chức thiện nguyện mẫu cho luồng quyên góp và rút quỹ của admin.',
      address: `${(index + 12) * 7} Lê Lợi, ${CITIES[index % CITIES.length]}`,
      email: `bulk.charity${index + 1}@playtogether.local`,
      phone: `09${String(10000000 + (index * 9371 + rand() * 9999)).slice(-8)}`,
      balance: 0,
      isActive: true,
      createdAt,
      updatedAt: input.now,
    }).onConflictDoNothing();
  }
}

async function ensureBulkProfiles(db: AppDatabase, input: { now: Date }): Promise<void> {
  const allGames = await db.select().from(games);
  const allRanks = await db.select().from(gameRanks);
  const allPlayers = await db.select().from(users).where(eq(users.isPlayer, true));
  const skillRows = await db.select({ userId: userSkills.userId }).from(userSkills);
  const skillUserIds = new Set(skillRows.map((row) => row.userId));
  const imageRows = await db.select({ userId: userImages.userId }).from(userImages);
  const imageUserIds = new Set(imageRows.map((row) => row.userId));
  const rand = randomStream(20261212);
  const nextInt = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));

  for (const [offset, player] of allPlayers.filter((user) => !skillUserIds.has(user.id)).entries()) {
    const selectedGames = pickDistinct(allGames, nextInt(2, 4), nextInt);
    const skillValues = selectedGames.map((game) => {
      const ranks = allRanks.filter((rank) => rank.gameId === game.id);
      return {
        userId: player.id,
        gameId: game.id,
        rankId: ranks.length ? ranks[nextInt(0, ranks.length - 1)].id : null,
        createdAt: addDays(input.now, -(offset % 42) - 1),
      };
    });
    await db.insert(userSkills).values(skillValues).onConflictDoNothing();

    const hobbyValues = selectedGames.map((game) => ({
      userId: player.id,
      gameId: game.id,
      createdAt: addDays(input.now, -(offset % 28) - 1),
    }));
    await db.insert(userHobbies).values(hobbyValues).onConflictDoNothing();
    await db.insert(userFavorites).values(hobbyValues).onConflictDoNothing();

    const dayWindows = [
      { day: nextInt(1, 5), start: nextInt(18, 21) * 60 },
      { day: nextInt(6, 7), start: nextInt(9, 13) * 60 },
      { day: nextInt(1, 7), start: nextInt(14, 18) * 60 },
    ];
    await db.insert(availabilityWindows).values(dayWindows.map((window, index) => ({
      userId: player.id,
      dayOfWeek: window.day,
      startMinute: window.start,
      endMinute: Math.min(1440, window.start + nextInt(3, 5) * 60),
      createdAt: addDays(input.now, -(index + offset % 7) - 1),
    }))).onConflictDoNothing();

    if (!imageUserIds.has(player.id)) {
      const gallery = [1, 3, 5].map((n) => `/uploads/seed/avatar-0${n}.jpg`);
      await db.insert(userImages).values(gallery.map((url, index) => ({
        userId: player.id,
        url,
        createdAt: addDays(input.now, -(index + 1)),
      }))).onConflictDoNothing();
    }
  }
}

async function ensureFeatureSampleRows(
  db: AppDatabase,
  input: { targetTotalRows: number; now: Date },
): Promise<void> {
  const rand = randomStream(610212);
  const nextInt = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
  const admins = await db.select().from(users).where(eq(users.role, 'ADMIN'));
  const admin = admins[0] ?? null;
  const sampleUsers = await db.select().from(users).where(eq(users.role, 'USER'));
  const finishedOrders = await db
    .select({ id: orders.id, hirerId: orders.hirerId, playerId: orders.playerId, createdAt: orders.createdAt })
    .from(orders)
    .where(inArray(orders.status, ['SETTLED', 'ENDED_EARLY']))
    .orderBy(desc(orders.createdAt));
  const allOrders = finishedOrders.length > 0
    ? finishedOrders
    : await db.select({ id: orders.id, hirerId: orders.hirerId, playerId: orders.playerId, createdAt: orders.createdAt }).from(orders);

  await addDonations(db, { admin, now: input.now, nextInt, count: Math.max(0, 14 - await tableCount(db, 'donations')) });
  await addWithdrawals(db, { admin, now: input.now, nextInt, count: Math.max(0, 10 - await tableCount(db, 'withdrawals')) });
  await addCharityWithdrawals(db, { admin, now: input.now, nextInt, count: Math.max(0, 3 - await tableCount(db, 'charity_withdrawals')) });
  await addReports(db, { admin, sampleUsers, orders: allOrders, now: input.now, nextInt, count: Math.max(0, 10 - await tableCount(db, 'reports')) });
  await addFeedback(db, { admin, sampleUsers, now: input.now, nextInt, count: Math.max(0, 20 - await tableCount(db, 'feedback')) });
  await addBehaviorHistory(db, { sampleUsers, orders: allOrders, now: input.now, nextInt, count: Math.max(0, 36 - await tableCount(db, 'behavior_history')) });
  await addChats(db, { sampleUsers, orders: allOrders, now: input.now, nextInt, count: Math.max(0, 140 - await tableCount(db, 'chats')) });
  await addSearchHistory(db, { sampleUsers, now: input.now, nextInt, count: Math.max(0, 90 - await tableCount(db, 'search_history')) });
  await addUserBlocks(db, { sampleUsers, now: input.now, nextInt, count: Math.max(0, 8 - await tableCount(db, 'user_blocks')) });
  await addAdminAuditLogs(db, { admin, sampleUsers, orders: allOrders, now: input.now, nextInt, count: Math.max(0, 34 - await tableCount(db, 'admin_audit_logs')) });

  let remaining = input.targetTotalRows - await totalSampleRows(db);
  const topUps = Math.max(0, Math.min(8, Math.floor(remaining / 3)));
  await addDeposits(db, { now: input.now, nextInt, count: topUps });
  remaining = input.targetTotalRows - await totalSampleRows(db);
  if (remaining > 0) await addChats(db, { sampleUsers, orders: allOrders, now: input.now, nextInt, count: Math.floor(remaining / 2) });
  remaining = input.targetTotalRows - await totalSampleRows(db);
  if (remaining > 0) await addSearchHistory(db, { sampleUsers, now: input.now, nextInt, count: remaining });
  remaining = input.targetTotalRows - await totalSampleRows(db);
  if (remaining > 0) await addAdminAuditLogs(db, { admin, sampleUsers, orders: allOrders, now: input.now, nextInt, count: remaining });
}

async function addDeposits(
  db: AppDatabase,
  input: { now: Date; nextInt: (min: number, max: number) => number; count: number },
): Promise<void> {
  if (input.count <= 0) return;
  const rows = await db
    .select({ userId: users.id, walletId: wallets.id })
    .from(users)
    .innerJoin(wallets, eq(wallets.userId, users.id))
    .where(eq(users.role, 'USER'))
    .orderBy(desc(users.createdAt))
    .limit(Math.min(input.count, 20));

  for (const [index, row] of rows.entries()) {
    const amount = (100 + (index % 20) * 50) * 1000;
    const id = randomUUID();
    const createdAt = addHours(input.now, -(index * 9 + 24));
    const completedAt = addHours(createdAt, 1);
    await db.transaction(async (tx) => {
      await tx.insert(deposits).values({
        id,
        userId: row.userId,
        walletId: row.walletId,
        amount,
        provider: 'MOMO',
        providerTxnId: `MOCK-${id}`,
        status: 'SUCCEEDED',
        createdAt,
        completedAt,
      });
      await tx.update(wallets).set({
        availableBalance: sql`${wallets.availableBalance} + ${amount}`,
        updatedAt: completedAt,
      }).where(eq(wallets.id, row.walletId));
      await insertLedgerGroup(tx, [
        { accountType: 'USER', accountId: row.userId, walletId: row.walletId, direction: 'CREDIT', type: 'DEPOSIT', amount, note: `Nạp tiền mẫu đợt ${index + 1}`, createdAt: completedAt },
        { accountType: 'EXTERNAL', direction: 'DEBIT', type: 'DEPOSIT', amount, note: `Nạp tiền mẫu đợt ${index + 1}`, createdAt: completedAt },
      ]);
    });
  }
}

async function addDonations(
  db: AppDatabase,
  input: { admin: User | null; now: Date; nextInt: (min: number, max: number) => number; count: number },
): Promise<void> {
  if (input.count <= 0) return;
  const orgs = await db.select().from(charities).where(eq(charities.isActive, true));
  if (orgs.length === 0) return;

  const donors = await db
    .select({ id: users.id, name: users.name, walletId: wallets.id })
    .from(users)
    .innerJoin(wallets, eq(wallets.userId, users.id))
    .where(eq(users.role, 'USER'))
    .orderBy(desc(users.createdAt))
    .limit(Math.min(24, Math.max(input.count, 1)));

  for (const [index, donor] of donors.entries()) {
    const charity = orgs[index % orgs.length];
    const amount = Math.max(MIN_DONATION, (20 + (index % 30) * 10) * 1000);
    const createdAt = addHours(input.now, -(index * 13 + 8));
    await db.transaction(async (tx) => {
      await ensureWalletBalance(tx, donor.walletId, amount, createdAt, `Nạp để quyên góp mẫu ${index + 1}`);
      await tx.update(wallets).set({
        availableBalance: sql`${wallets.availableBalance} - ${amount}`,
        updatedAt: createdAt,
      }).where(eq(wallets.id, donor.walletId));
      await tx.update(charities).set({
        balance: sql`${charities.balance} + ${amount}`,
        updatedAt: createdAt,
      }).where(eq(charities.id, charity.id));
      await tx.insert(donations).values({
        donorId: donor.id,
        charityId: charity.id,
        amount,
        message: `Ủng hộ cộng đồng qua dữ liệu mẫu ${index + 1}.`,
        createdAt,
      });
      await insertLedgerGroup(tx, [
        { accountType: 'USER', accountId: donor.id, walletId: donor.walletId, direction: 'DEBIT', type: 'DONATION', amount, note: `Quyên góp dữ liệu mẫu ${index + 1}`, createdAt },
        { accountType: 'CHARITY', accountId: charity.userId, charityId: charity.id, direction: 'CREDIT', type: 'DONATION', amount, note: `Quyên góp dữ liệu mẫu ${index + 1}`, createdAt },
      ]);
    });
  }
}

async function addWithdrawals(
  db: AppDatabase,
  input: { admin: User | null; now: Date; nextInt: (min: number, max: number) => number; count: number },
): Promise<void> {
  if (input.count <= 0) return;
  const statuses = ['PENDING', 'PAID', 'REJECTED', 'CANCELLED'] as const;
  const rows = await db
    .select({ id: users.id, walletId: wallets.id, availableBalance: wallets.availableBalance })
    .from(users)
    .innerJoin(wallets, eq(wallets.userId, users.id))
    .where(eq(users.role, 'USER'))
    .orderBy(desc(wallets.availableBalance))
    .limit(Math.min(24, Math.max(input.count, 1)));

  for (const [index, row] of rows.entries()) {
    const amount = Math.max(MIN_WITHDRAWAL, (20 + (index % 16) * 20) * 1000);
    const status = statuses[index % statuses.length];
    const createdAt = addHours(input.now, -(index * 17 + 6));
    const processedAt = status === 'PENDING' ? null : earlierOf(addHours(createdAt, 3), input.now);
    await db.transaction(async (tx) => {
      await ensureWalletBalance(tx, row.walletId, amount, createdAt, `Nạp để thử rút mẫu ${index + 1}`);
      await tx.update(wallets).set({
        availableBalance: sql`${wallets.availableBalance} - ${amount}`,
        updatedAt: createdAt,
      }).where(eq(wallets.id, row.walletId));

      const id = randomUUID();
      await tx.insert(withdrawals).values({
        id,
        userId: row.id,
        walletId: row.walletId,
        amount,
        provider: 'MOMO',
        providerTxnId: status === 'PENDING' ? null : `MOCK-W-${id}`,
        status,
        note: `Yêu cầu rút mẫu ${index + 1}`,
        createdAt,
        processedAt,
        processedBy: status === 'PENDING' ? null : input.admin?.id ?? null,
      });
      await insertLedgerGroup(tx, [
        { accountType: 'USER', accountId: row.id, walletId: row.walletId, direction: 'DEBIT', type: 'WITHDRAWAL', amount, note: `Rút tiền mẫu ${index + 1}`, createdAt },
        { accountType: 'EXTERNAL', direction: 'CREDIT', type: 'WITHDRAWAL', amount, note: `Rút tiền mẫu ${index + 1}`, createdAt },
      ]);

      if (status === 'REJECTED' || status === 'CANCELLED') {
        await tx.update(wallets).set({
          availableBalance: sql`${wallets.availableBalance} + ${amount}`,
          updatedAt: processedAt ?? createdAt,
        }).where(eq(wallets.id, row.walletId));
        await insertLedgerGroup(tx, [
          { accountType: 'EXTERNAL', direction: 'DEBIT', type: 'ADJUSTMENT', amount, note: status === 'REJECTED' ? 'Hoàn rút bị từ chối (dữ liệu mẫu)' : 'Hoàn rút bị hủy (dữ liệu mẫu)', createdAt: processedAt ?? createdAt },
          { accountType: 'USER', accountId: row.id, walletId: row.walletId, direction: 'CREDIT', type: 'ADJUSTMENT', amount, note: status === 'REJECTED' ? 'Hoàn rút bị từ chối (dữ liệu mẫu)' : 'Hoàn rút bị hủy (dữ liệu mẫu)', createdAt: processedAt ?? createdAt },
        ]);
      }
    });
  }
}

async function addCharityWithdrawals(
  db: AppDatabase,
  input: { admin: User | null; now: Date; nextInt: (min: number, max: number) => number; count: number },
): Promise<void> {
  if (input.count <= 0) return;
  const orgs = await db.select().from(charities).where(eq(charities.isActive, true)).orderBy(desc(charities.updatedAt));
  const statuses = ['PENDING', 'PAID', 'REJECTED'] as const;
  let added = 0;

  for (const [index, charity] of orgs.entries()) {
    if (added >= input.count) break;
    const amount = Math.min(charity.balance, (10 + index * 15) * 1000);
    if (amount < MIN_DONATION) continue;
    const status = statuses[index % statuses.length];
    const createdAt = addHours(input.now, -(index * 23 + 4));
    const processedAt = status === 'PENDING' ? null : earlierOf(addHours(createdAt, 6), input.now);
    await db.transaction(async (tx) => {
      await tx.update(charities).set({
        balance: sql`${charities.balance} - ${amount}`,
        updatedAt: createdAt,
      }).where(eq(charities.id, charity.id));
      await tx.insert(charityWithdrawals).values({
        charityId: charity.id,
        amount,
        status,
        note: `Rút quỹ mẫu ${index + 1}`,
        processedBy: status === 'PENDING' ? null : input.admin?.id ?? null,
        processedAt,
        createdAt,
      });
      await insertLedgerGroup(tx, [
        { accountType: 'CHARITY', accountId: charity.userId, charityId: charity.id, direction: 'DEBIT', type: 'CHARITY_WITHDRAWAL', amount, note: `Rút quỹ mẫu ${index + 1}`, createdAt },
        { accountType: 'EXTERNAL', direction: 'CREDIT', type: 'CHARITY_WITHDRAWAL', amount, note: `Rút quỹ mẫu ${index + 1}`, createdAt },
      ]);
      if (status === 'REJECTED') {
        await tx.update(charities).set({
          balance: sql`${charities.balance} + ${amount}`,
          updatedAt: processedAt ?? createdAt,
        }).where(eq(charities.id, charity.id));
        await insertLedgerGroup(tx, [
          { accountType: 'EXTERNAL', direction: 'DEBIT', type: 'ADJUSTMENT', amount, note: 'Hoàn rút quỹ bị từ chối (dữ liệu mẫu)', createdAt: processedAt ?? createdAt },
          { accountType: 'CHARITY', accountId: charity.userId, charityId: charity.id, direction: 'CREDIT', type: 'ADJUSTMENT', amount, note: 'Hoàn rút quỹ bị từ chối (dữ liệu mẫu)', createdAt: processedAt ?? createdAt },
        ]);
      }
    });
    added += 1;
  }
}

async function addReports(
  db: AppDatabase,
  input: {
    admin: User | null;
    sampleUsers: User[];
    orders: Array<{ id: string; hirerId: string; playerId: string }>;
    now: Date;
    nextInt: (min: number, max: number) => number;
    count: number;
  },
): Promise<void> {
  if (input.count <= 0 || input.orders.length === 0) return;
  const statuses = ['PENDING', 'APPROVED', 'REJECTED'] as const;
  const rows = [];
  for (let index = 0; index < Math.min(input.count, input.orders.length); index += 1) {
    const order = input.orders[index % input.orders.length];
    const reporterId = index % 2 === 0 ? order.hirerId : order.playerId;
    const targetId = index % 2 === 0 ? order.playerId : order.hirerId;
    const createdAt = addHours(input.now, -(index * 19 + 7));
    const status = statuses[index % statuses.length];
    rows.push({
      orderId: order.id,
      reporterId,
      targetId,
      message: REPORT_MESSAGES[index % REPORT_MESSAGES.length],
      status,
      resolutionNote: status === 'PENDING' ? null : 'Đã xử lý theo dữ liệu mẫu.',
      resolvedBy: status === 'PENDING' ? null : input.admin?.id ?? null,
      resolvedAt: status === 'PENDING' ? null : earlierOf(addHours(createdAt, 5), input.now),
      createdAt,
    });
  }
  await db.insert(reports).values(rows).onConflictDoNothing();
}

async function addFeedback(
  db: AppDatabase,
  input: { admin: User | null; sampleUsers: User[]; now: Date; nextInt: (min: number, max: number) => number; count: number },
): Promise<void> {
  if (input.count <= 0 || input.sampleUsers.length === 0) return;
  const statuses = ['PENDING', 'APPROVED', 'REJECTED'] as const;
  const rows = [];
  for (let index = 0; index < input.count; index += 1) {
    const item = FEEDBACK_ITEMS[index % FEEDBACK_ITEMS.length];
    const createdAt = addHours(input.now, -(index * 8 + 3));
    const status = statuses[index % statuses.length];
    rows.push({
      userId: input.sampleUsers[index % input.sampleUsers.length].id,
      title: `${item.title} ${index + 1}`,
      message: `${item.message} Tham khảo #${index + 1}.`,
      type: item.type,
      status,
      adminNote: status === 'PENDING' ? null : 'Đã ghi nhận trong dữ liệu mẫu.',
      resolvedBy: status === 'PENDING' ? null : input.admin?.id ?? null,
      resolvedAt: status === 'PENDING' ? null : earlierOf(addHours(createdAt, 9), input.now),
      createdAt,
      updatedAt: status === 'PENDING' ? createdAt : earlierOf(addHours(createdAt, 9), input.now),
    });
  }
  await db.insert(feedback).values(rows).onConflictDoNothing();
}

async function addBehaviorHistory(
  db: AppDatabase,
  input: { sampleUsers: User[]; orders: Array<{ id: string }>; now: Date; nextInt: (min: number, max: number) => number; count: number },
): Promise<void> {
  if (input.count <= 0 || input.sampleUsers.length === 0) return;
  const events = ['RATING_RECEIVED', 'MANUAL_ADJUSTMENT', 'ORDER_REJECTED', 'ORDER_EXPIRED', 'ORDER_EARLY_END', 'REPORT_APPROVED'] as const;
  const pointTypes = ['POINTS', 'SATISFACTION'] as const;

  for (let index = 0; index < input.count; index += 1) {
    const user = input.sampleUsers[(index * 7) % input.sampleUsers.length];
    const event = events[index % events.length];
    const pointType = pointTypes[index % pointTypes.length];
    const operation = index % 3 === 2 ? 'SUB' : 'ADD';
    const amount = input.nextInt(1, 5);
    const createdAt = addHours(input.now, -(index * 11 + 5));
    await db.transaction(async (tx) => {
      const [current] = await tx.select().from(behaviorPoints).where(eq(behaviorPoints.userId, user.id)).limit(1);
      const left = current?.points ?? 100;
      const right = current?.satisfaction ?? 100;
      const setValues = pointType === 'POINTS'
        ? {
            points: operation === 'ADD'
              ? Math.min(100, left + amount)
              : Math.max(0, left - Math.min(amount, left)),
            satisfaction: right,
          }
        : {
            points: left,
            satisfaction: operation === 'ADD'
              ? Math.min(100, right + amount)
              : Math.max(0, right - Math.min(amount, right)),
          };
      await tx.insert(behaviorPoints).values({ userId: user.id, ...setValues, updatedAt: createdAt }).onConflictDoUpdate({
        target: [behaviorPoints.userId],
        set: { ...setValues, updatedAt: createdAt },
      });
      await tx.insert(behaviorHistory).values({
        userId: user.id,
        event,
        operation,
        pointType,
        amount,
        referenceId: input.orders.length > 0 ? input.orders[index % input.orders.length].id : null,
        note: `Hành vi mẫu ${index + 1}`,
        createdAt,
      });
    });
  }
}

async function addChats(
  db: AppDatabase,
  input: {
    sampleUsers: User[];
    orders: Array<{ id: string; hirerId: string; playerId: string; createdAt: Date }>;
    now: Date;
    nextInt: (min: number, max: number) => number;
    count: number;
  },
): Promise<void> {
  if (input.count <= 0) return;
  const rows = [];
  for (let index = 0; index < input.count; index += 1) {
    if (input.orders.length > 0) {
      const order = input.orders[index % input.orders.length];
      const senderId = index % 2 === 0 ? order.hirerId : order.playerId;
      const receiverId = index % 2 === 0 ? order.playerId : order.hirerId;
      rows.push({
        senderId,
        receiverId,
        message: CHAT_MESSAGES[index % CHAT_MESSAGES.length],
        isRecalled: index % 17 === 0,
        createdAt: earlierOf(addHours(order.createdAt, (index % 24) + 1), input.now),
      });
      continue;
    }

    const sender = input.sampleUsers[index % input.sampleUsers.length];
    const receiver = input.sampleUsers[(index + 1) % input.sampleUsers.length];
    if (sender.id === receiver.id) continue;
    rows.push({
      senderId: sender.id,
      receiverId: receiver.id,
      message: CHAT_MESSAGES[index % CHAT_MESSAGES.length],
      isRecalled: index % 17 === 0,
      createdAt: addHours(input.now, -(index * 3 + 2)),
    });
  }
  if (rows.length > 0) await db.insert(chats).values(rows);
}

async function addSearchHistory(
  db: AppDatabase,
  input: { sampleUsers: User[]; now: Date; nextInt: (min: number, max: number) => number; count: number },
): Promise<void> {
  if (input.count <= 0 || input.sampleUsers.length === 0) return;
  const rows = [];
  for (let index = 0; index < input.count * 2 && rows.length < input.count; index += 1) {
    const user = input.sampleUsers[(index * 5) % input.sampleUsers.length];
    const query = index < SEARCH_QUERIES.length
      ? SEARCH_QUERIES[index]
      : `${SEARCH_QUERIES[index % SEARCH_QUERIES.length]} ${Math.floor(index / SEARCH_QUERIES.length) + 1}`;
    rows.push({ userId: user.id, query: query.slice(0, 200), createdAt: addHours(input.now, -(index * 2 + 1)) });
  }
  await db.insert(searchHistory).values(rows).onConflictDoNothing();
}

async function addUserBlocks(
  db: AppDatabase,
  input: { sampleUsers: User[]; now: Date; nextInt: (min: number, max: number) => number; count: number },
): Promise<void> {
  if (input.count <= 0 || input.sampleUsers.length < 2) return;
  const rows = [];
  for (let index = 0; index < input.count; index += 1) {
    const userId = input.sampleUsers[index % input.sampleUsers.length].id;
    const blockedUserId = input.sampleUsers[(index * 3 + 1) % input.sampleUsers.length].id;
    if (userId === blockedUserId) continue;
    rows.push({
      userId,
      blockedUserId,
      expiresAt: addDays(input.now, input.nextInt(3, 60)),
      createdAt: addHours(input.now, -(index * 7 + 1)),
    });
  }
  await db.insert(userBlocks).values(rows).onConflictDoNothing();
}

async function addAdminAuditLogs(
  db: AppDatabase,
  input: {
    admin: User | null;
    sampleUsers: User[];
    orders: Array<{ id: string }>;
    now: Date;
    nextInt: (min: number, max: number) => number;
    count: number;
  },
): Promise<void> {
  if (input.count <= 0 || !input.admin) return;
  const actions = [
    ['user.update', 'user'], ['withdrawal.resolve', 'withdrawal'], ['charity_withdrawal.resolve', 'charity_withdrawal'],
    ['feedback.resolve', 'feedback'], ['report.resolve', 'report'], ['rating.flag', 'rating'],
    ['catalog.game_update', 'catalog'], ['config.update', 'config'], ['notification.broadcast', 'notification'],
  ] as const;
  const rows = [];
  for (let index = 0; index < input.count; index += 1) {
    const [action, entity] = actions[index % actions.length];
    rows.push({
      adminId: input.admin.id,
      adminRole: input.admin.adminRole,
      action,
      entity,
      entityId: input.orders.length > 0 ? input.orders[index % input.orders.length].id : input.sampleUsers[index % input.sampleUsers.length]?.id ?? null,
      reason: `Thao tác vận hành mẫu ${index + 1}`,
      detail: { source: 'bulk-sample', sample: index + 1 },
      createdAt: addHours(input.now, -(index * 6 + 1)),
    });
  }
  await db.insert(adminAuditLogs).values(rows);
}

async function ensureWalletBalance(
  db: AppDatabase,
  walletId: string,
  amount: number,
  at: Date,
  note: string,
): Promise<void> {
  const [wallet] = await db.select().from(wallets).where(eq(wallets.id, walletId)).limit(1);
  if (!wallet) return;
  if (wallet.availableBalance >= amount) return;

  const userId = wallet.userId;
  const topUp = Math.max(100_000, Math.ceil((amount - wallet.availableBalance + 50_000) / 1000) * 1000);
  const createdAt = earlierOf(addHours(at, -2), at);
  const completedAt = at;
  const id = randomUUID();
  await db.insert(deposits).values({
    id,
    userId,
    walletId,
    amount: topUp,
    provider: 'MOMO',
    providerTxnId: `MOCK-${id}`,
    status: 'SUCCEEDED',
    createdAt,
    completedAt,
  });
  await db.update(wallets).set({
    availableBalance: sql`${wallets.availableBalance} + ${topUp}`,
    updatedAt: completedAt,
  }).where(eq(wallets.id, walletId));
  await insertLedgerGroup(db, [
    { accountType: 'USER', accountId: userId, walletId, direction: 'CREDIT', type: 'DEPOSIT', amount: topUp, note, createdAt: completedAt },
    { accountType: 'EXTERNAL', direction: 'DEBIT', type: 'DEPOSIT', amount: topUp, note, createdAt: completedAt },
  ]);
}

type LedgerDraft = {
  accountType: 'USER' | 'CHARITY' | 'EXTERNAL';
  accountId?: string;
  walletId?: string;
  charityId?: string;
  orderId?: string;
  direction: 'CREDIT' | 'DEBIT';
  type: 'DEPOSIT' | 'WITHDRAWAL' | 'DONATION' | 'CHARITY_WITHDRAWAL' | 'ADJUSTMENT';
  amount: number;
  note: string;
  createdAt: Date;
};

async function insertLedgerGroup(db: AppDatabase, drafts: LedgerDraft[]): Promise<void> {
  const transactionId = randomUUID();
  await db.insert(ledgerEntries).values(drafts.map((draft) => ({
    transactionId,
    accountType: draft.accountType,
    accountId: draft.accountId ?? null,
    walletId: draft.walletId ?? null,
    charityId: draft.charityId ?? null,
    orderId: draft.orderId ?? null,
    direction: draft.direction,
    type: draft.type,
    amount: draft.amount,
    note: draft.note,
    createdAt: draft.createdAt,
  })));
}

async function reconcileSampleWallets(db: AppDatabase, now: Date): Promise<void> {
  const rows = await db.select({ id: wallets.id }).from(wallets);
  for (const row of rows) {
    const [movement] = await db
      .select({
        net: sql<number>`coalesce(sum(case when ${ledgerEntries.direction} = 'CREDIT' then ${ledgerEntries.amount} else -${ledgerEntries.amount} end), 0)`,
      })
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.walletId, row.id), eq(ledgerEntries.accountType, 'USER')));
    const [pending] = await db
      .select({ total: sql<number>`coalesce(sum(${pendingCredits.amount}), 0)` })
      .from(pendingCredits)
      .where(and(eq(pendingCredits.walletId, row.id), isNull(pendingCredits.releasedAt)));
    await db.update(wallets).set({
      availableBalance: Math.max(0, Number(movement?.net ?? 0) - Number(pending?.total ?? 0)),
      updatedAt: now,
    }).where(eq(wallets.id, row.id));
  }
}
