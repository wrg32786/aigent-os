---
name: digest
agent: none
description: "Review MEMORY_CANDIDATES.md with promote, skip, or supersede choices. Use when digesting staged memory or clearing its backlog. No automatic promotion."
allowed-tools: Read, Edit, Grep
user-invocable: true
triggers:
  - digest
  - digest candidates
  - review memory candidates
  - process candidates
  - promote candidates
  - clean memory backlog
  - memory candidates
---

# /digest

Background curation tier. Reviews staged candidates and asks the operator to:
- **promote** → write to suggested destination (concepts/, decisions/, etc.)
- **skip** → mark `status: skipped`, leave in ledger
- **supersede** → strike + replace an existing vault entry

## When to run

- After `/context-capsule` stages candidates
- When `/body-check` reports `memory_candidate_backlog > 10`
- Manually when the operator asks
- On the documented seven-day vault-maintenance cadence

## Behavior

1. Read `vault/memory/MEMORY_CANDIDATES.md` (or the documented `memory/`
   fallback). Take the table rows with status
   `staged` and the bullet lines tagged `[status: staged]`, outside code fences.
2. Group by `type` (decision / preference / doctrine / project / person / skill).
3. Surface each group to the operator: source phrase, suggested destination, confidence.
4. For each, the operator answers in one word: promote / skip / supersede / defer.
5. Apply the action. Update `status` and `digested_on` fields; on a tagged
   bullet line, change the tag to the new status.

NEVER auto-promote. Only act on the operator's word.
