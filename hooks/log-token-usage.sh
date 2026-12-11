#!/bin/bash
# Hook: SessionEnd. Writes this session's token usage and estimated cost to the usage log,
# one row per session. hooks/log-token-usage.mjs does the work; it reads the hook payload on stdin.

VAULT="${AIGENT_ROOT:-.}"
# The usage log lives in the seat's memory root, resolved by the one resolver
# every hook uses. A broken declaration is reported and nothing is written.
. "$VAULT/daemons/memory-root.sh"
if ! MEMORY_ROOT="$(aigent_memory_root "${AIGENT_STATE_HOME_DIR:-$VAULT}" 2>&1)"; then
  printf '%s\n' "$MEMORY_ROOT" >&2
  exit 0
fi
mkdir -p "$MEMORY_ROOT"
node "$VAULT/hooks/log-token-usage.mjs" "$MEMORY_ROOT/usage_log.md"
exit 0
