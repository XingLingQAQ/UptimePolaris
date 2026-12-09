import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const entries = process.argv.slice(2);
if (!entries.length) entries.push(
  'test/agents/agent-direct-monitor-probes.test.mjs',
  'test/agents/agent-direct-latency.test.mjs',
  'test/monitors/domain-options.test.mjs',
  'test/monitors/addon-failures.test.mjs',
  'test/monitors/monitor-types.test.mjs',
  'test/monitors/http-chain.test.ts',
  'test/monitors/middleware.test.ts',
  'test/monitors/middleware-worker.test.mjs',
  'test/monitors/monitor-check.test.mjs',
  'test/notifications/channel-atomicity.test.mjs',
  'test/notifications/notify-scope.test.mjs',
  'test/subscriptions/descriptor.test.ts',
  'test/subscriptions/worker.test.ts',
  'test/queue/runtime.test.ts',
);
const directory = mkdtempSync(join(import.meta.dirname, '.worker-shared-fixes-'));
try {
  for (const [index, entry] of entries.entries()) {
    let file = entry;
    if (entry.endsWith('.ts')) {
      file = join(directory, index + '.mjs');
      await build({ entryPoints: [entry], outfile: file, bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [{
        name: 'worker-modules',
        setup(builder) {
          builder.onResolve({ filter: /^cloudflare:/ }, args => ({ path: args.path, namespace: 'worker-stub' }));
          builder.onLoad({ filter: /.*/, namespace: 'worker-stub' }, args => ({ contents: args.path === 'cloudflare:workers'
            ? 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }'
            : 'export function connect(){throw new Error("unexpected socket")}' }));
        },
      }] });
    }
    console.log('\nRUN ' + entry);
    execFileSync(process.execPath, [file], { stdio: 'inherit', windowsHide: true });
  }
} finally { rmSync(directory, { recursive: true, force: true }); }
