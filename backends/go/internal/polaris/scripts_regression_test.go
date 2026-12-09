package polaris

import (
	"os/exec"
	"path/filepath"
	"testing"
)

func TestLocalWranglerConfigurationAndUserSQLCleanup(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is required for script regression tests")
	}
	root, err := filepath.Abs("../../../..")
	if err != nil {
		t.Fatal(err)
	}
	script := `
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { localDevConfig, persistOption, wrangler } from './scripts/wrangler-cli.mjs';
const directory = process.argv[1];
const generated = [];
const prepare = args => {
  const config = localDevConfig(args);
  if (config) generated.push(config.directory);
  return config;
};
try {
  const original = wrangler(['dev'])[1];
  const injected = prepare(['dev']);
  assert.ok(injected);
  const config = JSON.parse(readFileSync(injected.target, 'utf8'));
  assert.equal(config.main, resolve('backends/worker/src/index.ts'));
  assert.equal(config.assets.directory, resolve('public'));
  assert.equal(config.d1_databases[0].migrations_dir, resolve('database/schema/d1'));
  assert.ok(config.kv_namespaces.some(item => item.binding === 'CONFIG'));
  const relocated = wrangler(['dev', '--config', injected.target], { sourceConfig: injected.source })[1];
  assert.equal(persistOption(relocated).value, persistOption(original).value);
  const envFiles = args => args.flatMap((arg, index) => arg === '--env-file' ? [args[index + 1]] : []);
  assert.deepEqual(envFiles(relocated), envFiles(original));

  const sourceDir = join(directory, 'custom');
  mkdirSync(sourceDir);
  const source = join(sourceDir, 'wrangler.toml');
  const text = [
    'name = "fixture"', 'main = "src/index.ts"',
    '[assets]', 'directory = "./assets"',
    '[[d1_databases]]', 'binding = "DB"', 'database_name = "fixture"', 'database_id = "fixture"', 'migrations_dir = "./migrations"',
    '[env.preview]', 'main = "src/preview.ts"',
    '[[env.preview.kv_namespaces]]', 'id = "existing"', 'binding = "OTHER"',
  ].join('\n');
  writeFileSync(source, text);
  writeFileSync(join(sourceDir, '.dev.vars'), 'FIXTURE=base');
  writeFileSync(join(sourceDir, '.dev.vars.preview'), 'FIXTURE=preview');
  for (const flags of [['-c', source], ['--config=' + source], ['-c' + source], ['-c=' + source]]) {
    const custom = prepare(['dev', ...flags, '-e', 'preview']);
    const raw = JSON.parse(readFileSync(custom.target, 'utf8'));
    assert.equal(raw.main, join(sourceDir, 'src/index.ts'));
    assert.equal(raw.env.preview.main, join(sourceDir, 'src/preview.ts'));
    assert.equal(raw.assets.directory, join(sourceDir, 'assets'));
    assert.equal(raw.env.preview.kv_namespaces.length, 2);
    const dev = wrangler(['dev', '--config', custom.target, '-e', 'preview'], { sourceConfig: source })[1];
    const seed = wrangler(['d1', 'execute', 'DB', '--local', ...flags, '-e', 'preview'])[1];
    assert.equal(persistOption(dev).value, persistOption(seed).value);
    assert.equal(persistOption(dev).value, join(sourceDir, '.wrangler/state'));
    assert.deepEqual(envFiles(dev), [join(sourceDir, '.dev.vars.preview')]);
    const explicit = wrangler(['dev', '--config', custom.target, '--persist-to=chosen', '--env-file=chosen.env'], { sourceConfig: source })[1];
    assert.equal(persistOption(explicit).value, 'chosen');
    assert.ok(explicit.includes('--env-file=chosen.env'));
    assert.equal(envFiles(explicit).length, 0);
  }
  assert.equal(readFileSync(source, 'utf8'), text);
  writeFileSync(source, text + '\n[[kv_namespaces]]\nid = "configured"\nbinding = "CONFIG"\n');
  assert.equal(prepare(['dev', '-c', source]), null);

  const userScript = readFileSync('scripts/db/create-user.mjs', 'utf8');
  const start = userScript.indexOf('function run(sql)');
  const runSource = userScript.slice(start, userScript.indexOf('\n/**', start));
  for (const failure of ['none', 'write', 'execute', 'execute-and-cleanup', 'cleanup']) {
    let temporary;
    const originalError = new Error('original failure');
    const cleanupError = new Error('cleanup failure');
    const logs = [];
    const scope = {
      mkdtempSync: () => temporary = mkdtempSync(join(directory, 'user-')),
      tmpdir: () => directory, join,
      writeFileSync: (...args) => { if (failure === 'write') throw originalError; writeFileSync(...args); },
      execFileSync: () => { if (failure.startsWith('execute')) throw originalError; },
      wrangler: args => ['node', args], target: '--local',
      rmSync: (...args) => { if (failure.includes('cleanup')) throw cleanupError; rmSync(...args); },
      console: { error: (...args) => logs.push(args) },
    };
    const run = runInNewContext(runSource + '\nrun', scope);
    try {
      if (failure === 'none') run('SELECT 1;');
      else assert.throws(() => run('SELECT 1;'), error => error === (failure === 'cleanup' ? cleanupError : originalError));
      if (!failure.includes('cleanup')) assert.equal(existsSync(temporary), false);
      if (failure === 'execute-and-cleanup') assert.equal(logs.length, 1);
    } finally {
      if (temporary) rmSync(temporary, { recursive: true, force: true });
    }
  }
} finally {
  for (const directory of generated) rmSync(directory, { recursive: true, force: true });
}
`
	cmd := exec.Command(node, "--input-type=module", "-e", script, t.TempDir())
	cmd.Dir = root
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("script regressions: %v\n%s", err, output)
	}
}
