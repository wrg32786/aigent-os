---
title: Model-Tier Routing Enforcement
tags: [doctrine, routing, agents, model-tier]
aliases: [model-tier-guard, routing enforcement]
created: 2026-07-24
---

# Model-Tier Routing Enforcement

> [!abstract] Core idea
> `system/09_subagent_manifest.md`'s "Model: Fast/Mid/Frontier" field and each `vault/agents/<Name>.md`'s `model:` frontmatter scalar declare an agent's tier. `daemons/model-tier-guard.mjs` checks the `model` argument of an `Agent` tool call against that tier. It sees only the call and the agent directory it reads, so it does not hold every sub-agent to its tier (see "What this does not claim").

## What it does

A `PreToolUse` hook, matcher `Agent`. On every sub-agent dispatch it:

1. Reads `tool_input.subagent_type` and resolves it against an installed agent definition: `.claude/agents/<name>.md` at runtime (what `install.sh` copies from `vault/agents/`), or `vault/agents/<name>.md` as a source-tree fallback for this repo's own dogfood use before install.
2. If the name doesn't match one of ours, it exits silently. This hook only enforces a promise aigent-OS itself makes about its own named instruments; a fork's custom agents, or Claude Code's own built-in types (`general-purpose`, `Explore`, `Plan`, …), are never in scope.
3. If it matches, it compares the matched agent's `model:` frontmatter scalar against `tool_input.model`. In the default advisory mode an omitted `model` is silent, because the host usually runs the definition's own `model:`; in `enforce` mode it is denied. A match is silent. An explicit, different override gets a named, specific correction: which agent, which tier it's defined to run at, what file that's declared in, and what this dispatch actually sent. The correction is delivered as `PreToolUse` JSON `hookSpecificOutput.additionalContext`, because plain `PreToolUse` stdout never reaches the model.

## Default posture: advisory, not blocking

The default behavior adds the correction to the model's context and lets the dispatch proceed. This is a deliberate match to doctrine already in this repo (`vault/concepts/Suggestion Credibility.md`, `vault/concepts/Caddy.md`): a `PreToolUse` hook that blocks on every guess trains operators to ignore it the first time it fires wrong, destroying the signal channel. It runs on every `Agent` call, against the definition it finds by name in the one directory it reads and the model that call requests; it is not a static rule read once at session start.

Operators who want a hard guarantee opt in:

```bash
AIGENT_MODEL_GUARD=enforce
```

With `enforce` set, an explicit, different model or an omitted one becomes `decision:block` + exit 2, and the reason says only to pass the declared model; the dispatch is refused until the call names the declared tier. This mirrors `daemons/precompact-flush.mjs`'s `LIFECYCLE_PRECOMPACT_STRICT` precedent: benign by default, a hard gate only for the operator who explicitly asked for it.

## What this does not claim

The guard reads only immediate `.md` files in one agent directory (`.claude/agents/`, else `vault/agents/`), so it does not resolve nested, managed or CLI definitions, which the host can prefer over a project definition of the same name. It cannot see `CLAUDE_CODE_SUBAGENT_MODEL` or `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`. With `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` set, Claude Code ignores the definition's `model:` and runs sub-agents on `CLAUDE_CODE_SUBAGENT_MODEL`, or on the main conversation's model when only the force variable is set (the built-in Explore sub-agent then keeps its listed model). A fork, and a skill that runs in a sub-agent with `model: inherit`, still run on their parent conversation's model. So a dispatch the guard passes can still run on another tier.

Names, models and file names are printed as written, after the guard's own quoting and length limit, so a definition holding invisible direction-control characters is shown as written, and two such names can look alike.

`enforce` mode and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE` do not work together. While the force variable is on, Claude Code does not let Claude pass a `model` when it starts a sub-agent, so dispatches omit `model`. Enforce mode denies each one it can match to a definition in the one directory it reads, without descending into subfolders, that also declares a `model:`. Its denial asks for a model that cannot be passed. A matched definition with no `model:` passes silently, and so does any other dispatch, including one to a nested definition the host does resolve. Set one or the other, not both.

This hook enforces routing for Agent-tool dispatches inside a single Claude Code session. It does not extend to Model B/C deployments from `docs/creating-agents.md` (separate Claude Code instances, scheduled/webhook agents); those have no `Agent` tool call for a hook to see. It also cannot rewrite `tool_input` itself: Claude Code's `PreToolUse` hooks can allow, block, or annotate a call, not silently mutate its parameters. "Enforcement" here means only that, with `enforce` set, an `Agent` call that names an aigent-OS agent must carry that agent's declared tier as its `model` argument. It does not mean the sub-agent runs on that tier, and a wrong dispatch is never repaired behind the scenes.

## Testing

`daemons/tests/model-tier-guard.test.mjs`: matched, mismatched and omitted-model cases (an omitted model is silent in advisory mode and denied in enforce mode, and following an enforce denial's instruction passes), the `additionalContext` JSON shape, both installed (`.claude/agents/`) and source-tree (`vault/agents/`) resolution paths, the `enforce` opt-in, and the unmatched-subagent-type pass-through. Wired into CI (`.github/workflows/ci.yml`, "Model-tier routing-guard tests").
