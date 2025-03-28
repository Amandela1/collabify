import { initDb, closeDb } from '../src/shared/db';

async function main(): Promise<void> {
  console.log('[migrate] running migrations...');
  await initDb();
  console.log('[migrate] done.');
  await closeDb();
}

main().catch((err) => {
  console.error('[migrate] error:', err);
  process.exit(1);
});
