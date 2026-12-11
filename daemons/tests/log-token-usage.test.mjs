// log-token-usage.test.mjs -- the session ledger prices current models, finds the
// transcript where Claude Code writes it, counts each API response once, includes
// sub-agents, and keeps one row per session.
// Run: node --test daemons/tests/log-token-usage.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HEADER, priceOf, tally, upsert } from '../../hooks/log-token-usage.mjs';
import * as logger from '../../hooks/log-token-usage.mjs';
import { transcriptPathFor } from '../auto-clear-transport.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const M = 1_000_000;
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
const record = (id, model, usage, timestamp = '2026-12-10T10:00:00Z') =>
  JSON.stringify({ type: 'assistant', timestamp, requestId: `req_${id}`, message: { id, model, usage } });

test('current models are priced at their own rates, cache writes by TTL', () => {
  close(priceOf('claude-opus-5-5', { input_tokens: M, output_tokens: M }), 24);
  close(priceOf('claude-opus-5-5', { cache_read_input_tokens: M }), 0.2);
  close(priceOf('claude-opus-5-5', { cache_creation_input_tokens: M }), 5);
  close(priceOf('claude-opus-5-5', { cache_creation_input_tokens: 2 * M, cache_creation: { ephemeral_5m_input_tokens: M, ephemeral_1h_input_tokens: M } }), 13);
  close(priceOf('claude-sonnet-5-5', { input_tokens: M, output_tokens: M, cache_read_input_tokens: M }), 12.1);
  close(priceOf('claude-fable-5-2', { input_tokens: M, output_tokens: M, cache_read_input_tokens: M }), 48.2);
  close(priceOf('claude-haiku-5-5', { input_tokens: 100_000, output_tokens: M }), 0.51);
  close(priceOf('claude-haiku-5-5', { input_tokens: 150_000, output_tokens: 1000 }), 0.0775);
  close(priceOf('claude-opus-5-5-20261101', { input_tokens: M }), 4);
});

test('a model with no price, or fast mode, is unpriced, never priced as another model', () => {
  assert.equal(priceOf('claude-opus-4-7', { input_tokens: M }), null);
  assert.equal(priceOf('claude-opus-5-6', { input_tokens: M }), null);
  assert.equal(priceOf('claude-opus-5-5', { input_tokens: M, speed: 'fast' }), null);
  // No row whose price was not checked on the live page, and no inherited key.
  assert.equal(priceOf('claude-opus-5', { input_tokens: M }), null);
  for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) assert.equal(priceOf(id, { input_tokens: M }), null, id);
});

test('one response written as several records counts once, with its last usage', () => {
  const sum = tally([[
    record('msg_A', 'claude-opus-5-5', { input_tokens: 1000, output_tokens: 10 }),
    record('msg_A', 'claude-opus-5-5', { input_tokens: 1000, output_tokens: 500 }, '2026-12-10T10:05:00Z'),
    record('msg_S', '<synthetic>', { input_tokens: 0, output_tokens: 0 }),
    'not json "usage"',
  ].join('\n')]);
  assert.equal(sum.calls, 1);
  assert.equal(sum.output, 500);
  assert.equal(sum.minutes, 5);
  assert.equal(sum.unpriced.size, 0);
});

test('the ledger keeps one row per session and adds a header to an old one', () => {
  const once = upsert('', 'sid-1', '| now | sid-1 | row one |');
  const twice = upsert(once, 'sid-1', '| later | sid-1 | row two |');
  assert.ok(twice.includes(HEADER));
  assert.equal(twice.split('\n').filter((line) => line.includes('| sid-1 |')).length, 1);
  assert.ok(twice.includes('row two'));
  const old = '# Token Usage Log\n\n| Date | Duration | Input | Output | Cache Read | Calls | Est. Cost |\n|---|---|---|---|---|---|---|\n';
  const migrated = upsert(old, 'sid-2', '| now | sid-2 | row |');
  assert.ok(migrated.indexOf(HEADER) > migrated.indexOf('| Date | Duration |'));
  assert.ok(migrated.trimEnd().endsWith('| now | sid-2 | row |'));
});

test('the hook finds the transcript under the config dir, includes sub-agents and rewrites its row', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-ledger-'));
  try {
    const project = path.join(tmp, 'project dir');
    const config = path.join(tmp, 'config');
    const sessionId = '0b9e2c1a-1111-4222-8333-444455556666';
    const env = { ...process.env, CLAUDE_CONFIG_DIR: config, AIGENT_ROOT: REPO, AIGENT_STATE_HOME_DIR: tmp, CLAUDE_PROJECT_DIR: project };
    const transcript = transcriptPathFor({ cwd: project, sessionId, env });
    assert.equal(transcript, path.join(config, 'projects', project.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`));
    fs.mkdirSync(path.join(path.dirname(transcript), sessionId, 'subagents'), { recursive: true });
    fs.writeFileSync(transcript, [
      record('msg_A', 'claude-opus-5-5', { input_tokens: 1000, output_tokens: 10 }),
      record('msg_A', 'claude-opus-5-5', {
        input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 200_000,
        cache_creation_input_tokens: 10_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 10_000 },
      }),
      record('msg_B', 'claude-opus-4-7', { input_tokens: 100, output_tokens: 100 }),
    ].join('\n'));
    fs.writeFileSync(path.join(path.dirname(transcript), sessionId, 'subagents', 'agent-a1.jsonl'),
      record('msg_C', 'claude-haiku-5-5', { input_tokens: 2000, output_tokens: 1000 }));
    // 0.134 for msg_A (input, output, cache read, 1-hour write) + 0.0007 for the sub-agent.
    const run = () => spawnSync('bash', [path.join(REPO, 'hooks', 'log-token-usage.sh')], {
      env, input: JSON.stringify({ session_id: sessionId, cwd: project, hook_event_name: 'SessionEnd' }), encoding: 'utf8',
    });
    for (let i = 0; i < 2; i += 1) assert.equal(run().status, 0);
    const ledger = fs.readFileSync(path.join(tmp, 'vault', 'memory', 'usage_log.md'), 'utf8');
    const rows = ledger.split('\n').filter((line) => line.includes(`| ${sessionId} |`));
    assert.equal(rows.length, 1, ledger);
    assert.match(rows[0], /\| 3 \| \$0\.13 \+ unpriced: claude-opus-4-7 \|$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an unreadable ledger is left as it is, and the ledger has one writer', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'));
  try {
    assert.equal(typeof logger.ledgerReadable, 'function', 'the logger checks the ledger before it writes');
    assert.equal(logger.ledgerReadable(path.join(dir, 'missing.md')), true, 'a missing ledger may be created');
    fs.writeFileSync(path.join(dir, 'usage_log.md'), '# Usage Log\n');
    assert.equal(logger.ledgerReadable(path.join(dir, 'usage_log.md')), true);
    // A directory at the ledger path cannot be read: the logger must not replace it with a fresh file.
    fs.mkdirSync(path.join(dir, 'locked.md'));
    assert.equal(logger.ledgerReadable(path.join(dir, 'locked.md')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const sync = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'sync-usage.sh'), 'utf8');
  assert.doesNotMatch(sync, /appendFileSync|writeFileSync/, 'sync-usage.sh writes no ledger line');
});
