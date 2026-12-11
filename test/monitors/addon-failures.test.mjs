import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';

const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
import { runTick, runMonitorCheck } from './backends/worker/src/lib/jobs/tick';
import { getDB } from './backends/worker/src/lib/db/factory';
import { invalidateConfig, invalidateLive } from './backends/worker/src/lib/monitor/store';
import { ExternalBudgetExceeded, ExternalDeadlineExceeded } from './backends/worker/src/lib/http/request-budget';
let now; Date.now = () => now * 1000;
export default { async fetch(request, env) {
  const input = await request.json(); now = input.now;
  globalThis.__addonFailure = input.error === 'deadline' ? new ExternalDeadlineExceeded() : input.error === 'budget' ? new ExternalBudgetExceeded() : new Error('fixture add-on failure');
  invalidateConfig(); invalidateLive();
  const monitor = await getDB(env).queryOne("SELECT * FROM monitors WHERE id='m'");
  return Response.json(input.tick ? await runTick(env, now) : await runMonitorCheck(env, monitor));
}};
` }, bundle: true, write: false, format: 'esm', plugins: [{
  name: 'addon-failure',
  setup(builder) {
    builder.onResolve({ filter: /check\/run$/ }, args => args.importer.replaceAll('\\', '/').endsWith('/jobs/tick.ts') ? { path: 'check-run', namespace: 'addon-failure' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'addon-failure' }, () => ({ contents: `
export async function runCheck() { return { status: 1, latencyMs: 7, statusCode: 200, message: 'primary succeeded' }; }
export async function runAddons() { throw globalThis.__addonFailure; }
` }));
  },
}, ...workerBundlePlugins()] });
const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2025-01-01', compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'], kvNamespaces: ['CONFIG'], bindings: { AUTOMATIC_NOTIFICATIONS_DISABLED: 'true' } });
try {
  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);
  let now = Math.floor(Date.now() / 60000) * 60;
  await db.prepare("INSERT INTO monitors(id,num_id,name,type,target,check_ssl,check_domain,check_dns,interval_sec,created_at,updated_at) VALUES('m',1,'Monitor','http','https://example.com',1,1,1,60,0,0)").run();
  const initial = { st: 1, ts: now - 120, v: 12, code: 200, msg: 'previous', fails: 0, revision: 'original' };
  const seed = async () => {
    await db.prepare("INSERT INTO live_state(id,json,updated_at) VALUES('all',?,0) ON CONFLICT(id) DO UPDATE SET json=excluded.json").bind(JSON.stringify({ m: initial })).run();
    await db.prepare('DELETE FROM heartbeat_ring').run();
    await db.prepare('DELETE FROM events').run();
  };
  const request = async (tick, error) => {
    now += 60;
    const response = await mf.dispatchFetch('https://fixture.test', { method: 'POST', body: JSON.stringify({ now, tick, error }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const live = async () => JSON.parse((await db.prepare("SELECT json FROM live_state WHERE id='all'").first()).json).m;
  for (const tick of [false, true]) {
    for (const error of ['budget', 'deadline']) {
      await seed();
      const result = await request(tick, error);
      assert.equal(result.status, tick ? 'completed' : 'budget_exhausted');
      assert.deepEqual(await live(), initial);
      assert.equal((await db.prepare('SELECT COUNT(*) n FROM heartbeat_ring').first()).n, 0);
      assert.equal((await db.prepare('SELECT COUNT(*) n FROM events').first()).n, 0);
    }
    await seed();
    const result = await request(tick, 'ordinary');
    assert.equal(result.status, tick ? 'completed' : 'checked');
    const entry = await live();
    assert.equal(entry.st, 2);
    assert.equal(entry.code, 200);
    assert.equal(entry.v, 7);
    for (const kind of ['ssl', 'domain', 'dns']) {
      assert.equal(entry[kind].st, 2);
      assert.match(entry[kind].msg, /add-on check failed: fixture add-on failure/);
      assert.equal(entry[kind].ts, now);
    }
  }
  console.log('PASS manual/cron add-on failures: budgets preserve state; other failures persist WARN readings');
} finally { await mf.dispose(); }
