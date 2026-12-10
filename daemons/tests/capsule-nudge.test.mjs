// capsule-nudge.mjs: a seat that never stops working is asked, in its own context, to capsule.
// Specimen: Titus 2026-11-15 04:20-05:12Z, one continuous run of tool calls past the refresh
// threshold; every cycle's capsule request held (a tool call was always open), and Claude Code
// compacted natively at 05:12Z.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nudgeFor, ackNoticeFor, NUDGE_AFTER_MS, NUDGE_FILE, LIVE_MS, CLEAR_IN_HAND_MS, ACK_LINE, ACK_NOTICE_FILE, ACK_NOTICE_QUIET_MS } from '../capsule-nudge.mjs';
import * as core from '../auto-clear-transport.mjs';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'capsule-nudge.mjs');
const SESSION = 'sess-nudge';
const T0 = Date.parse('2026-11-15T04:20:03.896Z');

function fixture(cycle) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'capsule-nudge-'));
  const root = path.join(base, 'project');
  const runtime = path.join(root, 'vault', 'memory', 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(home, '.claude', 'ctx-refresh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'ctx-refresh', `${SESSION}.json`), JSON.stringify({ used_percentage: 86.4 }));
  const writeCycle = (c) => fs.writeFileSync(path.join(runtime, 'auto-clear-cycle.json'), JSON.stringify(c));
  if (cycle) writeCycle(cycle);
  const env = { AIGENT_ROOT: root, HOME: home, USERPROFILE: home };
  return { base, root, runtime, env, writeCycle, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}
const waiting = (over = {}) => ({
  state: 'HOLD:checkpoint-transcript-short', cycle_id: 'cyc-157', session_id: SESSION,
  entered_at: new Date(T0).toISOString(), checkpoint_wait_started_at: new Date(T0).toISOString(), ...over,
});
const payload = { session_id: SESSION, tool_name: 'Bash', cwd: os.tmpdir() };

test('a cycle waiting past the bound gets ONE nudge, recorded for the transport', () => {
  const f = fixture(waiting());
  try {
    assert.equal(nudgeFor({ payload, env: f.env, now: () => T0 + NUDGE_AFTER_MS - 1 }), null, 'not before a minute of waiting');
    const text = nudgeFor({ payload, env: f.env, now: () => T0 + 5 * 60_000 });
    assert.match(text, /A context refresh cycle is open for this session/);
    assert.match(text, /run the context-capsule skill now/);
    assert.match(text, /end your turn/);
    const marker = JSON.parse(fs.readFileSync(path.join(f.runtime, NUDGE_FILE), 'utf8'));
    assert.equal(marker.cycle_id, 'cyc-157');
    assert.equal(marker.at, new Date(T0 + 5 * 60_000).toISOString());
    assert.equal(nudgeFor({ payload, env: f.env, now: () => T0 + 6 * 60_000 }), null, 'once per cycle');
    f.writeCycle(waiting({ cycle_id: 'cyc-158' }));
    assert.ok(nudgeFor({ payload, env: f.env, now: () => T0 + 16 * 60_000 }), 'a new cycle is nudged again');
  } finally { f.done(); }
});

test('the nudge claims only an open cycle, whatever the latest reading says', () => {
  // A reading equal to the threshold opens a cycle, and a newer, lower reading can arrive while it is live.
  for (const reading of [80, 74]) {
    const f = fixture(waiting());
    try {
      fs.writeFileSync(path.join(f.env.HOME, '.claude', 'ctx-refresh', `${SESSION}.json`), JSON.stringify({ used_percentage: reading }));
      const text = nudgeFor({ payload, env: f.env, now: () => T0 + 5 * 60_000 });
      assert.match(text, /A context refresh cycle is open for this session/, String(reading));
      assert.doesNotMatch(text, /past its context refresh threshold|% of its context window/, String(reading));
    } finally { f.done(); }
  }
});

test('no nudge: another session, a cycle not waiting for a capsule, no cycle, the kill switch', () => {
  const f = fixture(waiting());
  try {
    const late = () => T0 + 10 * 60_000;
    assert.equal(nudgeFor({ payload: { ...payload, session_id: 'other' }, env: f.env, now: late }), null);
    assert.equal(nudgeFor({ payload, env: { ...f.env, AIGENT_CAPSULE_NUDGE: '0' }, now: late }), null);
    for (const state of ['idle', 'pressure', 'checkpoint-confirmed', 'clear-submitted', 'HOLD:boot-receipt-missing']) {
      f.writeCycle(waiting({ state }));
      assert.equal(nudgeFor({ payload, env: f.env, now: late }), null, state);
    }
    f.writeCycle(waiting({ cycle_id: null }));
    assert.equal(nudgeFor({ payload, env: f.env, now: late }), null);
    fs.unlinkSync(path.join(f.runtime, 'auto-clear-cycle.json'));
    assert.equal(nudgeFor({ payload, env: f.env, now: late }), null);
    assert.equal(fs.existsSync(path.join(f.runtime, NUDGE_FILE)), false, 'nothing recorded when nothing was said');
  } finally { f.done(); }
});

test('the hook process prints the PostToolUse shape, and exits 0 silently on anything else', () => {
  const f = fixture(waiting({ checkpoint_wait_started_at: new Date(Date.now() - 10 * 60_000).toISOString() }));
  try {
    const run = (input) => spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, ...f.env } });
    const shown = run(JSON.stringify(payload));
    assert.equal(shown.status, 0, shown.stderr);
    const out = JSON.parse(shown.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
    assert.match(out.hookSpecificOutput.additionalContext, /context-capsule skill/);
    for (const junk of ['', 'not json', JSON.stringify(payload)]) {
      const quiet = run(junk);
      assert.equal(quiet.status, 0);
      assert.equal(quiet.stdout, '', `nothing printed for ${JSON.stringify(junk).slice(0, 30)} (the last one: already nudged)`);
    }
  } finally { f.done(); }
});

test('the template wires the hook on every PostToolUse, within the hook budget', () => {
  const template = JSON.parse(fs.readFileSync(path.resolve(path.dirname(HOOK), '..', '.claude', 'settings.json.template'), 'utf8'));
  const entries = template.hooks.PostToolUse.filter((e) => e.matcher === '').flatMap((e) => e.hooks);
  const hook = entries.find((h) => /daemons\/capsule-nudge\.mjs/.test(h.command));
  assert.ok(hook, 'wired');
  assert.ok(hook.timeout <= 10, 'inside the 10 s hook budget');
});

// ── the transport reads the nudge as the request having reached the seat ──────────────
function transportFixture(body) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nudge-transport-'));
  let ms = Date.parse('2026-11-15T04:20:00Z');
  const clock = () => new Date(ms);
  clock.advance = (n) => { ms += n; };
  const f = { base, clock, logs: [], cycles: 0, memRoot: path.join(base, 'memory'), homeDir: path.join(base, 'home'), cwd: path.join(base, 'work') };
  const writeJson = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v)); };
  f.capsulePath = path.join(f.memRoot, 'capsules', 'current.md');
  writeJson(f.capsulePath, 'checkpoint');
  f.transcriptPath = core.transcriptPathFor({ ...f, sessionId: SESSION });
  fs.mkdirSync(path.dirname(f.transcriptPath), { recursive: true });
  fs.writeFileSync(f.transcriptPath, '0123456789');
  writeJson(path.join(f.memRoot, 'runtime', 'stop-writer', `${SESSION}.json`), { offset: 10, capsule_path: f.capsulePath });
  writeJson(path.join(f.memRoot, 'runtime', 'boot-receipt.json'), { session_id: SESSION, boot_sequence: 10, source: 'startup', observed_at: clock().toISOString() });
  f.busy = () => fs.appendFileSync(f.transcriptPath, 'x'.repeat(core.CHECKPOINT_TAIL_TOLERANCE_BYTES + 1));
  f.nudge = (cycleId) => writeJson(path.join(f.memRoot, 'runtime', NUDGE_FILE), { cycle_id: cycleId, at: clock().toISOString() });
  f.t = new core.AutoClearTransport({
    ...f, sessionId: SESSION, now: clock, fsImpl: fs, env: {}, acquireLock: false,
    readPressureFn: () => ({ pct: 90, fresh: true, state: 'ok' }),
    selectCapsuleFn: () => ({ capsule: { path: f.capsulePath }, rejected: [] }),
    idFactory: () => `cycle-${++f.cycles}`, log: (line) => f.logs.push(line),
  });
  try { body(f); } finally { fs.rmSync(base, { recursive: true, force: true }); }
}
const start = (t) => { assert.equal(t.tick().state.state, 'pressure'); assert.equal(t.tick().action, 'request-checkpoint'); };

test('a nudge for the live cycle starts the answer bound: the nudged capsule is not abandoned at 5 min', () => transportFixture((f) => {
  start(f.t);
  f.busy();
  f.t.tick();
  f.clock.advance(60_000);
  f.nudge(f.t.state.cycle_id);
  for (let i = 0; i < 9; i += 1) { f.clock.advance(60_000); f.busy(); f.t.tick(); }
  assert.equal(f.logs.some((l) => l.includes('cycle-abandoned-checkpoint-timeout')), false, '10 min in, still waiting for the capsule');
  f.clock.advance(core.CHECKPOINT_ANSWER_TIMEOUT_MS - 9 * 60_000);
  f.busy();
  assert.equal(f.t.tick().status, 'cycle-abandoned-checkpoint-timeout', 'and abandoned at the answer bound from the nudge');
}));

test('a nudge recorded for another cycle is no delivery: the #151 bound holds', () => transportFixture((f) => {
  start(f.t);
  f.busy();
  f.t.tick();
  f.nudge('some-earlier-cycle');
  f.clock.advance(core.CHECKPOINT_WAIT_TIMEOUT_MS);
  f.busy();
  assert.equal(f.t.tick().status, 'cycle-abandoned-checkpoint-timeout');
}));

// ── review of 7b3f57b ──────────────────────────────────────────────────────────────────
test('P1: a subagent tool call is never nudged, and does not spend the main loop\'s nudge', () => {
  const f = fixture(waiting());
  try {
    const late = () => T0 + 5 * 60_000;
    assert.equal(nudgeFor({ payload: { ...payload, agent_id: 'a1b2c3' }, env: f.env, now: late }), null);
    assert.equal(fs.existsSync(path.join(f.runtime, NUDGE_FILE)), false, 'no marker credited for a subagent');
    assert.ok(nudgeFor({ payload, env: f.env, now: late }), 'the main loop is still nudged');
  } finally { f.done(); }
});

test('P2: a cycle whose typed request the host recorded is in its capsule turn: no nudge', () => {
  const f = fixture(waiting({ checkpoint_request_recorded: { cycle_id: 'cyc-157', at: new Date(T0 + 5000).toISOString() } }));
  try {
    assert.equal(nudgeFor({ payload, env: f.env, now: () => T0 + 65_000 }), null);
    f.writeCycle(waiting({ checkpoint_request_recorded: { cycle_id: 'an-older-cycle', at: new Date(T0).toISOString() } }));
    assert.ok(nudgeFor({ payload, env: f.env, now: () => T0 + 65_000 }), 'another cycle\'s record is not this one\'s');
  } finally { f.done(); }
});

test('P3: a claimed cycle prints once; a cycle file nobody ticks is not nudged; the kill switch takes off/false/no', () => {
  const f = fixture(waiting());
  try {
    fs.writeFileSync(path.join(f.runtime, 'capsule-nudge.cyc-157.claim'), '');
    assert.equal(nudgeFor({ payload, env: f.env, now: () => T0 + 5 * 60_000 }), null, 'a parallel hook already claimed the cycle');
    f.writeCycle(waiting({ cycle_id: 'cyc-159' }));
    const cycleFile = path.join(f.runtime, 'auto-clear-cycle.json');
    const old = new Date(Date.now() - 3 * 3600 * 1000);
    fs.utimesSync(cycleFile, old, old);
    assert.equal(nudgeFor({ payload, env: f.env }), null, 'a 3-hour-stale cycle file: automation is not ticking');
    for (const off of ['off', 'FALSE', ' no ']) {
      f.writeCycle(waiting({ cycle_id: `cyc-off-${off.trim()}` }));
      assert.equal(nudgeFor({ payload, env: { ...f.env, AIGENT_CAPSULE_NUDGE: off }, now: () => T0 + 5 * 60_000 }), null, off);
    }
  } finally { f.done(); }
});

test('the skill the text names is the command the runner types (drift guard)', async () => {
  const { CAPSULE_SKILL } = await import('../capsule-nudge.mjs');
  const { CAPSULE_REQUEST_TEXT } = await import('../pty-runner.mjs');
  assert.equal(`/${CAPSULE_SKILL}`, CAPSULE_REQUEST_TEXT);
});

test('a delivery dated in the future is no delivery: marker and record keep the #151 bound', () => transportFixture((f) => {
  start(f.t);
  f.busy();
  f.t.tick();
  const cycleId = f.t.state.cycle_id;
  fs.writeFileSync(path.join(f.memRoot, 'runtime', NUDGE_FILE), JSON.stringify({ cycle_id: cycleId, at: new Date(f.clock().getTime() + 86400000).toISOString() }));
  f.clock.advance(core.CHECKPOINT_WAIT_TIMEOUT_MS);
  f.busy();
  assert.equal(f.t.tick().status, 'cycle-abandoned-checkpoint-timeout', 'a marker a day ahead does not hold the cycle');
}));

for (const [offsetMs, abandoned] of [[86400000, true], [0, false]]) {
  test(`N3: a host record dated ${offsetMs ? 'in the future is no delivery' : 'now is a delivery (control)'}`, () => transportFixture((f) => {
    start(f.t);
    f.busy();
    f.t.tick();
    const cycleFile = path.join(f.memRoot, 'runtime', 'auto-clear-cycle.json');
    const cycle = JSON.parse(fs.readFileSync(cycleFile, 'utf8'));
    fs.writeFileSync(cycleFile, JSON.stringify({ ...cycle, checkpoint_request_recorded: { cycle_id: cycle.cycle_id, at: new Date(f.clock().getTime() + offsetMs).toISOString() } }));
    f.clock.advance(core.CHECKPOINT_WAIT_TIMEOUT_MS);
    f.busy();
    assert.equal(f.t.tick().status === 'cycle-abandoned-checkpoint-timeout', abandoned);
  }));
}

test('N3: a missing marker is the ordinary case: nothing is logged', () => transportFixture((f) => {
  start(f.t);
  for (let i = 0; i < 3; i += 1) { f.clock.advance(60_000); f.busy(); f.t.tick(); }
  assert.equal(f.logs.some((l) => l.includes('capsule nudge marker unreadable')), false);
}));

test('N3: a claim prunes every other claim, an older build\'s .stop claim too', () => {
  const f = fixture(waiting());
  try {
    fs.writeFileSync(path.join(f.runtime, 'capsule-nudge.cyc-100.claim'), '');
    fs.writeFileSync(path.join(f.runtime, 'capsule-nudge.cyc-100.stop.claim'), '');
    fs.writeFileSync(path.join(f.runtime, 'capsule-nudge.cyc-157.stop.claim'), '');
    assert.ok(nudgeFor({ payload, env: f.env, now: () => T0 + 5 * 60_000 }));
    assert.deepEqual(fs.readdirSync(f.runtime).filter((n) => n.endsWith('.claim')), ['capsule-nudge.cyc-157.claim']);
  } finally { f.done(); }
});

test('N1: a failed marker write gives the claim back, so a later call can retry', () => {
  const f = fixture(waiting());
  try {
    const failing = { ...fs, renameSync: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } };
    assert.equal(nudgeFor({ payload, env: f.env, fsImpl: failing, now: () => T0 + 5 * 60_000 }), null);
    assert.equal(fs.existsSync(path.join(f.runtime, 'capsule-nudge.cyc-157.claim')), false, 'claim returned');
    assert.equal(fs.readdirSync(f.runtime).some((n) => n.endsWith('.tmp')), false, 'no temp left');
    assert.ok(nudgeFor({ payload, env: f.env, now: () => T0 + 5 * 60_000 }), 'the retry nudges');
  } finally { f.done(); }
});

// ── the Stop leg (Titus 2026-11-15 16:57 PT: an idle seat had no tool call to ride) ───────
const stopPayload = { session_id: SESSION, hook_event_name: 'Stop', stop_hook_active: false, cwd: os.tmpdir() };

test('Stop: a cycle in pressure is asked at once, before the PostToolUse minute', () => {
  const f = fixture(waiting({ state: 'pressure', checkpoint_wait_started_at: undefined }));
  try {
    const text = nudgeFor({ payload: stopPayload, env: f.env, now: () => T0 + 5000 });
    assert.match(text, /Before you stop: run the context-capsule skill now/);
    assert.match(text, /A context refresh cycle is open for this session/);
    assert.match(text, /put it in the capsule's waiting_on/, 'F4: an open question survives the clear');
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.runtime, NUDGE_FILE), 'utf8')).cycle_id, 'cyc-157');
    assert.equal(nudgeFor({ payload: stopPayload, env: f.env, now: () => T0 + 6000 }), null, 'once per cycle');
    for (const state of ['idle', 'checkpoint-confirmed', 'clear-submitted']) {
      f.writeCycle(waiting({ state, cycle_id: `cyc-${state}` }));
      assert.equal(nudgeFor({ payload: stopPayload, env: f.env, now: () => T0 + 5000 }), null, state);
    }
  } finally { f.done(); }
});

test('F2: a stop another hook already blocked (stop_hook_active) is still asked, once', () => {
  const f = fixture(waiting());
  try {
    const late = () => T0 + 5 * 60_000;
    const active = { ...stopPayload, stop_hook_active: true };
    assert.ok(nudgeFor({ payload: active, env: f.env, now: late }), 'a brevity gate blocked first: still asked');
    assert.equal(nudgeFor({ payload: active, env: f.env, now: late }), null, 'the claim is the loop guard');
  } finally { f.done(); }
});

test('Stop: never a subagent, or a cycle whose request was recorded', () => {
  const f = fixture(waiting());
  try {
    const late = () => T0 + 5 * 60_000;
    assert.equal(nudgeFor({ payload: { ...stopPayload, agent_id: 'a1b2c3' }, env: f.env, now: late }), null, 'subagent');
    f.writeCycle(waiting({ checkpoint_request_recorded: { cycle_id: 'cyc-157', at: new Date(T0).toISOString() } }));
    assert.equal(nudgeFor({ payload: stopPayload, env: f.env, now: late }), null, 'recorded');
    assert.equal(fs.existsSync(path.join(f.runtime, NUDGE_FILE)), false, 'nothing recorded when nothing was said');
  } finally { f.done(); }
});

test('F1: one ask per cycle across both legs, in either order', () => {
  for (const [first, second] of [[payload, stopPayload], [stopPayload, payload]]) {
    const f = fixture(waiting());
    try {
      const late = () => T0 + 5 * 60_000;
      assert.ok(nudgeFor({ payload: first, env: f.env, now: late }), first.hook_event_name ?? 'PostToolUse');
      assert.equal(nudgeFor({ payload: second, env: f.env, now: late }), null, 'the seat already asked is not asked again');
    } finally { f.done(); }
  }
});

test('F3: the marker carries the transcript end at the ask, for the runner\'s ack window', () => {
  const f = fixture(waiting());
  try {
    const transcript = path.join(f.base, 'transcript.jsonl');
    fs.writeFileSync(transcript, 'x'.repeat(1234));
    assert.ok(nudgeFor({ payload: { ...stopPayload, transcript_path: transcript }, env: f.env, now: () => T0 + 5000 }));
    const marker = JSON.parse(fs.readFileSync(path.join(f.runtime, NUDGE_FILE), 'utf8'));
    assert.equal(marker.transcript_offset, 1234);
    assert.equal(marker.session_id, SESSION);
    f.writeCycle(waiting({ cycle_id: 'cyc-160' }));
    assert.ok(nudgeFor({ payload: stopPayload, env: f.env, now: () => T0 + 5000 }), 'no transcript: still asked');
    assert.equal('transcript_offset' in JSON.parse(fs.readFileSync(path.join(f.runtime, NUDGE_FILE), 'utf8')), false,
      'and no offset, so the runner types the request as before');
  } finally { f.done(); }
});

test('the hook process prints the Stop block shape', () => {
  const f = fixture(waiting({ state: 'pressure' }));
  try {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(stopPayload), encoding: 'utf8', env: { ...process.env, ...f.env } });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(out).sort(), ['decision', 'reason']);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /context-capsule skill/);
    const again = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ ...stopPayload, stop_hook_active: true }), encoding: 'utf8', env: { ...process.env, ...f.env } });
    assert.equal(again.stdout, '', 'the continuation is not blocked again: the cycle is claimed');
  } finally { f.done(); }
});

// 2026-11-21: a stray "/" plus Enter ran the capsule verb at 57%; the seat said the line and sat there.
// 2026-11-22: a seat whose runner had turned its refresh off said the line twice and waited both times.
const ackStop = (over = {}) => ({ ...stopPayload, last_assistant_message: `Capsule written and synced.\n\n${ACK_LINE}\n`, ...over });
const touchCycle = (f, ms) => fs.utimesSync(path.join(f.runtime, 'auto-clear-cycle.json'), new Date(ms), new Date(ms));

test('the ack outside a cycle: an idle cycle gets one notice, and the line said again is not blocked again', () => {
  assert.equal(ACK_LINE, core.CAPSULE_ACK_LITERAL, 'the hook and the runner mean the same line');
  const f = fixture({ state: 'idle', cycle_id: null, session_id: SESSION });
  try {
    // Idle is no cycle, however fresh the file and whatever else it carries (a mutant that read a fresh
    // idle file as a cycle in hand stayed green: review of 816a7f25). The second shape, an idle record
    // that still names a cycle id, is the one that mutant gets wrong.
    f.writeCycle({ state: 'idle', cycle_id: null, session_id: 'fresh-idle' });
    touchCycle(f, T0);
    assert.match(ackNoticeFor({ payload: ackStop({ session_id: 'fresh-idle' }), env: f.env, now: () => T0 }), /No refresh cycle is open/);
    f.writeCycle({ state: 'idle', cycle_id: 'cyc-left-over', session_id: 'idle-with-id' });
    touchCycle(f, T0);
    assert.match(ackNoticeFor({ payload: ackStop({ session_id: 'idle-with-id' }), env: f.env, now: () => T0 }), /No refresh cycle is open/);
    f.writeCycle({ state: 'idle', cycle_id: null, session_id: SESSION });
    touchCycle(f, T0 - 3 * 60 * 60_000);   // an idle cycle file may be hours old: that is not "nobody ticks"
    const text = ackNoticeFor({ payload: ackStop(), env: f.env, now: () => T0 });
    assert.match(text, /No refresh cycle is open for this session/);
    // The hook cannot know who asked for the capsule, so the text covers both (review of 126c242b): a
    // seat the operator just put down must not be restarted by "carry on".
    assert.match(text, /Say in one line that the session was not cleared, and that the operator can type \/clear and then resume/);
    assert.match(text, /if the operator asked for this capsule, stop there and wait for them/);
    assert.match(text, /If nobody asked for it and you parked work to write it, carry on with that work/);
    assert.ok(text.indexOf('stop there') < text.indexOf('carry on'), 'the deliberate capsule comes first');
    assert.match(text, /Do not say the ready-for-clear line again/);
    const marker = JSON.parse(fs.readFileSync(path.join(f.runtime, ACK_NOTICE_FILE), 'utf8'));
    assert.deepEqual(marker, { session_id: SESSION, at: new Date(T0).toISOString(), cycle_state: 'idle' });
    assert.equal(ackNoticeFor({ payload: ackStop(), env: f.env, now: () => T0 + 30_000 }), null, 'the line said again is not held in a loop');
    assert.equal(ackNoticeFor({ payload: ackStop(), env: f.env, now: () => T0 + ACK_NOTICE_QUIET_MS - 1 }), null);
    assert.ok(ackNoticeFor({ payload: ackStop(), env: f.env, now: () => T0 + ACK_NOTICE_QUIET_MS }), 'a later capsule is told again');
    assert.ok(ackNoticeFor({ payload: ackStop({ session_id: 'after-a-clear' }), env: f.env, now: () => T0 + ACK_NOTICE_QUIET_MS + 1 }),
      'another session is its own count (and the old cycle file names the old session: no cycle of this one)');
  } finally { f.done(); }
});

test('the ack inside a cycle the runner has in hand is the runner\'s to answer: no notice', async () => {
  // While it waits for the line the runner rewrites the file each tick; once it has taken the line it
  // writes at the transition only, and its clear is bounded by the 300 s watchdog.
  for (const [state, bound] of [
    ['pressure', LIVE_MS], ['checkpoint-requested', LIVE_MS], ['HOLD:checkpoint-transcript-short', LIVE_MS],
    ['checkpoint-confirmed', CLEAR_IN_HAND_MS], ['clear-submitted', CLEAR_IN_HAND_MS],
  ]) {
    const f = fixture(waiting({ state }));
    try {
      touchCycle(f, T0 - bound);
      assert.equal(ackNoticeFor({ payload: ackStop(), env: f.env, now: () => T0 }), null, `${state}, written ${bound} ms ago`);
      assert.equal(fs.existsSync(path.join(f.runtime, ACK_NOTICE_FILE)), false, 'and nothing is recorded');
      // A second turn that ends on the line while the clear is in flight (a teammate's wake, 2026-11-19)
      // is not told to carry on: red on 126c242b for the two states that are written once.
      touchCycle(f, T0 - Math.min(bound, LIVE_MS + 30_000));
      if (bound === CLEAR_IN_HAND_MS) assert.equal(ackNoticeFor({ payload: ackStop(), env: f.env, now: () => T0 }), null, `${state}, 150 s after the runner took the line`);
      touchCycle(f, T0 - bound - 1);
      const late = ackNoticeFor({ payload: ackStop(), env: f.env, now: () => T0 });
      if (bound === LIVE_MS) {
        // A waiting state is rewritten each tick, so one that stopped means the runner is gone.
        assert.match(late, /No refresh cycle is open/, `${state}: nobody ticks it`);
      } else {
        // A taken line that has not moved is an OPEN cycle whose clear may still land (the runner holds it
        // while the operator leaves text in the prompt box, then types the clear): never "no cycle",
        // never "carry on". Red on 816a7f25.
        assert.match(late, new RegExp(`A refresh cycle is open for this session \\(state ${state}\\) and has not moved for 6 min`), state);
        assert.match(late, /no clear has landed, and one may still land/);
        assert.match(late, /Say that in one line to the operator \(they can type \/clear and then resume to finish it by hand\)/);
        assert.match(late, /Start nothing a clear would lose, and wait for the operator/);
        assert.doesNotMatch(late, /No refresh cycle is open|carry on/);
      }
      // Another session's cycle, however live, is not this session's (a mutant that dropped the session
      // check stayed green: review of 816a7f25).
      touchCycle(f, T0);
      assert.match(ackNoticeFor({ payload: ackStop({ session_id: 'another-session' }), env: f.env, now: () => T0 }), /No refresh cycle is open/, `${state} belongs to another session`);
    } finally { f.done(); }
  }
  const { DEFAULT_CLEAR_VERIFY_TTL_MS } = await import('../pty-runner.mjs');
  assert.ok(Number.isFinite(DEFAULT_CLEAR_VERIFY_TTL_MS) && CLEAR_IN_HAND_MS > DEFAULT_CLEAR_VERIFY_TTL_MS, 'longer than the runner\'s own clear watchdog');
});

test('the ack with a stalled cycle gets its notice; with no cycle file at all (no runner on this install) it stays silent', () => {
  const stale = fixture(waiting({ state: 'clear-submitted' }));
  try {
    touchCycle(stale, T0 - 100 * 60_000);   // 2026-11-22: the runner turned itself off at clear-submitted; the next capsule came 100 min later
    const text = ackNoticeFor({ payload: ackStop(), env: stale.env, now: () => T0 });
    assert.match(text, /A refresh cycle is open for this session \(state clear-submitted\) and has not moved for 100 min/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(stale.runtime, ACK_NOTICE_FILE), 'utf8')).cycle_state, 'clear-submitted');
    assert.equal(ackNoticeFor({ payload: ackStop(), env: stale.env, now: () => T0 + 60_000 }), null, 'once in the quiet time, like the other notice');
  } finally { stale.done(); }
  const odd = fixture(waiting({ state: 'HOLD:clear-ambiguous"; rm -rf' }));
  try {
    touchCycle(odd, T0 - 30 * 60_000);
    assert.match(ackNoticeFor({ payload: ackStop(), env: odd.env, now: () => T0 }), /\(state unknown\)/, 'a state that is not a plain name is not echoed');
  } finally { odd.done(); }
  const none = fixture(null);
  try {
    assert.equal(ackNoticeFor({ payload: ackStop(), env: none.env, now: () => T0 }), null, 'no runner has ever run here: a Stop block would show the operator a problem');
    assert.equal(fs.existsSync(path.join(none.runtime, ACK_NOTICE_FILE)), false, 'nothing recorded either');
  } finally { none.done(); }
});

test('no ack notice: not the last line, quoted in a sentence, another hook event, a subagent, the kill switch', () => {
  const f = fixture({ state: 'idle', cycle_id: null, session_id: SESSION });
  try {
    const at = { env: f.env, now: () => T0 };
    assert.equal(ackNoticeFor({ payload: ackStop({ last_assistant_message: `${ACK_LINE}\nOne more thing.` }), ...at }), null, 'not the last line');
    assert.equal(ackNoticeFor({ payload: ackStop({ last_assistant_message: `I will end on "${ACK_LINE}" when the sync is green.` }), ...at }), null, 'quoted');
    assert.equal(ackNoticeFor({ payload: ackStop({ last_assistant_message: undefined }), ...at }), null, 'no message in the payload');
    assert.equal(ackNoticeFor({ payload: ackStop({ hook_event_name: 'PostToolUse' }), ...at }), null);
    assert.equal(ackNoticeFor({ payload: ackStop({ agent_id: 'agent-1' }), ...at }), null);
    assert.equal(ackNoticeFor({ payload: ackStop(), env: { ...f.env, AIGENT_CAPSULE_NUDGE: 'off' }, now: () => T0 }), null);
    assert.equal(fs.existsSync(path.join(f.runtime, ACK_NOTICE_FILE)), false, 'none of these recorded anything');
    assert.ok(ackNoticeFor({ payload: ackStop({ last_assistant_message: `  ${ACK_LINE}  \r\n\r\n` }), ...at }), 'trailing space and blank lines do not hide the line');
  } finally { f.done(); }
});

test('the hook process prints the ack notice as a Stop block; the nudge and the notice never both apply', () => {
  const f = fixture({ state: 'idle', cycle_id: null, session_id: SESSION });
  try {
    const run = (p) => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(p), encoding: 'utf8', env: { ...process.env, ...f.env } });
    const out = JSON.parse(run(ackStop()).stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /No refresh cycle is open/);
    assert.equal(run(ackStop({ stop_hook_active: true })).stdout, '', 'the continuation is not blocked again');
    assert.equal(run(stopPayload).stdout, '', 'an ordinary turn end prints nothing');
  } finally { f.done(); }
  // The two questions exclude each other by construction, so the order they are asked in decides nothing
  // (review of 816a7f25: a swapped order stayed green, and the old title claimed an order). A cycle the
  // nudge speaks for is live and waiting, which is exactly when the notice is silent; a cycle the notice
  // speaks for is idle, stalled or unticked, which is exactly when the nudge is silent.
  for (const [cycle, ageMs, nudges] of [
    [waiting({ state: 'pressure' }), 0, true],
    [waiting({ state: 'checkpoint-requested' }), 0, true],
    [waiting({ state: 'pressure' }), LIVE_MS + 1, false],
    [waiting({ state: 'clear-submitted' }), CLEAR_IN_HAND_MS + 1, false],
    [{ state: 'idle', cycle_id: null, session_id: SESSION }, 0, false],
  ]) {
    const a = fixture(cycle);
    const b = fixture(cycle);
    try {
      touchCycle(a, T0 - ageMs);
      touchCycle(b, T0 - ageMs);
      const nudge = nudgeFor({ payload: ackStop(), env: a.env, now: () => T0 });
      const notice = ackNoticeFor({ payload: ackStop(), env: b.env, now: () => T0 });
      assert.equal(nudge !== null, nudges, `${cycle.state} aged ${ageMs} ms: nudge`);
      assert.equal(notice !== null, !nudges, `${cycle.state} aged ${ageMs} ms: notice`);
    } finally { a.done(); b.done(); }
  }
  const live = fixture(waiting({ state: 'pressure' }));
  try {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(ackStop()), encoding: 'utf8', env: { ...process.env, ...live.env } });
    assert.match(JSON.parse(r.stdout).reason, /context-capsule skill/, 'the process prints whichever one applies');
  } finally { live.done(); }
});

test('the template wires the hook on Stop, within the hook budget', () => {
  const template = JSON.parse(fs.readFileSync(path.resolve(path.dirname(HOOK), '..', '.claude', 'settings.json.template'), 'utf8'));
  const hook = template.hooks.Stop.flatMap((e) => e.hooks).find((h) => /daemons\/capsule-nudge\.mjs/.test(h.command));
  assert.ok(hook, 'wired');
  assert.ok(hook.timeout <= 10, 'inside the 10 s hook budget');
});

test('an unreadable marker (not just a missing one) is logged once, and the #151 bound applies', () => transportFixture((f) => {
  start(f.t);
  f.busy();
  f.t.tick();
  fs.writeFileSync(path.join(f.memRoot, 'runtime', NUDGE_FILE), '{not json');
  for (let i = 0; i < 3; i += 1) { f.clock.advance(60_000); f.busy(); f.t.tick(); }
  assert.equal(f.logs.filter((l) => l.includes('capsule nudge marker unreadable')).length, 1);
}));
