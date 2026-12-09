import assert from 'node:assert/strict';
import { withDBScope, getDB } from '../../backends/worker/src/lib/db/factory.ts';
import { agentLatencyConfig, submitDirectLatencyResults } from '../../backends/worker/src/lib/agent/direct-latency.ts';
import { agentMonitorConfig, submitDirectMonitorProbeResults } from '../../backends/worker/src/lib/agent/direct-monitor-probes.ts';
import { latestAgentProbeObservation } from '../../backends/worker/src/lib/agent/probes.ts';
import { latencyTargetVersion } from '../../shared/agent-latency.ts';
import { latencyTarget } from '../../backends/worker/src/lib/agent/latency.ts';
import { eventsSQL } from '../../backends/worker/src/lib/db/sql/events.ts';
import { PostgresAdapter } from '../../backends/worker/src/lib/db/postgres.ts';

export async function testPostgresDirectResults(url) {
  await withDBScope({ DATABASE_TYPE: 'postgres', DATABASE_URL: url }, async env => {
    const db = getDB(env), id = crypto.randomUUID(), targetId = crypto.randomUUID(), monitorId = crypto.randomUUID();
    const now = Math.floor(Date.now() / 1000), stamp = new Date(now * 1000).toISOString();
    const caps = ['direct_latency_v1', 'direct_monitor_probe_v1', 'probe_tcp', 'probe_http', 'probe_ssl'];
    await db.execute('INSERT INTO agents(id,name,token,created_at,updated_at) VALUES($1,$1,$1,$2,$2)', [id, now]);
    await db.execute('INSERT INTO machine_live(agent_id,updated_at,reported_at,probe_capabilities) VALUES($1,$2,$2,$3)', [id, now, JSON.stringify(caps)]);
    await db.execute("INSERT INTO agent_latency_targets(id,name,protocol,host,port,created_at,updated_at) VALUES($1,'fixture','tcp','example.test',443,$2,$2)", [targetId, stamp]);
    await db.execute("INSERT INTO monitors(id,name,type,target,check_ssl,interval_sec,options_json,created_at,updated_at) VALUES($1,'fixture','http','https://example.test',1,60,$2,$3,$3)",
      [monitorId, JSON.stringify({ check_source: { type: 'agent', agent_id: id } }), now]);
    try {
      const agent = await db.queryOne('SELECT * FROM agents WHERE id=$1', [id]);
      const config = await agentLatencyConfig(env, agent, caps);
      const target = config.latency_targets.find(target => target.id === targetId);
      const sample = { target_id: targetId, target_version: target.target_version, observed_at: now, success: true, latency_ms: 12 };
      const submit = samples => submitDirectLatencyResults(env, agent, { samples }, now);
      await assert.rejects(submit([{ ...sample, latency_ms: 1e308 }]), error => error.status === 400);
      assert.deepEqual(await submit([sample, sample]), { ok: true, accepted: 1, duplicate: 1, rejected: 0 });
      await db.execute("UPDATE agent_latency_targets SET host='changed.example' WHERE id=$1", [targetId]);
      await assert.rejects(submit([sample]), error => error.status === 409);
      const currentTarget = latencyTarget(await db.queryOne('SELECT * FROM agent_latency_targets WHERE id=$1', [targetId]));
      const next = { ...sample, target_version: await latencyTargetVersion(currentTarget) };
      assert.equal((await submit([next])).accepted, 1);
      const commit = db.commit.bind(db);
      db.commit = async writes => {
        await db.execute("UPDATE agents SET token='rotated' WHERE id=$1", [id]);
        return commit(writes);
      };
      await assert.rejects(submit([{ ...next, observed_at: now - 1 }]), error => error.status === 401);
      db.commit = commit;
      await db.execute('UPDATE agents SET token=$1 WHERE id=$1', [id]);
      assert.equal(Number((await db.queryOne('SELECT COUNT(*) AS n FROM agent_latency_samples WHERE agent_id=$1', [id])).n), 2);

      const monitorTarget = (await agentMonitorConfig(env, agent, caps)).monitor_targets.find(target => target.monitor_id === monitorId);
      const probe = { monitor_id: monitorId, source_version: monitorTarget.source_version, scheduled_at: Math.floor(now / 60) * 60,
        observed_at: now, status: 0, status_code: 503, latency_ms: 15, message: 'untrusted certificate',
        addons: { ssl: { status: 2, message: 'untrusted', observed_at: now, days_left: 2, tls_valid: false } } };
      assert.equal((await submitDirectMonitorProbeResults(env, agent, { samples: [probe] }, now)).accepted, 1);
      const monitor = await db.queryOne('SELECT * FROM monitors WHERE id=$1', [monitorId]);
      const observation = await latestAgentProbeObservation(env, monitor, 0, now);
      assert.equal(observation.statusCode, 503);
      assert.equal(observation.message, probe.message);
      assert.equal(observation.addons.ssl.tls_valid, false);
      assert.equal(observation.addons.ssl.days, 2);
      await db.execute('UPDATE monitors SET timeout_ms=timeout_ms+1 WHERE id=$1', [monitorId]);
      probe.source_version = (await agentMonitorConfig(env, agent, caps)).monitor_targets.find(target => target.monitor_id === monitorId).source_version;
      assert.equal((await submitDirectMonitorProbeResults(env, agent, { samples: [probe] }, now)).accepted, 1);
      assert.equal((await submitDirectMonitorProbeResults(env, agent, { samples: [probe] }, now)).duplicate, 1);

      const transaction = db.transaction.bind(db);
      const peer = new PostgresAdapter(url);
      const probeCount = async () => Number((await db.queryOne('SELECT COUNT(*) n FROM monitor_probe_samples WHERE monitor_id=$1', [monitorId])).n);
      const baseline = await probeCount();
      try {
        const currentMonitor = await db.queryOne('SELECT * FROM monitors WHERE id=$1', [monitorId]);
        const races = [
          { sql: 'UPDATE agents SET token=$1 WHERE id=$2', values: ['rotated', id], restore: [id, id], status: 401 },
          { sql: 'UPDATE agents SET active=$1 WHERE id=$2', values: [0, id], restore: [1, id], status: 403 },
          { sql: 'UPDATE agents SET options_json=$1 WHERE id=$2', values: ['{"probe_enabled":false}', id], restore: [agent.options_json, id], status: 403 },
          { sql: 'UPDATE machine_live SET probe_capabilities=$1 WHERE agent_id=$2', values: ['["probe_http"]', id], restore: [JSON.stringify(caps), id], status: 403 },
          { sql: 'UPDATE monitors SET active=$1 WHERE id=$2', values: [0, monitorId], restore: [1, monitorId], status: 403 },
          { sql: 'UPDATE monitors SET target=$1 WHERE id=$2', values: ['https://changed.example', monitorId], restore: [currentMonitor.target, monitorId], status: 409 },
          { sql: 'UPDATE monitors SET keyword=$1 WHERE id=$2', values: ['new assertion', monitorId], restore: [currentMonitor.keyword, monitorId], status: 409 },
        ];
        for (const race of races) {
          db.transaction = async fn => {
            await peer.execute(race.sql, race.values);
            return transaction(fn);
          };
          await assert.rejects(submitDirectMonitorProbeResults(env, agent, { samples: [probe, { ...probe, scheduled_at: probe.scheduled_at - 60 }] }, now), error => error.status === race.status);
          assert.equal(await probeCount(), baseline);
          await peer.execute(race.sql, race.restore);
        }
        let fenced = false;
        db.transaction = fn => transaction(async tx => {
          const execute = tx.execute.bind(tx);
          tx.execute = async (sql, params) => {
            if (sql.startsWith('INSERT INTO monitor_probe_samples') && !fenced) {
              for (const [table, key, value] of [['agents', 'id', id], ['machine_live', 'agent_id', id], ['monitors', 'id', monitorId]]) {
                await assert.rejects(peer.query(`SELECT * FROM ${table} WHERE ${key}=$1 FOR UPDATE NOWAIT`, [value]), error => error.code === '55P03', table + ' must stay locked until samples commit');
              }
              fenced = true;
            }
            return execute(sql, params);
          };
          return fn(tx);
        });
        assert.equal((await submitDirectMonitorProbeResults(env, agent, { samples: [{ ...probe, scheduled_at: probe.scheduled_at - 60 }] }, now)).accepted, 1);
        assert.equal(fenced, true);
        for (const [table, key, value] of [['agents', 'id', id], ['machine_live', 'agent_id', id], ['monitors', 'id', monitorId]]) {
          assert.equal((await peer.query(`SELECT * FROM ${table} WHERE ${key}=$1 FOR UPDATE NOWAIT`, [value])).length, 1);
        }
        db.transaction = fn => transaction(async tx => {
          const execute = tx.execute.bind(tx);
          let inserts = 0;
          tx.execute = (sql, params) => sql.startsWith('INSERT INTO monitor_probe_samples') && ++inserts === 2
            ? execute('SELECT 1/0') : execute(sql, params);
          return fn(tx);
        });
        const older = { ...probe, scheduled_at: probe.scheduled_at - 120, observed_at: now - 60,
          addons: { ssl: { ...probe.addons.ssl, observed_at: now - 60 } } };
        await assert.rejects(submitDirectMonitorProbeResults(env, agent, { samples: [older, older] }, now), /division by zero/);
        assert.equal(await probeCount(), baseline + 1, 'a later write failure must roll back earlier samples');
      } finally {
        db.transaction = transaction;
        await peer.close();
      }

      const sql = eventsSQL.postgres, payload = JSON.stringify({ event: { monitorName: id, at: now } });
      await db.execute(sql.insertPending, [id, id, id, payload, now]);
      assert.equal((await db.execute(sql.claimPending, [now + 90, 'first', id, now, now, now - 86400, now - 86400])).rowsAffected, 1);
      assert.equal((await db.execute(sql.claimPending, [now + 180, 'second', id, now + 90, now + 90, now - 86400, now - 86400])).rowsAffected, 1);
      assert.equal((await db.execute(sql.failPending, [now + 120, id, 'first', now + 91])).rowsAffected, 0);
      assert.equal((await db.execute(sql.deletePending, [id, id, 'first', now + 91])).rowsAffected, 0);
      assert.equal((await db.execute(sql.deletePending, [id, id, 'second', now + 91])).rowsAffected, 1);
    } finally {
      await db.execute('DELETE FROM pending_notifications WHERE id=$1', [id]);
      await db.execute('DELETE FROM monitors WHERE id=$1', [monitorId]);
      await db.execute('DELETE FROM agent_latency_targets WHERE id=$1', [targetId]);
      await db.execute('DELETE FROM agents WHERE id=$1', [id]);
    }
  });
  console.log('PASS PostgreSQL direct details, versioned probe/latency slots, atomic credential fencing and notification lease ownership');
}
