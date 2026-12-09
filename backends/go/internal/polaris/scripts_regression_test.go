package polaris

import (
	"os/exec"
	"path/filepath"
	"testing"
)

func TestUserSQLCleanup(t *testing.T) {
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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
const directory = process.argv[1];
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
`
	cmd := exec.Command(node, "--input-type=module", "-e", script, t.TempDir())
	cmd.Dir = root
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("script regressions: %v\n%s", err, output)
	}
}
