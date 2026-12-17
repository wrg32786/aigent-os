'use strict';

// hooks/auto-capture.sh runs as an async PostToolUse hook, so captures can overlap. On an empty day,
// parallel runs must still produce one front matter block, one "## Session Captures" header and
// every capture line.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'hooks', 'auto-capture.sh');

function run(root, input) {
  return new Promise((resolve) => {
    const child = spawn('bash', [SCRIPT], { env: { ...process.env, AIGENT_ROOT: root }, stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('close', resolve);
    child.stdin.end(JSON.stringify(input));
  });
}

test('parallel captures on an empty day keep one header and every line', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-capture-'));
  try {
    const inputs = ['git status', 'npm test', 'ls -la', 'mkdir x', 'curl https://example.com', 'docker ps',
      'node --test', 'echo hi'].map((command) => ({ tool_name: 'Bash', tool_input: { command } }));
    const codes = await Promise.all(inputs.map((i) => run(root, i)));
    assert.deepEqual(codes, inputs.map(() => 0));
    const dir = path.join(root, 'vault', 'daily');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
    assert.equal(files.length, 1);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.lock')), [], 'lock released');
    const text = fs.readFileSync(path.join(dir, files[0]), 'utf8');
    assert.equal((text.match(/^title: /gm) || []).length, 1, 'one front matter block');
    assert.equal((text.match(/^## Session Captures$/gm) || []).length, 1, 'one section header');
    assert.equal((text.match(/^- /gm) || []).length, inputs.length, 'every capture kept');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
