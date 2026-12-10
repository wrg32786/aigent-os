// harness-docs-current.test.mjs -- docs and skills describe the harness as it runs now:
// no live use of the retired /open and /close verbs, no claim that live telemetry is
// unused, the model-tier and live-path guards described only as what they check, and the
// active-state updater credited to what runs it.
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
  assert.match(doc, /`enforce` mode and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` do not work together/);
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
    /the actual agent and the actual model requested/,
  ];
  for (const rel of ['docs/model-routing-enforcement.md', 'README.md', 'CHANGELOG.md', 'daemons/model-tier-guard.mjs']) {
    for (const claim of claims) assert.doesNotMatch(read(rel), claim, `${rel} still claims ${claim}`);
  }
});

test('the live-path guard is described only as what it checks', () => {
  assert.match(read('daemons/live-path-guard.mjs'), /shortcut: reads literal targets of git worktree remove, rm -r and Remove-Item -Recurse only/);
  assert.match(read('CHANGELOG.md'), /It does not see `mv`, `robocopy`, `rm` with a glob/);
  assert.match(read('docs/advanced-setup.md'), /`daemons\/live-path-guard\.mjs` \| PreToolUse \(Bash, PowerShell\) \| Refuses `git worktree remove`, `rm -r` or `Remove-Item -Recurse` of a literal folder/);
  for (const rel of ['README.md', 'CHANGELOG.md', 'docs/advanced-setup.md', 'daemons/live-path-guard.mjs']) {
    for (const claim of [/(every|any) (recursive )?removal/i, /cannot (delete|remove) a (live|folder)/i]) {
      assert.doesNotMatch(read(rel), claim, `${rel} still claims ${claim}`);
    }
  }
});

test('the active-state updater is not credited to /resume or /context-capsule', () => {
  assert.doesNotMatch(read('skills/status/SKILL.md'), /`\/resume` and `\/context-capsule`: compute state/);
  assert.doesNotMatch(read('daemons/consciousness-boot.sh'), /Called by \/(resume|open)/);
});

test('the hooks and skills that name a lifecycle verb say the current one', () => {
  const endCheck = read('hooks/session-end-check.sh');
  assert.match(endCheck, /run \/context-capsule to save the session state/);
  assert.doesNotMatch(endCheck, /\/close/);
  const reinject = read('daemons/sessionstart-reinject.mjs');
  assert.match(reinject, /run \/resume for full orientation/);
  assert.match(reinject, /No valid active capsule\. Run \/resume to orient\./);
  assert.doesNotMatch(reinject, /\/open\b/);
  const resume = read('daemons/resume-verb.mjs');
  assert.match(resume, /This is the full orientation; there is no separate orientation verb\./);
  assert.doesNotMatch(resume, /what \/open would do/);
  const status = read('skills/status/SKILL.md');
  assert.match(status, /The retired `\/open` and `\/close` skills ran the updater; `\/resume` and `\/context-capsule` do not, so `\/status` runs it/);
  // Only the one required sentence may name a current verb with the updater. It is cut out of its line
  // first, so anything else on that line, or on any other, that names a verb with the updater is a credit.
  const required = 'The retired `/open` and `/close` skills ran the updater; `/resume` and `/context-capsule` do not, so `/status` runs it';
  const credits = status.split('\n').map((line) => line.split(required).join(''))
    .filter((line) => /\/(resume|context-capsule)\b/.test(line)
      && /updater|update-active-state|compute state|refresh(es)? (the )?state/i.test(line));
  assert.deepEqual(credits, [], 'a line credits a current verb with the updater');
});
