// sessionstart-orientation-cut.test.mjs -- daemons/sessionstart-reinject.mjs cuts its
// orientation block at 8,000 characters and ends it with a marker that says only what
// happened. The rest of the hook's output is not capped here: over Claude Code's
// 10,000-character limit the host saves the whole output to a file and shows Claude the
// path plus a preview, so nothing is lost.
// Run: node --test daemons/tests/sessionstart-orientation-cut.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SESSIONSTART = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'sessionstart-reinject.mjs');
const MARKER = '\n[TRUNCATED: the end of this block was cut to fit its size budget]';

function startup(identityLines) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'ss-orient-'));
  try {
    const root = path.join(base, 'seat');
    const write = (relative, content) => {
      const file = path.join(root, ...relative.split('/'));
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content, 'utf8');
    };
    write('vault/identity-core.md', `# Identity\n\n${'Operator-authored identity line.\n'.repeat(identityLines)}`);
    write('vault/memory/SESSION_LOG.md', '# Session Log\n\n## Latest entry\n');
    const keep = ['ComSpec', 'Path', 'PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'WINDIR'];
    const env = Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
    const r = spawnSync(process.execPath, [SESSIONSTART], {
      cwd: root,
      input: JSON.stringify({ source: 'startup', cwd: root }),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20_000,
      env: {
        ...env,
        AIGENT_ROOT: root,
        AIGENT_VAULT: root,
        CLAUDE_PROJECT_DIR: root,
        AIGENT_STATE_HOME_DIR: root,
        GIT_CONFIG_GLOBAL: os.devNull,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test('a long orientation is cut to 8,000 characters with a truthful marker', () => {
  const stdout = startup(400);
  assert.ok(stdout.endsWith(`${MARKER}\n`), JSON.stringify(stdout.slice(-200)));
  const orientation = stdout.slice(stdout.indexOf('# Identity'), -1);
  assert.equal(orientation.length, 8000, 'the orientation block is exactly its 8,000-character budget');
});

test('a short orientation is printed whole, with no marker', () => {
  const stdout = startup(3);
  assert.ok(stdout.includes('Operator-authored identity line.'), stdout.slice(0, 300));
  assert.doesNotMatch(stdout, /\[TRUNCATED/);
});
