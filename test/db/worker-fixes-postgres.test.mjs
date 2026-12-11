import assert from 'node:assert/strict';
import { getDB, withDBScope } from '../../backends/worker/src/lib/db/factory';
import { ensureSchemaReady, resetSchemaGuardCache } from '../../backends/worker/src/lib/db/schema-guard';
import { createChannel, updateChannel, loadChannels, deleteChannel } from '../../backends/worker/src/lib/notification/channels';
import { api } from '../../backends/worker/src/api';

export async function testWorkerFixesPostgres(url) {
  await withDBScope({ DATABASE_TYPE: 'postgres', DATABASE_URL: url, ADMIN_TOKEN: 'worker-fixes-postgres' }, async env => {
    const db = getDB(env), query = db.query.bind(db), realNow = Date.now;
    let now = realNow(), probes = 0;
    Date.now = () => now;
    try {
      resetSchemaGuardCache();
      db.query = async () => { probes++; throw new Error('connection failure with private credentials'); };
      const first = await ensureSchemaReady(env);
      assert.equal(first.error, 'database_unavailable');
      assert.doesNotMatch(JSON.stringify(first), /private credentials/);
      assert.deepEqual(await ensureSchemaReady(env), first);
      now += 29999;
      assert.deepEqual(await ensureSchemaReady(env), first);
      assert.equal(probes, 1, 'failed connection verdict is cached without becoming schema_behind');
      db.query = async (...args) => { probes++; return query(...args); };
      now += 2;
      assert.deepEqual(await ensureSchemaReady(env), { ok: true });
      const refreshed = probes;
      assert.ok(refreshed > 1);
      now += 299999;
      assert.deepEqual(await ensureSchemaReady(env), { ok: true });
      assert.equal(probes, refreshed);
      now += 2;
      assert.deepEqual(await ensureSchemaReady(env), { ok: true });
      assert.ok(probes > refreshed);
      resetSchemaGuardCache();
      db.query = async (sql, params) => {
        probes++;
        return sql === 'SELECT name FROM schema_migrations' ? [] : query(sql, params);
      };
      const behind = await ensureSchemaReady(env);
      assert.equal(behind.error, 'schema_behind');
      assert.ok(behind.missing.length > 0);
      assert.match(behind.message, /missing/);
      const behindProbes = probes;
      db.query = async (...args) => { probes++; return query(...args); };
      assert.deepEqual(await ensureSchemaReady(env), behind);
      assert.equal(probes, behindProbes);
      now += 30001;
      assert.deepEqual(await ensureSchemaReady(env), { ok: true });
    } finally {
      db.query = query; Date.now = realNow; resetSchemaGuardCache();
    }

    const group = crypto.randomUUID(), otherGroup = crypto.randomUUID();
    await db.execute('INSERT INTO monitor_groups(id,name,created_at,updated_at) VALUES($1,$1,0,0),($2,$2,0,0)', [group, otherGroup]);
    const input = { name: 'Atomic scoped channel', type: 'webhook', config: { url: 'https://notify.example/hook' }, group_ids: [group] };
    const commit = db.commit.bind(db);
    let commits = 0, id;
    db.commit = writes => { commits++; return commit(writes); };
    try {
      id = await createChannel(env, input);
      assert.equal(commits, 1);
      const before = (await loadChannels(env)).find(channel => channel.id === id);
      await db.execute(`CREATE FUNCTION worker_fixes_reject_scope() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.group_id='worker-fixes-fail' THEN RAISE EXCEPTION 'scope write failed'; END IF; RETURN NEW; END $$`);
      await db.execute('CREATE TRIGGER worker_fixes_reject_scope BEFORE INSERT ON notification_groups FOR EACH ROW EXECUTE FUNCTION worker_fixes_reject_scope()');
      const count = async () => Number((await db.queryOne('SELECT COUNT(*) n FROM notifications')).n);
      const baseline = await count();
      commits = 0;
      await assert.rejects(createChannel(env, { ...input, group_ids: [group, 'worker-fixes-fail'] }), /scope write failed/);
      assert.equal(commits, 1);
      assert.equal(await count(), baseline);
      commits = 0;
      await assert.rejects(updateChannel(env, id, { name: 'Must roll back', active: 0, group_ids: [otherGroup, 'worker-fixes-fail'] }), /scope write failed/);
      assert.equal(commits, 1);
      assert.deepEqual((await loadChannels(env)).find(channel => channel.id === id), before);
      assert.equal(await updateChannel(env, 'missing', { group_ids: ['worker-fixes-fail'] }), false);
      assert.equal(await updateChannel(env, id, { name: 'Retained scope' }), true);
      assert.deepEqual((await loadChannels(env)).find(channel => channel.id === id).group_ids, [group]);
      await updateChannel(env, id, { group_ids: [otherGroup, otherGroup] });
      assert.deepEqual((await loadChannels(env)).find(channel => channel.id === id).group_ids, [otherGroup]);
      await updateChannel(env, id, { group_ids: [] });
      assert.deepEqual((await loadChannels(env)).find(channel => channel.id === id).group_ids, []);
    } finally {
      db.commit = commit;
      await db.execute('DROP TRIGGER IF EXISTS worker_fixes_reject_scope ON notification_groups');
      await db.execute('DROP FUNCTION IF EXISTS worker_fixes_reject_scope()');
      if (id) await deleteChannel(env, id);
      await db.execute('DELETE FROM monitor_groups WHERE id IN ($1,$2)', [group, otherGroup]);
    }

    const request = async (method, path, body) => {
      const response = await api.fetch(new Request('https://fixture.test' + path, { method, headers: { authorization: 'Bearer worker-fixes-postgres', 'content-type': 'application/json' }, body: JSON.stringify(body) }), env, { waitUntil() {} });
      const value = await response.json();
      assert.ok(response.ok, JSON.stringify(value));
      return value;
    };
    const monitor = await request('POST', '/api/monitors', { name: 'Nullable keyword', type: 'http', target: 'https://example.com', keyword: 'assertion' });
    try {
      const keyword = async () => (await db.queryOne('SELECT keyword FROM monitors WHERE id=$1', [monitor.id])).keyword;
      for (const [body, expected] of [[{ name: 'Keep keyword' }, 'assertion'], [{ keyword: null }, null], [{ keyword: 'next' }, 'next'], [{ keyword: '' }, '']]) {
        await request('PUT', '/api/monitors/' + monitor.id, body);
        assert.equal(await keyword(), expected);
      }
    } finally {
      await db.execute('DELETE FROM monitors WHERE id=$1', [monitor.id]);
    }
  });
  console.log('PASS PostgreSQL schema failure cache/TTL, channel atomicity and nullable keyword updates');
}
