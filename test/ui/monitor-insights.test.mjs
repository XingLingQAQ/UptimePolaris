import assert from 'node:assert/strict';
import fs from 'node:fs';
import { recentLatency, seriesStats } from '../../frontend/src/admin/monitors/insights';

function monitor(overrides) {
  return {
    id: 'm1',
    num_id: 1,
    name: 'Monitor',
    type: 'http',
    target: 'https://example.com',
    interval_sec: 60,
    active: 1,
    st: 1,
    v: 10,
    checked_at: 1_700_000_000,
    uptime: 100,
    has_history: true,
    ring: [],
    days: [],
    ...overrides,
  };
}

// 1. Mixed 60s + 300s + 600s intervals: shared retention start trims slow-only left tail and fills uniform grid.
{
  const base = 1_700_000_000;
  const fastRing = Array.from({ length: 6 }, (_, i) => ({ t: base + i * 60, up: 1, ms: 20 + i }));
  const mediumRing = [
    { t: base - 1200, up: 1, ms: 1 },
    { t: base - 900, up: 1, ms: 1 },
    { t: base - 600, up: 1, ms: 1 },
    { t: base - 300, up: 1, ms: 1 },
    { t: base, up: 1, ms: 1 },
    { t: base + 300, up: 1, ms: 1 },
  ];
  const slowRing = [
    { t: base - 2400, up: 1, ms: 1 },
    { t: base - 1800, up: 1, ms: 1 },
    { t: base - 1200, up: 1, ms: 1 },
    { t: base - 600, up: 1, ms: 1 },
    { t: base, up: 1, ms: 1 },
  ];

  const series = recentLatency([
    monitor({ id: 'fast', interval_sec: 60, ring: fastRing }),
    monitor({ id: 'med', interval_sec: 300, ring: mediumRing }),
    monitor({ id: 'slow', interval_sec: 600, ring: slowRing }),
  ]);

  assert.equal(series.bucketSec, 60);
  const firstBucketT = Math.floor(base / 60) * 60;
  assert.equal(series.buckets[0].t, firstBucketT, 'must not extend left into slow-monitor-only history');
  assert.equal(series.buckets.length, 6);
  for (let i = 1; i < series.buckets.length; i += 1) {
    assert.equal(series.buckets[i].t - series.buckets[i - 1].t, 60, 'buckets must be uniformly spaced');
  }
  assert.equal(series.buckets[0].checks, 3);
  assert.equal(series.buckets[0].failures, 0);
}

// 2. Single slow monitor keeps its own history and uses its interval as bucket width.
{
  const base = 1_700_000_100;
  const ring = [
    { t: base, up: 1, ms: 40 },
    { t: base + 300, up: 1, ms: 50 },
    { t: base + 900, up: 1, ms: 60 },
  ];
  const series = recentLatency([monitor({ id: 'slow-only', interval_sec: 300, ring })]);
  assert.equal(series.bucketSec, 300);
  assert.equal(series.buckets.length, 4);
  assert.deepEqual(
    series.buckets.map((b) => ({ avg: b.avg, checks: b.checks, failures: b.failures })),
    [
      { avg: 40, checks: 1, failures: 0 },
      { avg: 50, checks: 1, failures: 0 },
      { avg: null, checks: 0, failures: 0 },
      { avg: 60, checks: 1, failures: 0 },
    ],
  );
  // Stats ignore synthetic null gap buckets.
  assert.equal(seriesStats(series.buckets.map((b) => b.avg)).avg, 50);
}

// 3. Paused, agent, push, and empty rings are excluded; all-failed rings still participate; real 0ms is preserved.
{
  const base = 1_700_000_000;
  const unsorted = [
    { t: base + 120, up: 1, ms: 0 },
    { t: base, up: 0, ms: 0 },
  ];
  const snapshot = JSON.stringify(unsorted);
  const series = recentLatency([
    monitor({ id: 'paused', active: 0, ring: [{ t: base - 3600, up: 1, ms: 1 }] }),
    monitor({ id: 'agent', type: 'agent', ring: [{ t: base - 3600, up: 1, ms: 50 }] }),
    monitor({ id: 'push', type: 'push', ring: [{ t: base - 3600, up: 1, ms: null }] }),
    monitor({ id: 'empty', ring: [] }),
    monitor({ id: 'real', interval_sec: 60, ring: unsorted }),
  ]);
  assert.equal(JSON.stringify(unsorted), snapshot, 'must not mutate input ring');
  assert.equal(series.bucketSec, 60);
  assert.equal(series.buckets.length, 3);
  assert.deepEqual(series.buckets[0], { t: Math.floor(base / 60) * 60, avg: null, checks: 1, failures: 1 });
  assert.deepEqual(series.buckets[1], { t: Math.floor(base / 60) * 60 + 60, avg: null, checks: 0, failures: 0 });
  assert.deepEqual(series.buckets[2], { t: Math.floor(base / 60) * 60 + 120, avg: 0, checks: 1, failures: 0 });
}

// 4. Single data point is preserved.
{
  const base = 1_700_000_040;
  const series = recentLatency([monitor({ id: 'one', interval_sec: 60, ring: [{ t: base, up: 1, ms: 12 }] })]);
  assert.equal(series.buckets.length, 1);
  assert.equal(series.buckets[0].avg, 12);
  assert.equal(series.buckets[0].checks, 1);
}

// 5. Verify MonitorInsights & TrendChart wiring for tooltip checks/failures and dynamic bucketSec.
{
  const insightsSrc = fs.readFileSync('frontend/src/admin/monitors/MonitorInsights.tsx', 'utf8');
  assert.match(insightsSrc, /b\.checks > 0 \? t\('failedNote', \{ n: b\.failures, total: b\.checks \}\) : undefined/);
  assert.match(insightsSrc, /recent\.bucketSec/);
  const chartSrc = fs.readFileSync('frontend/src/components/charts/TrendChart.tsx', 'utf8');
  assert.match(chartSrc, /filterNull=\{false\}/);
  assert.match(chartSrc, /noteTone/);
}

console.log('monitor-insights.test.mjs: all assertions passed');
