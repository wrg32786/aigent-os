#!/usr/bin/env node
// live-path-guard.mjs -- PreToolUse(Bash|PowerShell): refuse removing a folder that live config still points at.
//
// Why: an age-based sweep of old worktrees deleted the folder a plugin marketplace loaded from, and plugin delivery
// stopped, silently, for about a day. A folder's age says nothing about whether something reads from it.
// A path is live when one of these files names it or something under it: the plugin registries
// (<config dir>/plugins/known_marketplaces.json and installed_plugins.json), the user's <config dir>/settings.json,
// and the project's .claude/settings.json and .claude/settings.local.json. The config dir is CLAUDE_CONFIG_DIR when
// set, else ~/.claude. The way past a refusal is to remove the pointer first, so there is no override switch.
// Each file is parsed as JSON: a string value that is an absolute path names that path, and a "command" value is split
// into words first, so a path inside a hook command counts. A file that fails to parse names nothing. Paths compare by
// whole components: removing a named folder or a parent of one is refused, an unnamed folder under a named one is not.
//
// For sweeps and scripts: node daemons/live-path-guard.mjs --check <path>...
//   prints each live path and the file that names it; exit 1 if any is live.
// As a hook it FAILS OPEN: any error, unreadable payload or a check still running after 3 s allows the call, and the
// deadline is checked once more before a deny is written. It reads only regular files and skips files on a
// \\server\share or //server/share path, so a FIFO or a stalled share does not hang it. A synchronous read that blocks
// anyway is ended by the hook's own 8 s timeout in settings: Claude Code then runs the call (on Windows without Git Bash a
// failed hook can block it instead).
// The bias is to refuse: this guard exists because a miss cost a day of silent plugin delivery. A command is split into
// segments at ; & | ( ) and newlines outside quotes (an & next to > is a redirection, not a separator). In one segment, a
// removal word wherever it stands (rm, Remove-Item, ri, del, rmdir, rd, matched by file name with .exe dropped, or git with
// worktree remove after its options), its recursive marker, and a live folder after it means refuse: no list of wrappers.
// Written limits: an unquoted `echo rm -rf <live>`, a removal inside a # comment and a heredoc body that reads like one are
// refused (quote it, or write the file with the file tool); a removal and a live folder in different segments pass.
// shortcut: reads literal targets of git worktree remove, rm -r and Remove-Item -Recurse only; words are split on single quotes, double quotes and the shell's escape character (backslash in Bash, backtick in
// PowerShell); variables, globs, $(...), PowerShell's doubled quotes, heredocs and # comments are not parsed. Not seen: mv,
// robocopy, rm with a glob, a cd earlier in the command, a removal run through xargs, git rm, sh -c or eval, paths built
// inside a script file, anything past the first 8 KB of a command (a word cut there is dropped), and a mapped drive letter
// on a stalled share. Upgrade when one removes something live.
// On a case-sensitive macOS volume, lowercasing can treat two different folders as the same one.

import { readFileSync, statSync, writeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Same rule as auto-clear-transport.mjs, kept local: a failed import would fail this hook on
// every call, and on Windows without Git Bash a failed PreToolUse hook can block the call.
function claudeConfigDir() {
  const configured = typeof process.env.CLAUDE_CONFIG_DIR === 'string' ? process.env.CLAUDE_CONFIG_DIR.trim() : '';
  return configured.length > 0 ? configured : path.join(os.homedir(), '.claude');
}

const MAX_COMMAND = 8192; // characters of a command that are read
const DEADLINE_MS = 3000; // well under the 8 s hook timeout
const late = (deadline = Infinity) => { if (Date.now() > deadline) throw new Error('live-path-guard: past its deadline'); };

// one spelling for every path: absolute, forward slashes, ~ and MSYS /c/ read, no trailing slash, lower case except on
// Linux, whose names are case-sensitive
const fold = process.platform === 'linux' ? (s) => s : (s) => s.toLowerCase();
function canon(p, base, home) {
  let s = String(p).replace(/^~(?=$|[\\/])/, home);
  if (process.platform === 'win32') s = s.replace(/^\/([a-zA-Z])\//, '$1:/'); // MSYS spelling of a drive
  const r = fold(path.resolve(base, s).replace(/\\/g, '/'));
  return /^[a-z]:\/$/i.test(r) ? r : r.replace(/(?<=.)\/+$/, ''); // a bare drive root keeps its slash: c: alone is drive-relative
}

// the commands in a line, each a list of words; a separator outside quotes (; & | ( ) newline) ends a command, so && and || do too
function commands(line, esc) {
  const out = [[]];
  let word = null, q = '';
  const end = () => { if (word !== null) out[out.length - 1].push(word); word = null; };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q === "'") { if (c === "'") q = ''; else word += c; continue; }
    if (c === esc && i + 1 < line.length && (!q || `"$\`${esc}`.includes(line[i + 1]))) { if (line[++i] !== '\n') word = (word ?? '') + line[i]; continue; }
    if (q) { if (c === '"') q = ''; else word += c; continue; }
    if (c === "'" || c === '"') { q = c; word = word ?? ''; continue; }
    if (c === '&' && (line[i - 1] === '>' || line[i + 1] === '>')) { word = (word ?? '') + c; continue; } // 2>&1, &>file
    if (/[;&|()\n]/.test(c)) { end(); out.push([]); continue; }
    if (/\s/.test(c)) { end(); continue; }
    word = (word ?? '') + c;
  }
  end();
  out.open = q !== ''; // the line ended inside a quote
  return out;
}

// the registries Claude Code loads plugins from, the user's settings and this project's settings
const liveFiles = (configDir, root) => [
  path.join(configDir, 'plugins', 'known_marketplaces.json'),
  path.join(configDir, 'plugins', 'installed_plugins.json'),
  path.join(configDir, 'settings.json'),
  path.join(root, '.claude', 'settings.json'),
  path.join(root, '.claude', 'settings.local.json'),
];

const ABS = /^(?:[a-z]:\/|\/|~\/)/i;
// every absolute path a parsed config value names; a "command" value is split into words, and --flag=<path> counts
// (an absolute word is taken whole, so an = inside the path is kept)
function collect(value, key, out, home) {
  if (typeof value === 'string') {
    const s = value.replace(/\\/g, '/');
    const words = key === 'command' ? commands(s, '\\').flat().map((w) => (ABS.test(w) ? w : w.slice(w.indexOf('=') + 1))) : [s];
    for (const w of words) if (ABS.test(w)) out.push(canon(w, home, home));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) collect(v, k, out, home);
  }
}

const named = new Map();
function livePaths(configDir, root, home, deadline) {
  const key = `${configDir}|${root}`;
  if (!named.has(key)) {
    const out = [];
    for (const file of liveFiles(configDir, root)) {
      late(deadline);
      if (/^[\\/]{2}/.test(file)) continue; // a UNC share can stall a synchronous stat or read
      try {
        const st = statSync(file);
        if (!st.isFile() || st.size >= 2e6) continue; // a FIFO would block the read
        const paths = [];
        collect(JSON.parse(readFileSync(file, 'utf8')), '', paths, home);
        out.push([file, paths]);
      } catch { /* missing or unparsable: names nothing */ }
    }
    named.set(key, out);
  }
  return named.get(key);
}

const SELF = fileURLToPath(import.meta.url);
const HERE_ROOT = path.join(path.dirname(SELF), '..');

// null, or { path, file }: the first live file that names the target or something under it
export function findLive(target, { home = os.homedir(), configDir = claudeConfigDir(), root = process.env.CLAUDE_PROJECT_DIR || HERE_ROOT, cwd = process.cwd(), deadline } = {}) {
  const t = canon(target, cwd, home);
  const under = t.endsWith('/') ? t : `${t}/`;
  for (const [file, paths] of livePaths(configDir, root, home, deadline)) if (paths.some((p) => p === t || p.startsWith(under))) return { path: t, file };
  return null;
}

const BLIND = `[live-path-guard] git worktree remove with a variable or glob target, so the folders cannot be read here. Put \`node "${SELF.replace(/\\/g, '/')}" --check <the same paths> &&\` in front of the removal: it stops the command when any path is live.`;
const RM = /^(?:rm|remove-item|ri|del|rmdir|rd)$/;
const RECURSIVE = /^-[a-z]{0,3}r[a-z]{0,3}$|^--recursive$|^-recurse$/;
// a word as a program name: its file name, lower case, with .exe dropped (/bin/rm, "C:/.../rm.exe" -> rm)
const prog = (w) => w.replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.exe$/, '');

// null to allow, or the reason to refuse. ctx: { cwd, tool, home, configDir, root, deadline }
export function decide(command, ctx = {}) {
  const full = String(command || '');
  const cmd = full.slice(0, MAX_COMMAND);
  if (!/worktree\s+remove|\brm\b|remove-item|\brmdir\b|\brd\b|\bri\b|\bdel\b/i.test(cmd)) return null;
  const checked = /live-path-guard\.mjs["']?\s+--check/.test(cmd);
  const home = ctx.home ?? os.homedir();
  const segments = commands(cmd, ctx.tool === 'PowerShell' ? '`' : '\\');
  // a word cut at 8 KB (inside a word or an open quote) is dropped, so a cut never names a shorter path
  const gap = (c) => c === undefined || /[\s;&|()]/.test(c);
  if (full.length > MAX_COMMAND && (segments.open || (!gap(cmd[cmd.length - 1]) && !gap(full[MAX_COMMAND])))) segments[segments.length - 1].pop();
  for (const words of segments) {
    late(ctx.deadline);
    let at = -1, wt = false, cwd = ctx.cwd ?? process.cwd();
    const low = words.map((w) => w.toLowerCase());
    // the first removal word of the segment, wherever it stands: sudo, env, command and any other wrapper is just a word before it
    for (let k = 0; k < words.length && at < 0; k++) {
      const p = prog(words[k]);
      if (p === 'git') {
        let i = k + 1, c = cwd;
        for (; /^-/.test(words[i] ?? ''); i++) {
          if (words[i] === '-C') c = canon(words[++i] ?? '', c, home); // a later -C reads against the one before, as in git
          else if (/^(?:-c|--git-dir|--work-tree|--namespace)$/.test(words[i])) i++;
        }
        if (low[i] === 'worktree' && low[i + 1] === 'remove') { at = i + 1; wt = true; cwd = c; }
      } else if (RM.test(p) && low.some((x, j) => j > k && RECURSIVE.test(x))) at = k;
    }
    if (at < 0) continue;
    for (const w of words.slice(at + 1)) {
      if (!w || /^-|^\d*>|^&>/.test(w)) continue;
      if (/[$`*?]/.test(w)) { if (wt && !checked) return BLIND; continue; }
      const hit = findLive(w, { ...ctx, home, cwd });
      if (hit) return `[live-path-guard] Not removed: ${w} is named by ${hit.file} (the folder or something under it), so something live reads from it. If the folder is finished, take that pointer out first. There is no override.`;
    }
  }
  return null;
}

// the hook's stdout for one payload: a deny, or '' to allow. The deadline is checked once more before a deny is written,
// so an answer that came too late allows, as the hook promises. ctx.now is for tests.
export function hookOutput(payload, { deadline = Date.now() + DEADLINE_MS, now = Date.now, ...ctx } = {}) {
  const command = payload && payload.tool_input && payload.tool_input.command;
  if (typeof command !== 'string') return '';
  const reason = decide(command, { cwd: payload.cwd || process.cwd(), tool: payload.tool_name, deadline, ...ctx });
  if (!reason || now() > deadline) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
}

function main() {
  if (process.argv[2] === '--check') {
    let live = 0;
    for (const p of process.argv.slice(3)) { const hit = findLive(p); if (hit) { live++; console.log(`${p}\tLIVE, named by ${hit.file}`); } }
    process.exit(live ? 1 : 0);
  }
  const deadline = Date.now() + DEADLINE_MS;
  try {
    const out = hookOutput(JSON.parse(readFileSync(0, 'utf8')), { deadline });
    if (out) writeSync(1, out);
  } catch { /* fail open: this hook is never the reason a session cannot work */ }
}

const isMain = (() => { try { return import.meta.url === pathToFileURL(process.argv[1]).href; } catch { return false; } })();
if (isMain) { main(); process.exit(0); }
