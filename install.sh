#!/usr/bin/env bash
# aigent-OS installer
# Activates the current checkout in place, or installs into another directory.

set -Eeuo pipefail

usage() {
  cat <<'USAGE'
Usage:
  bash install.sh [TARGET] [OPTIONS]
  bash install.sh --target TARGET [OPTIONS]

With no TARGET, the installer activates the current aigent-OS checkout in place.

Options:
  --target DIR          Install into DIR instead of the current directory
  --no-deps             Skip Node.js dependencies and managed Auto-Refresh
  --no-launcher         Skip PATH and desktop/Start-menu launcher wiring.
                        A target resolving under the system temp directory
                        skips launcher wiring the same way automatically.
  --dry-run             Print the planned changes without modifying files
  --trust-existing      Keep pre-existing files under hooks/, daemons/,
                        scripts/, launcher/, .claude/skills/, .claude/agents/,
                        .claude/rules/, and skill-index.json even when they
                        differ from the framework version, instead of
                        quarantining them.
                        All-or-nothing: it also freezes real core fixes. To
                        keep named paths only, declare them in
                        <target>/.aigent/operator-owned.json instead
                        (see docs/install-security.md)
  -h, --help            Show this help

Examples:
  bash install.sh
  bash install.sh --no-deps
  bash install.sh --target ~/projects/acme
  bash install.sh ~/projects/acme --no-deps
USAGE
}

fail() {
  printf '\n  ERROR: %s\n\n' "$*" >&2
  exit 1
}

TARGET=""
NO_DEPS=0
NO_LAUNCHER=0
DRY_RUN=0
TRUST_EXISTING=0

while (($#)); do
  case "$1" in
    --target)
      (($# >= 2)) || fail "--target requires a directory"
      [[ -z "$TARGET" ]] || fail "target specified more than once"
      TARGET="$2"
      shift 2
      ;;
    --no-deps)
      NO_DEPS=1
      shift
      ;;
    --no-launcher)
      NO_LAUNCHER=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --trust-existing)
      TRUST_EXISTING=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      while (($#)); do
        [[ -z "$TARGET" ]] || fail "target specified more than once"
        TARGET="$1"
        shift
      done
      ;;
    -*)
      fail "unknown option: $1"
      ;;
    *)
      [[ -z "$TARGET" ]] || fail "target specified more than once"
      TARGET="$1"
      shift
      ;;
  esac
done

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
SRC="${AIGENT_SRC:-$SCRIPT_DIR}"
[[ -f "$SRC/system/00_identity.md" ]] || fail "cannot locate source files at $SRC"

TARGET="${TARGET:-$PWD}"

abspath() {
  local path="$1"
  local existing suffix leaf parent resolved

  case "$path" in
    "~") path="$HOME" ;;
    "~/"*) path="$HOME/${path#\~/}" ;;
  esac

  if command -v cygpath >/dev/null 2>&1 && [[ "$path" =~ ^[A-Za-z]:[\\/] ]]; then
    path="$(cygpath -u "$path")"
  fi
  [[ "$path" = /* ]] || path="$PWD/$path"

  existing="${path%/}"
  [[ -n "$existing" ]] || existing="/"
  suffix=""
  while [[ ! -e "$existing" ]]; do
    leaf="${existing##*/}"
    suffix="/$leaf$suffix"
    parent="${existing%/*}"
    [[ -n "$parent" ]] || parent="/"
    [[ "$parent" != "$existing" ]] || break
    existing="$parent"
  done

  if [[ -d "$existing" ]]; then
    resolved="$(cd "$existing" && pwd -P)"
  else
    parent="$(dirname "$existing")"
    leaf="$(basename "$existing")"
    resolved="$(cd "$parent" && pwd -P)/$leaf"
  fi
  printf '%s%s\n' "${resolved%/}" "$suffix"
}

SRC="$(abspath "$SRC")"
TARGET="$(abspath "$TARGET")"
MODE="copy"
[[ "$SRC" == "$TARGET" ]] && MODE="in-place"

# A target that resolves under the system temp directory is a scratch/
# throwaway install (a smoke test, a one-off eval run, anything built under
# mktemp) -- wiring it anyway would repoint this machine's real `aigent`
# command and desktop/Start Menu shortcuts at a tree that is about to be
# deleted. Evaluated once, here, right after TARGET is canonicalized, so
# every downstream site (the dry-run plan, the Launch: summary, the closing
# Next: block, and the actual wiring gate) agrees on what will happen --
# instead of a second branch only the wiring call site knew about.
is_scratch_target() {
  local target="$1" candidate canon
  for candidate in "${TMPDIR:-}" "${TEMP:-}" "${TMP:-}" /tmp; do
    [[ -n "$candidate" && -d "$candidate" ]] || continue
    canon="$(abspath "$candidate")"
    canon="${canon%/}"
    [[ "$target" == "$canon" || "$target" == "$canon"/* ]] && return 0
  done
  return 1
}
LAUNCHER_SKIP_REASON=""
if [[ "$NO_LAUNCHER" -eq 0 ]] && is_scratch_target "$TARGET"; then
  NO_LAUNCHER=1
  LAUNCHER_SKIP_REASON="target resolves under a scratch/temp directory ($TARGET) -- treated as --no-launcher rather than repointing the machine front door at a throwaway install"
fi

# ── Memory root ───────────────────────────────────────────────────────────────
# Where this seat's memory tree lives, relative to TARGET. Declared in the
# install marker (.aigent/state.json, field memory_root) and resolved by
# daemons/memory-root.cjs, the ONE resolver every hook, the runner, the
# nightly pass, vault sync, semantic search, doctor and this installer share.
# A stock install declares nothing and gets vault/memory. A declared root is
# created and seeded HERE, and the default tree is not, so a seat with its own
# layout never grows a dead default tree beside its live one. A broken
# declaration fails the install: every hook would refuse it the same way.
if [[ -f "$SRC/daemons/memory-root.sh" ]]; then
  . "$SRC/daemons/memory-root.sh"
  MEMORY_REL="$(aigent_memory_root "$TARGET" --relative --allow-missing 2>&1)" \
    || fail "memory root: $MEMORY_REL"
  MEMORY_DEFAULT_REL="$(aigent_memory_root --default)"
elif grep -q '"memory_root"' "$TARGET/.aigent/state.json" 2>/dev/null; then
  fail "MEMORY-ROOT: $TARGET/.aigent/state.json declares memory_root but this source tree has no daemons/memory-root.sh to resolve it"
else
  # A source tree without the door installs the documented default, as it
  # always did.
  MEMORY_REL="vault/memory" # memory-root: no-node default
  MEMORY_DEFAULT_REL="$MEMORY_REL"
fi

COPY_DIRS=(system vault hooks skills daemons scripts docs memory evals launcher)

# ── Symlink-escape guard ──────────────────────────────────────────────────────
# A pre-seeded symlink inside TARGET -- e.g. a file named "CLAUDE.md" that is
# actually a symlink to "~/.bashrc" -- would otherwise let a write we believe
# lands on "$TARGET/CLAUDE.md" actually land wherever the link points, because
# both `cp` and shell redirection (`>`) follow symlinks by default. `mkdir -p`
# has the same problem one level up: if an intermediate directory such as
# "$TARGET/.claude" is itself a symlink to somewhere writable, everything
# nested under it escapes too.
#
# path_is_symlink_safe walks every path component from TARGET down to the
# destination (inclusive) and fails if any of them is already a symlink.
# Every write site below TARGET is expected to pass its destination through
# this check (or the require_symlink_safe / safe_mkdir_p wrappers) before
# touching disk.
path_is_symlink_safe() {
  local dest="$1"
  local rel="${dest#"$TARGET"/}"
  [[ "$rel" != "$dest" ]] || return 0   # dest is TARGET itself; nothing to walk
  local walked="$TARGET" part
  local IFS='/'
  for part in $rel; do
    [[ -n "$part" ]] || continue
    walked="$walked/$part"
    [[ ! -L "$walked" ]] || return 1
  done
  return 0
}

warn_symlink_escape() {
  printf '  [skip] refusing to write through symlink: %s -> %s\n' \
    "$1" "$(readlink "$1" 2>/dev/null || printf '(unresolvable)')"
}

# For single, critical top-level writes (CLAUDE.md, settings.json,
# .gitignore) skipping silently would leave TARGET half-configured anyway --
# so these abort the whole install with actionable guidance instead of
# quietly writing around the problem.
require_symlink_safe() {
  path_is_symlink_safe "$1" || fail "refusing to write through symlink: $1 -> $(readlink "$1" 2>/dev/null || printf '(unresolvable)'). Remove or replace it manually, then re-run."
}

safe_mkdir_p() {
  local dir="$1"
  if path_is_symlink_safe "$dir"; then
    mkdir -p "$dir"
  else
    warn_symlink_escape "$dir"
    return 1
  fi
}

printf '\n'
printf '  +------------------------------------+\n'
printf '  |   aigent-OS installer              |\n'
printf '  +------------------------------------+\n\n'
printf '  Source: %s\n' "$SRC"
printf '  Target: %s\n' "$TARGET"
printf '  Mode:   %s\n' "$MODE"
printf '  Deps:   %s\n' "$([[ "$NO_DEPS" -eq 1 ]] && printf 'skip (unmanaged fallback)' || printf 'managed Auto-Refresh (Node.js 18+ required)')"
printf '  Launch: %s\n' "$([[ "$NO_LAUNCHER" -eq 1 ]] && printf 'files only' || printf 'wire the aigent front door')"

# ── Operator-owned path declarations ──────────────────────────────────────────
# Generalizes the single hardcoded .claude/rules/post-compact-critical.md
# exception further down into a declaration the TARGET install owns:
# <target>/.aigent/operator-owned.json names the relative paths this operator
# maintains themselves. A declared path that already exists is kept byte for
# byte; a declared path that does not exist yet still receives the framework
# copy, so a fresh install is always canonical core; everything undeclared
# keeps the quarantine / no-clobber behavior below unchanged. That is the
# difference from --trust-existing, which is all-or-nothing and therefore also
# freezes real core fixes.
#
# JSON rather than a line-oriented .txt because both readers of this file (the
# installer here and scripts/doctor.sh --attest) already parse JSON with the
# same runtime, so one parser serves both and a bad file is a distinguishable
# refusal instead of an ambiguous blank line.
#
# python3 only, deliberately. doctor.sh --attest already requires python3 to
# read this same declaration, and a second implementation of a preservation
# rule is a rule that can drift into preserving different files under different
# runtimes. Installs with no declaration file never reach this and still need
# no python3.
#
# This runs before the dry-run report and before the first write of any kind,
# so a refusal leaves the target exactly as it was found.
OPERATOR_OWNED_REL=".aigent/operator-owned.json"
OPERATOR_OWNED_FILE="$TARGET/$OPERATOR_OWNED_REL"
OPERATOR_OWNED_KEEP=$'\n'
STALE_DOCS_COUNT=0   # issue #147: installed docs that differ from this source (copy_missing_file)

read_operator_owned_declaration() {
  python3 - \
    "$OPERATOR_OWNED_FILE" \
    "$TARGET" \
    "$SRC/scripts/fleet-baseline-manifest.json" \
    "$OPERATOR_OWNED_REL" <<'PY'
import json
import os
import re
import sys

declaration_path, root, manifest_path, display = sys.argv[1:5]

# Trees this installer copies file by file, which is exactly the population the
# declaration can govern. Anything outside it is a declaration with nothing to
# preserve, which warns rather than refuses: it is inert, not dangerous, and
# refusing would break installs whose operator listed a path defensively.
MANAGED_PREFIXES = (
    "system/", "vault/", "hooks/", "skills/", "daemons/", "scripts/",
    "docs/", "memory/", "evals/", "launcher/",
    ".claude/skills/", ".claude/agents/", ".claude/rules/",
)
MANAGED_EXACT = (".claude/skill-index.json", "CLAUDE.md")

# Paths the installer rewrites through a different mechanism entirely: a
# managed marker block, a JSON merge, or unconditional regeneration. Declaring
# one would promise a preservation this mechanism cannot deliver, so it is
# refused instead of accepted and then silently overwritten.
REWRITTEN = (
    ".gitignore",
    ".claude/settings.json",
    ".claude/settings.json.template",
)


def refuse(message):
    print("error:%s" % message)
    raise SystemExit(0)


def matches(pattern, relative):
    # A single * is bounded to one path segment. ** is refused above rather
    # than quietly treated as the same thing, because an operator who writes
    # it means recursion and would otherwise get a narrower rule than they
    # asked for on a trust boundary.
    return re.fullmatch(re.escape(pattern).replace(r"\*", "[^/]*"), relative) is not None


try:
    with open(declaration_path, encoding="utf-8") as handle:
        declaration = json.load(handle)
except (OSError, UnicodeError):
    refuse("%s exists but could not be read" % display)
except (ValueError, RecursionError):
    refuse("%s could not be parsed as JSON" % display)

if not isinstance(declaration, dict):
    refuse('%s must be a JSON object with a "paths" array' % display)
entries = declaration.get("paths")
if not isinstance(entries, list) or not all(isinstance(item, str) for item in entries):
    refuse('%s must declare "paths" as an array of relative path strings' % display)

# The framework's own manifest is the authority on what is core-required, so it
# is read from SRC, never from the target where it could have been edited to
# widen what a declaration may claim. A source tree without a manifest (minimal
# fixtures) simply has no core-required population to collide with.
core_required = ()
try:
    with open(manifest_path, encoding="utf-8") as handle:
        required_files = json.load(handle).get("required_files")
    if isinstance(required_files, dict):
        core_required = tuple(required_files)
except (OSError, ValueError, UnicodeError, AttributeError, RecursionError):
    core_required = ()

seen = set()
unmanaged = []
for entry in entries:
    # FIRST, before any other check. The output below is a line-oriented
    # protocol (count:/warn:/keep:) read by the shell. An entry carrying a
    # newline splits into two protocol lines and the second one is
    # attacker-chosen, which forges a keep: for a path that would never survive
    # validation on its own. Carriage return and NUL get the same treatment: CR
    # is stripped by the reader and NUL truncates.
    if any(character in entry for character in ("\n", "\r", "\0")):
        refuse(
            "%s: a declared path must not contain a line break or NUL character"
            % display
        )
    if not entry:
        refuse("%s declares an empty path" % display)
    if entry in seen:
        refuse("%s: %s is declared more than once" % (display, entry))
    seen.add(entry)
    if entry.startswith("/") or "\\" in entry or re.match(r"^[A-Za-z]:", entry):
        refuse(
            "%s: %s must be relative to the install target and use forward slashes"
            % (display, entry)
        )
    segments = entry.split("/")
    if ".." in segments:
        refuse("%s: %s must not contain a .. segment" % (display, entry))
    if any(segment in ("", ".") for segment in segments):
        refuse("%s: %s must not contain an empty or . path segment" % (display, entry))
    if "**" in entry:
        refuse(
            "%s: %s may use * inside one path segment but not **"
            % (display, entry)
        )
    # Through matches(), not equality: a glob such as CLAUDE.* covers a
    # rewritten path just as effectively as naming it, and would otherwise
    # promise a preservation this mechanism cannot deliver.
    rewritten_hits = sorted(
        relative for relative in REWRITTEN if matches(entry, relative)
    )
    if rewritten_hits:
        refuse(
            "%s: %s is rewritten by the installer on every run (%s) and cannot be operator-owned"
            % (display, entry, rewritten_hits[0])
        )
    collisions = sorted(
        relative for relative in core_required if matches(entry, relative)
    )
    if collisions:
        refuse(
            "%s: %s is pinned as core-required by the baseline manifest (%s) and cannot be operator-owned"
            % (display, entry, collisions[0])
        )
    if entry not in MANAGED_EXACT and not entry.startswith(MANAGED_PREFIXES):
        unmanaged.append(entry)


def symlink_free(relative):
    walked = root
    for segment in relative.split("/"):
        walked = os.path.join(walked, segment)
        if os.path.islink(walked):
            return False
    return True


def expand(pattern):
    # Segment-by-segment expansion instead of a walk of the whole target: a *
    # never crosses a separator, so only the directories a pattern actually
    # names are ever listed. A target with a large node_modules/ is never read.
    frontier = [""]
    for segment in pattern.split("/"):
        following = []
        for base in frontier:
            directory = os.path.join(root, *base.split("/")) if base else root
            if "*" in segment:
                try:
                    names = sorted(os.listdir(directory))
                except OSError:
                    continue
                for name in names:
                    if matches(segment, name):
                        following.append("%s/%s" % (base, name) if base else name)
            else:
                following.append("%s/%s" % (base, segment) if base else segment)
        frontier = following
    return frontier


keep = []
for entry in entries:
    for relative in expand(entry):
        # Same protocol guard as the entry check above, applied to the expanded
        # result: a glob segment is filled in from real directory listings, and
        # on POSIX a FILENAME may legally contain a newline. Refusing here keeps
        # the entry-level check from being the only thing standing between a
        # hostile filename and a forged protocol line.
        if any(character in relative for character in ("\n", "\r", "\0")):
            refuse(
                "%s: %s expands to a path containing a line break or NUL character"
                % (display, entry)
            )
        if not os.path.isfile(os.path.join(root, *relative.split("/"))):
            continue
        if not symlink_free(relative):
            refuse(
                "%s: %s resolves through a symlink inside the target and cannot be operator-owned"
                % (display, relative)
            )
        keep.append(relative)

print("count:%d" % len(entries))
for entry in unmanaged:
    print("warn:%s" % entry)
for relative in dict.fromkeys(keep):
    print("keep:%s" % relative)
PY
}

if [[ -f "$OPERATOR_OWNED_FILE" ]]; then
  # Reading the declaration through a symlink would let a link planted at
  # .aigent/operator-owned.json pull its contents from outside the target, which
  # is the same escape every other write site here already refuses.
  path_is_symlink_safe "$OPERATOR_OWNED_FILE" \
    || fail "refusing to read $OPERATOR_OWNED_REL through a symlink: $OPERATOR_OWNED_FILE -> $(readlink "$OPERATOR_OWNED_FILE" 2>/dev/null || printf '(unresolvable)'). Remove or replace it manually, then re-run."

  # Run it, do not just look for it on PATH. `command -v` answers "is there a
  # file named python3", which is a different question from "can it execute" --
  # a stub shim or a broken install passes the first and fails the second, and
  # this file is the difference between preserving an operator's work and
  # quarantining it.
  python3 -c '' >/dev/null 2>&1 \
    || fail "$OPERATOR_OWNED_REL declares operator-owned paths but a working python3 is not available to read it. Install python3 and rerun, or remove the declaration."
  OPERATOR_OWNED_OUT="$(read_operator_owned_declaration)" \
    || fail "$OPERATOR_OWNED_REL could not be read"
  OPERATOR_OWNED_WARNINGS=""
  OPERATOR_OWNED_SAW_COUNT=0
  while IFS= read -r declaration_line; do
    # python3 on Windows writes CRLF and `read -r` keeps the CR, which would
    # otherwise become part of every declared path and match nothing.
    declaration_line="${declaration_line%$'\r'}"
    case "$declaration_line" in
      error:*)
        fail "${declaration_line#error:}"
        ;;
      count:*)
        OPERATOR_OWNED_SAW_COUNT=1
        printf '  Owned:  %s declared operator-owned path(s) in %s\n' \
          "${declaration_line#count:}" "$OPERATOR_OWNED_REL"
        ;;
      warn:*)
        OPERATOR_OWNED_WARNINGS+="  [operator-owned] warn ${declaration_line#warn:} is under no installer-managed tree; nothing to preserve there"$'\n'
        ;;
      keep:*)
        OPERATOR_OWNED_KEEP+="${declaration_line#keep:}"$'\n'
        ;;
      "")
        # A herestring over empty output yields one empty line. Ignored here so
        # the catch-all below can be strict about everything else.
        ;;
      *)
        # Anything unrecognized means the reader and this loop disagree about
        # the protocol. Continuing would silently drop whatever that line was
        # meant to say, including a keep: the operator is relying on.
        fail "$OPERATOR_OWNED_REL reader emitted an unrecognized line, refusing to guess what it meant: $declaration_line"
        ;;
    esac
  done <<< "$OPERATOR_OWNED_OUT"
  # A reader that exits clean but says nothing would otherwise be
  # indistinguishable from "no paths declared", which silently quarantines every
  # file the operator asked to keep. The count line is emitted unconditionally
  # on success, so its absence means the read did not happen.
  [[ "$OPERATOR_OWNED_SAW_COUNT" -eq 1 ]] \
    || fail "$OPERATOR_OWNED_REL was read but the reader produced no output, so no declaration could be applied. Check that python3 works, then re-run."
  [[ -z "$OPERATOR_OWNED_WARNINGS" ]] || printf '%s' "$OPERATOR_OWNED_WARNINGS"
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  printf '\n  Planned changes:\n'
  if [[ "$MODE" == "copy" ]]; then
    for dir in "${COPY_DIRS[@]}"; do
      [[ -d "$SRC/$dir" ]] && printf '    - copy missing files from %s/\n' "$dir"
    done
    printf '    - write the kernel to .claude/rules/aigent-os-kernel.md; create CLAUDE.md from the template if absent\n'
  else
    printf '    - leave source files in place\n'
  fi
  printf '    - install runtime skills and agents under .claude/\n'
  printf '    - create or merge .claude/settings.json\n'
  printf '    - initialize local first-run state under .aigent/\n'
  printf '    - add generated-state entries to .gitignore\n'
  if [[ "$NO_DEPS" -eq 0 ]]; then
    printf '    - install and verify semantic search + managed Auto-Refresh dependencies\n'
  fi
  [[ "$NO_LAUNCHER" -eq 0 ]] && printf '    - wire the aigent command and platform launcher\n'
  printf '\n  Dry run complete. No files changed.\n\n'
  exit 0
fi

[[ ! -e "$TARGET" || -d "$TARGET" ]] || fail "target exists and is not a directory: $TARGET"

# The kernel entry is checked before anything is written into the project: an
# install that cannot put it in place must fail having changed nothing.
KERNEL_REL=".claude/rules/aigent-os-kernel.md"
KERNEL_SRC="$SRC/$KERNEL_REL"
KERNEL_DST="$TARGET/$KERNEL_REL"
CLAUDE_TEMPLATE="$SRC/templates/CLAUDE.md"
[[ -f "$KERNEL_SRC" && -r "$KERNEL_SRC" ]] \
  || fail "the kernel entry $KERNEL_SRC is missing from this checkout. Nothing in the project was changed."
[[ -f "$CLAUDE_TEMPLATE" && -r "$CLAUDE_TEMPLATE" ]] \
  || fail "the CLAUDE.md template $CLAUDE_TEMPLATE is missing from this checkout. Nothing in the project was changed."
# Each folder a CLAUDE.md, kernel or vault-note write goes through must be a
# real directory or absent, never a file or a symlink.
dir_chain_problem() {
  local walked="$TARGET" part IFS='/'
  for part in $1; do
    [[ -n "$part" ]] || continue
    walked="$walked/$part"
    if [[ -L "$walked" ]]; then printf 'refusing to write through symlink: %s' "$walked"; return 0; fi
    if [[ -e "$walked" && ! -d "$walked" ]]; then printf '%s is not a directory' "$walked"; return 0; fi
  done
}
if [[ "$MODE" != "in-place" ]]; then
  for write_dir in ".claude/rules" "vault/concepts"; do
    chain_problem="$(dir_chain_problem "$write_dir")"
    [[ -z "$chain_problem" ]] \
      || fail "$chain_problem. Nothing in the project was changed."
  done
  [[ ! -L "$KERNEL_DST" ]] \
    || fail "refusing to write through symlink: $KERNEL_DST. Nothing in the project was changed."
  [[ ! -e "$KERNEL_DST" || -f "$KERNEL_DST" ]] \
    || fail "$KERNEL_DST exists and is not a file. Nothing in the project was changed."
  [[ ! -L "$TARGET/CLAUDE.md" ]] \
    || fail "refusing to write through symlink: $TARGET/CLAUDE.md. Nothing in the project was changed."
fi

mkdir -p "$TARGET"

AIGENT_TMP="$(mktemp -d)"
KERNEL_STAGED=""
cleanup() {
  rm -rf "$AIGENT_TMP"
  [[ -z "$KERNEL_STAGED" ]] || rm -f "$KERNEL_STAGED"
}
trap cleanup EXIT INT TERM

# The kernel's staging file is reserved before any project file is copied.
# mktemp creates it exclusively under a fresh random name, so nothing can be
# planted or linked there first; the name does not end in .md, so Claude Code
# never loads it as a rule.
if [[ "$MODE" != "in-place" ]]; then
  safe_mkdir_p "$TARGET/.claude/rules" || fail "cannot create $TARGET/.claude/rules (see symlink warning above)"
  KERNEL_STAGED="$(mktemp "$TARGET/.claude/rules/.aigent-os-kernel.XXXXXX")" \
    || fail "cannot reserve a staging file in $TARGET/.claude/rules"
fi

BACKUP_DIR="$TARGET/.aigent/backups"
safe_mkdir_p "$BACKUP_DIR" || fail "cannot create $BACKUP_DIR (see symlink warning above)"
QUARANTINE_DIR="$TARGET/.aigent/quarantine"
# AIGENT_INSTALL_STAMP override exists only so tests/test-installer-fast.sh can
# predict the exact backup/quarantine filename to pre-plant a symlink at
# (mirrors the AIGENT_SRC / AIGENT_OS_DIR / AIGENT_OS_REPO_URL test seams
# elsewhere in this repo). Same caveat as those: an attacker who already
# controls your environment variables has code execution regardless.
STAMP="${AIGENT_INSTALL_STAMP:-$(date -u +%Y%m%dT%H%M%SZ)}"

# Single-file counterpart to copy_missing_tree's per-file handling, factored
# out so every standalone sensitive single-file site (.claude/rules,
# skill-index.json, .claude/agents/*.md) shares one implementation with the
# tree walk below instead of a second hand-copy of the quarantine/symlink
# logic that could drift out of sync.
#
# sensitive=1 marks files that become trusted -- read as agent instructions,
# wired as slash commands/subagents, or run as hooks/daemons -- the next
# time Claude Code touches them. For those, a
# pre-existing file that differs from the framework's copy is quarantined
# instead of silently kept, unless --trust-existing was passed. Byte-
# identical files (e.g. a prior run's own copy) pass through with no action.
#
# is_operator_owned lives inside this function rather than at its call sites
# because copy_missing_file is reached both through copy_missing_tree and from
# four standalone sites; a guard in the callers would leave the direct calls
# unprotected. The check sits after the "destination absent" branch on purpose:
# a declared path that does not exist yet is still a fresh install and still
# receives the canonical framework copy.
is_operator_owned() {
  local relative="${1#"$TARGET"/}"
  [[ "$OPERATOR_OWNED_KEEP" == *$'\n'"$relative"$'\n'* ]]
}

# One create-only publish for every new file. The copy is staged under a mktemp
# name in the destination's folder, checked against the source, and hard-linked
# into place; ln fails if the name exists. The staged name is then removed.
# The file appears complete or not at all, and never replaces one that exists.
# Returns 0 when it created the file; 1 when anything (a file, a folder, a
# dangling symlink) already holds the name, checked before ln, which would
# otherwise put the file inside a folder; and 2 when nothing could be
# published, with no destination left behind and the reason in PUBLISH_ERROR.
publish_new_file() {
  local src="$1" dst="$2" tmp rc=2
  PUBLISH_ERROR=""
  [[ ! -e "$dst" && ! -L "$dst" ]] || return 1
  tmp="$(mktemp "$(dirname -- "$dst")/.aigent-new.XXXXXX" 2>&1)" \
    || { PUBLISH_ERROR="$tmp"; return 2; }
  if ! PUBLISH_ERROR="$(cp "$src" "$tmp" 2>&1)"; then
    :
  elif ! cmp -s "$src" "$tmp"; then
    PUBLISH_ERROR="the staged copy of $src does not match it"
  else
    if [[ -x "$src" ]]; then chmod 755 "$tmp"; else chmod 644 "$tmp"; fi
    if PUBLISH_ERROR="$(ln "$tmp" "$dst" 2>&1)"; then
      rc=0
    elif [[ -e "$dst" || -L "$dst" ]]; then
      rc=1
    fi
  fi
  rm -f "$tmp"
  return "$rc"
}

# Saves a verified copy of an existing file under a fresh mktemp name in
# .aigent/quarantine/ and sets QUARANTINED_TO. If it cannot, the install stops
# and the file is left as it was.
quarantine_copy() {
  local file="$1" rel="${1#"$TARGET"/}" dir
  dir="$QUARANTINE_DIR/$(dirname -- "$rel")"
  safe_mkdir_p "$dir" || fail "cannot create $dir; $file was kept and not replaced"
  QUARANTINED_TO="$(mktemp "$dir/$(basename -- "$rel").$STAMP.XXXXXX")" \
    || fail "cannot reserve a quarantine name for $file; it was kept and not replaced"
  cp "$file" "$QUARANTINED_TO" && cmp -s "$file" "$QUARANTINED_TO" \
    || fail "could not save a verified copy of $file; it was kept and not replaced"
}

# Replaces an existing file by renaming a checked copy over it, so a hard link
# to the old file is not written through. The replacement keeps the mode the
# installed file has (an installed launcher stays executable): cp -p carries
# the old file's mode onto the staged name before the new bytes go in.
replace_file() {
  local src="$1" dst="$2" tmp read_only=0
  tmp="$(mktemp "$(dirname -- "$dst")/.aigent-new.XXXXXX")" || fail "cannot stage a replacement for $dst"
  # A read-only installed file stays read-only: the staged copy is made
  # writable for the new bytes and the bit is put back before the rename.
  [[ -w "$dst" ]] || read_only=1
  if cp -p "$dst" "$tmp" && chmod u+w "$tmp" && cat "$src" > "$tmp" && cmp -s "$src" "$tmp"; then
    [[ "$read_only" -eq 0 ]] || chmod u-w "$tmp"
    mv -f "$tmp" "$dst" && return 0
  fi
  rm -f "$tmp"
  fail "could not replace $dst with the framework copy"
}

copy_missing_file() {
  local source_file="$1" dest_file="$2" sensitive="${3:-0}"
  if [[ ! -e "$dest_file" ]]; then
    if path_is_symlink_safe "$dest_file"; then
      # Create-only: a file that appears between the check and the write (an
      # operator's save, say) is kept, never overwritten.
      local published=0
      publish_new_file "$source_file" "$dest_file" || published=$?
      [[ "$published" -ne 2 ]] || fail "could not copy $source_file to $dest_file: $PUBLISH_ERROR"
    else
      warn_symlink_escape "$dest_file"
    fi
    return 0
  fi
  if is_operator_owned "$dest_file"; then
    printf '  [operator-owned] keep %s\n' "${dest_file#"$TARGET"/}"
    return 0
  fi
  # Issue #147 (docs half): docs/ is never overwritten, since an operator may have edited
  # it, but a doc that differs from this source is named rather than kept in silence.
  # The summary prints once, after the copy (STALE_DOCS_COUNT).
  if [[ "$sensitive" -eq 0 && "$dest_file" == "$TARGET/docs/"* ]] && ! cmp -s "$source_file" "$dest_file" 2>/dev/null; then
    printf '  [stale-doc] %s differs from this source; kept as installed\n' "${dest_file#"$TARGET"/}"
    STALE_DOCS_COUNT=$((STALE_DOCS_COUNT + 1))
    return 0
  fi
  [[ "$sensitive" -eq 1 && "$TRUST_EXISTING" -eq 0 ]] || return 0
  cmp -s "$source_file" "$dest_file" 2>/dev/null && return 0

  # A file already sits where this installer would otherwise place trusted
  # content, and its content differs from what the framework ships.
  # Silently keeping it (the no-clobber behavior non-sensitive sites use)
  # would let a planted file quietly become trusted the next time it's
  # read/run. Quarantine it and install the framework's version instead.
  if ! path_is_symlink_safe "$dest_file"; then
    warn_symlink_escape "$dest_file"
    return 0
  fi
  # The original is saved under a fresh name and checked before it is replaced;
  # if that cannot be done, the install stops with the original in place.
  # shortcut: an operator save that lands after the copy below and before the
  # rename is replaced; its bytes are not in the quarantine copy. Closing that
  # needs an atomic rename-exchange, which is not portable; same race since 19889e8.
  quarantine_copy "$dest_file"
  replace_file "$source_file" "$dest_file"
  printf '  [quarantine] %s differed from the framework copy; original saved to %s\n' \
    "$dest_file" "$QUARANTINED_TO"
}

path_is_excluded() {
  local rel="$1" item
  for item in $2; do
    [[ "$rel" == "$item" || "$rel" == "$item"/* ]] && return 0
  done
  return 1
}

# Public SEO site files under docs/ that belong to the repo's GitHub Pages
# site, not to an installed project.
DOCS_SITE_EXCLUDES="questions index.md _config.yml llms.txt"

copy_missing_tree() {
  local source="$1"
  local destination="$2"
  local sensitive="${3:-0}"
  # Optional: space-separated relative paths (files or subtrees) of source to
  # leave out entirely. Used to copy vault/ without vault/memory when the seat
  # declares its memory root elsewhere, so no dead default tree is created
  # beside the live one, and to keep the public docs site out of installs.
  local exclude="${4:-}"
  [[ -d "$source" ]] || return 0
  safe_mkdir_p "$destination" || return 0
  # Guard against source and destination canonicalizing to the same directory
  # (e.g. a macOS /var -> /private/var symlink, or a Windows 8.3 short-name
  # alias resolving to the same path as the long form). cp -R onto oneself
  # fails hard on BSD and Windows cp, killing the script under set -e.
  [[ "$(cd "$source" && pwd -P)" != "$(cd "$destination" && pwd -P)" ]] || return 0

  # Copy only what's missing, file by file, instead of `cp -R -n`. cp's exit
  # code for a declined no-clobber overwrite is not portable: GNU cp (Linux,
  # Git-for-Windows) exits 0, BSD cp (macOS) exits 1 -- which kills this
  # script under set -e the first time a destination file already exists.
  # -print0 / read -d '' keep this safe for names containing spaces.
  local rel
  while IFS= read -r -d '' rel; do
    rel="${rel#./}"
    [[ -n "$rel" ]] || continue
    path_is_excluded "$rel" "$exclude" && continue
    # `|| true`: this is a many-directory tree copy, so one symlinked
    # directory should skip (safe_mkdir_p already printed the warning) and
    # let the rest of the tree continue -- not abort the whole install via
    # set -e, which a bare failing statement would otherwise trigger.
    safe_mkdir_p "$destination/$rel" || true
  done < <(cd "$source" && find . -type d -print0)

  while IFS= read -r -d '' rel; do
    rel="${rel#./}"
    path_is_excluded "$rel" "$exclude" && continue
    # `|| true`: copy_missing_file's return value is not meaningful success/
    # failure signaling here (it handles and reports its own outcomes), so a
    # non-zero return must never be allowed to trip set -e and abort the
    # whole tree copy over one file.
    copy_missing_file "$source/$rel" "$destination/$rel" "$sensitive" || true
  done < <(cd "$source" && find . -type f -print0)
}

unsafeRawPromoteProcedureTree() {
  local source="$1" destination="$2" reason="$3"
  [[ -n "$reason" ]] || fail "unsafeRawPromoteProcedureTree requires a reason"
  copy_missing_tree "$source" "$destination" 1
}

seed_nightly_templates() {
  local template_root="$SRC/daemons/templates/nightly"
  if [[ ! -d "$template_root" ]]; then
    # Older/minimal source fixtures do not ship the close-parity controller and
    # have nothing to seed. A package that does ship the controller must include
    # its canonical templates; continuing in that case would create a guaranteed
    # first-run failure.
    [[ ! -f "$SRC/daemons/nightly-pass.mjs" ]] \
      || fail "nightly templates missing: $template_root"
    return 0
  fi

  safe_mkdir_p "$TARGET/$MEMORY_REL/runtime" \
    || fail "cannot create $TARGET/$MEMORY_REL/runtime"

  local memory_file
  for memory_file in DREAM_LOG.md MEMORY_CANDIDATES.md SWEEP_LOG.md; do
    copy_missing_file \
      "$template_root/$memory_file" \
      "$TARGET/$MEMORY_REL/$memory_file" \
      0 || true
  done

  local runtime_file
  for runtime_file in \
    BELIEF_STATE.jsonl GOAL_STACK.json LESSONS.jsonl \
    NIGHTLY_CAPTURE_CANDIDATES.jsonl PROCEDURES.jsonl SELF_MODEL.json; do
    copy_missing_file \
      "$template_root/runtime/$runtime_file" \
      "$TARGET/$MEMORY_REL/runtime/$runtime_file" \
      0 || true
  done

  # These framework-wide runtime files predate the nightly controller. Retain
  # their public templates while keeping nightly's own canonical seeds isolated
  # above so an operational ledger is never copied from a development vault.
  for runtime_file in ACTIVE_STATE.json STATE_EVENTS.jsonl; do
    if [[ -f "$SRC/memory/runtime/$runtime_file" ]]; then # memory-root: source template, not a memory tree
      copy_missing_file \
        "$SRC/memory/runtime/$runtime_file" \
        "$TARGET/$MEMORY_REL/runtime/$runtime_file" \
        0 || true
    fi
  done
}

# Files the operator owns once installed (root CLAUDE.md, a shipped vault note)
# are never written after they exist. A copy an earlier installer wrote is only
# detected, by its sha256 in scripts/superseded-shipped.sha256, and named.
SUPERSEDED_LIST="$SRC/scripts/superseded-shipped.sha256"
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}
# True when $TARGET/<rel> is byte for byte an earlier shipped copy of <rel>.
is_superseded_shipped() {
  local rel="$1" hash
  [[ -f "$SUPERSEDED_LIST" && -f "$TARGET/$rel" ]] || return 1
  path_is_symlink_safe "$TARGET/$rel" || return 1
  hash="$(sha256_of "$TARGET/$rel")" || return 1
  grep -qxF "$hash  $rel" "$SUPERSEDED_LIST"
}

if [[ "$MODE" == "copy" ]]; then
  printf '\n  Copying framework files without overwriting user files...\n'
  launcher_shell="$TARGET/launcher/aigent.sh"
  launcher_shell_missing=0
  [[ -e "$launcher_shell" || -L "$launcher_shell" ]] || launcher_shell_missing=1
  # Seed sanitized canonical inputs before the general vault tree. The normal
  # no-clobber copy then preserves these product templates instead of importing
  # development-vault staging content.
  seed_nightly_templates
  for dir in "${COPY_DIRS[@]}"; do
    [[ -d "$SRC/$dir" ]] || continue
    case "$dir" in
      system)
        unsafeRawPromoteProcedureTree \
          "$SRC/$dir" \
          "$TARGET/$dir" \
          "system documents are reviewed multiline procedures loaded by the operating prompt"
        ;;
      skills)
        unsafeRawPromoteProcedureTree \
          "$SRC/$dir" \
          "$TARGET/$dir" \
          "top-level skill trees are reviewed multiline procedures copied into the installed framework"
        ;;
      hooks|daemons) copy_missing_tree "$SRC/$dir" "$TARGET/$dir" 1 ;;
      # scripts/ ships the fleet-baseline-manifest.json doctor.sh --attest
      # reads, and launcher/ ships the platform installers wire_aigent_front_door
      # runs -- both are trusted, framework-owned content in the same sensitivity
      # class as hooks/daemons, not user data. Without this, a pre-existing
      # differing copy at either path was kept forever (the `*)` catch-all
      # below is sensitive=0), so an upgrade could leave doctor attesting
      # against a dead baseline or wiring a stale launcher script.
      scripts|launcher) copy_missing_tree "$SRC/$dir" "$TARGET/$dir" 1 ;;
      vault)
        if [[ "$MEMORY_REL" == "$MEMORY_DEFAULT_REL" ]]; then
          copy_missing_tree "$SRC/vault" "$TARGET/vault" 0
        else
          # The seat declared its memory root elsewhere: copy the vault
          # without its memory subtree, and seed those templates into the
          # declared root instead (missing-only, existing memory untouched).
          copy_missing_tree "$SRC/$dir" "$TARGET/$dir" 0 "memory"
          copy_missing_tree "$SRC/$dir/memory" "$TARGET/$MEMORY_REL" 0 # memory-root: source template, not a memory tree
        fi
        ;;
      memory)
        if [[ "$MEMORY_REL" == "$MEMORY_DEFAULT_REL" ]]; then
          copy_missing_tree "$SRC/$dir" "$TARGET/$dir" 0
        else
          # Same seeds, same declared root, no stray memory/ tree.
          copy_missing_tree "$SRC/$dir" "$TARGET/$MEMORY_REL" 0
        fi
        ;;
      docs) copy_missing_tree "$SRC/$dir" "$TARGET/$dir" 0 "$DOCS_SITE_EXCLUDES" ;;
      *)             copy_missing_tree "$SRC/$dir" "$TARGET/$dir" 0 ;;
    esac
    printf '  [ok] %s/\n' "$dir"
  done
  # Issue #147: one summary for the [stale-doc] lines copy_missing_file printed above. Kept out of
  # the docs case so that case stays the exact one-line call render-boundary-guard audits.
  if [[ "$STALE_DOCS_COUNT" -gt 0 ]]; then
    printf '  [info] %d installed doc(s) differ from this source and were kept. To take the shipped copy, delete the doc and re-run the installer, or compare against %s/docs/.\n' \
      "$STALE_DOCS_COUNT" "$SRC"
  fi
  # Git records this front door as 100644; launcher/install.sh makes it
  # executable too. Restore that contract only for a newly copied file.
  if [[ "$launcher_shell_missing" -eq 1 && -f "$launcher_shell" ]] \
    && path_is_symlink_safe "$launcher_shell"; then
    chmod +x "$launcher_shell"
  fi

else
  printf '\n  Activating this checkout in place; source files already exist.\n'
  seed_nightly_templates
fi

# A shipped vault note is never rewritten once it exists. An unedited copy from
# an earlier version is only named, in either mode, so the operator can update it.
SELF_IMPROVING_NOTE="vault/concepts/Self-Improving CLAUDE.md.md"
if is_superseded_shipped "$SELF_IMPROVING_NOTE"; then
  printf '  [info] %s may be an older copy that sends learned rules to system/ files. Review it and update it by hand from the current aigent-OS copy. It was not changed.\n' \
    "$SELF_IMPROVING_NOTE"
fi

# Create-only through publish_new_file: writes nothing when the destination
# already exists, and stops the install if the copy cannot be published.
# RAW_CREATED says whether this call created the file.
unsafeRawCreateProcedureFile() {
  local source="$1" destination="$2" reason="$3" rc=0
  [[ -n "$reason" ]] || fail "unsafeRawCreateProcedureFile requires a reason"
  publish_new_file "$source" "$destination" || rc=$?
  [[ "$rc" -ne 2 ]] || fail "could not create $destination from $source: $PUBLISH_ERROR"
  RAW_CREATED=0
  [[ "$rc" -ne 0 ]] || RAW_CREATED=1
}

unsafeRawInstallProcedureFile() {
  local source="$1" destination="$2" reason="$3"
  [[ -n "$reason" ]] || fail "unsafeRawInstallProcedureFile requires a reason"
  cp "$source" "$destination"
}

unsafeRawPromoteProcedureFile() {
  local source="$1" destination="$2" reason="$3"
  [[ -n "$reason" ]] || fail "unsafeRawPromoteProcedureFile requires a reason"
  copy_missing_file "$source" "$destination" 1
}

safe_mkdir_p "$TARGET/.claude/rules" || fail "cannot create $TARGET/.claude/rules (see symlink warning above)"
safe_mkdir_p "$TARGET/.claude/skills" || fail "cannot create $TARGET/.claude/skills (see symlink warning above)"
safe_mkdir_p "$TARGET/.claude/agents" || fail "cannot create $TARGET/.claude/agents (see symlink warning above)"
# The kernel entry is framework-owned and replaced whole. A copy that differs
# (an edit, or an older version) is first saved under a name no earlier install
# used, and that copy is checked byte for byte before the kernel is replaced.
# --trust-existing keeps a differing copy, as it does for hooks and skills.
install_kernel() {
  if [[ "$(abspath "$KERNEL_SRC")" == "$(abspath "$KERNEL_DST")" ]]; then
    printf '  [ok] kernel: %s is the source copy\n' "$KERNEL_REL"
    return 0
  fi
  if [[ -f "$KERNEL_DST" ]] && cmp -s "$KERNEL_SRC" "$KERNEL_DST"; then
    printf '  [ok] kernel: %s (unchanged)\n' "$KERNEL_REL"
    return 0
  fi
  if [[ -f "$KERNEL_DST" ]] && is_operator_owned "$KERNEL_DST"; then
    printf '  [operator-owned] keep %s; the kernel was not updated\n' "$KERNEL_REL"
    return 0
  fi
  if [[ -f "$KERNEL_DST" ]]; then
    if [[ "$TRUST_EXISTING" -eq 1 ]]; then
      printf '  [keep] kernel: %s differs from this source and was kept (--trust-existing)\n' "$KERNEL_REL"
      return 0
    fi
    # shortcut: an operator save that lands after the copy below and before the
    # rename is replaced; its bytes are not in the quarantine copy. Closing that
    # needs an atomic rename-exchange, which is not portable; same race since 19889e8.
    quarantine_copy "$KERNEL_DST"
    printf '  [quarantine] %s differed from the framework copy; original saved to %s\n' "$KERNEL_DST" "$QUARANTINED_TO"
  fi
  [[ -n "$KERNEL_STAGED" && -f "$KERNEL_STAGED" && ! -L "$KERNEL_STAGED" ]] \
    || fail "the kernel staging file reserved at the start is gone; the kernel was not replaced"
  unsafeRawInstallProcedureFile \
    "$KERNEL_SRC" \
    "$KERNEL_STAGED" \
    "the aigent-OS kernel entry is reviewed procedure text the installer owns and replaces whole"
  chmod 644 "$KERNEL_STAGED"
  # mv renames over the old entry, so a hard link to the old kernel is not written through.
  cmp -s "$KERNEL_SRC" "$KERNEL_STAGED" && mv -f "$KERNEL_STAGED" "$KERNEL_DST" && cmp -s "$KERNEL_SRC" "$KERNEL_DST" \
    || fail "the kernel entry could not be written to $KERNEL_DST"
  KERNEL_STAGED=""
  printf '  [ok] kernel: %s\n' "$KERNEL_REL"
}
install_kernel

# Root CLAUDE.md is the operator's. It is seeded from the framework template
# (templates/CLAUDE.md, never the checkout's own CLAUDE.md) when absent, after
# the kernel is in place, and never written after that. An older aigent-OS
# kernel inside it is only detected and named.
require_symlink_safe "$TARGET/CLAUDE.md"
unsafeRawCreateProcedureFile \
  "$CLAUDE_TEMPLATE" \
  "$TARGET/CLAUDE.md" \
  "the operator CLAUDE.md template is seeded once into an install that has none"
if [[ "$RAW_CREATED" -eq 1 ]]; then
  printf '  [ok] CLAUDE.md created from the template; it is yours from now on\n'
elif [[ ! -e "$TARGET/CLAUDE.md" ]]; then
  fail "could not create $TARGET/CLAUDE.md from the template"
elif is_superseded_shipped "CLAUDE.md" || grep -qF '<!-- aigent-os:start -->' "$TARGET/CLAUDE.md"; then
  printf '  [info] CLAUDE.md may contain an older aigent-os kernel; the kernel now loads from .claude/rules/aigent-os-kernel.md. Review it and delete the old kernel text by hand. CLAUDE.md was not changed.\n'
else
  printf '  [keep] CLAUDE.md is yours and was not changed\n'
fi

# .claude/rules/post-compact-critical.md is operator-owned doctrine, the
# same class as CLAUDE.md's operator text: an existing install carries the
# operator's own rules and the installer must not replace them. Seed the
# framework starter only when the file is absent; an existing file is kept
# as-is (symlink-guarded, like every other single-file write). Keeping it
# gives up quarantine protection against a file planted here before the
# first install, the same accepted tradeoff as CLAUDE.md's free-text
# region, and narrower than hooks/skills/agents, which stay quarantined.
#
# Deliberately NOT folded into the operator-owned declaration above. Folding it
# in would make preservation here conditional on a declaration file that
# installs upgrading from an earlier version do not have, and would change this
# site's [keep] line, which is observable behavior with a test behind it. The
# declaration is a superset in every other respect: an operator may list this
# path explicitly and get identical treatment.
RULES_SRC="$SRC/.claude/rules/post-compact-critical.md"
RULES_DST="$TARGET/.claude/rules/post-compact-critical.md"
if [[ -f "$RULES_SRC" ]]; then
  # Same-file guard, mirroring the settings.json.template check below: in
  # in-place mode SRC and TARGET canonicalize to the same directory, so a
  # blind cp here would target itself and fail hard on BSD/Windows cp.
  if [[ "$(abspath "$RULES_SRC")" != "$(abspath "$RULES_DST")" ]]; then
    require_symlink_safe "$RULES_DST"
    if [[ -f "$RULES_DST" ]]; then
      printf '  [keep] operator rules file kept (%s)\n' "$RULES_DST"
    else
      unsafeRawPromoteProcedureFile \
        "$RULES_SRC" \
        "$RULES_DST" \
        "the post-compact rule starter is reviewed multiline procedure text seeded only into a fresh install" \
        || true
    fi
  fi
fi

# .claude/skills/<name>/ is a directory tree (SKILL.md plus whatever else
# the skill ships), so it reuses copy_missing_tree(sensitive=1) rather than
# copy_missing_file -- same per-file quarantine/symlink handling, walked
# recursively. This is the runtime location Claude Code actually resolves
# slash commands from. The top-level skills/ mirror is procedure-bearing too
# and therefore goes through its own reason-gated promotion above.
skills_new=0
skills_existing=0
if [[ -d "$SRC/skills" ]]; then
  shopt -s nullglob
  for skill_dir in "$SRC/skills"/*/; do
    [[ -f "$skill_dir/SKILL.md" ]] || continue
    skill_name="$(basename "$skill_dir")"
    skill_dst="$TARGET/.claude/skills/$skill_name"
    if [[ -d "$skill_dst" ]]; then
      ((skills_existing += 1))
    else
      ((skills_new += 1))
    fi
    unsafeRawPromoteProcedureTree \
      "$skill_dir" \
      "$skill_dst" \
      "skill directories contain reviewed multiline procedures promoted into Claude's runtime"
  done
  shopt -u nullglob
fi
printf '  [ok] Skills: %d new, %d existing directories processed\n' "$skills_new" "$skills_existing"

# .claude/agents/*.md are the dispatchable subagent definitions Claude Code
# loads directly (vault/agents/ is just the docs source) -- trusted content
# exactly like a hook, so sensitive=1 here too.
unsafeRawInstallAgentDefinition() {
  local source="$1" destination="$2" reason="$3"
  [[ -n "$reason" ]] || fail "unsafeRawInstallAgentDefinition requires a reason"
  copy_missing_file "$source" "$destination" 1
}

agents_new=0
if [[ -d "$SRC/vault/agents" ]]; then
  shopt -s nullglob
  for agent_file in "$SRC/vault/agents"/*.md; do
    [[ -f "$agent_file" ]] || continue
    if head -20 "$agent_file" | grep -q '^name:' && head -20 "$agent_file" | grep -q '^tools:'; then
      destination="$TARGET/.claude/agents/$(basename "$agent_file")"
      [[ -f "$destination" ]] || ((agents_new += 1))
      unsafeRawInstallAgentDefinition \
        "$agent_file" \
        "$destination" \
        "agent definitions are operator-authored multiline procedure text promoted into Claude's runtime directory" \
        || true
    fi
  done
  shopt -u nullglob
fi
printf '  [ok] Agents: %d new, existing definitions processed\n' "$agents_new"

SETTINGS_SRC="$SRC/.claude/settings.json.template"
SETTINGS_DST="$TARGET/.claude/settings.json"
RENDERED_TMPL="$AIGENT_TMP/settings.rendered.json"
[[ -f "$SETTINGS_SRC" ]] || fail "missing settings template: $SETTINGS_SRC"

render_settings_template() {
  local source="$1" destination="$2" root="$3"

  if command -v python3 >/dev/null 2>&1; then
    MSYS2_ENV_CONV_EXCL=AIGENT_SETTINGS_RENDER_ROOT \
      AIGENT_SETTINGS_RENDER_ROOT="$root" \
      python3 - "$source" "$destination" <<'PY'
import json
import os
import sys

source, destination = sys.argv[1:3]
root = os.environ["AIGENT_SETTINGS_RENDER_ROOT"]
token = "__AIGENT_ROOT__"
replacements = 0

def shell_double_quoted(value):
    return (
        value.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("$", "\\$")
        .replace("`", "\\`")
    )

def replace(value):
    global replacements
    if isinstance(value, str):
        count = value.count(token)
        if not count:
            return value
        replacements += count
        if value == token:
            return root
        return value.replace(token, shell_double_quoted(root))
    if isinstance(value, list):
        return [replace(item) for item in value]
    if isinstance(value, dict):
        if any(token in key for key in value):
            raise ValueError("settings placeholder is not allowed in an object key")
        return {key: replace(item) for key, item in value.items()}
    return value

with open(source, encoding="utf-8") as fh:
    rendered = replace(json.load(fh))
if replacements == 0:
    raise ValueError("settings template contains no __AIGENT_ROOT__ placeholder")
with open(destination, "w", encoding="ascii", newline="\n") as fh:
    json.dump(rendered, fh, ensure_ascii=True, indent=2)
    fh.write("\n")
PY
  elif command -v node >/dev/null 2>&1; then
    MSYS2_ENV_CONV_EXCL=AIGENT_SETTINGS_RENDER_ROOT \
      AIGENT_SETTINGS_RENDER_ROOT="$root" \
      node - "$source" "$destination" <<'JS'
const fs = require('fs');
const [source, destination] = process.argv.slice(2);
const root = process.env.AIGENT_SETTINGS_RENDER_ROOT;
const token = '__AIGENT_ROOT__';
let replacements = 0;

const shellDoubleQuoted = value => value
  .replace(/\\/g, '\\\\')
  .replace(/"/g, '\\"')
  .replace(/\$/g, '\\$')
  .replace(/`/g, '\\`');

const replace = value => {
  if (typeof value === 'string') {
    const count = value.split(token).length - 1;
    if (!count) return value;
    replacements += count;
    return value === token
      ? root
      : value.split(token).join(shellDoubleQuoted(root));
  }
  if (Array.isArray(value)) return value.map(replace);
  if (value && typeof value === 'object') {
    if (Object.keys(value).some(key => key.includes(token))) {
      throw new Error('settings placeholder is not allowed in an object key');
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replace(item)]));
  }
  return value;
};

const rendered = replace(JSON.parse(fs.readFileSync(source, 'utf8')));
if (!replacements) throw new Error('settings template contains no __AIGENT_ROOT__ placeholder');
const output = (JSON.stringify(rendered, null, 2) + '\n')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029');
fs.writeFileSync(destination, output, 'utf8');
JS
  else
    printf 'rendering settings.json requires python3 or node\n' >&2
    return 69
  fi
}

render_settings_template "$SETTINGS_SRC" "$RENDERED_TMPL" "$TARGET" \
  || fail "could not render a valid settings template"

require_symlink_safe "$SETTINGS_DST"
if [[ ! -f "$SETTINGS_DST" ]]; then
  cp "$RENDERED_TMPL" "$SETTINGS_DST"
  printf '  [ok] .claude/settings.json created\n'
else
  # Guard the backup leaf for the same reason as the CLAUDE.md backup above.
  require_symlink_safe "$BACKUP_DIR/settings.json.$STAMP"
  cp "$SETTINGS_DST" "$BACKUP_DIR/settings.json.$STAMP"
  MERGED="$AIGENT_TMP/settings.merged.json"
  MERGE_OK=0

  if command -v python3 >/dev/null 2>&1; then
    cat > "$AIGENT_TMP/merge-settings.py" <<'PY'
import json
import os
import re
import shlex
import sys

base_path, add_path, out_path = sys.argv[1:4]
with open(base_path, encoding="utf-8") as fh:
    base = json.load(fh)
with open(add_path, encoding="utf-8") as fh:
    addition = json.load(fh)

MANAGED_SCALARS = {
    ("env", "AIGENT_ROOT"),
    ("env", "AIGENT_VAULT"),
}

def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))

def tokenize(command):
    # Quote-aware split with backslash escapes DISABLED: a backslash is a
    # Windows path separator here, never an escape (shlex.split would turn
    # an unquoted C:\old\daemons\x.mjs into C:olddaemonsx.mjs and lose the
    # path), and the node merger below treats backslashes literally too, so
    # both runtimes must agree on the same tokens.
    lexer = shlex.shlex(command, posix=True)
    lexer.escape = ""
    # No comment syntax either: shlex.shlex defaults commenters to "#"
    # (shlex.split clears it), which would cut a path like /proj#2/x.mjs
    # short while the node tokenizer keeps it whole.
    lexer.commenters = ""
    # Whitespace is exactly what shlex treats as whitespace (space, tab,
    # CR, LF); the node tokenizer below splits on the same four characters.
    lexer.whitespace = " \t\r\n"
    lexer.whitespace_split = True
    try:
        return list(lexer)
    except ValueError:
        # Unbalanced quotes or similar: land in "ambiguous" (empty identity)
        # below rather than raising out of a merge on a malformed command.
        return command.split()

def is_path_like(token):
    return "/" in token or "\\" in token

def hook_identity(hook):
    # Empty string means "cannot identify this hook" (no command at all, a
    # prompt-type hook, an unparseable command, or a script with no
    # directory component): callers must never treat that as a match, or
    # every one of those hooks would collide and dedupe against each other.
    # Ambiguity never authorizes removal.
    command = hook.get("command", "") if isinstance(hook, dict) else ""
    if not command:
        return ""
    tokens = tokenize(command)
    if not tokens:
        return ""

    # The interpreter (tokens[0]) never identifies the hook: `/usr/bin/node
    # /old/daemons/x.mjs` must resolve to the script, not to "node" via the
    # interpreter's own absolute path. The script is the first path-like
    # token AFTER tokens[0], in original order -- quote-aware tokenize()
    # already keeps a decoy like `bash -c "echo 'hi'"` as its own token, so
    # a following unquoted real path is found correctly without needing to
    # prefer quoted tokens over unquoted ones. Only when NOTHING after
    # tokens[0] is path-like, and tokens[0] itself carries a separator, does
    # tokens[0] stand in as the script -- direct execution of an executable
    # path with no separate interpreter (the command IS the script).
    script = next((t for t in tokens[1:] if is_path_like(t)), None)
    if script is None:
        if is_path_like(tokens[0]):
            script = tokens[0]
        else:
            return ""

    parts = [p for p in re.split(r"[\\/]+", script) if p]
    # Ownership is the script's last TWO path components (dir/basename), not
    # the basename alone -- `extensions/gateguard.mjs` must never collide
    # with `daemons/gateguard.mjs` just because they share a basename. A
    # bare filename with no directory (one component) can never form that
    # tail, so it stays ambiguous and kept: the template never ships a bare
    # filename, so nothing real can duplicate through this path.
    if len(parts) < 2:
        return ""
    return "/".join(parts[-2:])

# Hooks the framework once shipped and has since removed, by the same dir/basename identity. The
# merge only ever added or replaced template hooks, so a removed hook stayed wired in every
# existing install forever. A hook on this list is removed from every event, including events the
# template does not have, and reported as "[merge] retired", but only when it is this install's own
# copy and the command does nothing else. Any other match is kept and reported as "[merge] WARNING":
# a script of the same name elsewhere belongs to the operator, and a compound command may carry
# other work. The node merger below carries the identical list and rule.
# 2026-11-05: Caddy (13 to 22 s per prompt, cancelled at its limit; replaced by
# daemons/prompt-context.sh, skill matching is native in Claude Code).
# 2026-12-09: hooks whose output never reached the model or that did nothing: ctx-refresh-sensor
# (an exit-0 stub), suggest-compact (PostToolUse stdout; the runner manages clears),
# discipline-check (Stop stdout), gateguard (opt-in, enabled nowhere, a pause rather than a boundary).
RETIRED_HOOK_IDENTITIES = {
    "daemons/caddy.sh",
    "daemons/caddy-detect-new-skill.sh",
    "daemons/ctx-refresh-sensor.mjs",
    "hooks/suggest-compact.sh",
    "daemons/discipline-check.mjs",
    "daemons/gateguard.mjs",
}

COMPOUND_COMMAND = re.compile(r"&&|\|\||[;|&\n`]|\$\(")

def norm_path(value):
    value = value.replace("\\", "/").rstrip("/")
    match = re.match(r"^/([A-Za-z])(/.*)?$", value)
    if match:
        value = match.group(1) + ":" + (match.group(2) or "")
    return value.lower()

def real_path(value):
    # Canonical spelling of an absolute path so one file written two ways compares equal: symlinks
    # resolved (macOS /var -> /private/var), and on Windows the /c/ and C:/ drive forms, case and 8.3
    # short names unified. Only the directory is resolved, so a symlinked script is not followed
    # away from this install. The nearest existing ancestor is resolved, so a path that is gone still
    # compares. Relative and variable paths pass through.
    value = value.replace("\\", "/")
    if os.name == "nt":
        match = re.match(r"^/([A-Za-z])(/.*)?$", value)
        if match:
            value = match.group(1) + ":" + (match.group(2) or "/")
    if not (value.startswith("/") or re.match(r"^[A-Za-z]:/", value)):
        return norm_path(value)
    head, base = os.path.split(value.rstrip("/"))
    tail = [base] if base else []
    while head and not os.path.exists(head):
        parent, name = os.path.split(head)
        if parent == head:
            break
        tail.insert(0, name)
        head = parent
    return norm_path("/".join([os.path.realpath(head).replace("\\", "/")] + tail))

def is_installed_copy(command, root):
    # True when the hook's script is at this install's root: under the absolute root, under a variable
    # that names the project, or relative to it.
    tokens = tokenize(command)
    raw = next((t for t in tokens[1:] if is_path_like(t)), tokens[0] if tokens else "")
    script = norm_path(raw)
    for prefix in ("$claude_project_dir/", "${claude_project_dir}/", "$aigent_root/", "${aigent_root}/", "./"):
        if script.startswith(prefix):
            script = script[len(prefix):]
            break
    else:
        real_script = real_path(raw)
        real_root = real_path(root)
        if real_script.startswith(real_root + "/"):
            script = real_script[len(real_root) + 1:]
    return script.count("/") == 1

def sweep_retired_hooks(settings, root):
    hooks = settings.get("hooks") if isinstance(settings, dict) else None
    if not isinstance(hooks, dict):
        return settings
    for event in list(hooks):
        groups = hooks[event]
        if not isinstance(groups, list):
            continue
        kept = []
        for group in groups:
            if not isinstance(group, dict) or not isinstance(group.get("hooks"), list):
                kept.append(group)
                continue
            remaining = []
            for hook in group["hooks"]:
                command = hook.get("command", "") if isinstance(hook, dict) else ""
                compound = isinstance(command, str) and (COMPOUND_COMMAND.search(command) or " -c " in command)
                if compound and any(name in command.replace("\\", "/") for name in RETIRED_HOOK_IDENTITIES):
                    print(f"  [merge] WARNING kept a compound command that calls a retired hook; remove the call by hand: {command}")
                elif hook_identity(hook) in RETIRED_HOOK_IDENTITIES:
                    if is_installed_copy(command, root):
                        print(f"  [merge] retired {command}")
                        continue
                    else:
                        print(f"  [merge] WARNING kept {command}: it has a retired hook's name but is not this install's copy. If it is yours, leave it; if it is an old install's, remove this hook from settings.json by hand")
                remaining.append(hook)
            if remaining:
                kept.append({**group, "hooks": remaining})
        if kept:
            hooks[event] = kept
        else:
            del hooks[event]
    return settings

def merge_hook_groups(old_groups, new_groups):
    # new_groups is the freshly rendered template: it always wins for any
    # hook it ships. old_groups keeps only the hooks the template does NOT
    # ship (identified by resolved dir/basename identity, not by matching
    # the whole group byte-for-byte) -- a hook already in the template but
    # spelled with a different path prefix or slash direction is dropped
    # instead of kept alongside a second, correct copy. An empty identity
    # never matches anything, so ambiguous (e.g. commandless) hooks are
    # never deduped against each other.
    template_identities = set()
    for group in new_groups:
        for hook in group.get("hooks", []):
            identity = hook_identity(hook)
            if identity:
                template_identities.add(identity)
    kept = []
    for group in old_groups:
        remaining = []
        for hook in group.get("hooks", []):
            identity = hook_identity(hook)
            if identity and identity in template_identities:
                print(f"  [merge] dropped {hook.get('command', hook) if isinstance(hook, dict) else hook}")
                continue
            remaining.append(hook)
        if remaining:
            kept.append({**group, "hooks": remaining})
    return list(new_groups) + kept

def merge(old, new, path=()):
    if path in MANAGED_SCALARS:
        return new
    if len(path) == 2 and path[0] == "hooks" and isinstance(old, list) and isinstance(new, list):
        return merge_hook_groups(old, new)
    if isinstance(old, dict) and isinstance(new, dict):
        result = dict(old)
        for key, value in new.items():
            result[key] = merge(old[key], value, path + (key,)) if key in old else value
        return result
    if isinstance(old, list) and isinstance(new, list):
        result = list(old)
        seen = {canonical(item) for item in result}
        for item in new:
            marker = canonical(item)
            if marker not in seen:
                result.append(item)
                seen.add(marker)
        return result
    return old

with open(out_path, "w", encoding="utf-8") as fh:
    # The settings file is <root>/.claude/settings.json.
    root = os.path.dirname(os.path.dirname(os.path.abspath(base_path)))
    json.dump(sweep_retired_hooks(merge(base, addition), root), fh, indent=2)
    fh.write("\n")
PY
    if python3 "$AIGENT_TMP/merge-settings.py" "$SETTINGS_DST" "$RENDERED_TMPL" "$MERGED" 2>/dev/null; then
      MERGE_OK=1
    fi
  elif command -v node >/dev/null 2>&1; then
    cat > "$AIGENT_TMP/merge-settings.cjs" <<'JS'
const fs = require('fs');
const [basePath, addPath, outPath] = process.argv.slice(2);
const base = JSON.parse(fs.readFileSync(basePath, 'utf8'));
const addition = JSON.parse(fs.readFileSync(addPath, 'utf8'));
const managed = new Set(['env.AIGENT_ROOT', 'env.AIGENT_VAULT']);
const normalize = value => Array.isArray(value)
  ? value.map(normalize)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])]))
    : value;
const canonical = value => JSON.stringify(normalize(value));
// Quote-aware tokenizer mirroring python's shlex.split: a double- or
// single-quoted run is one token with its quotes stripped (and, inside a
// double-quoted run, a single quote is literal text, never a nested quote
// -- an apostrophe in a user's home directory name must not end the match
// early). An unterminated quote is unparseable: fall back to a naive
// whitespace split so it lands in "ambiguous" (empty identity) below
// rather than throwing on a malformed command.
const tokenize = command => {
  const tokens = [];
  let current = '';
  let quote = null;
  let sawToken = false;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      sawToken = true;
    } else if (/[ \t\r\n]/.test(ch)) {
      // The same four whitespace characters python's shlex splits on; a
      // broader \s (form feed, no-break space) would split where python
      // does not and the two mergers would disagree.
      if (sawToken) {
        tokens.push(current);
        current = '';
        sawToken = false;
      }
    } else {
      current += ch;
      sawToken = true;
    }
  }
  if (sawToken) tokens.push(current);
  if (quote) return command.split(/[ \t\r\n]+/).filter(Boolean);
  return tokens;
};
const isPathLike = token => token.includes('/') || token.includes('\\');
const hookIdentity = hook => {
  // Empty string means "cannot identify this hook" (no command at all, a
  // prompt-type hook, an unparseable command, or a script with no
  // directory component): callers must never treat that as a match, or
  // every one of those hooks would collide and dedupe against each other.
  // Ambiguity never authorizes removal.
  const command = hook && typeof hook === 'object' ? (hook.command || '') : '';
  if (!command) return '';
  const tokens = tokenize(command);
  if (!tokens.length) return '';
  // The interpreter (tokens[0]) never identifies the hook: `/usr/bin/node
  // /old/daemons/x.mjs` must resolve to the script, not to "node" via the
  // interpreter's own absolute path. The script is the first path-like
  // token AFTER tokens[0], in original order -- quote-aware tokenize()
  // already keeps a decoy like `bash -c "echo 'hi'"` as its own token, so
  // a following unquoted real path is found correctly without needing to
  // prefer quoted tokens over unquoted ones. Only when NOTHING after
  // tokens[0] is path-like, and tokens[0] itself carries a separator, does
  // tokens[0] stand in as the script -- direct execution of an executable
  // path with no separate interpreter (the command IS the script).
  let script = tokens.slice(1).find(isPathLike);
  if (script === undefined) {
    if (isPathLike(tokens[0])) {
      script = tokens[0];
    } else {
      return '';
    }
  }
  const parts = script.split(/[\\/]+/).filter(Boolean);
  // Ownership is the script's last TWO path components (dir/basename), not
  // the basename alone -- `extensions/gateguard.mjs` must never collide
  // with `daemons/gateguard.mjs` just because they share a basename. A
  // bare filename with no directory (one component) can never form that
  // tail, so it stays ambiguous and kept: the template never ships a bare
  // filename, so nothing real can duplicate through this path.
  if (parts.length < 2) return '';
  return parts.slice(-2).join('/');
};
// See merge_hook_groups in the python merger above for the rationale: the
// template's groups always win, and an old group keeps only the hooks the
// template does not ship (matched by resolved dir/basename identity, not
// by whole-group equality). Ports the same algorithm so both mergers stay
// behaviorally identical. An empty identity never matches anything, so
// ambiguous (e.g. commandless) hooks are never deduped against each other.
// Retired framework hooks: the same list and rule as RETIRED_HOOK_IDENTITIES and
// sweep_retired_hooks in the python merger above.
const RETIRED_HOOK_IDENTITIES = new Set([
  'daemons/caddy.sh',
  'daemons/caddy-detect-new-skill.sh',
  'daemons/ctx-refresh-sensor.mjs',
  'hooks/suggest-compact.sh',
  'daemons/discipline-check.mjs',
  'daemons/gateguard.mjs',
]);
const COMPOUND_COMMAND = /&&|\|\||[;|&\n`]|\$\(/;
const normPath = value => {
  const slashed = value.replace(/\\/g, '/').replace(/\/+$/, '');
  const match = slashed.match(/^\/([A-Za-z])(\/.*)?$/);
  return (match ? `${match[1]}:${match[2] || ''}` : slashed).toLowerCase();
};
// Canonical spelling of an absolute path: see real_path in the python merger above.
const realPath = value => {
  let v = value.replace(/\\/g, '/');
  if (process.platform === 'win32') {
    const m = v.match(/^\/([A-Za-z])(\/.*)?$/);
    if (m) v = `${m[1]}:${m[2] || '/'}`;
  }
  if (!(v.startsWith('/') || /^[A-Za-z]:\//.test(v))) return normPath(v);
  const path = require('path');
  let head = path.dirname(v.replace(/\/+$/, ''));
  const tail = [path.basename(v.replace(/\/+$/, ''))];
  while (!fs.existsSync(head) && path.dirname(head) !== head) {
    tail.unshift(path.basename(head));
    head = path.dirname(head);
  }
  return normPath([fs.realpathSync.native(head), ...tail].join('/'));
};
const isInstalledCopy = (command, root) => {
  const tokens = tokenize(command);
  const raw = tokens.slice(1).find(isPathLike) ?? tokens[0] ?? '';
  let script = normPath(raw);
  const variable = ['$claude_project_dir/', '${claude_project_dir}/', '$aigent_root/', '${aigent_root}/', './']
    .find(prefix => script.startsWith(prefix));
  if (variable) script = script.slice(variable.length);
  else {
    const realScript = realPath(raw);
    const realRoot = realPath(root);
    if (realScript.startsWith(`${realRoot}/`)) script = realScript.slice(realRoot.length + 1);
  }
  return script.split('/').length === 2;
};
const sweepRetiredHooks = (settings, root) => {
  const hooks = settings && settings.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return settings;
  for (const event of Object.keys(hooks)) {
    if (!Array.isArray(hooks[event])) continue;
    const kept = [];
    for (const group of hooks[event]) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) { kept.push(group); continue; }
      const remaining = [];
      for (const hook of group.hooks) {
        const command = hook && typeof hook === 'object' && typeof hook.command === 'string' ? hook.command : '';
        const compound = COMPOUND_COMMAND.test(command) || command.includes(' -c ');
        if (compound && [...RETIRED_HOOK_IDENTITIES].some(name => command.replace(/\\/g, '/').includes(name))) {
          console.log(`  [merge] WARNING kept a compound command that calls a retired hook; remove the call by hand: ${command}`);
        } else if (RETIRED_HOOK_IDENTITIES.has(hookIdentity(hook))) {
          if (isInstalledCopy(command, root)) {
            console.log(`  [merge] retired ${command}`);
            continue;
          } else {
            console.log(`  [merge] WARNING kept ${command}: it has a retired hook's name but is not this install's copy. If it is yours, leave it; if it is an old install's, remove this hook from settings.json by hand`);
          }
        }
        remaining.push(hook);
      }
      if (remaining.length) kept.push({ ...group, hooks: remaining });
    }
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  return settings;
};
const mergeHookGroups = (oldGroups, newGroups) => {
  const templateIdentities = new Set();
  for (const group of newGroups) {
    for (const hook of group.hooks || []) {
      const identity = hookIdentity(hook);
      if (identity) templateIdentities.add(identity);
    }
  }
  const kept = [];
  for (const group of oldGroups) {
    const remaining = [];
    for (const hook of group.hooks || []) {
      const identity = hookIdentity(hook);
      if (identity && templateIdentities.has(identity)) {
        const label = hook && typeof hook === 'object' && hook.command ? hook.command : JSON.stringify(hook);
        console.log(`  [merge] dropped ${label}`);
        continue;
      }
      remaining.push(hook);
    }
    if (remaining.length) kept.push({ ...group, hooks: remaining });
  }
  return [...newGroups, ...kept];
};
function merge(oldValue, newValue, path = []) {
  if (managed.has(path.join('.'))) return newValue;
  if (path.length === 2 && path[0] === 'hooks' && Array.isArray(oldValue) && Array.isArray(newValue)) {
    return mergeHookGroups(oldValue, newValue);
  }
  if (Array.isArray(oldValue) && Array.isArray(newValue)) {
    const result = [...oldValue];
    const seen = new Set(result.map(canonical));
    for (const item of newValue) {
      const marker = canonical(item);
      if (!seen.has(marker)) { result.push(item); seen.add(marker); }
    }
    return result;
  }
  if (oldValue && newValue && typeof oldValue === 'object' && typeof newValue === 'object'
      && !Array.isArray(oldValue) && !Array.isArray(newValue)) {
    const result = { ...oldValue };
    for (const [key, value] of Object.entries(newValue)) {
      result[key] = key in oldValue ? merge(oldValue[key], value, [...path, key]) : value;
    }
    return result;
  }
  return oldValue;
}
// The settings file is <root>/.claude/settings.json.
const root = require('path').dirname(require('path').dirname(require('path').resolve(basePath)));
fs.writeFileSync(outPath, JSON.stringify(sweepRetiredHooks(merge(base, addition), root), null, 2) + '\n');
JS
    if node "$AIGENT_TMP/merge-settings.cjs" "$SETTINGS_DST" "$RENDERED_TMPL" "$MERGED" 2>/dev/null; then
      MERGE_OK=1
    fi
  fi

  if [[ "$MERGE_OK" -eq 1 ]] && [[ -s "$MERGED" ]]; then
    mv "$MERGED" "$SETTINGS_DST"
    printf '  [ok] Existing settings.json merged (backup saved)\n'
  else
    require_symlink_safe "$TARGET/.claude/settings.aigent.json"
    cp "$RENDERED_TMPL" "$TARGET/.claude/settings.aigent.json"
    printf '  [warn] Existing settings.json was not valid JSON or no JSON runtime was available.\n'
    printf '         It was left untouched. Merge .claude/settings.aigent.json manually.\n'
  fi
fi
# settings.json.template is unconditionally regenerated here (not gated on
# `! -e`, unlike every sensitive site above) -- every install run overwrites
# it with SRC's trusted copy, so unlike hooks/skills/agents/rules it can
# never silently keep a planted or stale template. No quarantine logic
# needed; the existing require_symlink_safe guard is sufficient.
if [[ "$(abspath "$SETTINGS_SRC")" != "$(abspath "$TARGET/.claude/settings.json.template")" ]]; then
  require_symlink_safe "$TARGET/.claude/settings.json.template"
  cp "$SETTINGS_SRC" "$TARGET/.claude/settings.json.template"
fi

# skill-index.json is the local skill catalog the boot summary and /diagnose read. It
# is trusted metadata in the same sensitivity class as a hook.
if [[ -f "$SRC/.claude/skill-index.json" ]]; then
  copy_missing_file "$SRC/.claude/skill-index.json" "$TARGET/.claude/skill-index.json" 1 || true
fi

safe_mkdir_p "$TARGET/vault/daily" || fail "cannot create $TARGET/vault/daily (see symlink warning above)"
safe_mkdir_p "$TARGET/vault/projects" || fail "cannot create $TARGET/vault/projects (see symlink warning above)"
safe_mkdir_p "$TARGET/vault/people" || fail "cannot create $TARGET/vault/people (see symlink warning above)"
safe_mkdir_p "$TARGET/vault/concepts" || fail "cannot create $TARGET/vault/concepts (see symlink warning above)"
safe_mkdir_p "$TARGET/$MEMORY_REL" || fail "cannot create $TARGET/$MEMORY_REL (see symlink warning above)"
safe_mkdir_p "$TARGET/.aigent" || fail "cannot create $TARGET/.aigent (see symlink warning above)"

STATE_FILE="$TARGET/.aigent/state.json"
if [[ ! -f "$STATE_FILE" ]]; then
  require_symlink_safe "$STATE_FILE"
  cat > "$STATE_FILE" <<'JSON'
{
  "schemaVersion": 1,
  "status": "uninitialized",
  "completedAt": null
}
JSON
fi

# Install-source record (issue #147). The baseline manifest names the commit its
# pins were CUT from, not the commit this install came from, so two installs
# sharing a baseline looked identical. Stamp the source commit on every install
# (a reinstall replaces it) so doctor --attest can report it. A source that is
# not the top of a git checkout (an archive, or a folder inside another repo)
# records no commit rather than guessing one.
SOURCE_RECORD="$TARGET/.aigent/install-source.json"
SOURCE_KIND="archive"
SOURCE_COMMIT="null"
SOURCE_DIRTY="null"
if command -v git >/dev/null 2>&1 \
  && [[ "$(git -C "$SRC" rev-parse --is-inside-work-tree 2>/dev/null)" == "true" ]] \
  && [[ -z "$(git -C "$SRC" rev-parse --show-prefix 2>/dev/null)" ]]; then
  source_sha="$(git -C "$SRC" rev-parse --verify -q HEAD 2>/dev/null || true)"
  if [[ "$source_sha" =~ ^[0-9a-f]{40}$ ]]; then
    SOURCE_KIND="git"
    SOURCE_COMMIT="\"$source_sha\""
    if [[ -n "$(git -C "$SRC" status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
      SOURCE_DIRTY="true"
    else
      SOURCE_DIRTY="false"
    fi
  fi
fi
require_symlink_safe "$SOURCE_RECORD"
# Staged under a mktemp name in its own folder, never a fixed name a link could
# be planted at, then renamed into place.
SOURCE_RECORD_TMP="$(mktemp "$(dirname -- "$SOURCE_RECORD")/.install-source.XXXXXX")" \
  || fail "cannot stage $SOURCE_RECORD"
cat > "$SOURCE_RECORD_TMP" <<JSON
{
  "schemaVersion": 1,
  "source_kind": "$SOURCE_KIND",
  "source_commit": $SOURCE_COMMIT,
  "source_dirty": $SOURCE_DIRTY,
  "installed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
JSON
chmod 644 "$SOURCE_RECORD_TMP"
mv -f "$SOURCE_RECORD_TMP" "$SOURCE_RECORD" || { rm -f "$SOURCE_RECORD_TMP"; fail "cannot write $SOURCE_RECORD"; }
printf '  [ok] Vault directories and first-run state ready\n'

GITIGNORE="$TARGET/.gitignore"
GI_START='# aigent-os:generated-state:start'
GI_END='# aigent-os:generated-state:end'
GI_BLOCK="$AIGENT_TMP/gitignore.block"
# Managed ignore set: every path a fresh install or normal
# session can generate under TARGET needs an entry here, not just the .aigent/
# state directory -- the prompt journal (utterance-journal*.jsonl, rotated
# sidecars included), the semantic-search node_modules/ the deps step below
# can npm-install, an Obsidian .obsidian/ workspace dir once TARGET's vault/
# is opened as a vault, and the settings.local.json Claude Code itself writes
# for machine-local overrides. The semantic-search index-deny.json belongs here
# too: it is hand-written rather than generated, but it names the operator's own
# confidential folders, so it must never be committable from TARGET. Same
# treatment for namespace-registry.local.json (issue #48): the seat-owned
# extension registry, hand-written and never generated.
cat > "$GI_BLOCK" <<EOF_GI
$GI_START
.aigent/
$MEMORY_REL/embeddings.json
$MEMORY_REL/embeddings.json.tmp-*
$MEMORY_REL/HEAT_INDEX.json
$MEMORY_REL/HEAT_INDEX.json.tmp-*
$MEMORY_REL/.daemon-errors.log
$( [[ "$MEMORY_REL" == "memory" ]] || printf '%s\n' 'memory/.daemon-errors.log' )
.claude/settings.aigent.json
.claude/settings.local.json
**/runtime/utterance-journal*.jsonl
**/runtime/stop-writer/
**/runtime/NIGHTLY_PASS_STATE.json
**/semantic-search/index-deny.json
**/semantic-search/namespace-registry.local.json
node_modules/
.obsidian/
$GI_END
EOF_GI
require_symlink_safe "$GITIGNORE"
if [[ -f "$GITIGNORE" ]]; then
  # Marker validation: the awk strip below turns "managed"
  # on at the first start marker and off at the first end marker, printing
  # everything else. A malformed marker pair -- a stray extra start/end line
  # from a hand edit or a bad merge, or the two out of order -- makes that
  # toggle land wrong for the rest of the file, silently deleting whatever
  # hand-written rules follow. Refuse to touch the file rather than guess.
  start_count="$(grep -c -F -x "$GI_START" "$GITIGNORE" || true)"
  end_count="$(grep -c -F -x "$GI_END" "$GITIGNORE" || true)"
  if [[ "$start_count" -gt 1 || "$end_count" -gt 1 || "$start_count" != "$end_count" ]]; then
    fail "$GITIGNORE has a malformed aigent-os managed block (found $start_count start marker(s), $end_count end marker(s)) -- refusing to edit it automatically. Remove the stray '$GI_START' / '$GI_END' line(s) by hand, then re-run."
  fi
  if [[ "$start_count" -eq 1 ]]; then
    start_line="$(grep -n -F -x "$GI_START" "$GITIGNORE" | head -1 | cut -d: -f1)"
    end_line="$(grep -n -F -x "$GI_END" "$GITIGNORE" | head -1 | cut -d: -f1)"
    if [[ "$start_line" -gt "$end_line" ]]; then
      fail "$GITIGNORE has an aigent-os managed block with the end marker before the start marker -- refusing to edit it automatically. Fix the marker order by hand, then re-run."
    fi
  fi

  # As with the CLAUDE.md and settings.json backups, a validated block is
  # backed up before strip/rewrite so the edit remains recoverable.
  require_symlink_safe "$BACKUP_DIR/.gitignore.$STAMP"
  cp "$GITIGNORE" "$BACKUP_DIR/.gitignore.$STAMP"

  GI_CLEAN="$AIGENT_TMP/gitignore.clean"
  awk -v start="$GI_START" -v end="$GI_END" '
    $0 == start { managed = 1; next }
    $0 == end   { managed = 0; next }
    !managed    { print }
  ' "$GITIGNORE" > "$GI_CLEAN"
  {
    cat "$GI_CLEAN"
    [[ ! -s "$GI_CLEAN" ]] || printf '\n'
    cat "$GI_BLOCK"
  } > "$GITIGNORE"
else
  cp "$GI_BLOCK" "$GITIGNORE"
fi
printf '  [ok] Generated local state excluded from git\n'

if [[ "$NO_DEPS" -eq 1 ]]; then
  printf '  [skip] Node.js dependencies (--no-deps); managed Auto-Refresh may be unavailable\n'
else
  command -v node >/dev/null 2>&1 \
    || fail "Node.js 18+ is required for the default managed Auto-Refresh install. Install Node.js and rerun, or pass --no-deps for the unmanaged fallback."
  command -v npm >/dev/null 2>&1 \
    || fail "npm is required for the default managed Auto-Refresh install. Install Node.js with npm and rerun, or pass --no-deps."

  NODE_MAJOR="$(node --version | sed 's/^v//' | cut -d. -f1)"
  if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || ((NODE_MAJOR < 18)); then
    fail "Node.js 18+ is required for managed Auto-Refresh; found $(node --version). Upgrade Node.js or pass --no-deps for the unmanaged fallback."
  fi

  # Two independent dependency roots: semantic search and the managed PTY transport.
  for DEP_DIR in semantic-search transport-deps; do
    if [[ ! -f "$TARGET/daemons/$DEP_DIR/package.json" ]]; then
      printf '  [skip] No %s package found\n' "$DEP_DIR"
      continue
    fi
    printf '  Checking %s dependencies (network access may occur)...\n' "$DEP_DIR"
    # npm never runs in the live root (issue #138): a verified tree is left
    # alone, and anything else is staged, proven to load, then swapped in.
    # Only the named package's build script runs; --ignore-scripts stays on.
    DEP_REBUILD="sharp"
    [[ "$DEP_DIR" == "transport-deps" ]] && DEP_REBUILD="node-pty"
    DEP_RC=0
    DEP_OUT="$(node "$SRC/scripts/dependency-root.mjs" "$TARGET/daemons/$DEP_DIR" "$DEP_REBUILD")" || DEP_RC=$?
    DEP_WHY="${DEP_OUT#*|}"
    case "$DEP_RC" in
      0) ;;
      2) fail "$DEP_DIR has no node_modules in place ($DEP_WHY). Rerun the installer to restore the previous tree." ;;
      *) fail "$DEP_DIR dependencies could not be installed ($DEP_WHY). Fix the reported error and rerun, or pass --no-deps for the unmanaged fallback." ;;
    esac
    DEP_RESULT="${DEP_OUT%%|*}"
    case "$DEP_RESULT" in
      unchanged) printf '  [ok] %s dependencies match the lockfile and load; npm not run\n' "$DEP_DIR" ;;
      kept-previous) printf '  [warn] %s dependencies not updated (%s); the existing tree was kept\n' "$DEP_DIR" "$DEP_WHY" ;;
      kept-unusable|installed-unverified)
        [[ "$DEP_DIR" != "transport-deps" ]] \
          || fail "node-pty is not usable ($DEP_WHY). Install platform build tools and rerun, or pass --no-deps for the unmanaged fallback."
        printf '  [warn] %s dependencies are in place but do not load (%s)\n' "$DEP_DIR" "$DEP_WHY"
        ;;
    esac
    if [[ -n "$DEP_WHY" && ( "$DEP_RESULT" == "updated" || "$DEP_RESULT" == "unchanged" ) ]]; then
      printf '  [warn] %s: %s\n' "$DEP_DIR" "$DEP_WHY"
    fi
    if [[ "$DEP_DIR" == "semantic-search" ]]; then
      # Installed is not loadable (issue #107): a tree whose package holds only a
      # stale .cache used to pass here and attest COMPLIANT. One bounded,
      # read-only check, shared with doctor.sh --attest, decides.
      PROBE_RC=0; PROBE="$(bash "$TARGET/scripts/doctor.sh" "$TARGET" --component semantic_search 2>/dev/null)" || PROBE_RC=$?
      PROBE_WHY="${PROBE#*-- }"; [ -n "$PROBE" ] || PROBE_WHY="doctor gave no answer"
      case "$PROBE_RC" in
        0) printf '  [ok] %s dependencies installed and loadable -- %s\n' "$DEP_DIR" "$PROBE_WHY" ;;
        1) printf '  [warn] %s dependencies installed but NOT loadable (%s) -- semantic search will not run; rerun the installer\n' "$DEP_DIR" "$PROBE_WHY" ;;
        2) printf '  [warn] %s dependencies reported installed but node_modules is absent -- rerun the installer\n' "$DEP_DIR" ;;
        *) printf '  [warn] %s dependencies installed; loadability could not be measured (%s)\n' "$DEP_DIR" "$PROBE_WHY" ;;
      esac
    else
      printf '  [ok] %s dependencies installed\n' "$DEP_DIR"
    fi
  done

  if ! node -e '
const { createRequire } = require("node:module");
createRequire(process.argv[1])("node-pty");
' "$TARGET/daemons/transport-deps/package.json"; then
    fail "node-pty installed but could not load. Fix the reported native dependency error and rerun, or pass --no-deps for the unmanaged fallback."
  fi
  printf '  [ok] Managed Auto-Refresh runner verified\n'
fi

wire_aigent_front_door() {
  # Minimal installer fixtures intentionally omit launcher/. The real product tree ships it.
  [[ -d "$SRC/launcher" ]] || return 0

  [[ -f "$TARGET/launcher/aigent.sh" && -f "$TARGET/launcher/aigent.ps1" ]] \
    || fail "managed launcher files are missing from $TARGET/launcher"

  if [[ "${OSTYPE:-}" == msys* || "${OSTYPE:-}" == cygwin* || -n "${WINDIR:-}" ]]; then
    local powershell=""
    if command -v pwsh >/dev/null 2>&1; then
      powershell="pwsh"
    elif command -v powershell.exe >/dev/null 2>&1; then
      powershell="powershell.exe"
    else
      fail "PowerShell is required to wire the Windows aigent command and shortcuts"
    fi
    [[ -f "$TARGET/launcher/install.ps1" ]] \
      || fail "missing Windows launcher installer: $TARGET/launcher/install.ps1"
    "$powershell" -NoLogo -NoProfile -ExecutionPolicy Bypass \
      -File "$TARGET/launcher/install.ps1" -AigentHome "$TARGET"
  else
    [[ -f "$TARGET/launcher/install.sh" ]] \
      || fail "missing launcher installer: $TARGET/launcher/install.sh"
    bash "$TARGET/launcher/install.sh" "$TARGET"
  fi
  printf '  [ok] aigent command and platform launcher wired -- %s\n' "$TARGET"
}

if [[ "$NO_LAUNCHER" -eq 1 ]]; then
  if [[ -n "$LAUNCHER_SKIP_REASON" ]]; then
    printf '  [skip] Launcher wiring: %s\n' "$LAUNCHER_SKIP_REASON"
  else
    printf '  [skip] Launcher wiring (--no-launcher)\n'
  fi
else
  wire_aigent_front_door
fi

printf '\n  ========================================\n'
if [[ "$NO_DEPS" -eq 1 ]]; then
  printf '  [ok] aigent-OS is ready (Node dependencies skipped)\n'
else
  printf '  [ok] aigent-OS is ready with managed Auto-Refresh\n'
fi
printf '  ========================================\n\n'
printf '  Next:\n'
if [[ "$NO_LAUNCHER" -eq 1 ]]; then
  printf '    Launcher wiring was skipped. Start through launcher/aigent.sh or launcher/aigent.ps1.\n\n'
else
  printf '    Open a new terminal and run: aigent\n'
  printf '    On Windows or macOS, you can also open the AIgent app/shortcut.\n\n'
fi

# Reached only on a successful install: the script runs under `set -Eeuo pipefail`,
# so any earlier failure aborts before this point.
printf '  If aigent-OS saves you time, a star helps other people find it:\n'
printf '    https://github.com/wrg32786/aigent-os\n\n'

# Opt-out Academy invitation. Skipped when CI is set, stdout is not a TTY,
# or AIGENT_NO_SKOOL=1 (also true/yes).
_skool_flag="$(printf '%s' "${AIGENT_NO_SKOOL:-}" | tr '[:upper:]' '[:lower:]')"
if [ -z "${CI:-}" ] && [ -t 1 ] && [ "$_skool_flag" != "1" ] && [ "$_skool_flag" != "true" ] && [ "$_skool_flag" != "yes" ]; then
  printf '  Want help turning this into a business? Join The AIgent Academy:\n'
  printf '    https://www.skool.com/the-aigent-academy/about?ref=gh-aigent-os\n\n'
fi
