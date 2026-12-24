// fleet-baseline-attest.test.mjs -- scripts/doctor.sh --attest against the
// shipped fleet baseline manifest.
//
// Every case materializes a throwaway install from the COMMITTED manifest
// (scripts/fleet-baseline-manifest.json) and points --attest at it, so this
// file validates the manifest that ships, not a synthetic one built to agree
// with itself. That is what makes the mutation witness real: change one
// expected hash in the committed manifest and the exact-install case below
// goes red, because the file copied out of the repo no longer matches what
// the manifest claims it should be.
//
// Nothing here touches a real install. Each case builds its own temp
// directory and removes it again, and --attest never writes at all -- the
// read-only case proves that by digesting the tree before and after.
//
// node-pty is stubbed rather than installed. The attestation's runner check is
// install.sh's own probe, createRequire(transport-deps/package.json)('node-pty'),
// which asks one question: does the module resolve and load. A resolvable stub
// answers it deterministically on every machine with no network and no native
// build, and the "unavailable" case removes the stub to prove the other side.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const DOCTOR = path.join(REPO, 'scripts', 'doctor.sh');
const MANIFEST = path.join(REPO, 'scripts', 'fleet-baseline-manifest.json');

const TERMINALS = ['COMPLIANT', 'DEGRADED', 'NONCOMPLIANT', 'UNKNOWN'];

function readManifest() {
  return JSON.parse(readFileSync(MANIFEST, 'utf8'));
}

// Simulates an exact install: every path the manifest requires, the manifest
// itself (the installer's COPY_DIRS already carries scripts/), a rendered
// settings.json, and the directories a real install creates.
function buildInstall({ settingsRootFor = (root) => root } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'fleet-baseline-attest-')));
  const manifest = readManifest();

  for (const relative of Object.keys(manifest.required_files)) {
    const destination = path.join(root, ...relative.split('/'));
    mkdirSync(path.dirname(destination), { recursive: true });
    cpSync(path.join(REPO, ...relative.split('/')), destination);
  }

  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  cpSync(MANIFEST, path.join(root, 'scripts', 'fleet-baseline-manifest.json'));

  // What install.sh's render step produces. It is deliberately not a text
  // substitution: the template is parsed as JSON, the placeholder is replaced
  // inside string values with a shell-escaped root, and the result is
  // re-serialized. A plain search-and-replace here would emit invalid JSON the
  // moment the install root contains a backslash, which every Windows install
  // root does -- so the fixture has to render the way the installer renders.
  const token = manifest.required_settings.unresolved_placeholder;
  const settingsRoot = settingsRootFor(root);
  const shellDoubleQuoted = (value) => value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`');
  const render = (value) => {
    if (typeof value === 'string') {
      if (!value.includes(token)) return value;
      return value === token
        ? settingsRoot
        : value.split(token).join(shellDoubleQuoted(settingsRoot));
    }
    if (Array.isArray(value)) return value.map(render);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, render(item)]));
    }
    return value;
  };
  const template = JSON.parse(readFileSync(
    path.join(root, ...manifest.required_settings.template.split('/')),
    'utf8',
  ));
  writeFileSync(
    path.join(root, ...manifest.required_settings.path.split('/')),
    `${JSON.stringify(render(template), null, 2)}\n`,
  );

  mkdirSync(path.join(root, 'vault', 'memory', 'runtime'), { recursive: true });
  mkdirSync(
    path.join(root, ...manifest.optional_components.semantic_search.path.split('/')),
    { recursive: true },
  );
  // The optional component's owning package, declaring nothing: functioning by
  // declaration (#107). A node_modules with no owner is unloadable, see below.
  writeFileSync(
    path.join(root, ...manifest.optional_components.semantic_search.path.split('/').slice(0, -1), 'package.json'),
    '{"name":"semantic-search","version":"1.0.0","type":"module"}\n',
  );

  const ptyDir = path.join(
    root,
    ...manifest.managed_runner.dependency_root.split('/'),
    'node_modules',
    'node-pty',
  );
  mkdirSync(ptyDir, { recursive: true });
  writeFileSync(
    path.join(ptyDir, 'package.json'),
    `{"name":"node-pty","version":"${manifest.managed_runner.version}","main":"index.js"}\n`,
  );
  writeFileSync(path.join(ptyDir, 'index.js'), 'module.exports = {};\n');

  return root;
}

function attest(root, extra = [], env = {}) {
  const result = spawnSync('bash', [DOCTOR, root, '--attest', ...extra], {
    encoding: 'utf8', env: { ...process.env, AIGENT_STATE_HOME_DIR: root, ...env },
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  const verdicts = output
    .split('\n')
    .map((line) => line.trim().match(/^ATTEST: (\w+)$/))
    .filter(Boolean)
    .map((match) => match[1]);
  // The contract is one terminal class, not "a terminal class somewhere in the
  // output". A second verdict line would make every assertion below ambiguous.
  assert.equal(verdicts.length, 1, `expected exactly one ATTEST line, got:\n${output}`);
  assert.ok(TERMINALS.includes(verdicts[0]), `unknown terminal class: ${verdicts[0]}`);
  return { verdict: verdicts[0], status: result.status, output, stderr: result.stderr };
}

function digest(root) {
  const accumulator = createHash('sha256');
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = path.join(dir, entry);
      const relative = prefix ? `${prefix}/${entry}` : entry;
      if (statSync(full).isDirectory()) {
        walk(full, relative);
      } else {
        accumulator.update(relative);
        accumulator.update(readFileSync(full));
      }
    }
  };
  walk(root, '');
  return accumulator.digest('hex');
}

function withInstall(run, options) {
  const root = buildInstall(options);
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function lowercaseMsysRoot(root) {
  const forward = root.replace(/\\/g, '/');
  const match = forward.match(/^([A-Za-z]):(\/.*)$/);
  assert.ok(match, `expected a Windows drive path, got: ${root}`);
  return `/${match[1].toLowerCase()}${match[2].toLowerCase()}`;
}

test('an exact install attests COMPLIANT against the shipped manifest', () => {
  withInstall((root) => {
    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'COMPLIANT', output);
    assert.equal(status, 0, 'COMPLIANT exits 0');
  });
});

test('a relative root attests the same as an absolute one: `.` is not a load failure', () => {
  withInstall((root) => {
    const result = spawnSync('bash', [DOCTOR, '.', '--attest'], { encoding: 'utf8', cwd: root });
    const output = `${result.stdout}${result.stderr}`;
    assert.doesNotMatch(output, /node-pty could not be loaded/, output);
    assert.match(output, /ATTEST: COMPLIANT/, output);
  });
});

test('a node-pty that truly fails to load is reported with its own error, not a guess', () => {
  withInstall((root) => {
    const dir = path.join(root, 'daemons', 'transport-deps', 'node_modules', 'node-pty');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'node-pty', version: '1.1.0', main: 'index.js' }));
    writeFileSync(path.join(dir, 'index.js'), "throw new Error('the real load failure');\n");
    const { verdict, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
    assert.match(output, /node-pty could not be loaded/, output);
    assert.match(output, /the real load failure/, output);
  });
});

test('a settings fixture rendered with a lowercase Windows root attests COMPLIANT', {
  skip: process.platform !== 'win32' && 'Windows drive-letter canonicalization only',
}, () => {
  withInstall((root) => {
    const lowerRoot = lowercaseMsysRoot(root);
    const { verdict, status, output } = attest(lowerRoot);
    assert.equal(verdict, 'COMPLIANT', output);
    assert.equal(status, 0, 'COMPLIANT exits 0');
  }, { settingsRootFor: lowercaseMsysRoot });
});

// THE MUTATION WITNESS. One expected hash in the manifest is flipped; the file
// on disk is untouched. If the exact-install comparison were not actually
// comparing bytes against these hashes, this would still read COMPLIANT.
test('mutating one expected hash turns the exact-install check red', () => {
  withInstall((root) => {
    const installed = path.join(root, 'scripts', 'fleet-baseline-manifest.json');
    const manifest = JSON.parse(readFileSync(installed, 'utf8'));
    const [target] = Object.keys(manifest.required_files);
    manifest.required_files[target] = 'f'.repeat(64);
    writeFileSync(installed, `${JSON.stringify(manifest, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
    assert.equal(status, 1, 'NONCOMPLIANT exits 1');
    assert.match(output, new RegExp(`required file changed: ${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  });
});

test('a byte changed in a required file attests NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const [target] = Object.keys(manifest.required_files);
    const file = path.join(root, ...target.split('/'));
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);

    const { verdict, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
  });
});

test('measured NONCOMPLIANT stays NONCOMPLIANT and exits 1 when its Finding is stored', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const [target, expected] = Object.entries(manifest.required_files)[0];
    const file = path.join(root, ...target.split('/'));
    const original = readFileSync(file);
    const ledger = path.join(root, 'vault/memory/runtime/NIGHTLY_CAPTURE_CANDIDATES.jsonl');
    writeFileSync(file, Buffer.concat([original, Buffer.from('\nFinding red witness\n')]));
    const plain = attest(root);
    assert.equal(plain.verdict, 'NONCOMPLIANT');
    assert.equal(plain.status, 1);
    assert.equal(existsSync(ledger), false);
    const opted = attest(root, ['--finding']);
    assert.equal(opted.verdict, 'NONCOMPLIANT', opted.output);
    assert.equal(opted.status, 1);
    assert.equal(opted.output.replace(/^LEDGER_FINDING .*\r?\n/gm, ''), plain.output);
    const rows = readFileSync(ledger, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].finding.state, 'FAIL');
    assert.equal(rows[0].finding.subject, target);
    assert.equal(rows[0].finding.receipt.expected, expected);
    assert.equal(rows[0].finding.receipt.observed, createHash('sha256').update(readFileSync(file)).digest('hex'));
    assert.notEqual(rows[0].finding.receipt.observed, expected);
    assert.equal(attest(root).output, plain.output);
    console.log(`ATTEST RED WITNESS: target=${target} verdict=${opted.verdict} exit=${opted.status} findings=${rows.length}`);
  });
});

test('capture failures preserve NONCOMPLIANT and exit 1 with one unrecorded detail', () => {
  for (const failure of ['malformed ledger', 'runtime is a file', 'invalid state declaration']) {
    withInstall((root) => {
      const [target] = Object.keys(readManifest().required_files);
      const file = path.join(root, target);
      writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from('\nchanged\n')]));
      const plain = attest(root);
      assert.equal(plain.verdict, 'NONCOMPLIANT');
      const stateRoot = path.join(root, 'process-state');
      const runtime = path.join(stateRoot, 'vault/memory/runtime');
      mkdirSync(path.dirname(runtime), { recursive: true });
      if (failure === 'runtime is a file') {
        writeFileSync(runtime, 'blocked');
      } else if (failure === 'malformed ledger') {
        mkdirSync(runtime);
        writeFileSync(path.join(runtime, 'NIGHTLY_CAPTURE_CANDIDATES.jsonl'), '{broken\n');
      } else {
        mkdirSync(path.join(stateRoot, '.aigent'));
        writeFileSync(path.join(stateRoot, '.aigent/state.json'), '{broken\n');
      }
      const before = digest(stateRoot);
      const opted = attest(root, ['--finding'], { AIGENT_STATE_HOME_DIR: stateRoot });
      assert.equal(opted.verdict, 'NONCOMPLIANT', `${failure}: ${opted.output}`);
      assert.equal(opted.status, 1);
      assert.equal(opted.stderr, '');
      assert.equal(opted.output.split('\n').filter((line) => line.includes('Finding was not recorded')).length, 1);
      assert.equal(opted.output.replace(/^  \[detail\] Finding was not recorded\r?\n/gm, ''), plain.output);
      assert.equal(digest(stateRoot), before);
    });
  }
});

test('COMPLIANT and UNKNOWN remain unchanged and emit no Finding', () => {
  withInstall((root) => {
    const ledger = path.join(root, 'vault/memory/runtime/NIGHTLY_CAPTURE_CANDIDATES.jsonl');
    const plain = attest(root);
    const healthy = attest(root, ['--finding']);
    assert.equal(healthy.verdict, 'COMPLIANT');
    assert.equal(healthy.status, 0);
    assert.equal(healthy.output, plain.output);
    assert.equal(existsSync(ledger), false);
    const [target] = Object.keys(readManifest().required_files);
    writeFileSync(path.join(root, target), 'changed');
    mkdirSync(path.join(root, '.aigent'), { recursive: true });
    writeFileSync(path.join(root, '.aigent/operator-owned.json'), '{broken');
    const unknownPlain = attest(root);
    const unknown = attest(root, ['--finding']);
    assert.equal(unknown.verdict, 'UNKNOWN');
    assert.equal(unknown.status, 2);
    assert.equal(unknown.output, unknownPlain.output);
    assert.equal(existsSync(ledger), false);
  });
});

test('Finding stdout contains only duplicate, state and receipt_hash', () => {
  withInstall((root) => {
    const [target, expected] = Object.entries(readManifest().required_files)[0];
    writeFileSync(path.join(root, target), 'changed');
    const opted = attest(root, ['--finding']);
    assert.equal(opted.verdict, 'NONCOMPLIANT');
    const lines = opted.output.split('\n').filter((line) => line.startsWith('LEDGER_FINDING '));
    assert.equal(lines.length, 1);
    const check = (line, duplicate) => {
      const summary = JSON.parse(line.slice(line.indexOf('{')));
      assert.deepEqual(Object.keys(summary).sort(), ['duplicate', 'receipt_hash', 'state']);
      assert.equal(summary.duplicate, duplicate);
      assert.equal(summary.state, 'FAIL');
      assert.match(summary.receipt_hash, /^[a-f0-9]{64}$/);
      assert.equal(line.includes(root), false);
      return summary;
    };
    const first = check(lines[0], false);
    const direct = spawnSync(process.execPath, [path.join(REPO, 'daemons/nightly-ledger-predicate.mjs'),
      '--root', root, '--type', 'file_sha256_equals', '--path', target, '--expected', expected, '--finding'], {
      encoding: 'utf8', windowsHide: true, env: { ...process.env, AIGENT_STATE_HOME_DIR: root },
    });
    assert.equal(direct.status, 1);
    assert.equal(direct.stderr, '');
    assert.equal(direct.stdout.trim().split('\n').length, 1);
    assert.equal(check(direct.stdout.trim(), true).receipt_hash, first.receipt_hash);
  });
});

test('Finding hashes the attested tree and writes to the process state runtime when roots differ', () => {
  withInstall((root) => {
    const stateRoot = path.join(root, 'process-state');
    const memory = path.join(stateRoot, 'seat-memory');
    mkdirSync(memory, { recursive: true });
    mkdirSync(path.join(stateRoot, '.aigent'));
    writeFileSync(path.join(stateRoot, '.aigent/state.json'), JSON.stringify({ memory_root: 'seat-memory' }));
    const target = 'memory/finding-control.txt';
    mkdirSync(path.join(root, 'memory'));
    const file = path.join(root, target);
    writeFileSync(file, 'attested tree bytes');
    writeFileSync(path.join(memory, 'finding-control.txt'), 'state memory bytes');
    const expected = createHash('sha256').update('state memory bytes').digest('hex');
    const manifestFile = path.join(root, 'scripts/fleet-baseline-manifest.json');
    const manifest = readManifest();
    manifest.required_files[target] = expected;
    writeFileSync(manifestFile, JSON.stringify(manifest));
    const opted = attest(root, ['--finding'], { AIGENT_STATE_HOME_DIR: stateRoot });
    assert.equal(opted.verdict, 'NONCOMPLIANT', opted.output);
    assert.equal(opted.status, 1);
    assert.doesNotMatch(opted.output, /Finding was not recorded/);
    const rows = readFileSync(path.join(memory, 'runtime/NIGHTLY_CAPTURE_CANDIDATES.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 1);
    const finding = rows[0].finding;
    assert.equal(finding.subject, target);
    assert.equal(finding.subject_root, root);
    assert.equal(finding.state, 'FAIL');
    assert.equal(finding.receipt.expected, expected);
    assert.equal(finding.receipt.observed, createHash('sha256').update(readFileSync(file)).digest('hex'));
    assert.notEqual(finding.receipt.observed, expected);
    assert.equal(existsSync(path.join(root, 'vault/memory/runtime/NIGHTLY_CAPTURE_CANDIDATES.jsonl')), false);
    assert.equal(existsSync(path.join(stateRoot, 'vault/memory/runtime/NIGHTLY_CAPTURE_CANDIDATES.jsonl')), false);
  });
});

test('settings stale against the manifest attest NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settings = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settings, 'utf8'));
    // What an install rendered from an older template looks like: valid JSON,
    // every path resolved, one newer hook simply never wired.
    parsed.hooks.PreToolUse = parsed.hooks.PreToolUse.filter(
      (entry) => !JSON.stringify(entry).includes('memory-budget-guard.mjs'),
    );
    writeFileSync(settings, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
    assert.match(output, /settings hook daemons\/memory-budget-guard\.mjs not wired under event/);
    assert.equal(
      output.match(/memory-budget-guard\.mjs/g)?.length,
      1,
      `a parsed missing hook should produce one structural finding:\n${output}`,
    );
  });
});

test('an unparsed settings document keeps the raw missing-hook finding', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settings = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settings, 'utf8'));
    parsed.hooks.PreToolUse = parsed.hooks.PreToolUse.filter(
      (entry) => !JSON.stringify(entry).includes('memory-budget-guard.mjs'),
    );
    writeFileSync(settings, `${JSON.stringify(parsed, null, 2)},\n`);

    const { verdict, status, output } = attest(root);
    assert.deepEqual(
      { verdict, status },
      { verdict: 'NONCOMPLIANT', status: 1 },
      output,
    );
    assert.match(output, /settings JSON malformed: \.claude\/settings\.json/);
    assert.match(output, /settings hook not wired: daemons\/memory-budget-guard\.mjs/);
  });
});

test('malformed settings JSON attests NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settings = path.join(root, ...manifest.required_settings.path.split('/'));
    const valid = readFileSync(settings, 'utf8').trimEnd();
    // Keep every required command path present while making the document
    // invalid, so a raw substring scan cannot distinguish it from a contract.
    writeFileSync(settings, `${valid},\n`);

    const { verdict, status, output } = attest(root);
    assert.deepEqual(
      { verdict, status },
      { verdict: 'NONCOMPLIANT', status: 1 },
      output,
    );
    assert.match(output, /settings JSON malformed: \.claude\/settings\.json/);
  });
});

test('a wrong statusLine type attests NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settings = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settings, 'utf8'));
    assert.equal(parsed.statusLine.type, 'command', 'fixture pins the template statusLine type');
    parsed.statusLine.type = 'script';
    writeFileSync(settings, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.deepEqual(
      { verdict, status },
      { verdict: 'NONCOMPLIANT', status: 1 },
      output,
    );
    assert.match(output, /settings statusLine type differs/);
  });
});

test('a required hook under the wrong matcher attests NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settings = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settings, 'utf8'));
    const preToolUse = parsed.hooks.PreToolUse;
    const expectedTuple = preToolUse.find(({ matcher }) => matcher === 'Edit|Write');
    const hookIndex = expectedTuple.hooks.findIndex(({ command }) => (
      command.includes('memory-budget-guard.mjs')
    ));
    assert.notEqual(hookIndex, -1, 'fixture includes the required memory-budget-guard hook');
    const [movedHook] = expectedTuple.hooks.splice(hookIndex, 1);
    preToolUse.find(({ matcher }) => matcher === 'Agent').hooks.push(movedHook);
    writeFileSync(settings, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.deepEqual(
      { verdict, status },
      { verdict: 'NONCOMPLIANT', status: 1 },
      output,
    );
    assert.match(output, /settings hook .*daemons\/memory-budget-guard\.mjs.*matcher/);
  });
});

test('omitting an empty match-all matcher remains COMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settings = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settings, 'utf8'));
    const matchAll = parsed.hooks.SessionStart.find(({ matcher, hooks }) => (
      matcher === ''
      && hooks.some(({ command }) => command.includes('sessionstart-reinject.mjs'))
    ));
    assert.ok(matchAll, 'fixture includes a SessionStart match-all hook');
    delete matchAll.matcher;
    writeFileSync(settings, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'COMPLIANT', output);
    assert.equal(status, 0, 'COMPLIANT exits 0');
  });
});

test('raising a required hook timeout remains COMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settings = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settings, 'utf8'));
    const matchAll = parsed.hooks.SessionStart.find(({ matcher, hooks }) => (
      matcher === ''
      && hooks.some(({ command }) => command.includes('sessionstart-reinject.mjs'))
    ));
    const hook = matchAll?.hooks.find(({ command }) => (
      command.includes('sessionstart-reinject.mjs')
    ));
    assert.ok(hook, 'fixture includes the required SessionStart hook');
    hook.timeout += 1;
    writeFileSync(settings, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'COMPLIANT', output);
    assert.equal(status, 0, 'COMPLIANT exits 0');
  });
});

test('lowering a required hook timeout attests NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settings = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settings, 'utf8'));
    const matchAll = parsed.hooks.SessionStart.find(({ matcher, hooks }) => (
      matcher === ''
      && hooks.some(({ command }) => command.includes('sessionstart-reinject.mjs'))
    ));
    const hook = matchAll?.hooks.find(({ command }) => (
      command.includes('sessionstart-reinject.mjs')
    ));
    assert.ok(hook, 'fixture includes the required SessionStart hook');
    hook.timeout -= 1;
    writeFileSync(settings, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.deepEqual(
      { verdict, status },
      { verdict: 'NONCOMPLIANT', status: 1 },
      output,
    );
    assert.match(output, /settings hook .*sessionstart-reinject\.mjs.*timeout/);
  });
});

// -- Hook timeout unit: the band is independent of the template ---------------
//
// Claude Code reads a hook's "timeout" in seconds and caps it at 600 s. A
// template once shipped millisecond values (3000 where 3 s was meant); every
// install rendered from it matched it exactly, so the template-versus-install
// comparison attested COMPLIANT while every hook timeout was effectively
// disabled. These two cases are the oracle that would have caught that: a
// bound that derives from the host contract, not from the template.

function requiredHook(parsed) {
  const group = parsed.hooks.SessionStart.find(({ matcher, hooks }) => (
    matcher === ''
    && hooks.some(({ command }) => command.includes('sessionstart-reinject.mjs'))
  ));
  const hook = group?.hooks.find(({ command }) => command.includes('sessionstart-reinject.mjs'));
  assert.ok(hook, 'fixture includes the required SessionStart hook');
  return hook;
}

test('every shipped template hook timeout is a number of seconds inside [1, 120]', () => {
  const manifest = readManifest();
  const template = JSON.parse(readFileSync(
    path.join(REPO, ...manifest.required_settings.template.split('/')),
    'utf8',
  ));
  const timeouts = Object.values(template.hooks)
    .flat()
    .flatMap(({ hooks }) => hooks)
    .map(({ command, timeout }) => ({ command, timeout }));
  assert.ok(timeouts.length > 0, 'template declares hooks');
  for (const { command, timeout } of timeouts) {
    assert.equal(typeof timeout, 'number', `${command}: timeout must be a number`);
    assert.ok(Number.isInteger(timeout) && timeout >= 1 && timeout <= 120,
      `${command}: timeout ${timeout} is outside [1, 120] seconds -- a millisecond value?`);
  }
});

test('a template and install that agree on a millisecond timeout attest NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const templatePath = path.join(root, ...manifest.required_settings.template.split('/'));
    const settingsPath = path.join(root, ...manifest.required_settings.path.split('/'));
    for (const file of [templatePath, settingsPath]) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      requiredHook(parsed).timeout = 3000;
      writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
    }

    const { verdict, status, output } = attest(root);
    assert.deepEqual({ verdict, status }, { verdict: 'NONCOMPLIANT', status: 1 }, output);
    assert.match(output, /settings template hook timeout out of band \[1, 120\] s: .*sessionstart-reinject\.mjs.*: 3000\b/);
    assert.match(output, /settings hook timeout out of band \[1, 120\] s under event 'SessionStart' matcher '': .*sessionstart-reinject\.mjs.*: 3000\b/);
  });
});

test('an installed timeout above the band attests NONCOMPLIANT even though it exceeds the template', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settingsPath = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    requiredHook(parsed).timeout = 3000;
    writeFileSync(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.deepEqual({ verdict, status }, { verdict: 'NONCOMPLIANT', status: 1 }, output);
    assert.match(output, /settings hook timeout out of band \[1, 120\] s under event 'SessionStart' matcher '': .*sessionstart-reinject\.mjs.*: 3000\b/);
    assert.doesNotMatch(output, /settings template hook timeout out of band/);
  });
});

function pushDuplicate(parsed, hook) {
  parsed.hooks.SessionStart.push({ matcher: '', hooks: [{ ...hook }] });
}

test('a duplicate wiring of a required hook with a millisecond timeout attests NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settingsPath = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    // The exact template hook stays, so best-match selection is satisfied; the
    // duplicate carries the old unit.
    pushDuplicate(parsed, { ...requiredHook(parsed), timeout: 3000 });
    writeFileSync(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.deepEqual({ verdict, status }, { verdict: 'NONCOMPLIANT', status: 1 }, output);
    assert.match(output, /settings hook timeout out of band \[1, 120\] s under event 'SessionStart' matcher '': .*sessionstart-reinject\.mjs.*: 3000\b/);
  });
});

test('the interlock is a required hook, and its installed timeout is bounded', () => {
  const manifest = readManifest();
  assert.ok(manifest.required_settings.hook_commands.includes('daemons/pre-permission-interlock.mjs'));
  withInstall((root) => {
    const settingsPath = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    const group = parsed.hooks.PreToolUse.find(({ hooks }) => hooks.some(({ command }) => command.includes('pre-permission-interlock.mjs')));
    const hook = group.hooks.find(({ command }) => command.includes('pre-permission-interlock.mjs'));
    hook.timeout = 8000;
    writeFileSync(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.deepEqual({ verdict, status }, { verdict: 'NONCOMPLIANT', status: 1 }, output);
    assert.match(output, /settings hook timeout out of band \[1, 120\] s under event 'PreToolUse' matcher '': .*pre-permission-interlock\.mjs.*: 8000\b/);
  });
});

test('an installed interlock hook that is missing attests NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settingsPath = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop']) {
      for (const group of parsed.hooks[event]) {
        group.hooks = group.hooks.filter(({ command }) => !command.includes('pre-permission-interlock.mjs'));
      }
    }
    writeFileSync(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.deepEqual({ verdict, status }, { verdict: 'NONCOMPLIANT', status: 1 }, output);
    assert.match(output, /settings hook daemons\/pre-permission-interlock\.mjs not wired under event 'PreToolUse'/);
  });
});

test('a fractional installed timeout attests NONCOMPLIANT: the host contract is whole seconds', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settingsPath = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
    requiredHook(parsed).timeout = 5.5;
    writeFileSync(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.deepEqual({ verdict, status }, { verdict: 'NONCOMPLIANT', status: 1 }, output);
    assert.match(output, /timeout out of band \[1, 120\] s under event 'SessionStart' matcher '': .*sessionstart-reinject\.mjs.*: 5\.5\b/);
  });
});

test('a template hook with no timeout attests NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const templatePath = path.join(root, ...manifest.required_settings.template.split('/'));
    const parsed = JSON.parse(readFileSync(templatePath, 'utf8'));
    delete requiredHook(parsed).timeout;
    writeFileSync(templatePath, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.deepEqual({ verdict, status }, { verdict: 'NONCOMPLIANT', status: 1 }, output);
    assert.match(output, /settings template hook timeout missing: .*sessionstart-reinject\.mjs/);
  });
});

test('unrelated operator settings do not affect a COMPLIANT verdict', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const settings = path.join(root, ...manifest.required_settings.path.split('/'));
    const parsed = JSON.parse(readFileSync(settings, 'utf8'));
    parsed.env.OPERATOR_THEME = 'midnight';
    parsed.permissions = { allow: ['Read'], deny: ['Bash(rm:*)'] };
    parsed.operator = { notifications: true };
    parsed.hooks.OperatorEvent = [
      {
        matcher: 'operator-only',
        hooks: [{ type: 'command', command: 'echo operator hook', timeout: 500 }],
      },
    ];
    writeFileSync(settings, `${JSON.stringify(parsed, null, 2)}\n`);

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'COMPLIANT', output);
    assert.equal(status, 0, 'COMPLIANT exits 0');
  });
});

test('an unsubstituted settings placeholder attests NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    cpSync(
      path.join(root, ...manifest.required_settings.template.split('/')),
      path.join(root, ...manifest.required_settings.path.split('/')),
    );

    const { verdict, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
    assert.match(output, /placeholder not substituted/);
  });
});

test('an unloadable node-pty attests NONCOMPLIANT while Auto-Refresh is expected enabled', () => {
  withInstall((root) => {
    const manifest = readManifest();
    assert.equal(manifest.auto_refresh.expected, 'enabled', 'v1 baseline expects managed Auto-Refresh');
    rmSync(
      path.join(root, ...manifest.managed_runner.dependency_root.split('/'), 'node_modules'),
      { recursive: true, force: true },
    );

    const { verdict, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
    assert.match(output, /managed runner unavailable/);
  });
});

test('an Auto-Refresh kill switch attests NONCOMPLIANT against an enabled baseline', () => {
  withInstall((root) => {
    const manifest = readManifest();
    // The kill switch lives under the memory root, and only the one resolver
    // the manifest names decides where that is. The test asks the same
    // resolver rather than guessing a tree.
    assert.equal(manifest.auto_refresh.memory_root_resolver, 'daemons/memory-root.cjs');
    const resolved = spawnSync(process.execPath, [
      path.join(root, ...manifest.auto_refresh.memory_root_resolver.split('/')), '--root', root, '--relative',
    ], { encoding: 'utf8' });
    assert.equal(resolved.status, 0, resolved.stderr);
    writeFileSync(
      path.join(
        root,
        ...resolved.stdout.trim().split('/'),
        ...manifest.auto_refresh.kill_switch_file.split('/'),
      ),
      '',
    );

    const { verdict, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
    assert.match(output, /kill switch is set/);
  });
});

test('a declared memory root that does not resolve attests NONCOMPLIANT', () => {
  withInstall((root) => {
    // The synthetic install has no marker yet; the declaration is the marker.
    mkdirSync(path.join(root, '.aigent'), { recursive: true });
    const marker = path.join(root, '.aigent', 'state.json');
    writeFileSync(marker, JSON.stringify({ schemaVersion: 1, status: 'ready', completedAt: null, memory_root: 'gone/memory' }));

    const { verdict, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
    assert.match(output, /memory root unresolved: MEMORY-ROOT:/);
  });
});

test('the pinned product commit is an ancestor of the tree under test', (t) => {
  const manifest = readManifest();
  const commit = manifest.public_product_commit;
  const probe = spawnSync('git', ['-C', REPO, 'cat-file', '-e', `${commit}^{commit}`]);
  if (probe.status !== 0) {
    const shallow = spawnSync('git', ['-C', REPO, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' });
    assert.equal(shallow.stdout?.trim(), 'true',
      `pinned commit ${commit} is unreachable in a full clone -- wrong or rewritten public_product_commit`);
    t.skip(`pinned commit ${commit.slice(0, 8)} not present (shallow clone)`);
    return;
  }
  // A squash merge rewrites the commit the baseline claims to measure out of
  // the ancestry even when the trees are identical. The baseline then names a
  // commit no reader of this branch can reach by walking history. The merge
  // that lands a recut must therefore be a normal merge, and this test is
  // what refuses the other kind.
  const ancestor = spawnSync('git', ['-C', REPO, 'merge-base', '--is-ancestor', commit, 'HEAD'], { encoding: 'utf8' });
  assert.equal(ancestor.status, 0,
    `public_product_commit ${commit.slice(0, 8)} is not an ancestor of HEAD; the baseline names a commit this tree did not come from`);
});

test('a missing manifest attests UNKNOWN, not NONCOMPLIANT', () => {
  withInstall((root) => {
    rmSync(path.join(root, 'scripts', 'fleet-baseline-manifest.json'), { force: true });

    const { verdict, status, output } = attest(root);
    // "cannot measure" and "measured, and it is broken" are different facts.
    // Collapsing them would let a fleet gate read an unreadable manifest as a
    // failing install, or worse, the reverse.
    assert.equal(verdict, 'UNKNOWN', output);
    assert.equal(status, 2, 'UNKNOWN exits 2, distinct from NONCOMPLIANT exit 1');
  });
});

test('an unreadable manifest attests UNKNOWN', () => {
  withInstall((root) => {
    writeFileSync(path.join(root, 'scripts', 'fleet-baseline-manifest.json'), '{ not json');

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'UNKNOWN', output);
    assert.equal(status, 2);
  });
});

test('an absent optional component attests DEGRADED, everything else exact', () => {
  withInstall((root) => {
    const manifest = readManifest();
    rmSync(
      path.join(root, ...manifest.optional_components.semantic_search.path.split('/')),
      { recursive: true, force: true },
    );

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'DEGRADED', output);
    assert.equal(status, 0, 'DEGRADED is not a failure exit');
  });
});

// Issue #107: presence is not loadability. The node_modules directory existing
// proved nothing; a package holding only a stale .cache attested like a working one,
// and so would a package whose native binding never built. The proof is an import.
function declareSemanticDependency(root, manifest) {
  const nodeModules = path.join(root, ...manifest.optional_components.semantic_search.path.split('/'));
  writeFileSync(
    path.join(path.dirname(nodeModules), 'package.json'),
    '{"name":"semantic-search","version":"1.0.0","type":"module","dependencies":{"@xenova/transformers":"^2.17.2"}}\n',
  );
  return path.join(nodeModules, '@xenova', 'transformers');
}

function layPackage(pkg, body) {
  mkdirSync(path.join(pkg, 'src'), { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), '{"name":"@xenova/transformers","version":"2.17.2","type":"module","main":"./src/transformers.js"}\n');
  writeFileSync(path.join(pkg, 'src', 'transformers.js'), body);
}

function probeComponent(root, name = 'semantic_search') {
  const args = [DOCTOR, root, '--component'];
  if (name !== null) args.push(name);
  const result = spawnSync('bash', args, { encoding: 'utf8' });
  return { status: result.status, line: `${result.stdout}`.trim() };
}

test('#107 a present-but-unloadable optional component attests DEGRADED and is named as unloadable, not absent (stale cache specimen)', () => {
  withInstall((root) => {
    const pkg = declareSemanticDependency(root, readManifest());
    mkdirSync(path.join(pkg, '.cache'), { recursive: true });
    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'DEGRADED', output);
    assert.equal(status, 0);
    assert.match(output, /optional semantic_search present but unloadable: @xenova\/transformers has no package\.json \(\.cache\)/);
    assert.doesNotMatch(output, /optional semantic_search absent/);
  });
});

test('#107 the proof is an import: a dependency whose files are all present but whose entry throws (an unbuilt native binding) is unloadable; a clean import is COMPLIANT', () => {
  withInstall((root) => {
    const pkg = declareSemanticDependency(root, readManifest());
    layPackage(pkg, "throw new Error('Could not load the \"sharp\" module: native binding not built');\n");
    const broken = attest(root);
    assert.equal(broken.verdict, 'DEGRADED', broken.output);
    assert.match(broken.output, /optional semantic_search present but unloadable: import failed: .*sharp.*native binding not built/);
    layPackage(pkg, 'export const ok = true;\n');
    const fixed = attest(root);
    assert.equal(fixed.verdict, 'COMPLIANT', fixed.output);
    assert.doesNotMatch(fixed.output, /optional semantic_search/);
  });
});

test('#107 a node_modules with no owning package.json is unloadable, not functioning', () => {
  withInstall((root) => {
    const manifest = readManifest();
    rmSync(path.join(root, ...manifest.optional_components.semantic_search.path.split('/').slice(0, -1), 'package.json'));
    const { verdict, output } = attest(root);
    assert.equal(verdict, 'DEGRADED', output);
    assert.match(output, /unloadable: no owning package\.json/);
  });
});

test('#107 --component answers one line and exits by state: functioning 0, unloadable 1, absent 2, unknown 3', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const pkg = declareSemanticDependency(root, manifest);
    mkdirSync(path.join(pkg, '.cache'), { recursive: true });
    const files = probeComponent(root);
    assert.equal(files.status, 1, files.line);
    assert.match(files.line, /^COMPONENT semantic_search: unloadable -- @xenova\/transformers has no package\.json/);
    assert.equal(files.line.split('\n').length, 1, 'one line, nothing else, so install.sh can print it');
    layPackage(pkg, "throw new Error('binding missing');\n");
    const imp = probeComponent(root);
    assert.equal(imp.status, 1, imp.line);
    assert.match(imp.line, /^COMPONENT semantic_search: unloadable -- import failed: .*binding missing/);
    layPackage(pkg, 'export const ok = true;\n');
    const functioning = probeComponent(root);
    assert.equal(functioning.status, 0, functioning.line);
    assert.match(functioning.line, /^COMPONENT semantic_search: functioning -- @xenova\/transformers import cleanly$/);
    rmSync(path.join(root, ...manifest.optional_components.semantic_search.path.split('/')), { recursive: true, force: true });
    const absent = probeComponent(root);
    assert.equal(absent.status, 2, absent.line);
    assert.match(absent.line, /^COMPONENT semantic_search: absent -- daemons\/semantic-search\/node_modules/);
    const unknown = probeComponent(root, 'no_such_component');
    assert.equal(unknown.status, 3, unknown.line);
    assert.match(unknown.line, /^COMPONENT no_such_component: unknown -- /);
    const nameless = probeComponent(root, null);
    assert.equal(nameless.status, 3, nameless.line);
    assert.match(nameless.line, /needs a name/);
  });
});

test('#107 the default diagnostic pass (plain doctor.sh) uses the same classifier: the stale-cache specimen is a warn, never "ready"', () => {
  withInstall((root) => {
    const pkg = declareSemanticDependency(root, readManifest());
    mkdirSync(path.join(pkg, '.cache'), { recursive: true });
    const result = spawnSync('bash', [DOCTOR, root], { encoding: 'utf8' });
    const output = `${result.stdout}${result.stderr}`;
    assert.match(output, /\[warn\] semantic search present but NOT loadable -- @xenova\/transformers has no package\.json/);
    assert.doesNotMatch(output, /semantic search ready/);
  });
});

// An optional absence must never pull a broken install back up to DEGRADED.
test('an optional absence alongside a required failure stays NONCOMPLIANT', () => {
  withInstall((root) => {
    const manifest = readManifest();
    rmSync(
      path.join(root, ...manifest.optional_components.semantic_search.path.split('/')),
      { recursive: true, force: true },
    );
    const [target] = Object.keys(manifest.required_files);
    const file = path.join(root, ...target.split('/'));
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);

    const { verdict, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
  });
});

test('--attest writes nothing into the tree it attests', () => {
  withInstall((root) => {
    const before = digest(root);
    attest(root);
    assert.equal(digest(root), before, '--attest must not modify the attested tree');
  });
});

// -- FleetBaselineManifest/v7 -------------------------------------------------

const REGISTRY = 'daemons/semantic-search/namespace-registry.json';

test('v8 manifest identity pins the recut population', () => {
  const manifest = readManifest();
  assert.equal(manifest.schema, 'FleetBaselineManifest/v8');
  assert.equal(manifest.baseline_id, 'aigent-os-2026-12-24-25dc9c91');
  assert.equal(
    manifest.public_product_commit,
    '25dc9c91e3a2ec4be6218801b5bd968ab9b52014',
  );
  assert.ok(
    manifest.baseline_id.endsWith(manifest.public_product_commit.slice(0, 8)),
    'baseline_id embeds the commit prefix it was cut from',
  );
  assert.match(
    manifest.required_files[REGISTRY] ?? '',
    /^[0-9a-f]{64}$/,
    'the product namespace policy artifact is pinned',
  );
});

// -- FleetBaselineManifest/v8, fourth cut -------------------------------------

test('W-C1: daemons/frontmatter-reader.cjs is pinned in required_files', () => {
  const manifest = readManifest();
  assert.match(
    manifest.required_files['daemons/frontmatter-reader.cjs'] ?? '',
    /^[0-9a-f]{64}$/,
    'daemons/frontmatter-reader.cjs is imported by the pinned daemons/lifecycle-common.mjs and its output enters the resume procedure, so it must be pinned by sha256',
  );
});

test('every declared required path exists in the tree with no duplicate declarations', () => {
  const manifest = readManifest();
  const declared = Object.keys(manifest.required_files);
  for (const relative of declared) {
    const full = path.join(REPO, ...relative.split('/'));
    assert.ok(
      existsSync(full) && statSync(full).isFile(),
      `declared required path missing from the tree: ${relative}`,
    );
  }
  assert.equal(
    new Set(declared.map((key) => path.posix.normalize(key))).size,
    declared.length,
    'two declarations normalize to the same path',
  );
  // JSON.parse collapses duplicate keys silently, so the parsed object can
  // never show one. Count declarations in the raw manifest text instead.
  const raw = readFileSync(MANIFEST, 'utf8');
  const block = raw.slice(raw.indexOf('"required_files"'), raw.indexOf('"required_settings"'));
  const rawDeclarations = block.match(/"[^"\n]+": "[0-9a-f]{64}"/g) ?? [];
  assert.equal(
    rawDeclarations.length,
    declared.length,
    'raw manifest text declares a required path the parsed object lost (duplicate key)',
  );
});

test('every declared required path resolves at the pinned source commit', (t) => {
  const manifest = readManifest();
  const commit = manifest.public_product_commit;
  const probe = spawnSync('git', ['-C', REPO, 'cat-file', '-e', `${commit}^{commit}`]);
  if (probe.status !== 0) {
    // Only a shallow clone excuses the missing object. In a full clone an
    // unreachable public_product_commit means the manifest pins a wrong or
    // rewritten commit -- that must FAIL, not skip.
    const shallow = spawnSync('git', ['-C', REPO, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' });
    assert.equal(
      shallow.stdout?.trim(),
      'true',
      `pinned commit ${commit} is unreachable in a full clone -- wrong or rewritten public_product_commit`,
    );
    t.skip(`pinned commit ${commit.slice(0, 8)} not present (shallow clone)`);
    return;
  }
  // core.quotePath=false: without it, git C-quotes any non-ASCII byte in a
  // path and Set.has never matches the raw UTF-8 manifest key.
  const tree = spawnSync('git', ['-C', REPO, '-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', commit], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(tree.status, 0, `git ls-tree failed for ${commit.slice(0, 8)}`);
  const present = new Set(tree.stdout.split('\n'));
  for (const relative of Object.keys(manifest.required_files)) {
    assert.ok(present.has(relative), `not present at ${commit.slice(0, 8)}: ${relative}`);
  }
});

test('a byte changed in the namespace policy artifact attests NONCOMPLIANT', () => {
  withInstall((root) => {
    const file = path.join(root, ...REGISTRY.split('/'));
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
    assert.equal(status, 1, 'NONCOMPLIANT exits 1');
    assert.match(output, /required file changed: daemons\/semantic-search\/namespace-registry\.json/);
  });
});

// namespace-registry.local.json (issue #48) is deliberately unpinned: it is
// operator-owned, so it is not in required_files and --attest never reads its
// content. This proves that by construction rather than by inspection -- a
// populated local registry present on a fresh install stays COMPLIANT, and
// tampering the CORE registry still flips NONCOMPLIANT with the local file
// present, so the two never get coupled by a future manifest change.
test('a populated local namespace registry does not affect --attest, and core tamper still attests NONCOMPLIANT with it present', () => {
  withInstall((root) => {
    const localFile = path.join(root, 'daemons', 'semantic-search', 'namespace-registry.local.json');
    writeFileSync(localFile, JSON.stringify({
      schema: 'MemoryNamespaceRegistry/v1',
      namespaces: [{ path: 'operator-extension', disposition: 'INDEX' }],
    }, null, 2));

    const green = attest(root);
    assert.equal(green.verdict, 'COMPLIANT', green.output);
    assert.equal(green.status, 0, 'populated local registry keeps the fresh install COMPLIANT');

    const coreFile = path.join(root, ...REGISTRY.split('/'));
    writeFileSync(coreFile, `${readFileSync(coreFile, 'utf8')}\n`);
    const red = attest(root);
    assert.equal(red.verdict, 'NONCOMPLIANT', red.output);
    assert.equal(red.status, 1, 'NONCOMPLIANT exits 1');
    assert.match(red.output, /required file changed: daemons\/semantic-search\/namespace-registry\.json/);
  });
});

// THE v3 MUTATION WITNESS. The expected namespace-registry hash is flipped in
// the installed manifest while the artifact on disk stays untouched: the
// exact-install case must turn red, and a byte-identical restore must turn it
// green again -- proving the green depends on exactly these bytes.
test('flipping the expected namespace-registry hash turns the exact install red; restoring turns it green', () => {
  withInstall((root) => {
    const installed = path.join(root, 'scripts', 'fleet-baseline-manifest.json');
    const original = readFileSync(installed);

    assert.equal(attest(root).verdict, 'COMPLIANT', 'exact install is green before the mutation');

    const manifest = JSON.parse(original.toString('utf8'));
    assert.ok(manifest.required_files[REGISTRY], 'fixture manifest pins the registry');
    manifest.required_files[REGISTRY] = 'f'.repeat(64);
    writeFileSync(installed, `${JSON.stringify(manifest, null, 2)}\n`);

    const red = attest(root);
    assert.equal(red.verdict, 'NONCOMPLIANT', red.output);
    assert.match(red.output, /required file changed: daemons\/semantic-search\/namespace-registry\.json/);

    writeFileSync(installed, original);
    const green = attest(root);
    assert.equal(green.verdict, 'COMPLIANT', green.output);
    assert.equal(green.status, 0, 'byte-identical restore returns the exact install to green');
  });
});

// Locks the population line's presence and format. Both sides parse the same
// manifest bytes, so this does NOT independently detect truncation -- the
// duplicate-declaration raw-text case above carries that coverage.
test('attest output states the declared population count', () => {
  withInstall((root) => {
    const { output } = attest(root);
    const count = Object.keys(readManifest().required_files).length;
    assert.match(
      output,
      new RegExp(`population ${count} required files`),
      'the population line must state the declared required-file count',
    );
  });
});

// -- Operator-owned declarations (issue #49) ---------------------------------
// install.sh preserves paths an operator declares in .aigent/operator-owned.json
// instead of quarantining them. This instrument has to stay honest about that
// split: a declared path that diverges is the operator's, not tampered core,
// and an UNDECLARED divergence is still a compliance failure.
//
// doctor.sh is a read-only measuring instrument pointed at arbitrary trees, so
// it never assumes the installer's own refusal rules held for the tree in front
// of it. A declaration naming a manifest-pinned path is refused at install
// time, but it can still be hand-written afterwards, and this is what the
// instrument must then report.
const DECLARATION = '.aigent/operator-owned.json';

function declare(root, paths) {
  const file = path.join(root, ...DECLARATION.split('/'));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ schema: 'OperatorOwnedPaths/v1', paths }, null, 2)}\n`);
}

function escapeForRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// THE DEGRADED VECTOR. install.sh refuses to declare a core-required path, so
// a declared AND divergent pinned path means the declaration was hand-edited
// after install and core drifted. That is neither clean (COMPLIANT would claim
// the path as verified core) nor a tamper verdict (the operator did claim
// ownership). It is DEGRADED. Mapping this back to COMPLIANT turns this red.
test('a declared operator-owned pinned path that differs reports OPERATOR-OWNED and attests DEGRADED', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const [target] = Object.keys(manifest.required_files);
    const file = path.join(root, ...target.split('/'));
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);
    declare(root, [target]);

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'DEGRADED', output);
    assert.equal(status, 0, 'DEGRADED exits 0');
    const escaped = escapeForRegExp(target);
    assert.match(
      output,
      new RegExp(`OPERATOR-OWNED ${escaped} \\(declared; hash differs from core\\)`),
      'the divergence must be reported on its own distinct named line',
    );
    assert.doesNotMatch(
      output,
      new RegExp(`required file changed: ${escaped}`),
      'a declared path must not also be reported as a compliance failure',
    );
    const population = Object.keys(manifest.required_files).length;
    assert.match(
      output,
      new RegExp(`ownership ${population - 1} core-owned, 1 operator-owned, 0 missing`),
      'the summary must state the core-owned/operator-owned/missing split',
    );
  });
});

// The summary is only honest if it accounts for the whole population it claims
// to have checked. A missing file belongs to neither ownership class, so it
// needs its own bucket or the numbers quietly fail to add up.
test('the ownership summary accounts for every required file, missing ones included', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const population = Object.keys(manifest.required_files).length;
    const [missing] = Object.keys(manifest.required_files);
    rmSync(path.join(root, ...missing.split('/')));

    const { output } = attest(root);
    const match = output.match(/ownership (\d+) core-owned, (\d+) operator-owned, (\d+) missing/);
    assert.ok(match, `expected a three-part ownership line, got:\n${output}`);
    const [core, operator, absent] = match.slice(1).map(Number);
    assert.equal(absent, 1, 'the deleted file is counted as missing');
    assert.equal(
      core + operator + absent,
      population,
      'core-owned + operator-owned + missing must equal the declared population',
    );
  });
});

// A declared operator-owned path OUTSIDE required_files is not in the measured
// population at all, so it cannot drag the terminal anywhere. Pinned drift is
// the only thing that reaches DEGRADED.
test('a declaration naming only unpinned paths leaves an exact install COMPLIANT', () => {
  withInstall((root) => {
    declare(root, ['.claude/skills/*/SKILL.md', '.claude/agents/my-reviewer.md']);

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'COMPLIANT', output);
    assert.equal(status, 0, 'COMPLIANT exits 0');
    assert.doesNotMatch(output, /OPERATOR-OWNED/, 'nothing pinned diverged');
  });
});

// NEGATIVE COVERAGE for the bounded glob. The population contains nested keys
// (daemons/transport-deps/package.json), so `daemons/*` must claim the
// top-level daemons files and NOTHING deeper. Widening the matcher to `.*`
// silently hands an operator ownership of every pinned file under daemons/,
// which is exactly the over-claim this asserts against.
test('a bounded glob does not claim a nested required_files key', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const nested = 'daemons/transport-deps/package.json';
    assert.ok(
      manifest.required_files[nested],
      'the manifest still pins a nested daemons key for this vector to be meaningful',
    );
    const file = path.join(root, ...nested.split('/'));
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);
    declare(root, ['daemons/*']);

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
    assert.equal(status, 1, 'an unclaimed pinned path that drifted is tamper');
    assert.match(output, new RegExp(`required file changed: ${escapeForRegExp(nested)}`));
    assert.doesNotMatch(
      output,
      new RegExp(`OPERATOR-OWNED ${escapeForRegExp(nested)}`),
      'a single * must not reach across a path separator to claim a nested key',
    );
  });
});

test('an UNDECLARED pinned path that differs still attests NONCOMPLIANT with a declaration present', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const [declared, undeclared] = Object.keys(manifest.required_files);
    const file = path.join(root, ...undeclared.split('/'));
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);
    // The declaration exists and is valid, but names a different path. Presence
    // of a declaration file must never soften anything it does not name.
    declare(root, [declared]);

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
    assert.equal(status, 1, 'NONCOMPLIANT exits 1');
    assert.match(output, new RegExp(`required file changed: ${escapeForRegExp(undeclared)}`));
    assert.doesNotMatch(output, /OPERATOR-OWNED/, 'nothing was legitimately operator-owned here');
  });
});

test('a bounded glob declaration matches within one path segment only', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const target = Object.keys(manifest.required_files)
      .find((relative) => relative.startsWith('daemons/') && relative.split('/').length === 2);
    assert.ok(target, 'the manifest pins at least one top-level daemons/ file');
    const file = path.join(root, ...target.split('/'));
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n`);

    // Matches: one * inside the daemons/ segment. The path is claimed, so the
    // drift reads as declared drift (DEGRADED) rather than tamper.
    declare(root, ['daemons/*']);
    const matched = attest(root);
    assert.equal(matched.verdict, 'DEGRADED', matched.output);
    assert.match(matched.output, new RegExp(`OPERATOR-OWNED ${escapeForRegExp(target)}`));

    // Does not match: the * must not cross a separator, so a pattern one level
    // deeper cannot claim a top-level file, and the drift is plain tamper.
    declare(root, ['daemons/*/*']);
    const unmatched = attest(root);
    assert.equal(unmatched.verdict, 'NONCOMPLIANT', unmatched.output);
  });
});

test('an unreadable operator-owned declaration attests UNKNOWN, not COMPLIANT', () => {
  withInstall((root) => {
    const file = path.join(root, ...DECLARATION.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{ not json\n');

    const { verdict, status, output } = attest(root);
    assert.equal(verdict, 'UNKNOWN', output);
    assert.equal(status, 2, 'UNKNOWN exits 2');
    assert.match(output, /operator-owned\.json is present but unreadable/);
  });
});

test('a declared path that is MISSING is still a compliance failure', () => {
  withInstall((root) => {
    const manifest = readManifest();
    const [target] = Object.keys(manifest.required_files);
    rmSync(path.join(root, ...target.split('/')));
    declare(root, [target]);

    const { verdict, output } = attest(root);
    assert.equal(verdict, 'NONCOMPLIANT', output);
    assert.match(
      output,
      new RegExp(`required file missing: ${escapeForRegExp(target)}`),
      'declaring a path does not excuse its absence; the installer would have placed core there',
    );
  });
});
