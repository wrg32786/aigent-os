---
name: capsule-compact
agent: none
description: "Compact capsule chains by summarizing older capsules. Use when manually compacting capsules or a context chain grows too long."
allowed-tools: Bash, Read
user-invocable: true
triggers:
  - capsule compact
  - compact chain
  - chain compaction
  - compact capsules
  - /capsule-compact
  - chain too long
---

# /capsule-compact

Run `python3 daemons/capsule-compact.py <head_capsule_id>` from the vault root.

The script:
1. Walks `parent_capsule_id` chain backward from the head
2. If chain length >= 5, summarizes the oldest 3 capsules into a single `chain-summary-<head>-<date>.md` capsule
3. Updates pointers: boundary capsule's parent → summary; summary's parent → original chain root's parent
4. Marks each compacted capsule with `compacted_into: <summary_id>` (they stay on disk for archeology)

## When to run

- Nothing reports the chain length for you. Run the script only when you mean to compact: at or above the threshold it writes at once.
- Manually before a session-heavy week
- After narrative-reconstruction archeology when the chain has grown unwieldy

## Defaults

- Threshold: 5 capsules
- Summarize-count: 3 oldest

Override via `--threshold N` and `--summarize-count N` flags.

## What it does NOT do

- Does not run by itself, at `/context-capsule` or anywhere else.
- Does not delete compacted capsules. Each gets `compacted_into:` marker.
- Does not LLM-summarize. Concatenates structured fields (objective, open_threads still live, held decisions).
- Does not walk forks. parent_capsule_id is strictly linear.

## Cross-links

- [[concepts/Somatic v0.4.5 Chain Compaction]] — spec
- [[concepts/context-capsule]] — base capsule schema
