---
title: Rule Writing
tags: [kernel, meta, rules, skills]
created: 2026-12-05
status: active
---

# Rule Writing

How to write rules, skill descriptions and index entries, and where a learned rule goes. Moved out of the kernel entry, `.claude/rules/aigent-os-kernel.md`, which stays a router of 60 lines or fewer.

## META — How to Write Rules

When adding rules to `CLAUDE.md`, system docs, or vault concept notes, follow these principles. This section exists so the AI can maintain quality as the framework grows.

**Core Principles (Always Apply):**
1. **Say when the rule applies, and why.** Give the condition, the action and the reason at normal volume. Keep "never" for the few hard limits, each with its reason; capitals and "ALWAYS" make the model apply a rule where it does not fit.
2. **Lead with why** — Explain the problem before the solution (1–3 bullets max)
3. **Be concrete** — Include actual commands, paths, or code
4. **Minimize examples** — One clear point per code block
5. **Prose for behavior, bullets for lists.** Keep a rule and its reason in one sentence; use bullets for lists of separate items.

**Optional Enhancements (Use Strategically):**
- ❌/✅ examples — Only when the antipattern is subtle
- "Warning Signs" section — Only for gradual mistakes
- "General Principle" callout — Only when abstraction is non-obvious

**Anti-Bloat Rules:**
- Don't add "Warning Signs" to obvious rules
- Don't show bad examples for trivial mistakes
- Don't write paragraphs when bullets work
- If a new rule duplicates an existing one, update the existing — don't add another

**Obsidian Conventions (vault content only):**
- Every vault note has YAML frontmatter (title, tags, created)
- Use `[[wikilinks]]` for cross-references, not plain text references
- Use `> [!abstract]` and `> [!info]` callouts for a note's summary or source; keep `> [!danger]` for real hazards such as data loss or secrets
- New rules in `vault/concepts/` should backlink to related notes — the graph is the knowledge

See [[Self-Improving CLAUDE.md]] in the vault for the full rationale.

## Skill Descriptions Protocol

Claude Code matches skills natively: every session gets each installed skill's name and `description`, and the model invokes the skill whose description fits the task. The listing has a shared character budget, so a long or vague description can be dropped from view, and a skill with no usable description is effectively invisible. (Caddy, the keyword hook that used to route prompts to skills, was retired on 2026-11-05: it was slow enough to be cancelled on nearly every prompt.)

**When you build or edit a skill:**
1. Write the `description` as: what it does in a few words, then "Use when" and the concrete situations and phrases that should trigger it. Lead with the most distinctive words.
2. Keep it short: about 200 characters. Long descriptions are what push other skills out of the listing.
3. Test: in a new session, give a prompt that should match and confirm the skill is invoked.

**Skill use:** when a task matches an available skill's description, use that skill; skip it when the match is false.

## Import Wiring Protocol

When adding new vault notes that should be surfaced by the system, update the relevant index files:

1. **New concepts** → add a one-line entry to `vault/concepts/MAP.md` under the appropriate cluster
2. **New reference files** → add to `vault/memory/MEMORY.md` index under the relevant section
3. **New agents** → add the def (with `name:` + `tools:` frontmatter) to `vault/agents/` and cross-reference it in `vault/agents/Pantheon.md`. `install.sh` registers every such def into `.claude/agents/` on install — that is the only place Claude Code loads *dispatchable* subagents from, so this is the step that makes delegation actually work. After adding one to a live install, copy it into `.claude/agents/` (or re-run `install.sh`) before it can be spawned.
4. **New skills** → write a precise `description` (see Skill Descriptions Protocol above) + add to skills index if one exists

**Rule:** A note that isn't wikilinked from at least one hub note is an orphan. The graph is only as useful as its edges. Every new note should have at least one backlink from an existing hub.

## Self-Improvement Prompt

When the AI makes a mistake, after correcting it, the user can trigger a permanent learning cycle with one sentence:

> **"Reflect on this mistake. Abstract and generalize the learning. Write it to CLAUDE.md."**

This instructs the AI to:
1. **Reflect** — analyze what went wrong and why (full context is in working memory)
2. **Abstract** — extract the general pattern, not the specific instance
3. **Generalize** — create a decision framework for similar future situations
4. **Write** — add the rule following the META rules above

**Where the rule goes:**
- **Operational mistakes** (wrong tool, missed context, bad routing) → the root `CLAUDE.md`. It is the operator's file, and a reinstall never changes it. Never `.claude/rules/aigent-os-kernel.md`, which a reinstall replaces
- **Domain knowledge** (project facts, architectural decisions, standing rules) → create or update a note in `vault/concepts/` with wikilinks to related notes
- **Behavioral patterns** (things the AI should always/never do) → also the root `CLAUDE.md`. Never `system/02_operating_standards.md` or any other `system/` file: a reinstall restores the shipped copy and the rule is lost

The meta-rules above ensure quality compounds rather than degrades as the document grows. Credit: pattern adapted from aviadr1/claude-meta.
