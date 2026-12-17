#!/usr/bin/env bash
# Hook: PostToolUse — capture privacy-safe action metadata in the daily note.
# hooks/tool-tracker.js intentionally omits raw commands, content, and queries.

set -u
umask 077

ROOT="${AIGENT_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
TODAY="$(date +%Y-%m-%d)"
DAILY="$ROOT/vault/daily/$TODAY.md"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TRACKER="$SCRIPT_DIR/tool-tracker.js"

INPUT="$(cat 2>/dev/null)"
[[ -n "$INPUT" ]] || exit 0
[[ -f "$TRACKER" ]] || exit 0
command -v node >/dev/null 2>&1 || exit 0

CAPTURE="$(printf '%s' "$INPUT" | node "$TRACKER" 2>/dev/null)"
[[ -n "$CAPTURE" ]] || exit 0

mkdir -p "$(dirname "$DAILY")"

# The hook runs async, so two captures can land at once. Creating the file and adding the section
# header are check-then-write, so take a short lock around the write: a mkdir lock (works on Windows
# Git Bash, Linux and macOS bash 3.2). A lock older than a minute is left by a killed run: take it over.
# The lock is never awaited for long; a capture that cannot get it in about 5 s is skipped, not blocked.
LOCK="$DAILY.lock"
got=0
for _ in $(seq 1 50); do
  if mkdir "$LOCK" 2>/dev/null; then got=1; break; fi
  if [[ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]]; then rmdir "$LOCK" 2>/dev/null; continue; fi
  sleep 0.1
done
[[ "$got" == 1 ]] || exit 0
trap 'rmdir "$LOCK" 2>/dev/null' EXIT

if [[ ! -f "$DAILY" ]]; then
  cat > "$DAILY" <<EOF_NOTE
---
title: "$TODAY"
tags:
  - daily
date: $TODAY
---

# $TODAY

## Session Captures
$CAPTURE
EOF_NOTE
elif grep -q '^## Session Captures$' "$DAILY" 2>/dev/null; then
  printf '%s\n' "$CAPTURE" >> "$DAILY"
else
  printf '\n## Session Captures\n%s\n' "$CAPTURE" >> "$DAILY"
fi
