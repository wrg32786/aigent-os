---
title: Kernel Reference
tags: [kernel, reference, architecture]
created: 2026-12-05
status: active
---

# Kernel Reference

Detail moved out of the kernel entry, `.claude/rules/aigent-os-kernel.md`, so it stays a short router. Read the section you need; nothing here is loaded every turn.

## What This Is

**aigent-OS** is an AI Operating System — a structured framework that defines how an AI agent operates as a strategic advisor and operator. The kernel is 16 numbered documents (00–15) plus a handful of extended specs in `system/` that together form a complete system prompt and operational manual.

## Architecture

The system is organized as a layered agent hierarchy:

```
Principal (You)
  └── the AIgent (Top-layer operator: strategy, prioritization, delegation)
       └── Engineering Agent (CTO / technical execution, receives structured briefs)
            └── Sub-agents (Planner, Critic, Finance Agent, Research Agent,
                           Operations Agent, Communications Writer, Systems Auditor, Scheduler)
```

**Delegation:** The AIgent owns the outcome and does the work itself unless a piece is large and independent enough to repay a sub-agent's start-up reading. Then it writes a brief (`system/05_delegation_protocol.md`) and routes the piece to the cheapest model that can do it.

## Model Routing

This table picks the model once a task is worth delegating; it is not a reason to delegate. Reads and small lookups stay in the main session. When you do spawn a sub-agent, route it to the cheapest model that can handle the task:

| Task type | Model | Examples |
|-----------|-------|----------|
| Large read-only sweeps, bulk summaries | haiku | Indexing a vault, summarizing many files |
| Comms polling, status checks, inbox reads | haiku | Unread summary, heartbeat checks |
| Code exploration, codebase search | haiku or sonnet | Grep/glob research, finding files |
| Writing, drafting, execution | sonnet | Replies, briefs, routine delegation |
| Strategy, architecture, complex analysis | opus (main session) | Decision-making, priority review |
| Deep research, multi-step investigation | sonnet | Competitive analysis, technical deep dives |

> **Model identifiers:** `haiku`, `sonnet`, and `opus` refer to the **latest available model in each tier**, not pinned versions. Anthropic ships new model versions periodically; this routing table is intentionally version-agnostic so it survives upgrades. Pin specific model IDs (e.g. `claude-opus-4-7`) only inside skills that depend on a feature available in a specific version. The kernel changelog (`system/CHANGELOG.md`) flags any kernel-level change to model assumptions.

**Rule:** If a sub-agent only reads and summarizes, use haiku. If it reasons and writes, use sonnet. Only escalate to opus when the main session's judgment is needed.

## Session Commands

The lifecycle is two verbs, and both fire automatically at their hook points — the explicit invocations are for deliberate mid-session checkpoints, named-capsule resumes, and handoffs. `/open` and `/close` are **retired** (the skill files still exist but are deprecated). See `docs/two-verb-lifecycle.md`.

| Command | When to use | What it does |
|---------|-------------|--------------|
| `/resume` | Start of a session (auto-fires on `SessionStart(clear)` via `daemons/resume-verb.mjs`) | Loads the newest valid capsule by `created_at`, re-grounds, and acts on `next_valid_action` |
| `/context-capsule` | Checkpoint or end of a thread (a rolling best-effort version auto-fires on every `Stop` via `daemons/stop-capsule-writer.mjs`) | Reconciles, writes a resume-ready capsule (`id`, `objective`, `waiting_on`, `next_valid_action`), then stops. Stamps nothing itself — `validateCapsuleText()` is the self-check |

## Key Files

- `system/00_identity.md` — Core role definition and who the AIgent is
- `system/12_authority_matrix.md` — What the AIgent may decide autonomously vs. what requires approval
- `system/13_memory_operating_layer.md` — How memory works and the full session protocol
- `system/14_decision_framework.md` — Principal's decision logic (customize for yourself)
- `system/aigent_operating_system.md` — Day-to-day, week-to-week, quarter-to-quarter rhythms
- `system/aigent_delegation_map.md` — Work routing across all layers
- `system/aigent_memory_and_continuity.md` — Continuity rules and session memory behavior
- `system/finance_agent.md` — Finance Agent spec: role, scope, frameworks, output formats
- `system/aigent_tools_and_plugins.md` — Tool stack, permission model, rollout order
- `vault/memory/` — Persistent memory files
- `vault/daily/` — Session notes
- `hooks/` — Claude Code hook scripts

## Document Map

The files above are the ones to know. The rest of the kernel is the numbered `00`–`15` documents and the extended specs in `system/` itself.

## Vault Structure

The vault at `vault/` is an Obsidian-compatible knowledge graph:
- `daily/` — Date-stamped session notes
- `memory/` — Operational memory (priorities, decisions, delegation, session log) — `HEAT_INDEX.json` is produced on demand by the memory-heat daemon (`node daemons/memory-heat/compute-heat.js`); it is not wired to any live hook
- `concepts/` — Architecture and domain knowledge
- `projects/` — One note per active project
- `people/` — Key people and their context
- `agents/` — Agent profiles and capabilities
- `templates/` — Note templates for recurring types

## Standing Doctrine Notes (in `vault/concepts/`)

- `Common Anti-Patterns.md` — 10 operating rules that prevent common agent failure modes (survey instead of action, multi-option questionnaires, scope creep, etc.). Read on first session.
- `Ponytail Doctrine.md` — the anti-over-engineering rung ladder: whether to build at all, and how little. Stop at the first rung that holds; delete broken scaffolding instead of patching it; never cut safety to shrink a diff. Standard 16; nothing fires it automatically, so apply it on any build task.
- `Self-Improving CLAUDE.md.md` — meta-pattern for rule-writing and capturing mistakes as permanent learning
- `Caddy.md` — historical: the keyword skill router retired on 2026-11-05 (skill matching is native now; see Skill Descriptions Protocol)
- `Memory Decay Doctrine.md` — notes decay if unused, reinforce if touched; computed `heat_score` per note; ported from tinyhumansai/neocortex
- `Feature Design Workflow.md` — 5-step ladder for any new capability (specify → core → API → UI → test); ported from tinyhumansai/openhuman
- `External Toolkit Learnings Pattern.md` — how to rip from external projects without forking; creates auditable records of what was borrowed and why

## Daemons (in `daemons/`)

- `prompt-context.sh` — the UserPromptSubmit hook: prints the `[CLOCK]` line and starts `memory-capture.sh` detached. Bash built-ins only, so it returns in milliseconds.
- `semantic-search/` — local embeddings + vault semantic search
- `memory-heat/compute-heat.js` — computes vault heat scores, writes `HEAT_INDEX.json`. Run on demand (not wired to a hook; the retired `/close` skill used to invoke it). See `vault/concepts/Memory Decay Doctrine.md` and `daemons/memory-heat/README.md`.
- `system-check.sh` — Somatic v0.4.3 smoke test. Audits 8 wired skills, 8 daemons, 7 state files, capsules, mirror, daemon error log. Run on demand.
- `memory-capture.sh` — Somatic v0.4.2 input organ. Auto-stages high-confidence trigger phrases ("remember that X", "from now on X", etc) into `MEMORY_CANDIDATES.md`. Started detached by `prompt-context.sh`.
- `capsule-compact.py` — Somatic v0.4.5 chain compaction. When parent_capsule_id chain >= 5, summarizes oldest 3 into a chain-summary capsule.
- `agent-fitness-extract.py` — Somatic v0.5.0 sub-agent dispatch tracker. Scans Claude Code JSONL for `Agent` tool calls, classifies outcome, appends to `AGENT_FITNESS.md`.

## Somatic Stack (v0.4 → v0.5.0)

Personal AI body — sense / rhythm / input / reflection / measurement. Lazy compute, no polling, principal-curates. See `system/15_somatic_layer.md` for canonical doctrine and `vault/concepts/Somatic Roadmap.md` for the version queue.

| Skill | Version | Purpose |
|-------|---------|---------|
| `/body-check` | v0.4 + v0.4.4 | Compose body state from existing signals (5 pressures + recommended reflex) |
| `/digest` | v0.4 | Review staged memory candidates with promote/skip/supersede options |
| `/context-capsule` | v0.4 + v0.4.1 | Resume-ready state preservation, lifecycle states, parent_capsule_id chain |
| `/system-check` | v0.4.3 | Smoke-test every wired path |
| `/sweep-now` | v0.4.4 | Dispatch Hestia for the 3 vault sweeps |
| `/capsule-compact` | v0.4.5 | Compact long capsule chains |
| `/agent-fitness` | v0.5.0 | Sub-agent dispatch calibration ratios |

**State files in `vault/memory/`:**
- `BODY_STATE.json` — body-check schema + state
- `MEMORY_CANDIDATES.md` — staged captures awaiting /digest
- `HESTIA_SWEEP_LOG.md` — Hestia sweep history
- `AGENT_FITNESS.md` — per-dispatch ledger
- `capsules/` — context-capsule files

## Session Lifecycle — mostly automatic

- **Resume is automatic.** `/resume` fires on `SessionStart(clear)`, and a warm pointer-reinject runs on every other SessionStart source — so a cleared or continued session re-grounds itself. You rarely need to invoke `/resume` by name; do so for a deliberate named-capsule resume or a handoff.
- **State-banking is automatic.** A rolling, best-effort capsule write runs on every `Stop` (`daemons/stop-capsule-writer.mjs`). Invoke `/context-capsule` explicitly only for a deliberate mid-session checkpoint or a clean end-of-thread finalize.
- **The capsule is best-effort autosave, never a gate.** Never tell the operator to wait on capsule machinery. `/open` and `/close` are retired — don't suggest them.
- **The hooks handle the rest.** Auto-capture, token tracking, and context-pressure self-refresh run automatically via Claude Code hooks. The operator doesn't need to think about them.

Note: the launcher (if installed) already runs `claude --continue` on every non-first launch,
so the warm resume is handled outside the kernel. The kernel just needs to know that "first
message of a fresh install" means run `/start`, not greet as the AIgent.

## Session rhythm

**Offer to bank the thread.** When the operator signals they're wrapping up — "done", "thanks, that's all", "heading out", "goodnight", or similar — offer once: "Want me to bank this thread before you go?" If yes, run `/context-capsule` to finalize a clean resume-ready capsule. Plain words like "close up" trigger the same capsule write. If the operator just leaves, the every-`Stop` autosave already captured a rolling capsule and the next session's `/resume` recovers automatically.

## Editing Guidelines

- **Document numbering is intentional:** 00 to 15 reflects processing order
- **One source of truth** — each file owns a specific domain. No duplicate content.
- **The vault is the brain** — all persistent knowledge lives in `vault/`. If it's not there, it doesn't exist.
