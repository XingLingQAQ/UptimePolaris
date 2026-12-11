import { isProbeMonitorType } from '../../../../shared/backend-capabilities';
import type { OverviewMonitor } from './types';

/** Fleet readings derived from `/api/overview` and `/api/events`; no second endpoint. / 从 `/api/overview` 和 `/api/events` 推导的全局读数；不另设端点。 */

/** Types whose `ms` / `avg` is a latency. Agent rows carry CPU percent there. / `ms` / `avg` 表示延迟的监控类型；Agent 行中的该值是 CPU 百分比。 */
function measuresLatency(monitor: OverviewMonitor): boolean {
  return isProbeMonitorType(monitor.type);
}

export interface LatencyBucket {
  /** Epoch seconds, start of the bucket. / 数据桶开始时间的 Unix 秒数。 */
  t: number;
  /** Mean latency of the successful checks in the bucket, or null when there were none. / 桶内成功检查的平均延迟；没有成功检查时为 null。 */
  avg: number | null;
  checks: number;
  failures: number;
}

export interface RecentLatencySeries {
  /** Effective bucket width in seconds. / 实际生效的桶宽（秒）。 */
  bucketSec: number;
  buckets: LatencyBucket[];
}

/**
 * Fleet latency folded onto a uniform time grid over the shared retention start.
 *
 * Slow-interval monitors carry much older rings than fast-interval ones; without
 * aligning to the latest ring start and filling empty buckets with null, the left
 * side of the chart shows only sparse slow-monitor points connected as a misleading
 * flat line. Failed checks count as failure bands rather than zero; paused monitors
 * are excluded.
 * 统一对齐各参与监控的共同留存起点并生成等距时间网格，避免低频监控单独拉长左侧产生假平线；
 * 失败检查计入失败带而不是零；暂停监控不参与。
 */
export function recentLatency(monitors: OverviewMonitor[], bucketSec = 60): RecentLatencySeries {
  const baseStep = Math.max(1, Math.floor(bucketSec));
  const participants: Array<{ beats: NonNullable<OverviewMonitor['ring']>; minT: number; maxT: number; intervalSec: number }> = [];

  for (const monitor of monitors) {
    if (!monitor.active || !measuresLatency(monitor)) continue;
    const ring = monitor.ring ?? [];
    let minT = Number.POSITIVE_INFINITY;
    let maxT = Number.NEGATIVE_INFINITY;
    for (const beat of ring) {
      if (!Number.isFinite(beat.t)) continue;
      if (beat.t < minT) minT = beat.t;
      if (beat.t > maxT) maxT = beat.t;
    }
    if (!Number.isFinite(minT) || !Number.isFinite(maxT)) continue;
    const intervalSec =
      typeof monitor.interval_sec === 'number' && Number.isFinite(monitor.interval_sec) && monitor.interval_sec > 0
        ? Math.floor(monitor.interval_sec)
        : baseStep;
    participants.push({ beats: ring, minT, maxT, intervalSec });
  }

  if (participants.length === 0) {
    return { bucketSec: baseStep, buckets: [] };
  }

  const start = participants.reduce((acc, item) => Math.max(acc, item.minT), Number.NEGATIVE_INFINITY);
  const end = participants.reduce((acc, item) => Math.max(acc, item.maxT), Number.NEGATIVE_INFINITY);
  const minInterval = participants.reduce((acc, item) => Math.min(acc, item.intervalSec), Number.POSITIVE_INFINITY);
  const step = Math.max(baseStep, minInterval);

  const buckets = new Map<number, { sum: number; ok: number; checks: number; failures: number }>();
  for (const participant of participants) {
    for (const beat of participant.beats) {
      if (!Number.isFinite(beat.t) || beat.t < start || beat.t > end) continue;
      const key = Math.floor(beat.t / step) * step;
      const bucket = buckets.get(key) ?? { sum: 0, ok: 0, checks: 0, failures: 0 };
      bucket.checks += 1;
      if (beat.up === 0) bucket.failures += 1;
      const ms = (beat as { ms?: number | null }).ms;
      if (beat.up !== 0 && typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
        bucket.sum += ms;
        bucket.ok += 1;
      }
      buckets.set(key, bucket);
    }
  }

  const firstKey = Math.floor(start / step) * step;
  const lastKey = Math.floor(end / step) * step;
  const out: LatencyBucket[] = [];
  for (let t = firstKey; t <= lastKey; t += step) {
    const b = buckets.get(t);
    if (b) {
      out.push({ t, avg: b.ok ? b.sum / b.ok : null, checks: b.checks, failures: b.failures });
    } else {
      out.push({ t, avg: null, checks: 0, failures: 0 });
    }
  }
  return { bucketSec: step, buckets: out };
}

export interface FleetDay {
  /** Epoch seconds at 00:00 UTC. / UTC 零点的 Unix 秒数。 */
  t: number;
  /** YYYY-MM-DD. */
  d: string;
  /** Up-or-warn share of the day's checks, 0-100; null for a day with no checks. / 当日检查中正常或警告所占比例，范围 0–100；当天无检查时为 null。 */
  availability: number | null;
  /** Check-weighted mean latency of http/tcp monitors, or null. / 按检查次数加权的 HTTP/TCP 平均延迟，或 null。 */
  latency: number | null;
  checks: number;
}

/**
 * 90-day rollups weighted by check count, not averaged per monitor: a
 * minute-checked monitor ran 1440 checks, an hourly one 24, and a plain mean
 * would let the hourly one move the fleet as much.
 * 按检查次数加权；直接平均会让每小时检查的监控权重过大。
 */
export function fleetDays(monitors: OverviewMonitor[]): FleetDay[] {
  const days = new Map<string, { t: number; good: number; latSum: number; latChecks: number }>();
  for (const monitor of monitors) {
    if (!monitor.active) continue;
    for (const day of monitor.days ?? []) {
      if (!day.t) continue;
      const row = days.get(day.d) ?? { t: 0, good: 0, latSum: 0, latChecks: 0 };
      row.t += day.t;
      row.good += day.u + day.w;
      if (measuresLatency(monitor) && day.avg !== null && Number.isFinite(day.avg)) {
        row.latSum += day.avg * day.t;
        row.latChecks += day.t;
      }
      days.set(day.d, row);
    }
  }
  return [...days.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([d, row]) => ({
      d,
      t: Date.parse(`${d}T00:00:00Z`) / 1000,
      availability: row.t ? Math.min(100, (row.good / row.t) * 100) : null,
      latency: row.latChecks ? row.latSum / row.latChecks : null,
      checks: row.t,
    }))
    .filter((day) => Number.isFinite(day.t));
}

export interface SeriesStats {
  avg: number | null;
  p95: number | null;
  max: number | null;
  min: number | null;
}

/** 忽略缺失值并计算均值、极值和最近秩 P95。 / Ignore missing values and calculate the mean, extrema, and nearest-rank P95. */
export function seriesStats(values: Array<number | null>): SeriesStats {
  const finite = values.filter((v): v is number => v !== null && Number.isFinite(v)).sort((a, b) => a - b);
  if (finite.length === 0) return { avg: null, p95: null, max: null, min: null };
  const avg = finite.reduce((sum, v) => sum + v, 0) / finite.length;
  const p95 = finite[Math.min(finite.length - 1, Math.ceil(finite.length * 0.95) - 1)];
  return { avg, p95, max: finite[finite.length - 1], min: finite[0] };
}

/** Mean of the latest successful readings across active http/tcp monitors. / 活跃 HTTP/TCP 监控项最近一次成功读数的平均值。 */
export function currentLatency(monitors: OverviewMonitor[]): number | null {
  const readings = monitors
    .filter((m) => m.active && measuresLatency(m) && m.st !== null && m.st !== 0 && m.checked_at > 0 && m.v > 0)
    .map((m) => m.v);
  if (readings.length === 0) return null;
  return readings.reduce((sum, v) => sum + v, 0) / readings.length;
}

/** Mean availability across active monitors that have a rollup. / 有汇总数据的活跃监控项的平均可用率。 */
export function meanUptime(monitors: OverviewMonitor[]): number | null {
  const values = monitors.filter((m) => m.active && m.has_history).map((m) => m.uptime);
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** A monitor's own latency over its ring, oldest first; failed checks are gaps. / 单个监控项状态环中的延迟，按时间从旧到新；失败检查显示为缺口。 */
export function ringLatency(monitor: OverviewMonitor): Array<number | null> {
  if (!measuresLatency(monitor)) return [];
  return (monitor.ring ?? []).map((beat) => {
    const ms = (beat as { ms?: number | null }).ms;
    return beat.up !== 0 && typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
  });
}

export interface ExpiryItem {
  monitor: OverviewMonitor;
  kind: 'ssl' | 'domain';
  days: number | null;
  /** The add-on's own verdict: 1 fine, 2 inside the warning window or unknown, 0 failed. / 附加项自身结果：1 正常、2 处于警告窗口或未知、0 失败。 */
  st: 0 | 1 | 2;
  checkedAt: number;
}

/** Certificate and domain lifetimes, soonest first; only existing readings. / 证书和域名剩余时间，最早在前；只列已有读数。 */
export function expiries(monitors: OverviewMonitor[]): ExpiryItem[] {
  const out: ExpiryItem[] = [];
  for (const monitor of monitors) {
    if (!monitor.active) continue;
    if (monitor.check_ssl === 1 && monitor.ssl && monitor.ssl.ts > 0) {
      out.push({ monitor, kind: 'ssl', days: monitor.ssl.days, st: monitor.ssl.st, checkedAt: monitor.ssl.ts });
    }
    if (monitor.check_domain === 1 && monitor.domain && monitor.domain.ts > 0) {
      out.push({ monitor, kind: 'domain', days: monitor.domain.days, st: monitor.domain.st, checkedAt: monitor.domain.ts });
    }
  }
  return out.sort((a, b) => (a.days ?? Number.POSITIVE_INFINITY) - (b.days ?? Number.POSITIVE_INFINITY));
}
