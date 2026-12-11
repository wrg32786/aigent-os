---
title: Token Usage Log
tags:
  - memory
  - operations
aliases:
  - usage log
---

# Token Usage Log

One row per Claude Code session, sub-agents included, rewritten whenever that session ends again. Cost is an estimate at API rates; a model with no price in `hooks/log-token-usage.mjs` is listed as unpriced. Written by `hooks/log-token-usage.sh`.

| Date | Session | Duration | Input | Output | Cache Read | Cache Write | Calls | Est. Cost |
|------|---------|----------|-------|--------|------------|-------------|-------|-----------|
