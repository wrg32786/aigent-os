---
name: self-review
description: "Spawn a reviewer with specific verification questions. Use when the operator asks for a review, or before shipping a change whose failure would be costly and that no test covers."
---

# Self-Review

Run an explicit second-pair-of-eyes pass when the operator asks for one, or before shipping a costly change that no test covers. Quality of review depends on quality of question.

## When to RUN self-review

- The operator asks for a review
- A change whose failure would be costly (a hot path, data, money, security) and that the tests do not cover

For other changes, run the tests and the checks the task names in your own loop: a second agent re-reads the same code at full cost.

## When to SKIP self-review

- One-line edit, mechanical fix, obvious diff
- Pure rename or move with no logic change
- Code just written with full context, low blast radius
- Cost-benefit doesn't justify (review takes longer than the fix did)

If skipping, say so explicitly: "Skipping self-review — N-line trivial fix." Don't silently bypass.

## How to execute

### Step 1 — Set context (3-5 lines max)

State, in plain language:
- The bug / feature / what was asked
- The cause (what was actually wrong)
- The fix (what was actually changed)

### Step 2 — List specific changes

```
- path/to/file_one.ts:L123-L145 — replaced regex with structured parser
- path/to/file_two.ts:L56 — added null guard for empty corpus
- path/to/config.json — bumped diversity_threshold 0.6 → 0.75
```

### Step 3 — Ask 4-6 specific verification questions

**Bad asks (do not produce useful answers):**
- "Is this good?"
- "Does this look right?"
- "Any issues?"
- "Did I miss anything?"

**Good asks (concrete, falsifiable, named):**
- "Does the new keyword order ever cause a wrong branch in `routeRequest`?"
- "Does the diversity rule reach the model in the same prompt as the recent-titles list?"
- "Is the early return at line 47 still bypassing this check?"
- "If `recent_titles` is empty (first run), does the sort comparator return stable output?"
- "Does the schema migration handle the existing 12K `null` rows or only new inserts?"

Each question must:
- Reference a specific file:line or function name
- State the failure mode you're worried about
- Be answerable yes/no after a focused read

### Step 4 — Ask explicitly about edge cases, regressions, missed interactions

```
"Edge cases I'm uncertain about:
- What happens when input X is empty?
- Does this break callers Y and Z that I didn't read?
- Any regression on the prior fix from PR #N?"
```

### Step 5 — Request severity ratings + line references

```
"Please rate findings as HIGH / MEDIUM / LOW with concrete line references."
```

### Step 6 — Spawn the reviewer subagent

Use the Agent tool with a code-reviewer subagent_type (or equivalent). Pass the full context block (steps 1-5) as the prompt. Set model to whatever is appropriate for the review depth.

### Step 7 — Process findings

- **HIGH severity** → fix before declaring done
- **MEDIUM severity** → fix unless you have a specific reason not to. If skipping, document why.
- **LOW severity** → judgment call. Often fold into a follow-up note.
- **Reviewer misread** → trust your own reading, but re-verify before dismissing. A misread is a signal the code might need clarity.

The reviewer is a **second pair of eyes, not an authority.** Evaluate every suggestion. Blindly applying every note is as bad as ignoring them all.

## Output format

After review completes, append to your delivery message:

```
**Self-review:** {APPROVED — severity X} / {N findings applied} / {N deferred — listed below}
- {finding} → {fix applied OR reason deferred}
```
