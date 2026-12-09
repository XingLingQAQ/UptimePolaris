/**
 * PostgreSQL 结构检查按连接目标缓存；成功五分钟、失败三十秒。
 * Cache PostgreSQL schema checks by connection target: five minutes on success, thirty seconds on failure.
 * 不共享进行中的查询，避免跨请求依赖另一个数据库作用域的连接。
 * Do not share in-flight queries across requests with separate database connection scopes.
 */

import type { Env } from '../../types';
import { probeSchema, schemaBehindMessage } from './migrate';
import { databaseType } from './setup-control';

/** How long a passing probe is trusted, in milliseconds. / 成功探测结果的可信时长（毫秒）。 */
const OK_TTL_MS = 5 * 60_000;

/** 失败结果缓存三十秒，缓存有效期内不会重新探测。 / Cache failed results for thirty seconds without probing again during that interval. */
const FAIL_TTL_MS = 30_000;

interface ProbeEntry {
  at: number;
  result: SchemaCheck;
}

/** 当前 isolate 内按目标和 TTL 复用结果。 / Reuse results by target and TTL within the current isolate. */
let cache: (ProbeEntry & { target: string }) | null = null;

/** Test hook: drop the cache so a suite can assert a state it just changed. / 测试钩子：清除缓存，使测试可断言刚改变的状态。 */
export function resetSchemaGuardCache(): void {
  cache = null;
}

export type SchemaCheck =
  | { ok: true }
  | { ok: false; error: 'schema_behind'; missing: string[]; message: string }
  | { ok: false; error: 'database_unavailable'; message: string };

/** D1 直接通过；PostgreSQL 返回结构状态或查询失败信息。 / Pass D1 through; return PostgreSQL schema status or a probe failure. */
export async function ensureSchemaReady(env: Env): Promise<SchemaCheck> {
  if (databaseType(env) !== 'postgres') return { ok: true };

  const now = Date.now();
  const target = env.DATABASE_URL ?? '';
  if (cache && cache.target === target && now - cache.at < (cache.result.ok ? OK_TTL_MS : FAIL_TTL_MS)) return cache.result;

  let result: SchemaCheck;
  try {
    const probe = await probeSchema(env);
    result = probe.ok ? { ok: true } : {
      ok: false, error: 'schema_behind', missing: probe.missing, message: schemaBehindMessage(probe.missing),
    };
  } catch {
    console.error(JSON.stringify({ event: 'schema_probe_failed' }));
    result = {
      ok: false,
      error: 'database_unavailable',
      message:
        'Could not verify the Postgres schema: the probe query failed. ' +
        'Check DATABASE_URL and that the database is reachable.',
    };
  }

  cache = { at: now, target, result };
  return result;
}
