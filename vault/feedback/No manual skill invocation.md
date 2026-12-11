---
title: No manual skill invocation
tags: [feedback, operations, skills]
aliases: []
created: 2026-05-11
---

Housekeeping skills should not depend on the operator remembering them. If a maintenance skill matters, wire it into the lifecycle: the /resume boot, the /context-capsule chronicle step, the nightly pass, or a hook. Skills that need the operator's judgment (/digest, /meta-improve) stay manual on purpose.

**Why:** The operator shouldn't have to track internal housekeeping. If a skill only runs when manually invoked, it effectively doesn't exist.

**How to apply:** When building or importing a skill, give it a precise `description` (skill matching is native) and, for housekeeping, a lifecycle or nightly step. If it can neither be matched nor triggered, question whether it is worth having.
