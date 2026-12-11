import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PostgresAdapter } from '../../backends/worker/src/lib/db/postgres';
import { testPostgresDirectResults } from '../agents/direct-results-postgres.test.mjs';
import { testWorkerFixesPostgres } from './worker-fixes-postgres.test.mjs';
import { testPostgresMiddleware } from '../monitors/middleware-postgres.test';

const url = process.env.TEST_DATABASE_URL, root = process.env.UPTIME_PG_ROOT;
const owner = process.env.UPTIME_PG_OWNER, dataDir = process.env.UPTIME_PG_DATA;
const port = Number(process.env.UPTIME_PG_PORT);
if (!url || !root || !owner || !dataDir || !port) throw new Error('run this test through test/helpers/run-postgres-real.mjs');
assert.equal(readFileSync(resolve(root, '.uptime-polaris-pg-owner'), 'utf8'), owner);
assert.equal(resolve(dataDir), resolve(root, 'data'));
assert.equal(new URL(url).hostname, '127.0.0.1');
assert.equal(Number(new URL(url).port), port);

const db = new PostgresAdapter(url);
try {
  const runtime = await db.queryOne("SELECT current_setting('data_directory') AS directory, inet_server_port() AS port");
  assert.equal(resolve(runtime.directory), resolve(dataDir));
  assert.equal(Number(runtime.port), port);
  for (const migration of readdirSync('database/schema/postgres').filter(file => file.endsWith('.postgres.sql')).sort()) {
    await db.execute(readFileSync('database/schema/postgres/' + migration, 'utf8'));
    await db.execute('INSERT INTO schema_migrations(name,applied_at) VALUES($1,$2)', [migration, Math.floor(Date.now() / 1000)]);
  }
  await testPostgresDirectResults(url);
  await testWorkerFixesPostgres(url);
  await testPostgresMiddleware(db, url);
} finally { await db.close(); }
