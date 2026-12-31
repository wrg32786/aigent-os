// Mutation proofs for pass admission, time-zone consistency, and local alerts.
// All generated runners and ledgers stay inside operating system temp fixtures.

import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { formatNightlyBootAlerts, nightlyAlertPath } from '../nightly-alerts.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DAEMONS = path.resolve(TEST_DIR, '..');
const PASS_CLI = path.join(DAEMONS, 'nightly-pass.mjs');
const FRESHNESS_CLI = path.join(DAEMONS, 'nightly-freshness.mjs');
const ALERT_MODULE = path.join(DAEMONS, 'nightly-alerts.mjs');

const PASS_DATE = '2026-03-10';
const BOUNDARY_NOW = '2026-03-11T06:30:00.000Z';
const TIME_ZONE = 'America/Los_Angeles';
const CUTOFF_HOUR = '4';
const tempRoots = [];

function write(root, relative, content) {
  const file = path.join(root, ...relative.split('/'));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
  return file;
}

function fixture(label, { canonicalInputs = true } = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'aigent-alert-proof-'));
  const root = path.join(base, label);
  mkdirSync(path.join(root, 'vault', 'memory', 'runtime'), { recursive: true });
  if (canonicalInputs) seedCanonicalInputs(root);
  tempRoots.push(base);
  return { base, root };
}

function seedCanonicalInputs(root) {
  write(root, 'vault/memory/runtime/NIGHTLY_CAPTURE_CANDIDATES.jsonl', '');
  write(root, 'vault/memory/MEMORY_CANDIDATES.md', '| Candidate | Status |\n|---|---|\n');
  write(root, 'vault/memory/runtime/LESSONS.jsonl', '');
  write(root, 'vault/memory/runtime/BELIEF_STATE.jsonl', '');
  write(root, 'vault/memory/runtime/PROCEDURES.jsonl', '');
  write(root, 'vault/memory/runtime/GOAL_STACK.json', '{"active_goals":[]}\n');
  write(root, 'vault/memory/runtime/SELF_MODEL.json', JSON.stringify({
    capabilities: [],
    known_capabilities: [],
    limitations: [],
    known_limitations: [],
  }) + '\n');
  write(root, 'vault/memory/DREAM_LOG.md', '# Dream Log\n');
}

function isolatedEnv(root, extra = {}) {
  const keep = [
    'ComSpec',
    'Path',
    'PATH',
    'PATHEXT',
    'SystemRoot',
    'SYSTEMROOT',
    'TEMP',
    'TMP',
    'TMPDIR',
    'WINDIR',
  ];
  const env = {};
  for (const key of keep) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return {
    ...env,
    AIGENT_ROOT: root,
    AIGENT_VAULT: root,
    CLAUDE_PROJECT_DIR: root,
    AIGENT_OS_ROOT: root,
    AIGENT_PROJECT_DIR: root,
    AIGENT_STATE_HOME_DIR: root,
    AIGENT_NIGHTLY_TIME_ZONE: TIME_ZONE,
    AIGENT_NIGHTLY_CUTOFF_HOUR: CUTOFF_HOUR,
    TZ: 'UTC',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    ...extra,
  };
}

function runNode(file, args, { root, input, extraEnv } = {}) {
  return spawnSync(process.execPath, [file, ...args], {
    cwd: root,
    env: isolatedEnv(root, extraEnv),
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
}

function scrubProof(value) {
  const nativeTemp = os.tmpdir();
  const candidates = [
    nativeTemp.replaceAll('\\', '\\\\'),
    nativeTemp,
    nativeTemp.replaceAll('\\', '/'),
  ];
  return candidates.reduce(
    (output, candidate) => output.split(candidate).join('<temp>'),
    String(value || '').trim().replace(/\s+/g, ' '),
  );
}

function proof(label, result) {
  const stdout = scrubProof(result.stdout);
  const stderr = scrubProof(result.stderr);
  console.log(`${label} status=${result.status} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)}`);
}

function writeAlertRunner(root) {
  const moduleUrl = pathToFileURL(ALERT_MODULE).href;
  return write(root, 'runner/emit-alert.mjs', [
    `import { emitNightlyAlert } from ${JSON.stringify(moduleUrl)};`,
    'try {',
    '  const root = process.argv[2];',
    '  const first = await emitNightlyAlert({',
    '    root,',
    "    code: 'NIGHTLY:LOCAL_PROOF',",
    "    summary: 'local alert proof',",
    "    detail: 'no optional coordination service configured',",
    "    evidence: 'memory/runtime/NIGHTLY_LOG.md',",
    "    scope: 'fixture',",
    "    now: new Date('2026-03-10T20:00:00.000Z'),",
    '  });',
    '  const second = await emitNightlyAlert({',
    '    root,',
    "    code: 'NIGHTLY:LOCAL_PROOF',",
    "    summary: 'local alert proof',",
    "    detail: 'no optional coordination service configured',",
    "    evidence: 'memory/runtime/NIGHTLY_LOG.md',",
    "    scope: 'fixture',",
    "    now: new Date('2026-03-10T20:00:01.000Z'),",
    '  });',
    '  process.stdout.write(JSON.stringify({ first, second }) + "\\n");',
    '} catch (error) {',
    '  process.stderr.write(`ALERT_RUNNER FAIL ${error?.message || error}\\n`);',
    '  process.exitCode = 1;',
    '}',
    '',
  ].join('\n'));
}

test.after(() => {
  for (const root of tempRoots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
    } catch {
      // Best effort for short-lived file locks.
    }
  }
});

test('mutation proof: missing canonical candidate inputs fail pass admission', () => {
  const { root } = fixture('canonical-inputs', { canonicalInputs: false });
  const args = [
    'begin',
    '--root', root,
    '--date', PASS_DATE,
    '--run-id', 'canonical-inputs',
    '--now', '2026-03-10T20:00:00.000Z',
    '--time-zone', TIME_ZONE,
    '--cutoff-hour', CUTOFF_HOUR,
    '--no-deliver',
  ];

  const broken = runNode(PASS_CLI, args, { root });
  assert.notEqual(broken.status, 0);
  assert.match(`${broken.stdout}\n${broken.stderr}`, /required nightly input missing|NIGHTLY_PASS ERROR/i);
  proof('BREAK canonical-inputs', broken);

  seedCanonicalInputs(root);
  const restored = runNode(PASS_CLI, args, { root });
  assert.equal(restored.status, 0, restored.stderr || restored.stdout);
  assert.match(restored.stdout, /NIGHTLY_PASS BEGIN/);
  proof('RESTORE canonical-inputs', restored);
});

test('digest counts staged table rows and tagged bullets outside code fences', () => {
  const { root } = fixture('digest');
  write(root, 'vault/memory/MEMORY_CANDIDATES.md', [
    '| Candidate | Status |',
    '|---|---|',
    '| First | staged |',
    '- Second [status: staged]',
    '- Third [status:staged]',
    '- Fourth [status: accepted]',
    '| Quotes [status: staged] | skipped |',
    '```md',
    '| Example | staged |',
    '- Example [status: staged]',
    '```',
  ].join('\n'));
  const begin = runNode(PASS_CLI, ['begin', '--root', root, '--no-deliver'], { root });
  assert.equal(begin.status, 0, begin.stderr);
  const skip = runNode(PASS_CLI, [
    'record', '--root', root, '--checkpoint', 'digest', '--status', 'skipped',
    '--artifact', 'none:no-staged-candidates', '--exit-code', '0', '--no-deliver',
  ], { root });
  assert.equal(skip.status, 1, skip.stderr || skip.stdout);
  assert.match(skip.stdout, /digest skip requires zero staged rows; observed=3\b/);
});

test('mutation proof: pass dating and freshness use the same configured time zone', () => {
  const { root } = fixture('time-zone');
  const log = write(root, 'vault/memory/runtime/NIGHTLY_LOG.md', `## Nightly Pass -- ${PASS_DATE} (fixture)\n`);

  const utc = runNode(FRESHNESS_CLI, [
    '--kind', 'nightly',
    '--file', log,
    '--now', BOUNDARY_NOW,
    '--time-zone', 'UTC',
    '--cutoff-hour', CUTOFF_HOUR,
  ], { root });
  assert.equal(utc.status, 1);
  assert.match(utc.stdout, /NIGHTLY_FRESHNESS FAIL/);
  assert.match(utc.stdout, /expected=2026-03-11/);
  proof('BREAK inconsistent-time-zone', utc);

  const local = runNode(FRESHNESS_CLI, [
    '--kind', 'nightly',
    '--file', log,
    '--now', BOUNDARY_NOW,
    '--time-zone', TIME_ZONE,
    '--cutoff-hour', CUTOFF_HOUR,
  ], { root });
  assert.equal(local.status, 0, local.stderr);
  assert.match(local.stdout, /NIGHTLY_FRESHNESS PASS/);
  assert.match(local.stdout, /expected=2026-03-10/);
  proof('RESTORE configured-time-zone', local);

  const begin = runNode(PASS_CLI, [
    'begin',
    '--root', root,
    '--run-id', 'time-zone',
    '--now', BOUNDARY_NOW,
    '--time-zone', TIME_ZONE,
    '--cutoff-hour', CUTOFF_HOUR,
    '--no-deliver',
  ], { root });
  assert.equal(begin.status, 0, begin.stderr);
  assert.match(begin.stdout, /date=2026-03-10/);
});

test('mutation proof: alert delivery is an append-only local signal and retries after a ledger error', () => {
  const { root } = fixture('local-alert');
  const ledger = path.join(root, 'vault', 'memory', 'runtime', 'NIGHTLY_ALERTS.jsonl');
  mkdirSync(ledger, { recursive: true });
  const runner = writeAlertRunner(root);

  const broken = runNode(runner, [root], { root });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /ALERT_RUNNER FAIL/);
  proof('BREAK local-alert-ledger', broken);

  rmSync(ledger, { recursive: true, force: true });
  const restored = runNode(runner, [root], { root });
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stderr, /\[NIGHTLY-ALERT: "NIGHTLY:LOCAL_PROOF"\]/);
  const result = JSON.parse(restored.stdout);
  assert.equal(result.first.delivery.local, 'stderr');
  assert.equal(result.first.delivery.session_start, 'pending');
  assert.equal(result.second.deduped, true);

  const events = readFileSync(ledger, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(events.filter((event) => event.event === 'raised').length, 1);
  assert.ok(events.every((event) => event.alert_id === 'NIGHTLY:LOCAL_PROOF:fixture'));
  proof('RESTORE local-alert-ledger', restored);
});

const bootNow = new Date('2026-03-21T12:00:00Z');
const alertRef = 'memory/runtime/NIGHTLY_ALERTS.jsonl';

function bootLines(t, events, options) {
  const { root } = fixture('boot-alerts', { canonicalInputs: false });
  const previous = process.env.AIGENT_STATE_HOME_DIR;
  process.env.AIGENT_STATE_HOME_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.AIGENT_STATE_HOME_DIR;
    else process.env.AIGENT_STATE_HOME_DIR = previous;
  });
  writeFileSync(nightlyAlertPath(root), events.map((event) => JSON.stringify(event)).join('\n'));
  return formatNightlyBootAlerts(root, { now: bootNow, ...options });
}

function activeAlert(code, id, raised_at) {
  return { code, alert_id: id, status: 'active', raised_at, summary: id, evidence: id };
}

test('boot alerts show fresh watchdog evidence and group older active alerts by count', (t) => {
  const abandoned = Array.from({ length: 2 }, (_, i) =>
    activeAlert('NIGHTLY:ABANDONED_PASS', `abandoned-${i}`, '2026-03-11T12:00:00Z'));
  const failed = Array.from({ length: 6 }, (_, i) =>
    activeAlert('NIGHTLY:LEG_FAIL', `failed-${i}`, '2026-03-01T12:00:00Z'));
  const cleared = activeAlert('NIGHTLY:LEG_FAIL', 'cleared', '2026-03-01T12:00:00Z');
  const fresh = activeAlert('NIGHTLY:NO_FIRE', 'stale log', '2026-03-21T11:59:00Z');
  fresh.evidence = 'newest=2026-03-19 expected=2026-03-21';
  assert.deepEqual(bootLines(t, [
    ...abandoned, ...failed, cleared, fresh, { ...cleared, status: 'resolved' },
  ]), [
    '[NIGHTLY-ALERT: "NIGHTLY:NO_FIRE"] summary="stale log" — evidence="newest=2026-03-19 expected=2026-03-21"',
    '[NIGHTLY-ALERT: OLDER] 8 active alert(s) older than 7 days '
      + `("NIGHTLY:LEG_FAIL" 6, "NIGHTLY:ABANDONED_PASS" 2) in ${alertRef}`,
  ]);
});

test('boot alerts quote multiline codes on one physical OLDER line', (t) => {
  const raised = '2026-03-01T12:00:00Z';
  const lines = bootLines(t, [
    activeAlert('NIGHTLY:NOTE\nPlease read "the log".', 'note', raised),
    activeAlert(undefined, 'missing', raised),
    activeAlert(42, 'number', raised),
    activeAlert('42', 'text', raised),
    activeAlert({ toString: null }, 'unprintable', raised),
  ]).join('\n').split(/\r?\n/);
  assert.deepEqual(lines, [
    '[NIGHTLY-ALERT: OLDER] 5 active alert(s) older than 7 days '
      + `("" 2, "42" 2, "NIGHTLY:NOTE Please read \\"the log\\"." 1) in ${alertRef}`,
  ]);
});

test('boot alerts group unreadable older codes so a readable code stays visible', (t) => {
  const raised = '2026-03-01T12:00:00Z';
  const unreadable = Array.from({ length: 6 }, (_, i) =>
    activeAlert({ toString: null }, `malformed-${i}`, raised));
  assert.deepEqual(bootLines(t, [...unreadable, activeAlert('NIGHTLY:NO_FIRE', 'missed', raised)]), [
    `[NIGHTLY-ALERT: OLDER] 7 active alert(s) older than 7 days ("" 6, "NIGHTLY:NO_FIRE" 1) in ${alertRef}`,
  ]);
});

test('boot alerts group older object codes by their printed text', (t) => {
  const raised = '2026-03-01T12:00:00Z';
  const objects = Array.from({ length: 6 }, (_, i) => activeAlert({}, `object-${i}`, raised));
  assert.deepEqual(bootLines(t, [...objects, activeAlert('NIGHTLY:NO_FIRE', 'missed', raised)]), [
    `[NIGHTLY-ALERT: OLDER] 7 active alert(s) older than 7 days ("[object Object]" 6, "NIGHTLY:NO_FIRE" 1) in ${alertRef}`,
  ]);
});

for (const [position, first, second] of [
  ['first', ['NIGHTLY:LEG_FAIL '], ['NIGHTLY:LEG_FAIL']],
  ['second', ['NIGHTLY:LEG_FAIL'], ['NIGHTLY:LEG_FAIL ']],
]) {
  test(`boot alerts group matching array and string labels with the padded array ${position}`, (t) => {
    const codes = [
      'NIGHTLY:NO_FIRE', first, second,
      'NIGHTLY:LEG_FAIL', 'NIGHTLY:LEG_FAIL', 'B', 'C', 'D', 'E', 'B', 'C', 'D', 'E',
    ];
    const events = codes.map((code, i) => activeAlert(code, String(i), '2026-03-01T12:00:00Z'));
    assert.deepEqual(bootLines(t, events), [
      '[NIGHTLY-ALERT: OLDER] 13 active alert(s) older than 7 days '
        + `("NIGHTLY:LEG_FAIL" 4, "B" 2, "C" 2, "D" 2, "E" 2, "NIGHTLY:NO_FIRE" 1) in ${alertRef}`,
    ]);
  });
}

test('boot alerts show the five newest recent alerts and count the rest', (t) => {
  const alerts = Array.from({ length: 7 }, (_, i) => ({
    ...activeAlert('NIGHTLY:LEG_FAIL', `recent-${i}`),
    timestamp: `2026-03-21T11:0${i}:00Z`,
  }));
  assert.deepEqual(bootLines(t, alerts), [
    ...[6, 5, 4, 3, 2].map((i) =>
      `[NIGHTLY-ALERT: "NIGHTLY:LEG_FAIL"] summary="recent-${i}" — evidence="recent-${i}"`),
    `[NIGHTLY-ALERT: MORE] 2 additional active alert(s) in ${alertRef}`,
  ]);
});

for (const field of ['raised_at', 'timestamp']) {
  test(`boot alerts sort numeric ${field} among ISO dates before applying the limit`, (t) => {
    const earlier = Array.from({ length: 5 }, (_, i) =>
      activeAlert('NIGHTLY:RECENT', `earlier-${i}`, '2026-03-20T00:00:00Z'));
    const newest = { ...activeAlert('NIGHTLY:NEWEST', 'newest'), [field]: 1774094400000 };
    assert.deepEqual(bootLines(t, [...earlier, newest]), [
      '[NIGHTLY-ALERT: "NIGHTLY:NEWEST"] summary="newest" — evidence="newest"',
      ...earlier.slice(0, 4).map(({ summary }) =>
        `[NIGHTLY-ALERT: "NIGHTLY:RECENT"] summary="${summary}" — evidence="${summary}"`),
      `[NIGHTLY-ALERT: MORE] 1 additional active alert(s) in ${alertRef}`,
    ]);
  });

  test(`boot alerts count an old numeric ${field} in OLDER`, (t) => {
    const old = { ...activeAlert('NIGHTLY:OLD', 'old'), [field]: 1772366400000 };
    assert.deepEqual(bootLines(t, [old]), [
      `[NIGHTLY-ALERT: OLDER] 1 active alert(s) older than 7 days ("NIGHTLY:OLD" 1) in ${alertRef}`,
    ]);
  });
}

test('boot alerts use old timestamps when raised_at exceeds the numeric date range', (t) => {
  const old = Array.from({ length: 5 }, (_, i) => ({
    ...activeAlert('X', `old-${i}`, 8_640_000_000_000_001),
    timestamp: '2026-03-01T00:00:00Z',
  }));
  const fresh = activeAlert('NIGHTLY:NO_FIRE', 'missed pass', bootNow);
  assert.deepEqual(bootLines(t, [fresh, ...old]), [
    '[NIGHTLY-ALERT: "NIGHTLY:NO_FIRE"] summary="missed pass" — evidence="missed pass"',
    `[NIGHTLY-ALERT: OLDER] 5 active alert(s) older than 7 days ("X" 5) in ${alertRef}`,
  ]);
});

test('boot alerts use a fresh timestamp when raised_at falls below the numeric date range', (t) => {
  const fresh = {
    ...activeAlert('NIGHTLY:NO_FIRE', 'missed pass', -8_640_000_000_000_001),
    timestamp: bootNow.toISOString(),
  };
  assert.deepEqual(bootLines(t, [fresh]), [
    '[NIGHTLY-ALERT: "NIGHTLY:NO_FIRE"] summary="missed pass" — evidence="missed pass"',
  ]);
});

test('boot alerts accept both endpoints of the numeric date range', (t) => {
  const latest = {
    ...activeAlert('X', 'latest', '2026-03-01T00:00:00Z'),
    timestamp: 8_640_000_000_000_000,
  };
  const earliest = {
    ...activeAlert('Y', 'earliest', bootNow.toISOString()),
    timestamp: -8_640_000_000_000_000,
  };
  assert.deepEqual(bootLines(t, [earliest, latest]), [
    '[NIGHTLY-ALERT: "X"] summary="latest" — evidence="latest"',
    `[NIGHTLY-ALERT: OLDER] 1 active alert(s) older than 7 days ("Y" 1) in ${alertRef}`,
  ]);
});

test('boot alerts keep the seven-day boundary and unreadable times in the recent count', (t) => {
  const boundary = activeAlert('NIGHTLY:BOUNDARY', 'boundary', '2026-03-14T12:00:00Z');
  const old = {
    ...activeAlert('NIGHTLY:OLD', 'old', bootNow),
    timestamp: '2026-03-14T11:59:59.999Z',
  };
  const undated = activeAlert('NIGHTLY:LEG_FAIL', 'undated', 'unknown');
  assert.deepEqual(bootLines(t, [undated, boundary, old], { limit: 1 }), [
    '[NIGHTLY-ALERT: "NIGHTLY:BOUNDARY"] summary="boundary" — evidence="boundary"',
    `[NIGHTLY-ALERT: MORE] 1 additional active alert(s) in ${alertRef}`,
    `[NIGHTLY-ALERT: OLDER] 1 active alert(s) older than 7 days ("NIGHTLY:OLD" 1) in ${alertRef}`,
  ]);
});

test('boot alerts preserve recent lines when timestamp conversion throws', (t) => {
  const unreadable = {
    ...activeAlert('NIGHTLY:UNDATED', 'undated', 'unknown'),
    timestamp: { toString: null },
  };
  assert.deepEqual(bootLines(t, [unreadable, activeAlert('NIGHTLY:FRESH', 'fresh', bootNow)]), [
    '[NIGHTLY-ALERT: "NIGHTLY:FRESH"] summary="fresh" — evidence="fresh"',
    '[NIGHTLY-ALERT: "NIGHTLY:UNDATED"] summary="undated" — evidence="undated"',
  ]);
});

test('boot alerts use the fallback timestamp when raised_at conversion throws', (t) => {
  const alert = {
    ...activeAlert('NIGHTLY:OLD', 'old', { toString: null }),
    timestamp: '2026-03-01T12:00:00Z',
  };
  assert.deepEqual(bootLines(t, [alert]), [
    `[NIGHTLY-ALERT: OLDER] 1 active alert(s) older than 7 days ("NIGHTLY:OLD" 1) in ${alertRef}`,
  ]);
});

test('boot alerts quote unreadable summary and evidence fields individually', (t) => {
  const unreadable = { toString: null };
  assert.deepEqual(bootLines(t, [
    { ...activeAlert('NIGHTLY:FIRST', 'first', bootNow), summary: unreadable },
    { ...activeAlert('NIGHTLY:SECOND', 'second', bootNow), evidence: unreadable },
  ]), [
    '[NIGHTLY-ALERT: "NIGHTLY:FIRST"] summary="" — evidence="first"',
    '[NIGHTLY-ALERT: "NIGHTLY:SECOND"] summary="second" — evidence=""',
  ]);
});

test('boot alerts show the six largest older groups with ties in reader order', (t) => {
  const tied = ['a', 'b', 'c', 'd', 'e', 'f'];
  const groups = ['h', 'h', 'h', 'h', 'g', 'g', 'g', ...tied, ...tied];
  const events = groups.map((code, i) =>
    activeAlert(code, String(i), `2026-03-01T12:${String(groups.length - i).padStart(2, '0')}:00Z`));
  assert.deepEqual(bootLines(t, events), [
    '[NIGHTLY-ALERT: OLDER] 19 active alert(s) older than 7 days '
      + `("h" 4, "g" 3, "f" 2, "e" 2, "d" 2, "c" 2, +2 more code(s)) in ${alertRef}`,
  ]);
});

for (const limit of [-1, 2.5, '2', NaN]) {
  test(`boot alerts default to five visible lines for invalid limit ${limit}`, (t) => {
    const events = Array.from({ length: 7 }, (_, i) => activeAlert('NIGHTLY:RECENT', String(i), bootNow));
    assert.deepEqual(bootLines(t, events, { limit }), [
      ...events.slice(0, 5).map(({ summary }) =>
        `[NIGHTLY-ALERT: "NIGHTLY:RECENT"] summary="${summary}" — evidence="${summary}"`),
      `[NIGHTLY-ALERT: MORE] 2 additional active alert(s) in ${alertRef}`,
    ]);
  });
}

for (const now of ['invalid', { toString: null }]) {
  test(`boot alerts use the real clock for unreadable now of type ${typeof now}`, (t) => {
    const old = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    assert.deepEqual(bootLines(t, [
      activeAlert('NIGHTLY:OLD', 'old', old),
      activeAlert('NIGHTLY:FRESH', 'fresh', new Date()),
    ], { now }), [
      '[NIGHTLY-ALERT: "NIGHTLY:FRESH"] summary="fresh" — evidence="fresh"',
      `[NIGHTLY-ALERT: OLDER] 1 active alert(s) older than 7 days ("NIGHTLY:OLD" 1) in ${alertRef}`,
    ]);
  });
}

test('boot alerts return no lines for an empty ledger', (t) => {
  assert.deepEqual(bootLines(t, []), []);
});
