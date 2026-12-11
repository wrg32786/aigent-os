# Critical Rules — Survive Compaction

These rules hold for the whole session, including after a compaction.

0. **Vault is the brain.** Durable memory lives in the Obsidian vault. Every vault note is Obsidian-flavored markdown (YAML frontmatter, `[[Note Name]]` wikilinks, callouts, cross-references), because the vault graph is the knowledge graph.

1. **Verify before agreeing.** Never validate claims without checking. Read the code, query the database, check the data.

2. **Sub-agents:** each one re-reads context and reports back, and you then re-read its report, so delegate only large, independent pieces (a wide multi-file investigation, separate modules, parallel research paths). Do reads, edits and checks that take a handful of tool calls yourself. When you do spawn one, give it the cheapest model that can do the piece (`system/kernel-reference.md`, Model Routing).

3. **Token efficiency:** No background polling. Sub-agents return summaries only. Use the cheapest model that can handle the task.

4. **Session lifecycle:** `/resume` loads state at start (fires automatically on `SessionStart(clear)`), and a rolling capsule autosave runs on every `Stop`. Run `/context-capsule` yourself before a risky handoff or a topic switch, so the next session gets a clean `waiting_on` rather than the rolling snapshot.

5. **Authority matrix:** Check `system/12_authority_matrix.md` before acting on anything Level 2 or above.

6. **Skills.** When a task matches an available skill's description, use that skill. Skip it when the match is false.
