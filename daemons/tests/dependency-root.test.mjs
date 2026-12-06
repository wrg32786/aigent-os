// dependency-root.test.mjs -- a failed dependency update must leave the working
// tree it meant to replace (issue #138).
//
// WHY THIS EXISTS: measured live 2026-10-30 at a seat cutover. install.sh ran
// `npm ci` in place in daemons/semantic-search while a long-running shared
// server had sharp's DLL loaded. npm deleted first and failed second: EPERM on
// the DLL, 69 packages down to 6, and only a snapshot restored them.
//
// The fake npm here does what the real one does to a tree: it empties
// node_modules in its working directory before it can fail. Trees and import
// probes are real, so a pass means the files are there and they load.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  lockedTreeProblem,
  probeImports,
  updateDependencyRoot,
} from '../../scripts/dependency-root.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(__dirname, '..', '..');
const DEP = 'demo-dep';

function writeTree(root, version, { throws = false } = {}) {
  const dir = path.join(root, 'node_modules', DEP);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: DEP, version, main: 'index.js',
  }));
  fs.writeFileSync(path.join(dir, 'index.js'), throws
    ? "throw new Error('native binding not built');\n"
    : `module.exports = ${JSON.stringify(version)};\n`);
}

function installedVersion(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'node_modules', DEP, 'package.json'), 'utf8')).version;
}

function makeRoot(lockVersion = '2.0.0') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deproot-'));
  const root = path.join(base, 'daemons', 'semantic-search');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'semantic-search', version: '1.0.0', dependencies: { [DEP]: '*' },
  }));
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({
    name: 'semantic-search',
    lockfileVersion: 3,
    packages: {
      '': { name: 'semantic-search' },
      [`node_modules/${DEP}`]: { version: lockVersion },
      'node_modules/optional-platform': { version: '1.0.0', optional: true },
    },
  }));
  return { base, root };
}

function fakeNpm(behaviour) {
  const calls = [];
  const npm = (args, cwd) => {
    calls.push({ args, cwd });
    fs.rmSync(path.join(cwd, 'node_modules'), { recursive: true, force: true });
    return behaviour(args, cwd);
  };
  npm.calls = calls;
  return npm;
}

const installs = (version, options) => (args, cwd) => {
  writeTree(cwd, version, options);
  return { ok: true };
};

const fails = (reason) => () => ({ ok: false, reason });

function withRoot(lockVersion, body) {
  const fixture = makeRoot(lockVersion);
  try {
    return body(fixture);
  } finally {
    fs.rmSync(fixture.base, { recursive: true, force: true });
  }
}

const listing = (root) => fs.readdirSync(root).sort();
const holderOf = (root, kind) => path.join(path.dirname(root), `.deps-${kind}-${path.basename(root)}`);
const prevTreeOf = (root) => path.join(holderOf(root, 'prev'), 'node_modules');

// The state a kill after the swap leaves: `good` moved aside, `live` in place.
function leaveSwap(root, { liveVersion, liveThrows = false, prevVersion, prevThrows = false }) {
  writeTree(root, prevVersion, { throws: prevThrows });
  const prev = holderOf(root, 'prev');
  fs.mkdirSync(prev);
  fs.copyFileSync(path.join(root, 'package.json'), path.join(prev, 'package.json'));
  fs.renameSync(path.join(root, 'node_modules'), prevTreeOf(root));
  writeTree(root, liveVersion, { throws: liveThrows });
}

test('dr-1. an unchanged tree that loads is left alone: npm never runs', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '2.0.0');
  const npm = fakeNpm(fails('must not be called'));
  const result = updateDependencyRoot({ root, npm });
  assert.equal(result.outcome, 'unchanged');
  assert.equal(npm.calls.length, 0);
}));

test('dr-2. a failed install leaves the previous tree intact, byte for byte', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  const npm = fakeNpm(fails('EPERM on a loaded DLL'));
  const result = updateDependencyRoot({ root, npm });
  assert.equal(result.outcome, 'kept-previous');
  assert.equal(result.usable, true);
  assert.match(result.reason, /EPERM/);
  assert.equal(installedVersion(root), '1.0.0');
  assert.equal(probeImports(root), null, 'the kept tree still imports');
  assert.equal(npm.calls[0].cwd.includes('node_modules'), false);
  assert.notEqual(path.resolve(npm.calls[0].cwd), path.resolve(root), 'npm never runs in the live root');
  assert.deepEqual(listing(path.dirname(root)), ['semantic-search'], 'no stage is left behind');
}));

test('dr-3. directory presence is not success: a stage that does not load is never committed', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  let renames = 0;
  const fsImpl = { ...fs, renameSync(from, to) { renames += 1; return fs.renameSync(from, to); } };
  const result = updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0', { throws: true })), fsImpl });
  assert.equal(result.outcome, 'kept-previous');
  assert.equal(installedVersion(root), '1.0.0');
  assert.equal(renames, 0, 'the stage gate stops it before anything moves');
}));

test('dr-4. the swap refused while a native module is loaded changes nothing', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  const live = path.join(root, 'node_modules');
  const fsImpl = {
    ...fs,
    renameSync(from, to) {
      if (path.resolve(String(from)) === path.resolve(live)) {
        throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
      }
      return fs.renameSync(from, to);
    },
  };
  const result = updateDependencyRoot({
    root, npm: fakeNpm(installs('2.0.0')), fsImpl, retryDelayMs: 0,
  });
  assert.equal(result.outcome, 'kept-previous');
  assert.match(result.reason, /EPERM/);
  assert.equal(installedVersion(root), '1.0.0');
  assert.deepEqual(listing(path.dirname(root)), ['semantic-search']);
}));

test('dr-5. a failure after the old tree moved aside puts it back', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  const fsImpl = {
    ...fs,
    renameSync(from, to) {
      if (String(from).includes('.deps-stage-')) {
        throw Object.assign(new Error('EBUSY: resource busy, rename'), { code: 'EBUSY' });
      }
      return fs.renameSync(from, to);
    },
  };
  const result = updateDependencyRoot({
    root, npm: fakeNpm(installs('2.0.0')), fsImpl, retryDelayMs: 0,
  });
  assert.equal(result.outcome, 'kept-previous');
  assert.equal(installedVersion(root), '1.0.0');
  assert.equal(fs.existsSync(prevTreeOf(root)), false);
}));

test('dr-6. a tree that stops loading in its final place is rolled back', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  const probe = (target) => (
    path.resolve(target) === path.resolve(root) && installedVersion(root) === '2.0.0'
      ? 'addon path baked into the stage'
      : probeImports(target));
  const result = updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0')), probe });
  assert.equal(result.outcome, 'kept-previous');
  assert.match(result.reason, /rolled back/);
  assert.equal(installedVersion(root), '1.0.0');
  assert.deepEqual(listing(path.dirname(root)), ['semantic-search']);
}));

test('dr-7. a rollback that cannot complete says so and keeps the old tree on disk', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  const fsImpl = {
    ...fs,
    renameSync(from, to) {
      if (String(from).includes('.deps-stage-') || path.resolve(String(from)) === path.resolve(prevTreeOf(root))) {
        throw Object.assign(new Error('EBUSY: resource busy, rename'), { code: 'EBUSY' });
      }
      return fs.renameSync(from, to);
    },
  };
  const result = updateDependencyRoot({
    root, npm: fakeNpm(installs('2.0.0')), fsImpl, retryDelayMs: 0,
  });
  assert.equal(result.outcome, 'rollback-failed');
  assert.equal(result.preserved, prevTreeOf(root));
  assert.equal(fs.existsSync(path.join(prevTreeOf(root), DEP, 'package.json')), true);
  // A rerun finds no live tree and restores it.
  const again = updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0')) });
  assert.equal(again.outcome, 'updated');
  assert.equal(installedVersion(root), '2.0.0');
}));

test('dr-8. a good update lands, loads and leaves nothing behind', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  const result = updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0')) });
  assert.equal(result.outcome, 'updated');
  assert.equal(installedVersion(root), '2.0.0');
  assert.equal(probeImports(root), null);
  assert.deepEqual(listing(root), ['node_modules', 'package-lock.json', 'package.json']);
  assert.deepEqual(listing(path.dirname(root)), ['semantic-search']);
}));

test('dr-8b. old files a live process still holds are reported, and they block nothing later', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  const prev = holderOf(root, 'prev');
  const held = (target) => path.resolve(String(target)) === path.resolve(prev);
  const fsImpl = {
    ...fs,
    rmSync(target, options) {
      if (held(target)) throw Object.assign(new Error('EPERM: unlink'), { code: 'EPERM' });
      return fs.rmSync(target, options);
    },
  };
  const first = updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0')), fsImpl });
  assert.equal(first.outcome, 'updated');
  assert.match(first.reason, /old trees kept/);
  assert.equal(installedVersion(root), '2.0.0', 'the update stands');

  const unchanged = updateDependencyRoot({ root, npm: fakeNpm(fails('must not be called')), fsImpl });
  assert.equal(unchanged.outcome, 'unchanged');
  assert.match(unchanged.reason, /old trees kept/, 'a leftover is never a clean unchanged');

  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  lock.packages[`node_modules/${DEP}`].version = '3.0.0';
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(lock));
  const next = updateDependencyRoot({ root, npm: fakeNpm(installs('3.0.0')), fsImpl });
  assert.equal(next.outcome, 'updated', 'an undeletable leftover does not block the next update');
  assert.equal(installedVersion(root), '3.0.0');
}));

test('dr-9. the Metis shape: right versions, unloadable tree, and an update that cannot do better keeps what is there', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '2.0.0', { throws: true });
  assert.equal(lockedTreeProblem(root), null, 'versions alone would have called this unchanged');
  const npm = fakeNpm(installs('2.0.0', { throws: true }));
  const result = updateDependencyRoot({ root, npm });
  assert.equal(npm.calls.length, 1, 'an unloadable tree is not unchanged');
  assert.equal(result.outcome, 'kept-unusable', 'kept is not the same as working');
  assert.equal(result.usable, false);
}));

test('dr-10. a fresh install has no tree to protect: it lands, and an unloadable one is reported, not hidden', () => {
  withRoot('2.0.0', ({ root }) => {
    assert.equal(updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0')) }).outcome, 'updated');
    assert.equal(installedVersion(root), '2.0.0');
  });
  withRoot('2.0.0', ({ root }) => {
    const result = updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0', { throws: true })) });
    assert.equal(result.outcome, 'installed-unverified');
    assert.equal(installedVersion(root), '2.0.0');
  });
  withRoot('2.0.0', ({ root }) => {
    assert.equal(updateDependencyRoot({ root, npm: fakeNpm(fails('offline')) }).outcome, 'failed');
  });
});

test('dr-11. a run killed between the two renames is repaired by the next run', () => withRoot('1.0.0', ({ root }) => {
  leaveSwap(root, { liveVersion: '1.0.0', prevVersion: '1.0.0' });
  fs.rmSync(path.join(root, 'node_modules'), { recursive: true });
  const npm = fakeNpm(fails('must not be called'));
  assert.equal(updateDependencyRoot({ root, npm }).outcome, 'unchanged');
  assert.equal(npm.calls.length, 0);
  assert.equal(installedVersion(root), '1.0.0');
}));

test('dr-11b. a run killed before the final probe: live bad, previous good: the good tree comes back', () => withRoot('1.0.0', ({ root }) => {
  leaveSwap(root, { liveVersion: '1.0.0', liveThrows: true, prevVersion: '1.0.0' });
  const npm = fakeNpm(fails('must not be called'));
  assert.equal(updateDependencyRoot({ root, npm }).outcome, 'unchanged');
  assert.equal(npm.calls.length, 0);
  assert.equal(probeImports(root), null);
  assert.deepEqual(listing(path.dirname(root)), ['semantic-search'], 'nothing is left beside it');
}));

test('dr-11c. live bad and previous bad: both are kept and the outcome is truthful', () => withRoot('2.0.0', ({ root }) => {
  leaveSwap(root, { liveVersion: '2.0.0', liveThrows: true, prevVersion: '1.0.0', prevThrows: true });
  const result = updateDependencyRoot({ root, npm: fakeNpm(fails('offline')) });
  assert.equal(result.outcome, 'kept-unusable');
  assert.equal(installedVersion(root), '2.0.0');
  assert.equal(fs.existsSync(prevTreeOf(root)), true, 'nothing proved a good tree, so nothing is deleted');
  assert.match(result.reason, /old trees kept/);
}));

test('dr-11d. a stage that cannot be prepared keeps the tree and states the reason', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  const fsImpl = {
    ...fs,
    copyFileSync() {
      throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC' });
    },
  };
  const result = updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0')), fsImpl });
  assert.equal(result.outcome, 'kept-previous');
  assert.match(result.reason, /ENOSPC/);
  assert.equal(installedVersion(root), '1.0.0');
}));

test('dr-11e. the rule: no verdict about a leftover deletes it. A false bad on a complete old tree loses nothing', () => withRoot('1.0.0', ({ root }) => {
  leaveSwap(root, { liveVersion: '1.0.0', liveThrows: true, prevVersion: '1.0.0' });
  const prev = holderOf(root, 'prev');
  let asked = 0;
  const probe = (target) => {
    if (path.resolve(target) === path.resolve(prev) && asked < 2) {
      asked += 1;
      return 'false bad';
    }
    return probeImports(target);
  };
  const first = updateDependencyRoot({ root, npm: fakeNpm(fails('offline')), probe });
  assert.equal(first.outcome, 'kept-unusable');
  assert.equal(fs.existsSync(prevTreeOf(root)), true, 'the only good tree survived a wrong answer');

  const again = updateDependencyRoot({ root, npm: fakeNpm(fails('must not be called')) });
  assert.equal(again.outcome, 'unchanged');
  assert.equal(probeImports(root), null, 'the next run restores it');
  assert.deepEqual(listing(path.dirname(root)), ['semantic-search']);
}));

test('dr-11f. a refused rename during recovery keeps both trees and names where the good one is', () => withRoot('1.0.0', ({ root }) => {
  leaveSwap(root, { liveVersion: '1.0.0', liveThrows: true, prevVersion: '1.0.0' });
  const fsImpl = {
    ...fs,
    renameSync(from, to) {
      if (path.resolve(String(from)) === path.resolve(path.join(root, 'node_modules'))) {
        throw Object.assign(new Error('EPERM: rename'), { code: 'EPERM' });
      }
      return fs.renameSync(from, to);
    },
  };
  const result = updateDependencyRoot({
    root, npm: fakeNpm(fails('must not be called')), fsImpl, retryDelayMs: 0,
  });
  assert.equal(result.outcome, 'kept-unusable');
  assert.ok(result.reason.includes(prevTreeOf(root)), 'the reason names the good tree');
  assert.equal(fs.existsSync(path.join(root, 'node_modules')), true, 'the tree is still in place');
  assert.equal(fs.existsSync(prevTreeOf(root)), true);
  assert.equal(updateDependencyRoot({ root, npm: fakeNpm(fails('must not be called')) }).outcome, 'unchanged');
}));

test('dr-11g. a tree that crashes or hangs its probe is repaired in a stage, not left alone by a wrong answer', () => withRoot('1.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  const probe = (target) => (
    path.resolve(target) === path.resolve(root) && installedVersion(root) === '1.0.0' && !fs.existsSync(path.join(path.dirname(root), '.deps-stage-semantic-search', 'x'))
      && probe.first !== false
      ? (probe.first = false, 'probe ended with SIGSEGV')
      : probeImports(target));
  const npm = fakeNpm(installs('1.0.0'));
  const result = updateDependencyRoot({ root, npm, probe });
  assert.equal(npm.calls[0].args[0], 'ci', 'the stage ran');
  assert.equal(result.outcome, 'updated');
  assert.equal(probeImports(root), null);
}));

test('dr-11h. a real signal death reads as not good', () => withRoot('1.0.0', ({ root }) => {
  const dir = path.join(root, 'node_modules', DEP);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: DEP, version: '1.0.0', main: 'index.js' }));
  fs.writeFileSync(path.join(dir, 'index.js'), "process.kill(process.pid, 'SIGTERM');\nsetTimeout(() => {}, 5000);\n");
  assert.notEqual(probeImports(root), null);
}));

test('dr-11i. a tree that hangs the probe is not good, and the timeout is ours', () => withRoot('1.0.0', ({ root }) => {
  const dir = path.join(root, 'node_modules', DEP);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: DEP, version: '1.0.0', main: 'index.js' }));
  fs.writeFileSync(path.join(dir, 'index.js'), "setInterval(() => {}, 1000); const end = Date.now() + 20000; while (Date.now() < end);\n");
  assert.notEqual(probeImports(root, { timeoutMs: 1500 }), null);
}));

test('dr-11j. bad old tree, good stage, one false bad in place: the good new tree stays and the run says it is unproven', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0', { throws: true });
  let inPlace = 0;
  const probe = (target) => {
    if (path.resolve(target) === path.resolve(root) && installedVersion(root) === '2.0.0') {
      inPlace += 1;
      if (inPlace === 1) return 'transient';
    }
    return probeImports(target);
  };
  const result = updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0')), probe });
  assert.equal(result.outcome, 'kept-unusable', 'it never reads as usable on a failed check');
  assert.equal(installedVersion(root), '2.0.0');
  assert.equal(updateDependencyRoot({ root, npm: fakeNpm(fails('must not be called')) }).outcome, 'unchanged');
  assert.deepEqual(listing(path.dirname(root)), ['semantic-search']);
}));

test('dr-11k. a good old tree, a good stage, a false bad in place: rolled back, nothing lost, and the next run can retry', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  let inPlace = 0;
  const probe = (target) => {
    if (path.resolve(target) === path.resolve(root) && installedVersion(root) === '2.0.0') {
      inPlace += 1;
      if (inPlace === 1) return 'transient';
    }
    return probeImports(target);
  };
  const result = updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0')), probe });
  assert.equal(result.outcome, 'kept-previous');
  assert.equal(installedVersion(root), '1.0.0');
  assert.equal(probeImports(root), null);
  assert.equal(updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0')) }).outcome, 'updated');
  assert.equal(installedVersion(root), '2.0.0');
}));

test('dr-11l. rollback refused with a good old tree reports the truth: the live tree does not work', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  const live = path.resolve(path.join(root, 'node_modules'));
  const probe = (target) => (
    path.resolve(target) === path.resolve(root) && installedVersion(root) === '2.0.0'
      ? 'broken in place'
      : probeImports(target));
  const fsImpl = {
    ...fs,
    renameSync(from, to) {
      if (path.resolve(String(from)) === live && String(to).includes('.deps-failed-')) {
        throw Object.assign(new Error('EPERM: rename'), { code: 'EPERM' });
      }
      return fs.renameSync(from, to);
    },
  };
  const result = updateDependencyRoot({
    root, npm: fakeNpm(installs('2.0.0')), probe, fsImpl, retryDelayMs: 0,
  });
  assert.equal(result.outcome, 'kept-unusable');
  assert.equal(result.usable, false);
  assert.ok(result.reason.includes(prevTreeOf(root)));
}));

test('dr-11p. repeated failures never block a swap: an occupied slot moves to a dated name, and all clear once a tree is proven', () => withRoot('3.0.0', ({ root }) => {
  leaveSwap(root, { liveVersion: '2.0.0', liveThrows: true, prevVersion: '1.0.0', prevThrows: true });
  const result = updateDependencyRoot({ root, npm: fakeNpm(installs('3.0.0')) });
  assert.equal(result.outcome, 'updated');
  assert.equal(installedVersion(root), '3.0.0');
  assert.deepEqual(listing(path.dirname(root)), ['semantic-search'], 'a proven live tree clears every leftover');
}));

test('dr-11m. npm that succeeds and leaves no tree on a fresh root is a failure, not a quiet pass', () => withRoot('2.0.0', ({ root }) => {
  const result = updateDependencyRoot({ root, npm: fakeNpm(() => ({ ok: true })) });
  assert.equal(result.outcome, 'failed');
}));

test('dr-11n. a fresh install is proven in its final place too', () => withRoot('2.0.0', ({ root }) => {
  const probe = (target) => (path.resolve(target) === path.resolve(root) ? 'addon path baked into the stage' : probeImports(target));
  const result = updateDependencyRoot({ root, npm: fakeNpm(installs('2.0.0')), probe });
  assert.equal(result.outcome, 'installed-unverified');
  assert.match(result.reason, /baked/);
}));

test('dr-11o. the probe drives node-pty, because an import alone never loads its Windows binding', () => withRoot('1.0.0', ({ root }) => {
  const dir = path.join(root, 'node_modules', 'node-pty');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'node-pty', version: '1.1.0', main: 'index.js' }));
  fs.writeFileSync(path.join(dir, 'index.js'), "exports.spawn = () => { throw new Error('Failed to load native module: conpty.node'); };\n");
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x', dependencies: { 'node-pty': '*' } }));
  assert.match(probeImports(root), /conpty/);
  fs.writeFileSync(path.join(dir, 'index.js'), "exports.spawn = () => ({ onExit(done) { done({ exitCode: 0 }); } });\n");
  assert.equal(probeImports(root), null);
}));

test('dr-11q. a live tree that imports but lacks a locked package proves nothing: the complete old tree is kept and it reads unusable', () => withRoot('1.0.0', ({ root }) => {
  leaveSwap(root, { liveVersion: '1.0.0', prevVersion: '1.0.0' });
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  lock.packages['node_modules/also-required'] = { version: '1.0.0' };
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(lock));

  const result = updateDependencyRoot({ root, npm: fakeNpm(fails('offline')) });
  assert.equal(result.outcome, 'kept-unusable');
  assert.equal(result.usable, false);
  assert.equal(fs.existsSync(prevTreeOf(root)), true, 'imports alone must not clear a leftover');
}));

test('dr-12. a native rebuild runs in the stage, never in the live root, and ignore-scripts stays on', () => withRoot('2.0.0', ({ root }) => {
  writeTree(root, '1.0.0');
  const calls = [];
  const npm = (args, cwd) => {
    calls.push({ args, cwd });
    if (args[0] === 'ci') writeTree(cwd, '2.0.0');
    return { ok: true };
  };
  assert.equal(updateDependencyRoot({ root, npm, rebuild: 'node-pty' }).outcome, 'updated');
  assert.deepEqual(calls.map((call) => call.args[0]), ['ci', 'rebuild']);
  assert.ok(calls[0].args.includes('--ignore-scripts'));
  assert.ok(calls.every((call) => path.resolve(call.cwd) !== path.resolve(root)));
}));

test('dr-13. the installed-root failure path: install.sh with an npm that deletes first keeps the working tree', { timeout: 180_000 }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deproot-e2e-'));
  try {
    // A minimal source, as the installer suites build: the real install.sh and
    // the real helper, without the minutes a full product copy takes on Windows.
    const source = path.join(base, 'source');
    const write = (relative, text) => {
      const file = path.join(source, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    fs.mkdirSync(path.join(source, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'install.sh'), path.join(source, 'install.sh'));
    for (const name of ['dependency-root.mjs', 'doctor.sh']) {
      fs.copyFileSync(path.join(REPO, 'scripts', name), path.join(source, 'scripts', name));
    }
    write('system/00_identity.md', '# Identity\n');
    write('CLAUDE.md', '# Claude source\n');
    // The kernel entry and the CLAUDE.md template an install needs.
    write('.claude/rules/aigent-os-kernel.md', '# Kernel source\n');
    write('templates/CLAUDE.md', '# Template source\n');
    write('skills/demo/SKILL.md', '---\nname: demo\n---\n');
    write('vault/agents/scout.md', '---\nname: scout\ntools: [Read]\n---\n');
    write('.claude/rules/post-compact-critical.md', '# critical\n');
    write('.claude/settings.json.template', '{"env":{"AIGENT_ROOT":"__AIGENT_ROOT__","AIGENT_VAULT":"__AIGENT_ROOT__"}}\n');
    write('.claude/skill-index.json', '[]\n');
    write('hooks/example-hook.sh', '#!/bin/sh\necho trusted\n');
    write('daemons/statusline-ctx.sh', '#!/usr/bin/env bash\nexit 0\n');
    write('daemons/transport-deps/package.json', '{"name":"transport-deps","version":"1.0.0"}\n');

    const fixture = makeRoot('2.0.0');
    const copyRoot = path.join(source, 'daemons', 'semantic-search');
    fs.cpSync(fixture.root, copyRoot, { recursive: true });
    fs.rmSync(fixture.base, { recursive: true, force: true });

    const target = path.join(base, 'seat');
    const root = path.join(target, 'daemons', 'semantic-search');
    fs.cpSync(copyRoot, root, { recursive: true });
    writeTree(root, '1.0.0');

    const bin = path.join(base, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'npm'), [
      '#!/usr/bin/env bash',
      'if [ "${1:-}" = "--version" ]; then echo 11.0.0; exit 0; fi',
      'rm -rf node_modules',
      'echo "EPERM: operation not permitted, rmdir" >&2',
      'exit 1',
      '',
    ].join('\n'), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'npm.cmd'), [
      '@echo off',
      'if exist node_modules rmdir /s /q node_modules',
      'echo EPERM: operation not permitted, rmdir 1>&2',
      'exit /b 1',
      '',
    ].join('\r\n'));

    const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
    const run = spawnSync('bash', ['install.sh', '--target', target, '--no-launcher'], {
      cwd: source,
      env: { ...process.env, [pathKey]: `${bin}${path.delimiter}${process.env[pathKey]}` },
      encoding: 'utf8',
      timeout: 170_000,
    });
    assert.equal(run.error, undefined, 'the installer must finish inside the budget');
    assert.match(run.stdout, /Checking semantic-search dependencies/, 'the deps step was never reached');
    assert.match(run.stdout, /semantic-search dependencies not updated \(EPERM/, 'npm must have failed and been reported');

    assert.equal(fs.existsSync(path.join(root, 'node_modules', DEP, 'index.js')), true, 'the working tree was destroyed');
    assert.equal(installedVersion(root), '1.0.0');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
