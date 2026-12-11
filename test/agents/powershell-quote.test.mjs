import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

test('PowerShell parses smart quotes as part of the token, not commands', { skip: process.platform !== 'win32' }, async () => {
  const result = await build({ entryPoints: ['shared/agent-install.ts'], bundle: true, write: false, format: 'esm' });
  const { powershellQuote } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
  for (const quote of ["'", '\u2018', '\u2019', '\u201a', '\u201b']) {
    const token = `prefix${quote};Write-Output injected;#`;
    const command = Buffer.from('Write-Output ' + powershellQuote(token)).toString('base64');
    const script = `$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${command}'))
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
if ($errors.Count -ne 0 -or $ast.EndBlock.Statements.Count -ne 1) { exit 1 }
$elements = $ast.EndBlock.Statements[0].PipelineElements[0].CommandElements
if ($elements.Count -ne 2) { exit 2 }
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($elements[1].Value))`;
    const parsed = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    assert.equal(parsed.status, 0, parsed.stderr);
    assert.equal(Buffer.from(parsed.stdout.trim(), 'base64').toString('utf8'), token);
  }
});
