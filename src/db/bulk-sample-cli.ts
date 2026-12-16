import 'dotenv/config';
import { validateEnv } from '../common/config/env';
import { seedBulkSample } from './bulk-sample';
import { connectDatabase } from './client';
import { seed } from './seed';
import { recomputePlayerStats } from './recompute-stats';

function envString(name: string, fallback: string): string {
  const value = process.env[name];
  return value && value.trim() ? value : fallback;
}

async function main(): Promise<void> {
  const env = validateEnv(process.env);
  const targetTotalRows = Number(process.env.SEED_TARGET_ROWS ?? 5000);
  const connection = await connectDatabase({
    driver: String(env.DATABASE_DRIVER),
    pgliteDir: String(env.PGLITE_DIR),
    databaseUrl: typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL : undefined,
    logging: false,
    migrate: true,
  });

  try {
    await seed(connection.db, {
      adminEmail: envString('SEED_ADMIN_EMAIL', 'admin@playtogether.local'),
      adminPassword: envString('SEED_ADMIN_PASSWORD', 'Admin@12345'),
      charityEmail: envString('SEED_CHARITY_EMAIL', 'charity@playtogether.local'),
      charityPassword: envString('SEED_CHARITY_PASSWORD', 'Charity@12345'),
      demoData: true,
      demoHistory: false,
      timeZone: envString('APP_TIMEZONE', 'Asia/Ho_Chi_Minh'),
      bcryptRounds: Number(env.BCRYPT_ROUNDS ?? 12),
    });

    const result = await seedBulkSample(connection.db, {
      targetTotalRows,
      timeZone: envString('APP_TIMEZONE', 'Asia/Ho_Chi_Minh'),
    });

    // The bulk generator writes orders directly, so the cached counters need deriving from the rows.
    const repaired = await recomputePlayerStats(connection.db);

    console.log('Bulk sample completed:');
    console.table(result);
    console.log(`Player counters recomputed: ${repaired} row(s) changed.`);
  } finally {
    await connection.close();
  }
}

main().catch((error: unknown) => {
  console.error('Bulk sample failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
