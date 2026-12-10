// harness-docs-current.test.mjs -- docs and skills describe the harness as it runs now:
// no live use of the retired /open and /close verbs, no claim that live telemetry is
// unused, the model-tier guard described only as what it checks, and the active-state
// updater credited to what runs it.
// Run: node --test daemons/tests/harness-docs-current.test.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8');
const tracked = () => execFileSync('git', ['-C', REPO, 'ls-files', '-z'], { encoding: 'utf8' })
  .split('\0').filter((rel) => rel && existsSync(path.join(REPO, rel)));

test('skills and docs use /open and /close only as retired verbs', () => {
  const verb = /(^|[^A-Za-z0-9_./-])\/(open|close)\b/;
  const history = /retired|deprecated|absorb|prior generation/i;
  const live = [];
  for (const rel of tracked()) {
    if (!/^(skills|docs)\//.test(rel) || /^skills\/(open|close)\//.test(rel)) continue;
    read(rel).split('\n').forEach((line, index) => {
      if (verb.test(line) && !history.test(line)) live.push(`${rel}:${index + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(live, [], 'lines that teach a retired verb as live');
});

test('docs do not call the status-line telemetry unused', () => {
  assert.doesNotMatch(read('docs/two-verb-lifecycle.md'), /nothing in the box currently reads|unread by anything/);
});

test('the model-routing doc names the environment overrides the guard cannot see', () => {
  const doc = read('docs/model-routing-enforcement.md');
  assert.match(doc, /CLAUDE_CODE_SUBAGENT_MODEL\b/);
  assert.match(doc, /CLAUDE_CODE_SUBAGENT_MODEL_FORCE/);
  assert.match(doc, /nested, managed or CLI/);
});

test('the model-tier guard is described only as what it checks', () => {
  const claims = [
    /checks every `Agent`-tool dispatch/,
    /checks every dispatch/,
    /every named agent's `Agent`-tool dispatch/,
    /the one way left to run a named agent on the wrong tier/,
    /cannot dispatch a named aigent-OS agent on the wrong tier/,
    /silent, in both modes/,
    /ACTUAL agent being invoked/,
  ];
  for (const rel of ['docs/model-routing-enforcement.md', 'README.md', 'CHANGELOG.md', 'daemons/model-tier-guard.mjs']) {
    for (const claim of claims) assert.doesNotMatch(read(rel), claim, `${rel} still claims ${claim}`);
  }
});

test('the active-state updater is not credited to /resume or /context-capsule', () => {
  assert.doesNotMatch(read('skills/status/SKILL.md'), /`\/resume` and `\/context-capsule`: compute state/);
  assert.doesNotMatch(read('daemons/consciousness-boot.sh'), /Called by \/(resume|open)/);
});
