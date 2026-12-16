import 'dotenv/config';
import { validateEnv } from '../common/config/env';
import { connectDatabase } from './client';
import { recomputePlayerStats } from './recompute-stats';

/**
 * Repairs the denormalised player counters of an existing cluster.
 *
 * Usage: npm run db:stats   (the API must be stopped first — PGlite is a single-writer engine)
 */

const HEALTH_URL = process.env.SELF_CHECK_URL ?? 'http://127.0.0.1:3000/api/v2/health';

async function refuseIfApiIsRunning(): Promise<void> {
  try {
    await fetch(HEALTH_URL, { signal: AbortSignal.timeout(2000) });
    throw new Error(
      `The API is answering on ${HEALTH_URL}. Stop it before writing: PGlite allows one writer per data directory.`,
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('The API is answering')) throw error;
  }
}

async function main(): Promise<void> {
  await refuseIfApiIsRunning();

  const env = validateEnv(process.env);
  const connection = await connectDatabase({
    driver: String(env.DATABASE_DRIVER),
    pgliteDir: String(env.PGLITE_DIR),
    databaseUrl: typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL : undefined,
    logging: false,
    migrate: true,
  });

  try {
    const repaired = await recomputePlayerStats(connection.db);
    console.log(`Player counters recomputed: ${repaired} row(s) changed.`);
  } finally {
    await connection.close();
  }
}

main().catch((error: unknown) => {
  console.error('Counter recompute failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
