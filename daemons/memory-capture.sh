#!/bin/bash
# memory-capture.sh — Somatic v0.4.2 input organ
# Reads prompt text from stdin, matches high-confidence memory-authoring phrases,
# appends staged candidates to memory/MEMORY_CANDIDATES.md.
#
# Called detached from daemons/prompt-context.sh (the UserPromptSubmit hook), which shows this
# script's stdout to the session on the next prompt. Best-effort: failure never reaches the prompt.
# Errors route to DAEMON_ERR_LOG.
#
# Spec: [[concepts/Somatic v0.4.2 Memory Capture]]
# Doctrine: [[feedback/Silent successes hide failures]] — no 2>/dev/null without recovery sink.

DAEMON_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="${AIGENT_ROOT:-$(cd "$DAEMON_DIR/.." && pwd)}"
# Memory root: resolved by daemons/memory-root.cjs, the one resolver every core
# reader and writer shares (declared in .aigent/state.json, default vault/memory).
# A broken declaration is reported on stderr and this best-effort script exits
# without writing anywhere.
. "$DAEMON_DIR/memory-root.sh"
MEMORY_ROOT="$(aigent_memory_root "${AIGENT_STATE_HOME_DIR:-$ROOT}" 2>&1)" \
  || { printf '%s\n' "$MEMORY_ROOT" >&2; exit 0; }
CANDIDATES="$MEMORY_ROOT/MEMORY_CANDIDATES.md"
DAEMON_ERR_LOG="$MEMORY_ROOT/.daemon-errors.log"
TIER2_OBS_LOG="$MEMORY_ROOT/.tier2-observations.log"

INPUT=$(cat 2>/dev/null)
[ -z "$INPUT" ] && exit 0

# Pass vars via env — NOT string interpolation — so quotes/special chars in
# prompt can't break the Python heredoc. Single-quoted 'PYEOF' prevents all
# shell expansion inside.
INPUT="$INPUT" \
CANDIDATES="$CANDIDATES" \
DAEMON_ERR_LOG="$DAEMON_ERR_LOG" \
TIER2_OBS_LOG="$TIER2_OBS_LOG" \
python3 <<'PYEOF' 2>>"$DAEMON_ERR_LOG"
import json, os, re, sys
from datetime import datetime, timezone, timedelta

prompt = os.environ.get("INPUT", "")
# prompt-context.sh passes on the whole UserPromptSubmit JSON event; match only the typed
# prompt, or the JSON strip below removes the event and nothing is ever staged.
# A direct caller's plain text is used as is.
try:
    event = json.loads(prompt)
    if (isinstance(event, dict) and event.get("hook_event_name") == "UserPromptSubmit"
            and isinstance(event.get("prompt"), str)):
        prompt = event["prompt"]
except (ValueError, RecursionError):
    pass
candidates_path = os.environ.get("CANDIDATES", "")
err_log = os.environ.get("DAEMON_ERR_LOG", "")
tier2_obs_log = os.environ.get("TIER2_OBS_LOG", "")

# ── Git-Bash → Windows path translation ────────────────────────────────────
# Git-Bash on Windows gives /c/Users/... — Python on Windows needs C:/Users/...
def fix_path(path):
    if os.name == "nt" and len(path) > 2 and path[0] == "/" and path[2] == "/" and path[1].isalpha():
        return path[1].upper() + ":" + path[2:]
    return path

candidates_path = fix_path(candidates_path)
err_log = fix_path(err_log)
tier2_obs_log = fix_path(tier2_obs_log)

LINE_BREAKING = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]")

def single_line(value):
    """Remove every character that can create or control a rendered line."""
    return re.sub(r"[ \t]+", " ", LINE_BREAKING.sub(" ", str(value or ""))).strip()

def bounded(value, limit):
    """Single-line data with announced, rather than silent, truncation."""
    text = single_line(value)
    if len(text) > limit:
        omitted = len(text) - limit
        text = f"{text[:limit]}…[+{omitted} chars]"
    return text

def markdown_inert(value, limit=240):
    """A quoted, bounded table cell that cannot introduce a column or line."""
    return json.dumps(bounded(value, limit), ensure_ascii=True).replace("|", r"\u007c")

def log_err(msg):
    """Append error to daemon log before raising/returning."""
    try:
        with open(err_log, "a", encoding="utf-8") as f:
            ts = datetime.now(timezone.utc).isoformat()
            f.write(f"[memory-capture] {ts} {markdown_inert(msg, 500)}\n")
    except Exception:
        pass  # err_log itself unavailable — last resort: stderr
    print(f"[memory-capture] {markdown_inert(msg, 500)}", file=sys.stderr)

def log_tier2_obs(pattern_name, confidence, trigger_text, banked):
    """Append one observation line to .tier2-observations.log (best-effort)."""
    if not tier2_obs_log:
        return
    try:
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        snippet = markdown_inert(trigger_text, 80)
        banked_str = "yes" if banked else "no"
        line = (
            f"{ts} | {markdown_inert(pattern_name, 80)}"
            f" | {markdown_inert(confidence, 40)} | {snippet} | banked={banked_str}\n"
        )
        with open(tier2_obs_log, "a", encoding="utf-8") as f:
            f.write(line)
    except Exception as e:
        log_err(f"tier2_obs_write_failed err={e}")

# ── Excluded phrases — these are skill invocations, not memory-authoring ───
EXCLUDED = re.compile(
    r"^\s*/digest"
    r"|review\s+candidates?"
    r"|stage\s+memory"
    r"|promote\s+(candidate|memory|note)",
    re.IGNORECASE
)
if EXCLUDED.search(prompt):
    sys.exit(0)

# ── Strip non-human input ─────────────────────────────────────────────────
# The prompt includes tool output, agent responses, code blocks, JSON, XML.
# These are NOT the operator's words. Strip them before matching to avoid false positives.
import html
# Pasted text sits between <pasted_content id="X"> and </pasted_content id="X"> lines.
# Strip from each opening tag to the close with the same id, so a closing tag inside
# the paste cannot end the strip early; no such close, the last close; none, the rest.
PASTE_OPEN = re.compile(r'<pasted_content\b[^>\n]*?\bid="([^"\n]*)"[^>\n]*>')
def strip_pastes(text):
    kept, pos = [], 0
    while True:
        m = PASTE_OPEN.search(text, pos)
        if not m:
            kept.append(text[pos:])
            return "".join(kept)
        kept.append(text[pos:m.start()])
        close = f'</pasted_content id="{m.group(1)}">'
        end = text.find(close, m.end())
        if end >= 0:
            pos = end + len(close)
            continue
        last = text.rfind("</pasted_content", m.end())
        gt = text.find(">", last) if last >= 0 else -1
        if gt < 0:
            return "".join(kept)
        pos = gt + 1
prompt = strip_pastes(prompt)
# The unanchored patterns below take time that grows with the square of the length,
# so cap what reaches them: memory phrases are short and a stem is bounded to 200.
# shortcut: text past the cap is never matched; raise it if long typed prompts carry rules.
PROMPT_CAP = 2000
prompt = prompt[:PROMPT_CAP]
prompt = html.unescape(prompt)
# Remove XML/HTML tags and their content (tool results, system reminders)
prompt = re.sub(r"<[^>]+>.*?</[^>]+>", "", prompt, flags=re.DOTALL)
prompt = re.sub(r"<[^>]+/>", "", prompt)
# Remove fenced code blocks
prompt = re.sub(r"```[\s\S]*?```", "", prompt)
# Remove inline code
prompt = re.sub(r"`[^`]+`", "", prompt)
# Remove JSON-like fragments (agent output often has trailing "}")
prompt = re.sub(r"\{[^{}]*\}", "", prompt)
# Remove lines starting with | (markdown tables — usually agent output)
prompt = re.sub(r"^\|.*$", "", prompt, flags=re.MULTILINE)
# If nothing left after stripping, exit
if not prompt.strip():
    sys.exit(0)

# ── Trigger pattern table ───────────────────────────────────────────────────
# Two tiers:
#   Tier 1 (original): explicit memory-authoring phrases. High precision.
#   Tier 2 (v0.5.3 addition): correction patterns. How operators really give feedback.
#     These fire on correction-y signals WITHOUT requiring trigger keywords.
#     Calibrated to capture what was missed in S31d:
#       - "em-dashes signal AI writing — drop them"
#       - "code repos shouldn't live in OneDrive"
#       - "divide timeline estimates by 30-60x"
#     All are corrections, none used from-now-on / rule: / remember-that.
#
# Option C hybrid: Tier 1 keeps high precision; Tier 2 adds correction recall.
# False-positive guard: Tier 2 patterns require a negative assertion (X should NOT /
# X signals / X is wrong) or explicit correction verb — not just any imperative.
#
# Each entry: (regex, type, confidence, label)
# label used for Tier 2 observability log — must be unique per pattern.
# Tier 1 entries have label=None (not observed).
PATTERNS = [
    # ── Tier 1: explicit memory-authoring (original) ────────────────────────
    (re.compile(r"\bremember\s+that\s+(.+)", re.IGNORECASE), "preference", "high", None),
    (re.compile(r"\bremember\s+to\s+(.+)", re.IGNORECASE), "preference", "high", None),
    (re.compile(r"\bfrom\s+now\s+on,?\s+(.+)", re.IGNORECASE), "doctrine", "high", None),
    (re.compile(r"\bnew\s+rule:?\s*(.+)", re.IGNORECASE), "doctrine", "high", None),
    # rule: must be at start of phrase (^|\.|\n) AND followed by colon — avoids
    # false-positives on "what's the rule for X" or "the rule is broken"
    (re.compile(r"(?:^|[.\n])\s*rule:\s+(.+)", re.IGNORECASE), "doctrine", "high", None),
    (re.compile(r"\bwe\s+(?:decided|agreed)\s+(.+)", re.IGNORECASE), "decision", "medium", None),
    (re.compile(r"\bgoing\s+forward,?\s+(.+)", re.IGNORECASE), "doctrine", "high", None),

    # ── Tier 2: correction patterns (v0.5.3 addition) ───────────────────────
    # "X signals AI writing", "X is a dead AI tell", "X is an AI tell"
    (re.compile(r"(.+?)\s+(?:signal|signals|is|are)\s+(?:a\s+)?(?:dead\s+)?ai\s+(?:tell|writing|pattern|flag|marker)", re.IGNORECASE), "doctrine", "medium", "correction_ai_tell"),
    # "never use X", "don't use X", "stop using X", "avoid X"
    (re.compile(r"\b(?:never|don't|do not|stop|avoid)\s+(?:use|using|write|writing|add|adding|put|putting|include|including)\s+(.+)", re.IGNORECASE), "doctrine", "medium", "correction_never_use"),
    # "shouldn't live in X", "shouldn't be in X" — architecture placement rules
    (re.compile(r"(.+?)\s+shouldn't\s+(?:live|sit|go|be|exist)\s+(?:in|on|under|inside)\s+(.+)", re.IGNORECASE), "doctrine", "medium", "correction_placement"),
    # "divide X by N" / "multiply X by N" — calibration corrections
    (re.compile(r"\b(?:divide|multiply)\s+(.+?)\s+(?:by|times)\s+[\d\-x×]+", re.IGNORECASE), "doctrine", "medium", "correction_calibration"),
    # "X is wrong" / "that's wrong" / "no, it's" — explicit disagreement + correction
    # Must be followed by at least 5 chars of content to avoid bare "that's wrong" with no info
    (re.compile(r"(?:that's|that is|you're|you are|this is)\s+wrong[,.]?\s+(.{5,})", re.IGNORECASE), "doctrine", "medium", "correction_wrong"),
    # REMOVED: correction_actually — matched any "actually" + 10 chars, 100% false positive rate.
    # REMOVED: correction_drop — matched any "drop/cut/remove", same problem.
    # Real corrections are short imperative sentences. Tier 1 patterns
    # ("from now on", "new rule", "remember that") catch those. If the operator says
    # "drop em-dashes" it'll be caught by correction_never_use ("don't use em-dashes")
    # or he'll say "from now on, no em-dashes" which Tier 1 catches.
]

def suggested_destination(phrase_type, phrase_stem):
    """Rule-based destination default by type (spec §2)."""
    if phrase_type == "doctrine":
        return "concepts/Standing Rules - Operations.md"
    if phrase_type == "preference":
        # Slugify first 40 chars of stem for filename hint
        slug = re.sub(r"[^a-z0-9]+", "-", phrase_stem[:40].lower()).strip("-")
        return f"feedback/{slug}.md"
    if phrase_type == "decision":
        return "memory/DECISION_LOG.md"
    return "concepts/Standing Rules - Operations.md"

def normalize(text):
    """Lowercase + collapse whitespace for dedup comparison."""
    return re.sub(r"\s+", " ", text.lower().strip())

# ── Read current candidates file ───────────────────────────────────────────
try:
    with open(candidates_path, "r", encoding="utf-8") as f:
        content = f.read()
except Exception as e:
    log_err(f"read_failed path={candidates_path!r} err={e}")
    sys.exit(1)

# ── Count staged rows + extract existing phrases for dedup ─────────────────
# Row format: | date | "phrase" | type | confidence | dest | status | digested_on | note |
# `unscanned` is a pending row exactly like `staged` is: it counts against the
# backlog cap and it dedupes. Leaving it out of this pattern would let the cap be
# walked straight past whenever the injection scan is down.
row_re = re.compile(
    r'^\|\s*(\d{4}-\d{2}-\d{2})\s*\|\s*("(?:\\.|[^"\\])*")\s*\|.*?\|\s*(unscanned|staged|promoted|skipped|superseded)\s*\|',
    re.MULTILINE
)
staged_count = 0
recent_staged_phrases = []  # (normalized_phrase, captured_at)
now_utc = datetime.now(timezone.utc)
window_24h = now_utc - timedelta(hours=24)

for m in row_re.finditer(content):
    row_date_str = m.group(1)
    try:
        row_phrase = json.loads(m.group(2))
    except (TypeError, ValueError, json.JSONDecodeError):
        row_phrase = m.group(2)[1:-1]
    row_status = m.group(3)
    if row_status in ("staged", "unscanned"):
        staged_count += 1
        # Parse row_date as date-only; treat as UTC midnight for dedup window
        try:
            row_dt = datetime.strptime(row_date_str, "%Y-%m-%d").replace(tzinfo=timezone.utc)
            if row_dt >= window_24h:
                recent_staged_phrases.append(normalize(row_phrase))
        except Exception:
            pass

# ── Hard cap check (spec §3) ───────────────────────────────────────────────
if staged_count >= 50:
    print("[memory] CAP: MEMORY_CANDIDATES backlog at 50, /digest before more candidates auto-stage")
    sys.exit(0)

# ── Match trigger patterns ─────────────────────────────────────────────────
today = now_utc.strftime("%Y-%m-%d")
rows_to_append = []

for pattern, ptype, confidence, label in PATTERNS:
    m = pattern.search(prompt)
    is_tier2 = label is not None

    if not m:
        # Tier 2 non-match: no observation needed (only log fires, not misses)
        continue

    phrase_stem = bounded(m.group(1), 200)
    # Reconstruct full source phrase from match
    source_phrase = bounded(m.group(0), 200)
    norm = normalize(source_phrase)

    # Dedupe: same phrase still staged within 24h → skip
    if norm in recent_staged_phrases:
        if is_tier2:
            log_tier2_obs(label, confidence, source_phrase, banked=False)
        continue

    # Cap re-check per row (in case multiple matches in one prompt)
    if staged_count + len(rows_to_append) >= 50:
        if is_tier2:
            log_tier2_obs(label, confidence, source_phrase, banked=False)
        print("[memory] CAP: MEMORY_CANDIDATES backlog at 50, /digest before more candidates auto-stage")
        break

    dest = suggested_destination(ptype, phrase_stem)
    # Render the source as a JSON-quoted, bounded table cell. This is a
    # persistence boundary: the candidates file is later read into procedures.
    source_cell = markdown_inert(source_phrase, 240)
    # Born `unscanned`, NOT `staged`. Only a clean pass of the injection guard
    # below promotes it. If that guard cannot run, this row stays visibly
    # unscanned instead of silently joining the promotable set.
    row = f'| {today} | {source_cell} | {ptype} | {confidence} | {dest} | unscanned | null | Auto-captured from prompt |'
    rows_to_append.append((norm, row))

    # Tier 2 observability: log every fire as banked=yes
    if is_tier2:
        log_tier2_obs(label, confidence, source_phrase, banked=True)

if not rows_to_append:
    sys.exit(0)

# ── Append rows under ## Candidates section ────────────────────────────────
CANDIDATES_HEADER = "## Candidates"
if CANDIDATES_HEADER not in content:
    log_err(f"candidates_header_missing path={candidates_path!r} — cannot append")
    sys.exit(1)

# Add table header if no rows exist yet (file still has placeholder text)
if ("| staged |" not in content and "| unscanned |" not in content
        and "| promoted |" not in content):
    # Insert table header row after ## Candidates and its trailing blank line
    table_header = "\n| Date | Source Phrase | Type | Confidence | Suggested Destination | Status | Digested On | Note |\n|------|--------------|------|------------|----------------------|--------|-------------|------|\n"
    insert_point = content.index(CANDIDATES_HEADER) + len(CANDIDATES_HEADER)
    # Skip past any existing blank line / placeholder text up to end of section
    # Simple approach: find end of file, strip trailing empty-placeholder line
    content = content.replace(
        "\n\n(empty at ship — `/digest` populates and updates this section)",
        table_header
    )
    # If placeholder wasn't there, just append header after section heading
    if table_header.strip() not in content:
        idx = content.index(CANDIDATES_HEADER) + len(CANDIDATES_HEADER)
        content = content[:idx] + table_header + content[idx:]

new_rows = "\n".join(r for _, r in rows_to_append)
content = content.rstrip("\n") + "\n" + new_rows + "\n"

try:
    with open(candidates_path, "w", encoding="utf-8") as f:
        f.write(content)
except Exception as e:
    log_err(f"write_failed path={candidates_path!r} err={e}")
    sys.exit(1)

sys.exit(0)
PYEOF

# Injection gate on whatever was just staged. This runs HERE, on the staging
# path, rather than only at promotion time: promotion is a judged step somebody
# has to invoke, and a gate that waits to be invoked is a gate that eventually
# is not. A hit marks the row blocked and leaves the captured text intact so the
# attempt itself stays on the record.
#
# Rows above were written `unscanned`; a clean pass here is what promotes them to
# `staged`. So a scan that CANNOT run cannot be mistaken for one that ran and
# found nothing: the rows keep saying so in the file, and the reason is reported
# on all three channels a failure here can reach -- the row state, the error log,
# and the notice the session actually sees.
#
# The exit code is deliberately captured rather than swallowed with `|| true`.
# The best-effort contract (never abort a session over memory capture) is kept by
# the `exit 0` at the bottom of this script, not by refusing to look.
#
# The guard is located relative to THIS SCRIPT, not to $ROOT. They are usually
# the same tree, but $ROOT is the data root and can be pointed elsewhere, and a
# gate that goes missing whenever the vault moves is a gate with a second silent
# failure mode. The guard is a sibling of this file in every layout.
scan_rc=0
if command -v node >/dev/null 2>&1; then
  node "$DAEMON_DIR/memory-candidates-guard.mjs" --file "$CANDIDATES" \
    >/dev/null 2>>"$DAEMON_ERR_LOG"
  scan_rc=$?
else
  # 127 is what a shell reports for "command not found"; reusing it keeps the
  # missing-runtime case readable next to a real crash in the same log.
  scan_rc=127
fi

if [ "$scan_rc" -ne 0 ]; then
  if [ "$scan_rc" -eq 127 ]; then
    scan_reason="node not found on PATH"
  else
    scan_reason="injection guard exited $scan_rc"
  fi
  printf '[memory-capture] %s INJECTION_SCAN_DID_NOT_RUN reason=%s file=%s rows left unscanned\n' \
    "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$scan_reason" "$CANDIDATES" >>"$DAEMON_ERR_LOG"
  printf '[memory] SCAN-FAILED: injection scan did not run (%s); new candidates are marked unscanned and will not promote until it does\n' \
    "$scan_reason"
fi

# Best-effort: capture script exit code must NOT propagate to the hook that started it.
# Errors already routed to DAEMON_ERR_LOG above.
exit 0
