#!/usr/bin/env node
// model-tier-guard.mjs -- PreToolUse(Agent) check of the `model` argument on an
// Agent call against the declared tier of the named aigent-OS agent.
//
// system/09_subagent_manifest.md's "Model: Fast/Mid/Frontier" field and each
// vault/agents/<Name>.md's `model:` frontmatter scalar declare an agent's tier.
// This hook sees only the Agent call and the one agent directory it reads. It
// cannot see CLAUDE_CODE_SUBAGENT_MODEL or CLAUDE_CODE_SUBAGENT_MODEL_FORCE, or a
// nested, managed or CLI definition of the same name, any of which can decide
// the model the host actually runs.
//
// DEFAULT (advisory): an omitted model is silent, since the host usually runs
// the definition's own `model:`. An explicit, different model gets a specific,
// named correction as PreToolUse additionalContext (plain PreToolUse stdout
// never reaches the model) and the dispatch proceeds. This mirrors the repo's own
// suggest-don't-block doctrine (see vault/concepts/Suggestion Credibility.md,
// vault/concepts/Caddy.md -- both argue PreToolUse hooks that block on a guess
// destroy the signal channel with false-positive noise). It runs on every Agent
// call that names an agent it finds by name in the one directory it reads, and
// compares the model that call requests; a same-name definition elsewhere, or
// an environment override, is not seen.
//
// OPT-IN hard gate (mirrors precompact-flush.mjs's LIFECYCLE_PRECOMPACT_STRICT
// precedent): AIGENT_MODEL_GUARD=enforce turns an explicit, different model, or
// an omitted one, into decision:block + exit 2, so the call names the declared
// tier before the agent runs.
//
// Only acts on subagent_type values that resolve to an installed aigent-OS
// agent definition (.claude/agents/<name>.md at runtime; vault/agents/<name>.md
// as a dogfood/pre-install fallback for this source tree). Every other Agent
// dispatch -- Claude Code's own built-in types (general-purpose, Explore,
// Plan, ...), a fork's custom agents with no model: frontmatter -- passes
// through untouched: this hook only enforces a promise aigent-OS itself makes.

import { readFileSync, existsSync, readdirSync, writeSync } from 'node:fs';
import path from 'node:path';
import {
  inert, readStdin, logErr, scalar,
} from './lifecycle-common.mjs';

// Runtime installs get .claude/agents/; this repo's own source tree (and any
// fork exercising the hook before running install.sh) only has vault/agents/.
// First existing candidate wins -- the same precedence rule daemons/caddy.sh used (retired 2026-11-05)
// for its repo-index-vs-global-index lookup.
function agentDefDir(root) {
  for (const candidate of ['.claude/agents', 'vault/agents']) {
    const p = path.join(root, ...candidate.split('/'));
    if (existsSync(p)) return p;
  }
  return null;
}

function findAgentDef(root, subagentType) {
  const dir = agentDefDir(root);
  const wanted = String(subagentType || '').trim().toLowerCase();
  if (!dir || !wanted) return null;
  let entries;
  try { entries = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')); } catch { return null; }
  for (const file of entries) {
    let doc;
    try { doc = readFileSync(path.join(dir, file), 'utf8'); } catch { continue; }
    const name = scalar(doc, 'name');
    if (name && name.trim().toLowerCase() === wanted) {
      return { file, name, model: scalar(doc, 'model') };
    }
  }
  return null;
}

try {
  let payload = {};
  try { payload = JSON.parse(readStdin() || '{}'); } catch { /* non-JSON stdin */ }
  const root = process.env.AIGENT_ROOT || process.env.CLAUDE_PROJECT_DIR || payload.cwd || '';
  if (!root) process.exit(0);

  const input = (payload.tool_input && typeof payload.tool_input === 'object') ? payload.tool_input : {};
  const subagentType = typeof input.subagent_type === 'string' ? input.subagent_type : '';
  const requestedModel = typeof input.model === 'string' ? input.model.trim() : '';

  // Only enforce when the dispatch names one of OUR agents with a declared
  // tier -- a fork's own agents, or Claude Code's built-in types, are never
  // in scope for a promise aigent-OS itself never made about them.
  const def = findAgentDef(root, subagentType);
  if (!def || !def.model) process.exit(0);

  const enforce = process.env.AIGENT_MODEL_GUARD === 'enforce';
  if (requestedModel && requestedModel.toLowerCase() === def.model.toLowerCase()) process.exit(0); // matched
  // Advisory mode stays silent on an omitted model. Enforce mode denies it, as it always has.
  if (!requestedModel && !enforce) process.exit(0);

  const declared = `[MODEL-TIER] agent ${inert(def.name, 120)} is defined to run on model ${inert(def.model, 80)} `
    + `(${inert(def.file, 160)}); `;
  // In enforce mode an omitted model is denied too, so the only instruction offered is to pass the declared model.
  const reason = requestedModel
    ? `${declared}this dispatch overrides it with ${inert(requestedModel, 80)}. `
      + (enforce
        ? `Pass model ${inert(def.model, 80)} on this Agent call.`
        : `Drop the model argument from this Agent call, or pass ${inert(def.model, 80)}.`)
    : `${declared}this dispatch omits model, and enforce mode requires it. `
      + `Add model ${inert(def.model, 80)} to this Agent call before dispatching ${inert(def.name, 120)}.`;

  if (enforce) {
    // Mirrors precompact-flush.mjs's opt-in strict gate: benign by default,
    // a hard block only for operators who explicitly asked for the guarantee.
    try { writeSync(1, JSON.stringify({ decision: 'block', reason })); } catch { /* exit code still blocks */ }
    try { writeSync(2, reason + '\n'); } catch { /* ditto */ }
    process.exit(2);
  }

  // Plain PreToolUse stdout does not reach the model; additionalContext does.
  try {
    writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: reason } }));
  } catch { /* advisory only -- never fail the dispatch over a print */ }
} catch (e) {
  logErr(process.env.AIGENT_ROOT || process.env.CLAUDE_PROJECT_DIR || '', 'model-tier-guard', `outer: ${e?.stack || e}`);
}
process.exit(0);
