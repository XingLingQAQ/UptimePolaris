import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { DatabaseSync } from 'node:sqlite';
import { migrationPlan } from '../scripts/db/build-schema-bootstrap.mjs';

async function compile(entryPoints, plugins = []) {
  const result = await build({ entryPoints, bundle: true, write: false, platform: 'node', format: 'esm', plugins });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
}

test('password replacement revokes only that user’s sessions and pending challenges', async () => {
  const originalArgs = process.argv;
  const captured = [];
  globalThis.round1UserSQL = captured;
  process.argv = ['node', 'create-user.mjs', '--username', 'operator', '--password', 'fixture-reset-secret'];
  try {
    await compile(['scripts/db/create-user.mjs'], [{
      name: 'capture-account-sql',
      setup(b) {
        b.onResolve({ filter: /^(node:fs|node:child_process)$|wrangler-cli\.mjs$/ }, args => ({ path: args.path, namespace: 'account-fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'account-fixture' }, args => ({ contents:
          args.path === 'node:fs'
            ? 'export const mkdtempSync = () => "/fixture"; export const writeFileSync = (_path, sql) => globalThis.round1UserSQL.push(sql); export const readFileSync = () => "";'
            : args.path === 'node:child_process'
              ? 'export const execFileSync = () => {};'
              : 'export const wrangler = args => ["wrangler", args];'
        }));
      },
    }]);
  } finally {
    process.argv = originalArgs;
    delete globalThis.round1UserSQL;
  }
  assert.equal(captured.length, 1);
  const db = new DatabaseSync(':memory:');
  try {
    for (const file of migrationPlan()) for (const sql of file.statements) db.exec(sql);
    for (const [id, name] of [['owner', 'operator'], ['other', 'unrelated']]) {
      db.prepare('INSERT INTO users(id,username,password_hash,created_at,updated_at) VALUES(?,?,?,1,1)').run(id, name, 'old-hash');
      db.prepare('INSERT INTO sessions(token_hash,user_id,created_at,expires_at) VALUES(?,?,1,9999999999)').run(id, id);
      db.prepare('INSERT INTO auth_two_factor_challenges(token_hash,user_id,created_at,expires_at) VALUES(?,?,1,9999999999)').run(id, id);
    }
    db.exec(captured[0]);
    assert.equal(db.prepare("SELECT id FROM users WHERE username='operator'").get().id, 'owner');
    assert.match(db.prepare("SELECT password_hash AS hash FROM users WHERE id='owner'").get().hash, /^pbkdf2\$/);
    for (const table of ['sessions', 'auth_two_factor_challenges']) {
      assert.deepEqual(db.prepare(`SELECT user_id FROM ${table}`).all().map(row => row.user_id), ['other']);
    }
  } finally { db.close(); }
});

test('suppressed repeat alarms do not suppress recovery', async () => {
  const { applyMaintenanceToAlerts } = await compile(['backends/worker/src/lib/jobs/tick.ts'], [{
    name: 'worker-sockets',
    setup(b) {
      b.onResolve({ filter: /^cloudflare:|^postgres$/ }, args => ({ path: args.path, namespace: 'sockets' }));
      b.onLoad({ filter: /.*/, namespace: 'sockets' }, args => ({ contents: args.path === 'postgres' ? 'export default function(){throw Error("unused postgres")}' : args.path === 'cloudflare:workers' ? 'export class WorkerEntrypoint {}' : 'export const connect = () => { throw Error("unused socket"); };' }));
    },
  }]);
  const monitor = { id: 'm', name: 'm', type: 'http', target: 'https://example.test', options_json: '{"alert_repeat_interval_sec":60}' };
  const previous = { st: 0, ts: 100, v: 1, code: 500, fails: 2, last_alert_at: 100 };
  const held = { ...previous };
  assert.deepEqual(applyMaintenanceToAlerts([monitor], { m: previous }, { m: held }, [], true, 200), []);
  assert.equal(held.alert_pending, true);
  const event = { monitorId: 'm', status: 1, prevStatus: 0 };
  for (const state of [held, { ...held, alert_pending: true }]) {
    assert.equal(applyMaintenanceToAlerts([monitor], { m: state }, { m: { ...state, st: 1 } }, [event], false, 201).length, 1);
  }
  assert.equal(applyMaintenanceToAlerts([monitor], { m: { ...held, last_alert_at: undefined, alert_pending: true } }, { m: { ...held, st: 1 } }, [event], false, 201).length, 0);
});

test('delivery-history binds actual booleans for Postgres', async () => {
  const { recordDelivery } = await compile(['backends/worker/src/lib/notification/delivery-history.ts'], [{
    name: 'delivery-db',
    setup(b) {
      b.onResolve({ filter: /\/db\/factory$/ }, () => ({ path: 'factory', namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const getDB = env => env.db;' }));
    },
  }]);
  for (const type of ['postgres', 'd1']) {
    for (const ok of [true, false]) {
      let params;
      const env = { db: { type, execute: async (_sql, values) => { params = values; } } };
      await recordDelivery(env, { channelId: 'c', monitorId: 'm', monitorName: 'm', status: 1, ok, latencyMs: 1, error: null, at: 1 });
      assert.equal(params[5], type === 'postgres' ? ok : Number(ok));
    }
  }
});
