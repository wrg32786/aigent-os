# Getting Started with aigent-OS

## Prerequisites

Required for the default managed install:

1. **Claude Code** in the CLI, desktop app, or an IDE integration.
2. **Bash** for installation and hook scripts.
3. **Node.js 18 or newer** for the managed Auto-Refresh runner and semantic search.

Optional:

- **Python 3** for runtime-state computation and selected daemons.
- **Obsidian** for visual navigation of the vault.

Use `--no-deps` only for an explicit unmanaged fallback without the managed PTY transport.

The Markdown kernel and normal vault workflow do not require a database or server.

## Installation modes

The installer supports two explicit modes.

### Activate the downloaded checkout in place

Open a terminal in the downloaded `aigent-os` directory and run:

```bash
bash install.sh
```

This leaves the source tree in place, installs and verifies the managed Auto-Refresh dependencies, configures `.claude/`, and wires the `aigent` command plus the platform launcher.

To deliberately skip Node dependencies and use the unmanaged fallback:

```bash
bash install.sh --no-deps
```

### Install into another working directory

```bash
bash install.sh --target /path/to/your/project
```

A positional target remains supported:

```bash
bash install.sh /path/to/your/project
```

Flags may appear before or after the target:

```bash
bash install.sh --no-deps --target /path/to/your/project
bash install.sh /path/to/your/project --no-deps
```

Preview the installation without changing anything:

```bash
bash install.sh --target /path/to/your/project --dry-run
```

Run `bash install.sh --help` for the complete command reference.

## What the installer changes

For an external target, the installer:

- Copies missing files from `system/`, `vault/`, `skills/`, `hooks/`, `daemons/`, `scripts/`, `docs/`, `memory/`, `evals/`, and `launcher/` without overwriting existing files in those trees.
- Writes the kernel entry to `.claude/rules/aigent-os-kernel.md`, replaced whole on every install, and creates `CLAUDE.md` from a short template if you have none. `CLAUDE.md` is yours after that.
- Installs runtime skills under `.claude/skills/` and dispatchable agents under `.claude/agents/` without replacing same-named user definitions.
- Creates or deep-merges `.claude/settings.json`. Existing scalar settings are preserved except the managed aigent-OS root variables, which are refreshed to the current target path.
- Preserves invalid existing settings and writes the proposed aigent configuration to `.claude/settings.aigent.json` for manual repair.
- Creates `.aigent/state.json` for machine-readable first-run state.
- Adds a marked generated-state block to `.gitignore`.
- Checks the semantic search and managed PTY dependency trees. A working tree is left alone; anything else is built and proven in a separate folder before it replaces the old one.
- Wires `aigent` into the user's PATH and creates the platform app/shortcut where supported, unless `--no-launcher` was supplied or the target resolves under the system temp directory (treated the same as `--no-launcher`, so a scratch install never repoints a machine's real front door).

The npm step can use the network. Launcher wiring writes the user-level PATH/profile or platform shortcut; the remaining installer work stays inside the target directory.

Rerunning the installer is safe and idempotent for managed configuration. It replaces the kernel entry, refreshes the marked `.gitignore` block, merges settings, and preserves existing framework and user files. It is deliberately conservative rather than pretending every customized installation can be upgraded by blindly overwriting files.

## First session

Open a new terminal and run:

```text
aigent
```

The installed front door starts Claude inside the managed runner. On the first launch it invokes `/start`, which owns first-run detection and onboarding, records setup progress in `.aigent/state.json`, learns the operator's context, produces a first usable artifact, and marks setup ready only after durable writes succeed.

Use `/setup` later for deeper configuration or to revise identity, priorities, authority boundaries, decision logic, projects, people, or agent definitions.

## Normal session flow

The lifecycle is two verbs, and both fire automatically at their hook points; you rarely invoke them by name. See [`two-verb-lifecycle.md`](two-verb-lifecycle.md).

1. **`/resume`** loads the newest valid capsule by `created_at`, re-grounds on recent context and open threads, and acts on `next_valid_action`. It auto-fires on `SessionStart(clear)` via `daemons/resume-verb.mjs`; a warm reinject (showing the newest active capsule) runs on every other SessionStart source.
2. **Work normally.** Skills and hooks route tasks, capture privacy-safe action metadata, and update durable notes when appropriate. A rolling, best-effort capsule autosave runs on every `Stop` (`daemons/stop-capsule-writer.mjs`).
3. **`/context-capsule`** reconciles and writes a resume-ready capsule, then stops; invoke it for a deliberate mid-session checkpoint or a clean end-of-thread finalize. The autosave already covers the case where you just walk away.

`/open` and `/close` are **retired** (the skill files remain but are deprecated). The installed `aigent` front door is the default: it watches context pressure, requests and verifies one capsule, submits one clear, binds the fresh SessionStart identity, and sends one resume wake. `/context-capsule`, `/clear`, and `/resume` remain available for deliberate manual use, but they are not the normal operating path.

## State layout

There are two memory trees, and both are actively written across sessions. They are not a clean "operator vs framework" split (an earlier version of this doc claimed root `memory/` was framework-index-only; that was inaccurate).

### `vault/memory/`: the operator's flat ledgers

```text
vault/
  daily/                         Date-stamped session notes
  projects/                      Project notes
  people/                        People and role context
  concepts/                      Durable doctrine and reusable knowledge
  agents/                        Human-readable agent definitions
  memory/                        Flat Markdown/JSON ledgers: no subdirectories:
    ACTIVE_PRIORITIES.md  DECISION_LOG.md  DECISION_OUTCOMES.md
    DELEGATION_TRACKER.md  SESSION_LOG.md  HONESTY_LEDGER.md
    MEMORY_CANDIDATES.md  BODY_STATE.json  AGENT_FITNESS.md  …
    capsules/                    Resume-ready capsules (created at runtime)
```

### root `memory/`: framework indexes + the cognitive/runtime layer

```text
memory/
  SKILL_LEDGER.md  SKILL_GAPS.md  SKILL_CHAINS.md    skill and capability-expansion indexes
  facts/                                             Temporal fact ledger (facts.jsonl)
  runtime/                                           Cognitive layer, written every session:
    ACTIVE_STATE.json  SELF_MODEL.json  GOAL_STACK.json  BELIEF_STATE.jsonl
    LESSONS.jsonl  PROCEDURES.jsonl  DREAM_LOG.md  STATE_EVENTS.jsonl
    improvements/                                    /meta-improve candidate reports
```

Root `memory/` is not a passive index area: daemons plus the `/dream`, `/meta-improve`, `/status`, and `/reconcile` skills all read and write `memory/runtime/` every session.

> [!warning] Known path inconsistency (code issue, not a doc issue)
> `daemons/runtime/update-active-state.py` writes `ACTIVE_STATE.json` to `vault/memory/runtime/`, but every reader (`/status`, `/reconcile`) reads it from root `memory/runtime/`, which is the only populated copy on disk. This split should be reconciled to one canonical path; it is tracked separately from this docs pass.

### Generated local state

`.aigent/` contains installation state, close markers, caches, and backups. It is excluded from version control by default.

## Customization

Start with:

- `system/00_identity.md` for role and operating posture.
- `system/12_authority_matrix.md` for autonomy and escalation boundaries.
- `system/14_decision_framework.md` for personal decision logic.
- `vault/memory/ACTIVE_PRIORITIES.md` for current focus.

Use the setup skills rather than editing every file manually unless direct editing is preferable. Every important state remains readable Markdown or JSON.

## Diagnostics

Run:

```bash
bash scripts/doctor.sh
```

To inspect another installation:

```bash
bash scripts/doctor.sh /path/to/install
```

Common checks:

- **Hooks are missing:** inspect `.claude/settings.json`, then restart Claude Code because hook configuration loads at session start.
- **Settings are invalid:** repair the existing file using `.claude/settings.aigent.json` as the proposed aigent block.
- **Semantic search is unavailable:** verify Node.js 18 or newer, then rerun `install.sh`. It repairs the dependency tree in a separate folder and keeps a working tree in place.
- **Runtime state appears empty:** run `python3 daemons/runtime/update-active-state.py --print-vault` and confirm it resolves to the project's `vault/` directory.
- **Setup repeats:** inspect `.aigent/state.json`, `.aigent/first-run-done`, and `memory/about-you.md` for an interrupted first-run write.

## Security

Read [`install-security.md`](install-security.md) before installing into a sensitive project. Hooks run with the user's permissions, and the vault can contain private operational context. Use full-disk encryption when the threat model requires encryption at rest, and never commit `.aigent/` or generated embedding indexes.

## Get guidance

Want help putting this to work? The AIgent Academy on Skool offers guidance, courses and a community of builders. Membership comes with a guarantee: you have a business in 90 days or your money back. See the [terms](https://theaigent.co/terms). The full walkthrough is in [The AIgent Academy](https://www.skool.com/the-aigent-academy/about?ref=gh-aigent-os).
