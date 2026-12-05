// A seat no one types into kept a startup taint on its composer, deferred
// every capsule request, and sat behind one log line for 41 h. These cover
// the composer and logging half; the cycle timeout is separate work.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  InputOwnershipTracker, ManagedPtyRunner, REFUSAL_HEARTBEAT_MS, REFUSAL_HEARTBEAT_MAX_LINES,
} from '../pty-runner.mjs';

const ESC = String.fromCharCode(27);

test('the kitty keyboard flags reply never taints the composer', () => {
  const input = new InputOwnershipTracker();
  // Claude Code's startup query pair, answered in one read: CSI ? u, then DA1.
  input.observe(`${ESC}[?0u${ESC}[?61;4;6;7;14;21;22;23;24;28;32;42;52c`);
  assert.equal(input.snapshot().knownEmpty, true);
  assert.equal(input.snapshot().unknown, false);
  input.observe(`${ESC}[?1u`);
  assert.equal(input.snapshot().unknown, false, 'any flags value');
  input.observe(`${ESC}[A`);
  assert.equal(input.snapshot().unknown, true, 'a real key (arrow up) still taints');
});

test('the same bytes typed across reads (Escape, a pause, then [?1u) still taint', () => {
  const input = new InputOwnershipTracker();
  input.observe(ESC);
  input.observe('[?1u');
  assert.equal(input.snapshot().unknown, true);
  assert.equal(input.snapshot().knownEmpty, false);
});

test('a landed runner submission clears an old taint but never fresh operator input', () => {
  const input = new InputOwnershipTracker();
  input.observe(`${ESC}[A`);
  assert.equal(input.snapshot().unknown, true);
  assert.equal(input.runnerSubmissionLanded(input.receivedUnits), true);
  assert.equal(input.snapshot().knownEmpty, true);
  assert.equal(input.snapshot().unknown, false);
  const units = input.receivedUnits;
  input.observe('draft');
  assert.equal(input.runnerSubmissionLanded(units), false);
  assert.equal(input.snapshot().knownEmpty, false);
});

function withRunner(body) {
  const memRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'refusal-heartbeat-'));
  try {
    const clock = { ms: Date.parse('2026-12-04T00:14:57Z') };
    const runner = Object.create(ManagedPtyRunner.prototype);
    Object.assign(runner, {
      memRoot,
      now: () => new Date(clock.ms),
      _lastRefusalPrinted: null,
      lastCoreResult: { state: { cycle_id: 'cycle-33' } },
      _postAck: () => false,
      _event: () => {},
    });
    const lines = () => fs.readFileSync(path.join(memRoot, '.daemon-errors.log'), 'utf8')
      .split('\n').filter((line) => line.includes('REFUSED'));
    body({ runner, clock, lines });
  } finally {
    fs.rmSync(memRoot, { recursive: true, force: true });
  }
}

const CODE = 'runner-capsule-request-composer-busy';

test('a refusal that holds logs once, then once per heartbeat interval', () => withRunner(({ runner, clock, lines }) => {
  for (let i = 0; i < 5; i += 1) {
    runner._noteSubmissionRefusal(CODE);
    clock.ms += 1_000;
  }
  assert.equal(lines().length, 1);
  clock.ms += REFUSAL_HEARTBEAT_MS;
  runner._noteSubmissionRefusal(CODE);
  assert.equal(lines().length, 2);
  assert.match(lines()[1], /AUTO-CLEAR STILL REFUSED \(runner-capsule-request-composer-busy\) for 10 min, 6 ticks, cycle=cycle-33; retrying each tick"$/);
  runner._noteSubmissionRefusal(CODE);
  assert.equal(lines().length, 2, 'not again until the next interval');
}));

test('a new cycle starts the refusal age and count over and prints again', () => withRunner(({ runner, clock, lines }) => {
  runner._noteSubmissionRefusal(CODE);
  clock.ms += 3 * REFUSAL_HEARTBEAT_MS;
  runner.lastCoreResult = { state: { cycle_id: 'cycle-34' } };
  runner._noteSubmissionRefusal(CODE);
  assert.equal(lines().length, 2);
  assert.match(lines()[1], /^.*AUTO-CLEAR REFUSED \(runner-capsule-request-composer-busy\)/);
  clock.ms += REFUSAL_HEARTBEAT_MS;
  runner._noteSubmissionRefusal(CODE);
  assert.match(lines()[2], /for 10 min, 2 ticks, cycle=cycle-34;/);
}));

test('heartbeats stop at the per-cycle cap, and the last one says so', () => withRunner(({ runner, clock, lines }) => {
  runner._noteSubmissionRefusal(CODE);
  for (let i = 0; i < REFUSAL_HEARTBEAT_MAX_LINES + 5; i += 1) {
    clock.ms += REFUSAL_HEARTBEAT_MS;
    runner._noteSubmissionRefusal(CODE);
  }
  const all = lines();
  assert.equal(all.length, 1 + REFUSAL_HEARTBEAT_MAX_LINES);
  assert.match(all[all.length - 1], /; last heartbeat for this cycle"$/);
}));

test('codes that alternate within one cycle share its heartbeat budget', () => withRunner(({ runner, clock, lines }) => {
  for (const code of ['code-a', 'code-b', 'code-a']) {
    runner._noteSubmissionRefusal(code);
    for (let i = 0; i < 20; i += 1) {
      clock.ms += REFUSAL_HEARTBEAT_MS;
      runner._noteSubmissionRefusal(code);
    }
  }
  const heartbeats = lines().filter((line) => line.includes('STILL REFUSED'));
  assert.equal(heartbeats.length, REFUSAL_HEARTBEAT_MAX_LINES);
  assert.equal(heartbeats.filter((line) => line.includes('last heartbeat for this cycle')).length, 1);
  assert.equal(lines().filter((line) => line.includes('AUTO-CLEAR REFUSED')).length, 3, 'each code change prints once');
}));
