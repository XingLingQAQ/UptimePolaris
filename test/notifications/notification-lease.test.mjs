import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { migrationPlan } from '../../scripts/db/build-schema-bootstrap.mjs';

const compiled = await build({ entryPoints: ['backends/worker/src/lib/db/sql/events.ts'], bundle: true, write: false, format: 'esm' });
const { eventsSQL } = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'));
const db = new DatabaseSync(':memory:');
try {
  for (const file of migrationPlan()) for (const sql of file.statements) db.exec(sql);
  const now = 1700000000;
  const event = JSON.stringify({ event: { monitorName: 'fixture', at: now } });
  const run = (sql, params) => Number(db.prepare(sql).run(...params).changes);
  const sql = eventsSQL.d1;
  assert.equal(run(sql.insertPending, ['pending', 'event', 'channel', event, now]), 1);
  const claim = (token, at) => run(sql.claimPending, [at + 90, token, 'pending', at, at, at - 86400, at - 86400]);
  assert.equal(claim('first', now), 1);
  assert.equal(claim('second', now + 89), 0);
  assert.equal(run(sql.deletePending, ['event', 'channel', 'first', now + 90]), 0, 'expired lease cannot complete');
  assert.equal(claim('second', now + 90), 1);
  assert.equal(run(sql.failPending, [now + 120, 'pending', 'first', now + 91]), 0, 'stale sender cannot release replacement lease');
  assert.equal(run(sql.deletePending, ['event', 'channel', 'first', now + 91]), 0, 'stale sender cannot delete replacement lease');
  assert.equal(run(sql.failPending, [now + 120, 'pending', 'second', now + 91]), 1);
  const failed = db.prepare('SELECT attempts,lease_token,lease_until FROM pending_notifications').get();
  assert.deepEqual({ ...failed }, { attempts: 1, lease_token: null, lease_until: 0 });
  assert.equal(claim('third', now + 119), 0);
  assert.equal(claim('third', now + 120), 1);
  assert.equal(run(sql.deletePending, ['event', 'channel', 'third', now + 121]), 1);
  for (const dialect of ['d1', 'postgres']) {
    assert.match(eventsSQL[dialect].claimPending, /SET lease_until = .*, lease_token = /);
    for (const key of ['deletePending', 'failPending']) assert.match(eventsSQL[dialect][key], /AND lease_token = .* AND lease_until > /);
  }
} finally {
  db.close();
}
console.log('PASS notification lease expiry, reclaim ownership and completion guards');
