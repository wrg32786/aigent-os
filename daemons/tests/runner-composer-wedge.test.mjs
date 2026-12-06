// A seat no one types into kept a startup taint on its composer, deferred
// every capsule request, and sat behind one log line for 41 h. These cover
// the composer and logging half; the cycle timeout is separate work.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  InputOwnershipTracker, ManagedPtyRunner, REFUSAL_HEARTBEAT_MS, REFUSAL_LOG_LINES_PER_CYCLE,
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

// The cycle's log budget counts each refusal as two lines (its event and its
// log line) and each heartbeat as one; the test stubs the event out of the log.
function budgetUse(all) {
  const refusals = all.filter((line) => line.includes('AUTO-CLEAR REFUSED (')).length;
  const heartbeats = all.filter((line) => line.includes('AUTO-CLEAR STILL REFUSED')).length;
  const spent = all.filter((line) => line.includes('REFUSAL LOG BUDGET SPENT')).length;
  return { refusals, heartbeats, spent, used: 2 * refusals + heartbeats };
}
const allLines = (memRoot) => fs.readFileSync(path.join(memRoot, '.daemon-errors.log'), 'utf8')
  .split('\n').filter(Boolean);

test('a held refusal stops logging at the cycle budget, with one final line', () => withRunner(({ runner, clock }) => {
  runner._noteSubmissionRefusal(CODE);
  for (let i = 0; i < REFUSAL_LOG_LINES_PER_CYCLE + 10; i += 1) {
    clock.ms += REFUSAL_HEARTBEAT_MS;
    runner._noteSubmissionRefusal(CODE);
  }
  const use = budgetUse(allLines(runner.memRoot));
  assert.equal(use.heartbeats, REFUSAL_LOG_LINES_PER_CYCLE - 2);
  assert.equal(use.used, REFUSAL_LOG_LINES_PER_CYCLE);
  assert.equal(use.spent, 1);
}));

test('codes that alternate within one cycle share its one budget', () => withRunner(({ runner, clock }) => {
  for (const code of ['code-a', 'code-b', 'code-a']) {
    runner._noteSubmissionRefusal(code);
    for (let i = 0; i < 20; i += 1) {
      clock.ms += REFUSAL_HEARTBEAT_MS;
      runner._noteSubmissionRefusal(code);
    }
  }
  const use = budgetUse(allLines(runner.memRoot));
  assert.ok(use.used <= REFUSAL_LOG_LINES_PER_CYCLE, `used ${use.used}`);
  assert.equal(use.spent, 1);
}));

test('codes flipping on every tick for 1,000 ticks stay within the budget', () => withRunner(({ runner, clock }) => {
  for (let tick = 0; tick < 1000; tick += 1) {
    runner._noteSubmissionRefusal(tick % 2 === 0 ? 'code-a' : 'code-b');
    clock.ms += 100;
  }
  const all = allLines(runner.memRoot);
  const use = budgetUse(all);
  assert.equal(use.refusals, REFUSAL_LOG_LINES_PER_CYCLE / 2);
  assert.equal(use.used, REFUSAL_LOG_LINES_PER_CYCLE);
  assert.equal(use.spent, 1);
  assert.equal(all.length, REFUSAL_LOG_LINES_PER_CYCLE / 2 + 1);
}));

test('a new cycle gets a fresh budget', () => withRunner(({ runner, clock }) => {
  for (let tick = 0; tick < 100; tick += 1) {
    runner._noteSubmissionRefusal(tick % 2 === 0 ? 'code-a' : 'code-b');
    clock.ms += 100;
  }
  runner.lastCoreResult = { state: { cycle_id: 'cycle-34' } };
  runner._noteSubmissionRefusal('code-a');
  const last = allLines(runner.memRoot).at(-1);
  assert.match(last, /AUTO-CLEAR REFUSED \(code-a\)/);
}));

test('at 39 lines a refusal that does not fit ends the cycle: the notice stays last', () => withRunner(({ runner, clock }) => {
  runner._noteSubmissionRefusal('code-a');
  for (let i = 0; i < REFUSAL_LOG_LINES_PER_CYCLE - 3; i += 1) {
    clock.ms += REFUSAL_HEARTBEAT_MS;
    runner._noteSubmissionRefusal('code-a');
  }
  assert.equal(budgetUse(allLines(runner.memRoot)).used, REFUSAL_LOG_LINES_PER_CYCLE - 1);
  runner._noteSubmissionRefusal('code-b');
  for (let i = 0; i < 3; i += 1) {
    clock.ms += REFUSAL_HEARTBEAT_MS;
    runner._noteSubmissionRefusal('code-b');
  }
  const all = allLines(runner.memRoot);
  assert.match(all.at(-1), /REFUSAL LOG BUDGET SPENT/);
  assert.equal(budgetUse(all).spent, 1);
  assert.equal(budgetUse(all).used, REFUSAL_LOG_LINES_PER_CYCLE - 1);
}));
