#!/usr/bin/env bash
# statusline-ctx.sh — statusline wrapper: context-percentage writer.
#
# The writer half of the ctx-refresh contract. On every statusline refresh it
# persists the session's ground-truth context usage for
# its readers, such as daemons/capsule-nudge.mjs (the readPct contract:
#   ~/.claude/ctx-refresh/<session_id>.json  {"used_percentage": N, "ts": "..."}),
# then delegates the visible status line unchanged.
#
# Wired via .claude/settings.json:
#   "statusLine": { "type": "command", "command": "bash \"__AIGENT_ROOT__/daemons/statusline-ctx.sh\"" }
#
# Passive telemetry only — writes a number to a JSON file; injects nothing,
# changes no session behavior. When jq is absent, ctx-telemetry.mjs writes the
# same observable with Node instead of silently disabling pressure reporting.
#
# Display delegation: if ~/.claude/statusline-command.sh exists (the
# conventional home of an operator's own statusline script), the visible line
# is delegated to it unchanged — override the path with
# AIGENT_STATUSLINE_DELEGATE. Otherwise a minimal built-in line is shown
# (model name + ctx %).

INPUT=$(cat)

SENSOR_DIR="$HOME/.claude/ctx-refresh"
HAS_JQ=0
# Ours alone: only the jq path below assigns SID, so an inherited one must never reach the alert path (review round 8).
SID=""
RC=0
DELEGATE="${AIGENT_STATUSLINE_DELEGATE:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}/statusline-command.sh}"

if [ "${CTX_TELEMETRY_FORCE_NODE:-0}" != "1" ] && command -v jq >/dev/null 2>&1; then
  HAS_JQ=1
  # Only a string that is wholly a plain token: `.session_id // empty` printed a number as digits and a
  # string ending in a newline as its text once the shell stripped the newline (review round 7). The id is
  # taken JSON-quoted, so a newline or NUL stays escaped and fails the match; no jq regex, which a jq built
  # without Oniguruma lacks (review round 8).
  SID=$(printf '%s' "$INPUT" | jq -r 'if (.session_id | type) == "string" then (.session_id | @json) else empty end' 2>/dev/null)
  if [[ "$SID" =~ ^\"([A-Za-z0-9_-]+)\"$ ]]; then SID="${BASH_REMATCH[1]}"; else SID=""; fi
  PCT=$(printf '%s' "$INPUT" | jq -r '.context_window.used_percentage // empty' 2>/dev/null)

  # Refuse to build a path from a session id that isn't a plain token, and
  # refuse to splice a non-numeric value into the JSON literal below.
  [[ "$SID" =~ ^[A-Za-z0-9_-]+$ ]] || SID=""
  [[ "$PCT" =~ ^[0-9]+(\.[0-9]+)?$ ]] || PCT=""

  if [ -n "$SID" ] && [ -n "$PCT" ]; then
    mkdir -p "$SENSOR_DIR" 2>/dev/null
    TS=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    # Atomic write: tmp + mv so the sensor never reads a torn file.
    printf '{"used_percentage": %s, "ts": "%s"}\n' "$PCT" "$TS" > "$SENSOR_DIR/$SID.json.tmp" 2>/dev/null \
      && mv -f "$SENSOR_DIR/$SID.json.tmp" "$SENSOR_DIR/$SID.json" 2>/dev/null
    # Housekeeping: drop sensor files idle >7 days (session ids rotate on
    # /clear; old files are dead). Only *.json — the sensor's own *.state
    # files are its business, not ours.
    find "$SENSOR_DIR" \( -name '*.json' -o -name '*.alert' \) -mtime +7 -delete 2>/dev/null
  fi
elif command -v node >/dev/null 2>&1; then
  SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd)
  if [ -n "$SCRIPT_DIR" ]; then
    if [ -f "$DELEGATE" ]; then
      # A delegate is wired: write telemetry only here, the display block
      # below invokes the delegate once.
      printf '%s' "$INPUT" \
        | node "$SCRIPT_DIR/ctx-telemetry.mjs" --write-only >/dev/null 2>&1 \
        || true
    else
      # No delegate and no jq: ctx-telemetry.mjs's own CLI already writes
      # telemetry AND prints a built-in line (model + ctx %) — jq just isn't
      # here to do it, so let Node do both instead of only the write half.
      printf '%s' "$INPUT" | node "$SCRIPT_DIR/ctx-telemetry.mjs" 2>/dev/null || true
    fi
  fi
fi

# Display: delegate to an existing statusline script unchanged, if one is wired.
if [ -f "$DELEGATE" ]; then
  printf '%s' "$INPUT" | bash "$DELEGATE"
  RC=$?
elif [ "$HAS_JQ" -eq 1 ]; then
  # Minimal built-in fallback: model name + context usage. `|| true` so an
  # unparseable payload shows an empty line rather than a failing statusline.
  printf '%s' "$INPUT" | jq -r '
    [(.model.display_name // "Claude"),
     (if .context_window.used_percentage != null
      then "ctx \(.context_window.used_percentage | floor)%" else empty end)]
    | join(" | ")' 2>/dev/null || true
fi

# The PTY runner's alert when it cannot send the capsule request (pty-runner.mjs, _raiseRefreshAlert):
# one line, shown under whatever the display above printed. It goes away when the runner clears it.
# Printable ASCII only, so a file holding terminal controls (escape, OSC, bell) cannot reach the display;
# nothing at all when that leaves no text (review round 2). The session id comes from jq when it ran (its
# .session_id is the top-level key, last duplicate winning), else from the same parse in node, and only when
# some alert file exists at all, so a seat without alerts pays no extra process (review round 6). Either
# way it must match the runner's own character set before it names a path.
ALERT_SID=${SID:-}
# Only the file name is a pattern: the directory is quoted, so glob characters in $HOME match literally
# (review round 7).
if [ -z "$ALERT_SID" ] && [ "$HAS_JQ" -ne 1 ] && (CDPATH= cd -- "$SENSOR_DIR" >/dev/null 2>&1 && compgen -G '*.alert' >/dev/null 2>&1) \
  && command -v node >/dev/null 2>&1; then
  ALERT_SID=$(printf '%s' "$INPUT" | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{try{const v=JSON.parse(s).session_id;if(typeof v==="string"&&/^[A-Za-z0-9_-]+$/.test(v))process.stdout.write(v)}catch{}})' 2>/dev/null)
  [[ "$ALERT_SID" =~ ^[A-Za-z0-9_-]+$ ]] || ALERT_SID=""
fi
if [ -n "$ALERT_SID" ] && [ -f "$SENSOR_DIR/$ALERT_SID.alert" ]; then
  ALERT=$(head -c 200 < "$SENSOR_DIR/$ALERT_SID.alert" | LC_ALL=C tr -cd '\040-\176')
  ALERT=${ALERT#"${ALERT%%[! ]*}"}
  if [ -n "$ALERT" ]; then
    printf '⚠ %s\n' "$ALERT"
    # The host blanks the whole status line on a nonzero exit (Claude Code shows stdout only on status 0),
    # so the alert must survive a failing delegate (review round 9).
    RC=0
  fi
fi
exit "$RC"
