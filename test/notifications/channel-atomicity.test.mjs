import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { applyD1Migrations } from '../helpers/apply-d1-migrations.mjs';
import { workerBundlePlugins } from '../helpers/bundle-worker.mjs';

const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
import { createChannel, updateChannel, loadChannels } from './backends/worker/src/lib/notification/channels';
import { D1Adapter } from './backends/worker/src/lib/db/d1';
const commit = D1Adapter.prototype.commit;
let commits = 0;
D1Adapter.prototype.commit = function(writes) { commits++; return commit.call(this, writes); };
export default { async fetch(request, env) {
  const { id, input } = await request.json();
  commits = 0;
  try {
    const result = id ? await updateChannel(env, id, input) : await createChannel(env, input);
    return Response.json({ result, commits, channels: await loadChannels(env) });
  } catch (error) { return Response.json({ error: String(error), commits }, { status: 500 }); }
}};
` }, bundle: true, write: false, format: 'esm', plugins: workerBundlePlugins() });
const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2025-01-01', compatibilityFlags: ['nodejs_compat'], d1Databases: ['DB'] });
try {
  const db = await mf.getD1Database('DB');
  await applyD1Migrations(db);
  const request = async (input, id) => {
    const response = await mf.dispatchFetch('https://fixture.test', { method: 'POST', body: JSON.stringify({ input, id }) });
    return { status: response.status, ...await response.json() };
  };
  const input = { name: 'Scoped', type: 'webhook', config: { url: 'https://notify.example/hook' }, group_ids: ['one'] };
  const created = await request(input);
  assert.equal(created.status, 200);
  assert.equal(created.commits, 1);
  assert.deepEqual(created.channels[0].group_ids, ['one']);
  const id = created.result;
  await db.prepare("CREATE TRIGGER reject_scope BEFORE INSERT ON notification_groups WHEN NEW.group_id='fail' BEGIN SELECT RAISE(ABORT,'scope write failed'); END").run();
  const failedCreate = await request({ ...input, name: 'Never visible', group_ids: ['one', 'fail'] });
  assert.equal(failedCreate.status, 500);
  assert.equal(failedCreate.commits, 1);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM notifications').first()).n, 1);
  const failedUpdate = await request({ name: 'Never renamed', active: 0, group_ids: ['two', 'fail'] }, id);
  assert.equal(failedUpdate.status, 500);
  assert.equal(failedUpdate.commits, 1);
  assert.equal((await db.prepare('SELECT name FROM notifications WHERE id=?').bind(id).first()).name, 'Scoped');
  assert.deepEqual((await db.prepare('SELECT group_id FROM notification_groups WHERE notification_id=?').bind(id).all()).results, [{ group_id: 'one' }]);
  const missing = await request({ name: 'Absent', group_ids: ['fail'] }, 'missing');
  assert.equal(missing.status, 200);
  assert.equal(missing.result, false);
  const omitted = await request({ name: 'Renamed' }, id);
  assert.equal(omitted.commits, 1);
  assert.deepEqual(omitted.channels[0].group_ids, ['one']);
  const replaced = await request({ group_ids: ['two', 'two'] }, id);
  assert.equal(replaced.commits, 1);
  assert.deepEqual(replaced.channels[0].group_ids, ['two']);
  const cleared = await request({ group_ids: [] }, id);
  assert.deepEqual(cleared.channels[0].group_ids, []);
  console.log('PASS channel settings/scope atomicity, rollback, missing channels and partial updates');
} finally { await mf.dispose(); }
