import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { migrationPlan, postgresMigrationPlan } from '../../scripts/db/build-schema-bootstrap.mjs';

const plan = migrationPlan();
const migration = plan.find(file => file.name === '0070_direct_results.sql');
assert.ok(migration);
const db = new DatabaseSync(':memory:');
try {
  db.exec('PRAGMA foreign_keys=ON');
  for (const file of plan) {
    if (file === migration) break;
    for (const sql of file.statements) db.exec(sql);
  }
  db.exec("INSERT INTO monitors(id,name,type,target,created_at,updated_at) VALUES('monitor','fixture','http','https://example.test',1,1)");
  db.exec("INSERT INTO monitor_probe_samples(monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms) VALUES('monitor','agent',60,'old',61,1,12)");
  db.exec('BEGIN');
  for (const sql of migration.statements) db.exec(sql);
  db.exec('COMMIT');
  const old = db.prepare('SELECT * FROM monitor_probe_samples').get();
  assert.equal(old.source_version, 'old');
  assert.equal(old.latency_ms, 12);
  assert.equal(old.status_code, 0);
  assert.equal(old.addons_json, '{}');
  const insert = db.prepare("INSERT INTO monitor_probe_samples(monitor_id,node_id,scheduled_at,source_version,observed_at,status,latency_ms,status_code,message,steps_json,days_left,records_json,addons_json) VALUES('monitor','agent',60,?,61,1,13,201,'detail','[]',42,'[]',?) ON CONFLICT(monitor_id,node_id,scheduled_at,source_version) DO NOTHING");
  assert.equal(insert.run('new', '{"ssl":{"tls_valid":false}}').changes, 1);
  assert.equal(insert.run('new', '{}').changes, 0);
  const fresh = db.prepare("SELECT * FROM monitor_probe_samples WHERE source_version='new'").get();
  assert.equal(fresh.status_code, 201);
  assert.equal(fresh.message, 'detail');
  assert.equal(fresh.days_left, 42);
  assert.deepEqual(JSON.parse(fresh.addons_json), { ssl: { tls_valid: false } });
  for (const [table, column] of [['agent_latency_samples', 'target_version'], ['pending_notifications', 'lease_token'], ['machine_history', 'analytics_mask']]) {
    assert.ok(db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column));
  }
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  db.exec("DELETE FROM monitors WHERE id='monitor'");
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM monitor_probe_samples').get().n, 0);
} finally {
  db.close();
}
const pg = postgresMigrationPlan();
const rollup = pg.find(file => file.name === '0049_d1_write_amplification_opt.postgres.sql').sql;
assert.ok(rollup.indexOf('LOCK TABLE machine_history IN ACCESS EXCLUSIVE MODE') < rollup.indexOf('INSERT INTO machine_history_5m'));
assert.match(pg.find(file => file.name === '0050_direct_results.postgres.sql').sql, /PRIMARY KEY \(monitor_id,node_id,scheduled_at,source_version\)/);
const guard = readFileSync('backends/worker/src/lib/db/migrate.ts', 'utf8');
assert.ok(guard.includes("'0050_direct_results.postgres.sql'"));
for (const column of ['steps_json', 'records_json', 'addons_json', 'days_left', 'target_version', 'lease_token', 'analytics_mask']) assert.ok(guard.includes(column));
console.log('PASS D1 upgrade preserves samples, versioned keys, result columns, and Postgres copy lock');
