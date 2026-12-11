---
title: API first not browser
tags: [feedback, operations, tools]
aliases: []
created: 2026-05-11
---

When a service has an API, use the API. Don't reach for browser-harness. Browser is for sites with no API. Apollo, Spotify, YouTube, Beehiiv — all have APIs. Use them.

Keep API keys out of the vault, the daily logs and the transcripts. The operator stores each key as an environment variable or in the OS credential store; record only the variable name in `reference/api-keys.md`, so the next session knows where to look.

**Why:** Recurring loop: the operator gives a key, the key gets used once inline, buried in daily log, next session the AIgent can't find it, falls back to browser, fumbles, asks again. Wastes time and patience every time.

**How to apply:**
1. First question for any external service task: does `reference/api-keys.md` name a variable for this service, and is it set?
2. If yes, use the API directly with curl.
3. If no, check if the service has an API (most do). Ask the operator once to store a key and tell you the variable name.
4. Use browser-harness only for sites with no API.
