#!/usr/bin/env bash
# The installer retires hooks the template no longer ships (2026-11-05: Caddy).
# The settings merge only ever ADDED template hooks and replaced ones with the same identity, so a
# hook removed from the template stayed wired in every existing install forever. Caddy's two hooks
# (daemons/caddy.sh on every prompt, daemons/caddy-detect-new-skill.sh after every Write/Edit) are
# named in a retired set and dropped on merge. An operator's own hooks are never touched.
# 2026-12-09: ctx-refresh-sensor, suggest-compact, discipline-check and gateguard joined the set.
# An entry is retired only when its whole command equals one the installer would itself have written
# for this root: each shipped shape of each retired hook, rendered by install.sh's own renderer.
# Anything else that names a retired script is the operator's and is kept with a warning.

set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM
TOTAL=9
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

FIXTURE="$WORK/src"
mkdir -p "$FIXTURE"/{system,vault,hooks,daemons,scripts,docs,memory,evals,.claude}
cp "$ROOT/install.sh" "$FIXTURE/install.sh"
cp "$ROOT/daemons/memory-root.sh" "$ROOT/daemons/memory-root.cjs" "$FIXTURE/daemons/"
cp "$ROOT/.claude/settings.json.template" "$FIXTURE/.claude/settings.json.template"
cp "$ROOT/scripts/fleet-baseline-manifest.json" "$FIXTURE/scripts/"
printf '# Identity\n' > "$FIXTURE/system/00_identity.md"
printf '# Claude source\n' > "$FIXTURE/CLAUDE.md"
# The kernel entry and the CLAUDE.md template an install needs.
mkdir -p "$FIXTURE/templates" "$FIXTURE/.claude/rules"
printf '# Template source\n' > "$FIXTURE/templates/CLAUDE.md"
printf '# Kernel source\n' > "$FIXTURE/.claude/rules/aigent-os-kernel.md"

# install.sh renders settings for the physical path of --target (its abspath ends in pwd -P), and the
# retired list for that same spelling, so an install from before the retirement used it too.
TARGET="$WORK/target"
mkdir -p "$TARGET/.claude"
SPELLING="$(cd "$TARGET" && pwd -P)"
# An install from before the retirement: the retired hooks wired, plus the operator's own hook.
cat > "$TARGET/.claude/settings.json" <<JSON
{
  "hooks": {
    "UserPromptSubmit": [
      { "matcher": "", "hooks": [
        { "type": "command", "command": "bash \"$SPELLING/daemons/caddy.sh\"", "timeout": 10 },
        { "type": "command", "command": "bash \"$SPELLING/hooks/operator-own.sh\"", "timeout": 5 }
      ] }
    ],
    "PreToolUse": [
      { "matcher": "", "hooks": [
        { "type": "command", "command": "node \"$SPELLING/daemons/ctx-refresh-sensor.mjs\"", "timeout": 5 }
      ] },
      { "matcher": "Edit|Write|Bash", "hooks": [
        { "type": "command", "command": "node \"$SPELLING/daemons/gateguard.mjs\"", "timeout": 5 }
      ] }
    ],
    "PostToolUse": [
      { "matcher": "Write|Edit", "hooks": [
        { "type": "command", "command": "bash \"$SPELLING/daemons/caddy-detect-new-skill.sh\"", "timeout": 5 }
      ] },
      { "matcher": "", "hooks": [
        { "type": "command", "command": "bash \"$SPELLING/hooks/suggest-compact.sh\"", "timeout": 5 }
      ] }
    ],
    "Stop": [
      { "matcher": "", "hooks": [
        { "type": "command", "command": "node \"$SPELLING/daemons/discipline-check.mjs\"", "timeout": 5 }
      ] }
    ]
  }
}
JSON

OUT="$( (cd "$FIXTURE" && bash install.sh --target "$TARGET" --no-deps --no-launcher) 2>&1 )" || fail "install failed: $OUT"
SETTINGS="$TARGET/.claude/settings.json"
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$SETTINGS" || fail "settings.json is not valid JSON"

grep -qE 'daemons/caddy\.sh' "$SETTINGS" && fail "caddy.sh is still wired: $(cat "$SETTINGS")"
grep -qE 'caddy-detect-new-skill\.sh' "$SETTINGS" && fail "caddy-detect-new-skill.sh is still wired"
for retired in ctx-refresh-sensor.mjs gateguard.mjs suggest-compact.sh discipline-check.mjs; do
  grep -qF "$retired" "$SETTINGS" && fail "$retired is still wired: $(cat "$SETTINGS")"
done
printf '[1/%d] the retired hooks are removed from an existing install\n' "$TOTAL"

grep -q 'hooks/operator-own.sh' "$SETTINGS" || fail "the operator's own hook was dropped"
printf '[2/%d] the operator'"'"'s own hook is kept\n' "$TOTAL"

grep -q 'daemons/prompt-context.sh' "$SETTINGS" || fail "prompt-context.sh is not wired"
printf '[3/%d] the replacement hook is wired\n' "$TOTAL"

grep -q '\[merge\] retired' <<<"$OUT" || fail "the retirement was silent: $OUT"
printf '[4/%d] the retirement is reported\n' "$TOTAL"

# 5 to 9 run both mergers directly, extracted from install.sh's heredocs, with the retired-command
#    list rendered by install.sh's own renderer for the same root as the settings.
sed -n "/merge-settings.py\" <<'PY'/,/^PY$/p" "$ROOT/install.sh" | sed '1d;$d' > "$WORK/merge-settings.py"
sed -n "/merge-settings.cjs\" <<'JS'/,/^JS$/p" "$ROOT/install.sh" | sed '1d;$d' > "$WORK/merge-settings.cjs"
sed -n '/^render_settings_template() {/,/^}$/p' "$ROOT/install.sh" > "$WORK/render.sh"
sed -n "/retired-hook-commands.template.json\" <<'JSON'/,/^JSON$/p" "$ROOT/install.sh" | sed '1d;$d' > "$WORK/retired.template.json"
[[ -s "$WORK/merge-settings.py" ]] || fail "could not extract the python merger"
[[ -s "$WORK/merge-settings.cjs" ]] || fail "could not extract the node merger"
[[ -s "$WORK/render.sh" ]] || fail "could not extract the settings renderer"
[[ -s "$WORK/retired.template.json" ]] || fail "could not extract the retired-command list"
# shellcheck source=/dev/null
. "$WORK/render.sh"
render() { render_settings_template "$1" "$2" "$3" || fail "could not render $1 for $3"; }
native() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s\n' "$1"; fi; }
python_ok() { command -v python3 >/dev/null 2>&1; }
# Native spelling for file arguments: Git Bash garbles a POSIX argv path that holds a quote.
WORKN="$(native "$WORK")"

# make_root <dir>: a real install directory; prints the root spelling its settings are rendered for.
make_root() { mkdir -p "$1/.claude"; native "$1"; }
# merge_both <tag> <root dir> <rendered list> [node preload]: runs both mergers on <root dir>'s
#   settings against the rendered head template; outputs land in $WORK/<tag>-node.json and
#   $WORK/<tag>-python.json, stdout in $OUT_NODE and $OUT_PY.
merge_both() {
  local tag="$1" dir="$2" list="$3" preload="${4:-}"
  if [[ -n $preload ]]; then
    OUT_NODE="$(node -r "$preload" "$WORK/merge-settings.cjs" "$dir/.claude/settings.json" "$WORK/$tag-new.json" "$WORK/$tag-node.json" "$list" 2>&1)" \
      || fail "node merger failed on $tag: $OUT_NODE"
  else
    OUT_NODE="$(node "$WORK/merge-settings.cjs" "$dir/.claude/settings.json" "$WORK/$tag-new.json" "$WORK/$tag-node.json" "$list" 2>&1)" \
      || fail "node merger failed on $tag: $OUT_NODE"
  fi
  OUT_PY=""
  if python_ok; then
    if [[ -n $preload ]]; then
      OUT_PY="$(python3 -c 'import os, runpy, sys; os.name = "posix"; sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name="__main__")' \
        "$WORK/merge-settings.py" "$dir/.claude/settings.json" "$WORK/$tag-new.json" "$WORK/$tag-python.json" "$list" 2>&1)" \
        || fail "python merger failed on $tag: $OUT_PY"
    else
      OUT_PY="$(python3 "$WORK/merge-settings.py" "$dir/.claude/settings.json" "$WORK/$tag-new.json" "$WORK/$tag-python.json" "$list" 2>&1)" \
        || fail "python merger failed on $tag: $OUT_PY"
    fi
  fi
}
mergers() { if python_ok; then echo "node python"; else echo node; fi; }
out_of() { if [[ $1 == node ]]; then printf '%s' "$OUT_NODE"; else printf '%s' "$OUT_PY"; fi; }
# prepare <tag> <root>: the head template and the retired list, rendered for <root>.
prepare() {
  render "$ROOT/.claude/settings.json.template" "$WORK/$1-new.json" "$2"
  render "$WORK/retired.template.json" "$WORK/$1-retired.json" "$2"
}
IDENTITIES=(daemons/caddy.sh daemons/caddy-detect-new-skill.sh daemons/ctx-refresh-sensor.mjs hooks/suggest-compact.sh
  daemons/discipline-check.mjs daemons/gateguard.mjs)
assert_none_left() {
  local file="$1" label="$2" identity
  for identity in "${IDENTITIES[@]}"; do
    if grep -qF "$identity" "$file"; then fail "$label kept $identity: $(cat "$file")"; fi
  done
}

# 5. Every shape a template ever shipped for each retired hook, at an ordinary root, is retired by
#    both mergers. The shapes are written out here, independently of install.sh's list.
SEAT_DIR="$WORKN/roots/seat"
SEAT="$(make_root "$SEAT_DIR")"
node -e '
const shapes = [
  "bash __AIGENT_ROOT__/daemons/caddy.sh", "bash \"__AIGENT_ROOT__/daemons/caddy.sh\"",
  "bash __AIGENT_ROOT__/daemons/caddy-detect-new-skill.sh", "bash \"__AIGENT_ROOT__/daemons/caddy-detect-new-skill.sh\"",
  "bash __AIGENT_ROOT__/hooks/suggest-compact.sh", "bash \"__AIGENT_ROOT__/hooks/suggest-compact.sh\"",
  "node \"__AIGENT_ROOT__/daemons/ctx-refresh-sensor.mjs\"", "node \"__AIGENT_ROOT__/daemons/gateguard.mjs\"",
  "node \"__AIGENT_ROOT__/daemons/discipline-check.mjs\"",
];
const hooks = shapes.map((command) => ({ type: "command", command }));
require("fs").writeFileSync(process.argv[1], JSON.stringify({ hooks: { Stop: [{ hooks }], SessionEnd: [{ hooks }] } }));
' "$WORK/shapes.template.json"
render "$WORK/shapes.template.json" "$SEAT_DIR/.claude/settings.json" "$SEAT"
prepare seat "$SEAT"
merge_both seat "$SEAT_DIR" "$WORK/seat-retired.json"
for merger in $(mergers); do
  assert_none_left "$WORK/seat-$merger.json" "$merger merger"
  [[ $(grep -c '\[merge\] retired' <<<"$(out_of "$merger")") -eq 18 ]] || fail "$merger merger did not report each retirement: $(out_of "$merger")"
done
printf '[5/%d] every shipped shape of every retired hook is retired by both mergers\n' "$TOTAL"

# 6. Roots the shell treats specially. Settings rendered from the last template that shipped the
#    retired hooks, for each root, lose every retired entry in both mergers, and keep the rest.
idx=0
for name in 'R & D' 'Team$A' 'My Seat' "O'Brien"; do
  idx=$((idx + 1))
  dir="$WORKN/roots/$name"
  root="$(make_root "$dir")"
  render "$ROOT/tests/fixtures/settings-template-4cb3fadb.json" "$dir/.claude/settings.json" "$root"
  prepare "special$idx" "$root"
  merge_both "special$idx" "$dir" "$WORK/special$idx-retired.json"
  for merger in $(mergers); do
    assert_none_left "$WORK/special$idx-$merger.json" "$merger merger at root [$name]"
    grep -q 'daemons/prompt-context.sh' "$WORK/special$idx-$merger.json" || fail "$merger merger lost a live hook at root [$name]"
  done
done
printf '[6/%d] roots with &, $, a space or a quote lose every shipped retired entry in both mergers\n' "$TOTAL"

# 7. Commands that only name a retired script are the operator's: both mergers keep each one and
#    warn, and neither throws on a drive that is not there.
OPS_DIR="$WORKN/roots/ops"
OPS="$(make_root "$OPS_DIR")"
node -e '
const [out, root] = process.argv.slice(1);
const h = (command) => ({ type: "command", command });
require("fs").writeFileSync(out, JSON.stringify({ hooks: {
  PreToolUse: [{ hooks: [
    h("operator-audit daemons/gateguard.mjs"),
    h(`node "${root}/daemons/discipline-check.mjs" > "${root}/discipline.log"`),
    h("node \"/other/root/daemons/gateguard.mjs\""),
    h("node \"$aigent_root/daemons/gateguard.mjs\""),
    h("node '"'"'$AIGENT_ROOT/daemons/gateguard.mjs'"'"'"),
    h("node \"Z:/offline/daemons/gateguard.mjs\""),
  ] }],
  UserPromptSubmit: [{ hooks: [h("bash -c \"cd /x && bash /h/daemons/caddy.sh && echo chained-work\"")] }],
} }));
' "$OPS_DIR/.claude/settings.json" "$OPS"
prepare ops "$OPS"
merge_both ops "$OPS_DIR" "$WORK/ops-retired.json"
for merger in $(mergers); do
  out="$(out_of "$merger")"
  for kept in 'operator-audit daemons/gateguard.mjs' 'discipline.log' '/other/root/daemons/gateguard.mjs' \
      '$aigent_root/daemons/gateguard.mjs' "'\$AIGENT_ROOT/daemons/gateguard.mjs'" 'Z:/offline/daemons/gateguard.mjs' 'chained-work'; do
    grep -qF -- "$kept" "$WORK/ops-$merger.json" || fail "$merger merger dropped the operator command [$kept]: $out"
  done
  if grep -q '\[merge\] retired' <<<"$out"; then fail "$merger merger retired an operator command: $out"; fi
  [[ $(grep -c 'WARNING kept' <<<"$out") -eq 7 ]] || fail "$merger merger did not warn once per kept command: $out"
  grep -q 'compound command' <<<"$out" || fail "$merger merger kept the compound command without its warning: $out"
done
printf '[7/%d] commands that only name a retired script are kept with a warning by both mergers\n' "$TOTAL"

# 8. A second merge of a merged file changes nothing.
for merger in $(mergers); do
  mkdir -p "$WORK/again-$merger/.claude"
  cp "$WORK/special1-$merger.json" "$WORK/again-$merger/.claude/settings.json"
  cp "$WORK/special1-new.json" "$WORK/again-$merger-new.json"
  merge_both "again-$merger" "$WORK/again-$merger" "$WORK/special1-retired.json"
  cmp -s "$WORK/special1-$merger.json" "$WORK/again-$merger-$merger.json" || fail "a second $merger merge changed the file"
done
printf '[8/%d] a second merge changes nothing\n' "$TOTAL"

# 9. Spelling. Another spelling of the root is kept with a warning (an accepted limit). Off Windows a
#    root that differs only in case is a different directory, kept with a warning; the host here is
#    made to read as Linux for that check. On Windows the same case-only difference is retired.
printf '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"node \\"%s/./daemons/gateguard.mjs\\""}]}]}}\n' "$SEAT" > "$SEAT_DIR/.claude/settings.json"
cp "$WORK/seat-new.json" "$WORK/spelling-new.json"
merge_both spelling "$SEAT_DIR" "$WORK/seat-retired.json"
for merger in $(mergers); do
  grep -qF '/./daemons/gateguard.mjs' "$WORK/spelling-$merger.json" || fail "$merger merger retired another spelling of the root"
  grep -q 'WARNING kept' <<<"$(out_of "$merger")" || fail "$merger merger kept another spelling without a warning"
done
CASED="$(printf '%s' "$SEAT" | tr '[:lower:]' '[:upper:]')"
printf '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"node \\"%s/daemons/gateguard.mjs\\""}]}]}}\n' "$CASED" > "$SEAT_DIR/.claude/settings.json"
cat > "$WORK/as-linux.cjs" <<'JS'
Object.defineProperty(process, 'platform', { value: 'linux' });
JS
cp "$WORK/seat-new.json" "$WORK/linuxcase-new.json"
merge_both linuxcase "$SEAT_DIR" "$WORK/seat-retired.json" "$WORK/as-linux.cjs"
for merger in $(mergers); do
  grep -qF "$CASED/daemons/gateguard.mjs" "$WORK/linuxcase-$merger.json" || fail "$merger merger retired a case-distinct root off Windows"
  grep -q 'WARNING kept' <<<"$(out_of "$merger")" || fail "$merger merger kept a case-distinct root without a warning"
done
if command -v cygpath >/dev/null 2>&1; then
  cp "$WORK/seat-new.json" "$WORK/wincase-new.json"
  merge_both wincase "$SEAT_DIR" "$WORK/seat-retired.json"
  for merger in $(mergers); do
    if grep -qF 'gateguard.mjs' "$WORK/wincase-$merger.json"; then fail "$merger merger kept a case-only spelling on Windows"; fi
  done
fi
printf '[9/%d] another spelling is kept with a warning; case folds only on Windows\n' "$TOTAL"

printf 'PASS: %d/%d retired-hook scenarios\n' "$TOTAL" "$TOTAL"
