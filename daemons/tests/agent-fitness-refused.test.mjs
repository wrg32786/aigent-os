import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const extractor = fileURLToPath(new URL('../agent-fitness-extract.py', import.meta.url));
const python = ['python3', 'python'].find((bin) => spawnSync(bin, ['--version']).status === 0);

test('an Agent hook refusal takes precedence over the tool error flag', {
  skip: !python && 'Python unavailable',
}, () => {
  const script = [
    'import runpy, sys',
    'classify = runpy.run_path(sys.argv[1])["classify_outcome"]',
    'print(classify("Tool result: PreToolUse:Agent hook error", True)[0])',
    'print(classify("Tool result: hook error", True)[0])',
    'print(classify("Review quotes PreToolUse:Agent hook error", False)[0])',
  ].join('\n');
  const result = spawnSync(python, ['-I', '-B', '-c', script, extractor], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), ['refused', 'errored', 'clean']);
});

test('the report leaves refusals out of the ratio and still shows them', {
  skip: !python && 'Python unavailable',
}, () => {
  const report = fileURLToPath(new URL('../agent-fitness-report.py', import.meta.url));
  const vault = mkdtempSync(join(tmpdir(), 'agent-fitness-'));
  try {
    mkdirSync(join(vault, 'memory'));
    const row = (agent, outcome) => `| 2026-12-31 | s | t | ${agent} | m | task | 0 | 1 | ${outcome} | n |`;
    writeFileSync(join(vault, 'memory', 'AGENT_FITNESS.md'), [
      row('mixed', 'clean'), row('mixed', 'refused'), row('held', 'refused'),
    ].join('\n'));
    const result = spawnSync(python, ['-B', report, '--vault', vault], {
      encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /agent="?mixed"? total=2 clean=1 .*refused=1 .*ratio=100%/);
    assert.match(result.stdout, /agent="?held"? .*ratio=n\/a/);
    assert.match(result.stdout, /agent="?held"? last_1: r1/);
    assert.doesNotMatch(result.stdout, /all dispatches clean/);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});
