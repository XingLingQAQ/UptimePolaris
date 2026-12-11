import assert from 'node:assert/strict';
import { parseLiveState, repairInvalidLiveStatuses } from '../../backends/worker/src/lib/monitor/stored-json';

// 1. Corrupt st on one monitor repairs only that monitor while preserving healthy monitors.
{
  const raw = JSON.stringify({
    healthy: { st: 1, v: 42, code: 200, msg: 'ok', ts: 1_700_000_000, fails: 0 },
    missingSt: { v: 10, ts: 1_700_000_000, fails: 3 },
    badSt: { st: 99, v: 10, ts: 1_700_000_000, fails: 2, source_observed_at: 9_999_999_999 },
  });
  assert.throws(() => parseLiveState(raw), /invalid live state entry/);
  const repaired = repairInvalidLiveStatuses(raw);
  assert.ok(repaired, 'expected repair result');
  assert.deepEqual(repaired.repairedIds.sort(), ['badSt', 'missingSt']);
  assert.deepEqual(repaired.state.healthy, { st: 1, v: 42, code: 200, msg: 'ok', ts: 1_700_000_000, fails: 0 });
  assert.equal(repaired.state.missingSt.st, 4);
  assert.equal(repaired.state.missingSt.ts, 0);
  assert.equal(repaired.state.badSt.st, 4);
  assert.equal((repaired.state.badSt).source_observed_at, undefined);
  assert.doesNotThrow(() => parseLiveState(repaired.nextJson));
}

// 2. Healthy live_state returns null (no repair needed).
{
  const raw = JSON.stringify({
    ok: { st: 1, v: 15, code: 200, msg: 'ok', ts: 1_700_000_000, fails: 0 },
  });
  assert.equal(repairInvalidLiveStatuses(raw), null);
}

// 3. Non-object or malformed JSON still throws (not silently swallowed).
{
  assert.throws(() => repairInvalidLiveStatuses('{'), SyntaxError);
  assert.throws(() => repairInvalidLiveStatuses('[]'), /invalid live state object/);
  assert.throws(() => repairInvalidLiveStatuses('null'), /invalid live state object/);
}

console.log('live-state-recovery-worker.test.mjs: all assertions passed');
