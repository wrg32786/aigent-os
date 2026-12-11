// log-token-usage.mjs -- one ledger row per Claude Code session: tokens and an
// estimated cost at API rates, sub-agents included. hooks/log-token-usage.sh
// runs it on SessionEnd with the hook payload on stdin and the ledger path
// (<memory root>/usage_log.md) as its argument.
//
// The transcript is the one Claude Code wrote: the payload's transcript_path,
// else <config dir>/projects/<slug of the project dir>/<session>.jsonl, and the
// session's sub-agents under <session>/subagents/agent-*.jsonl beside it.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { transcriptPathFor } from '../daemons/auto-clear-transport.mjs';

const { atomicUpdate } = createRequire(import.meta.url)('../daemons/memory-hygiene/atomic-state.cjs');

// USD per million tokens, Anthropic first-party rates as of 2026-12. A cache
// write is 1.25x input for the 5-minute TTL and 2x for 1 hour. A model that is
// not listed here is reported as unpriced, never priced as another model.
export const PRICES = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, write5m: 10, write1h: 16 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, write5m: 5, write1h: 8 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, write5m: 2.5, write1h: 4 },
  // Haiku 5.5 bills a prompt over 100K tokens on a second card.
  'claude-haiku-5-5': {
    input: 0.1, output: 0.5, cacheRead: 0.01, write5m: 0.125, write1h: 0.2,
    over: { above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, write5m: 0.625, write1h: 1 },
  },
};

const n = (value) => (Number.isFinite(value) ? value : 0);

// Cost of one API response in USD, or null when its model has no price here.
export function priceOf(model, usage) {
  // Fast mode bills its own rates, which this table does not hold.
  const id = String(model).replace(/-\d{8}$/, '');
  // Own keys only: an id such as `constructor` must not reach Object.prototype.
  const card = usage.speed === 'fast' || !Object.hasOwn(PRICES, id) ? null : PRICES[id];
  if (!card) return null;
  const input = n(usage.input_tokens);
  const read = n(usage.cache_read_input_tokens);
  const write = n(usage.cache_creation_input_tokens);
  const write1h = n(usage.cache_creation?.ephemeral_1h_input_tokens);
  const rates = card.over && input + read + write > card.over.above ? card.over : card;
  // Without a TTL breakdown a cache write is the API's default 5-minute kind.
  return (input * rates.input + n(usage.output_tokens) * rates.output + read * rates.cacheRead
    + (write - write1h) * rates.write5m + write1h * rates.write1h) / 1e6;
}

// Totals over transcript texts. One API response is written as one record per
// content block, each carrying that response's usage, so responses are counted
// once by message id, keeping the last record's usage.
export function tally(texts) {
  const responses = new Map();
  let first = Infinity;
  let last = -Infinity;
  for (const text of texts) {
    for (const line of text.split('\n')) {
      if (!line.includes('"usage"')) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const message = record?.type === 'assistant' ? record.message : null;
      if (!message?.usage) continue;
      responses.set(message.id || record.requestId || record.uuid || Symbol('response'), message);
      const at = Date.parse(record.timestamp);
      if (at < first) first = at;
      if (at > last) last = at;
    }
  }
  const sum = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, unpriced: new Set(), minutes: 0 };
  for (const { model, usage } of responses.values()) {
    const input = n(usage.input_tokens);
    const output = n(usage.output_tokens);
    const read = n(usage.cache_read_input_tokens);
    const write = n(usage.cache_creation_input_tokens);
    // A synthetic record (an interrupted or local reply) carries no tokens and was no API call.
    if (input + output + read + write === 0) continue;
    sum.calls += 1;
    sum.input += input;
    sum.output += output;
    sum.cacheRead += read;
    sum.cacheWrite += write;
    const cost = priceOf(model, usage);
    if (cost !== null) sum.cost += cost;
    else sum.unpriced.add(`${String(model || 'unknown').replace(/[^A-Za-z0-9._:-]/g, '')}${usage.speed === 'fast' ? ' (fast)' : ''}`);
  }
  if (last > first) sum.minutes = Math.round((last - first) / 60000);
  return sum;
}

export const HEADER = '| Date | Session | Duration | Input | Output | Cache Read | Cache Write | Calls | Est. Cost |';
const RULE = '|------|---------|----------|-------|--------|------------|-------------|-------|-----------|';
const NEW_LOG = `---
title: Token Usage Log
tags:
  - memory
  - operations
aliases:
  - usage log
---

# Token Usage Log

One row per Claude Code session, sub-agents included, rewritten whenever that session ends again. Cost is an estimate at API rates; a model with no price in \`hooks/log-token-usage.mjs\` is listed as unpriced. Written by \`hooks/log-token-usage.sh\`.`;

const fmt = (value) => (value >= 1000 ? `${Math.round(value / 1000)}K` : String(value));

export function formatRow(sum, sessionId, now = new Date()) {
  const cost = `$${sum.cost.toFixed(2)}${sum.unpriced.size ? ` + unpriced: ${[...sum.unpriced].join(', ')}` : ''}`;
  return `| ${now.toLocaleString('sv-SE')} | ${sessionId} | ${sum.minutes > 0 ? `${sum.minutes}min` : '<1min'} | ${fmt(sum.input)} | ${fmt(sum.output)} | ${fmt(sum.cacheRead)} | ${fmt(sum.cacheWrite)} | ${sum.calls} | ${cost} |`;
}

// True when the ledger is absent or readable. The shared update helper reads any read
// error as "no file", which would replace an unreadable ledger with a fresh one.
export function ledgerReadable(ledger) {
  try { fs.readFileSync(ledger, 'utf8'); return true; } catch (error) { return error?.code === 'ENOENT'; }
}

// The ledger with this session's row replaced (or added) at the end. A ledger
// written before the Session column gets a new table header below its rows.
export function upsert(text, sessionId, row) {
  const lines = (text || NEW_LOG).replace(/\s+$/, '').split(/\r?\n/)
    .filter((line) => !line.startsWith('| ') || line.split(' | ')[1] !== sessionId);
  if (!lines.includes(HEADER)) lines.push('', HEADER, RULE);
  return `${lines.concat(row).join('\n')}\n`;
}

function main() {
  const ledger = process.argv[2];
  let payload = {};
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { /* no payload: fall back to the environment */ }
  const sessionId = payload.session_id || process.env.CLAUDE_SESSION_ID;
  const transcript = [payload.transcript_path, transcriptPathFor({ cwd: process.env.CLAUDE_PROJECT_DIR || payload.cwd, sessionId })]
    .find((candidate) => typeof candidate === 'string' && fs.existsSync(candidate));
  if (!ledger || !transcript || !ledgerReadable(ledger)) return;
  const stem = path.basename(transcript, '.jsonl');
  const agents = path.join(path.dirname(transcript), stem, 'subagents');
  let files = [transcript];
  try { files = files.concat(fs.readdirSync(agents).filter((name) => /^agent-.*\.jsonl$/.test(name)).map((name) => path.join(agents, name))); } catch { /* no sub-agents */ }
  const sum = tally(files.map((file) => fs.readFileSync(file, 'utf8')));
  if (!sum.calls) return;
  const id = stem.replace(/[^A-Za-z0-9._-]/g, '');
  const row = formatRow(sum, id);
  // Locked read-modify-write; on drift the upsert re-runs on the newer text, which keeps every other row.
  atomicUpdate(ledger, (text) => upsert(text || '', id, row), { allowDrift: true });
}

if (process.argv[1]?.endsWith('log-token-usage.mjs')) main();
