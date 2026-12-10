#!/usr/bin/env node
// live-path-guard.mjs -- PreToolUse(Bash|PowerShell): refuse removing a folder that live config still points at.
//
// Why: an age-based sweep of old worktrees deleted the folder a plugin marketplace loaded from, and plugin delivery
// stopped, silently, for about a day. A folder's age says nothing about whether something reads from it.
// A path is live when one of these files names it or something under it: the plugin registries
// (<config dir>/plugins/known_marketplaces.json and installed_plugins.json), the user's <config dir>/settings.json,
// and the project's .claude/settings.json and .claude/settings.local.json. The config dir is CLAUDE_CONFIG_DIR when
// set, else ~/.claude. The way past a refusal is to remove the pointer first, so there is no override switch.
//
// For sweeps and scripts: node daemons/live-path-guard.mjs --check <path>...
//   prints each live path and the file that names it; exit 1 if any is live.
// As a hook it FAILS OPEN: any error or unreadable payload allows the call.
// shortcut: reads literal targets of git worktree remove, rm -r and Remove-Item -Recurse only; mv, robocopy, rm with a
// glob, a cd earlier in the command and paths built inside a script file are not seen. Upgrade when one removes something live.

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

// one spelling for every path: forward slashes, /c/ read as c:/, lower case except on Linux, whose names are case-sensitive
const fold = process.platform === 'linux' ? (s) => s : (s) => s.toLowerCase();
const norm = (s) => fold(String(s).replace(/\\+/g, '/').replace(/(^|[\s"'=(,])\/([a-z])\//gi, '$1$2:/'));

// the registries Claude Code loads plugins from, the user's settings and this project's settings
const liveFiles = (configDir, root) => [
  path.join(configDir, 'plugins', 'known_marketplaces.json'),
  path.join(configDir, 'plugins', 'installed_plugins.json'),
  path.join(configDir, 'settings.json'),
  path.join(root, '.claude', 'settings.json'),
  path.join(root, '.claude', 'settings.local.json'),
];

const texts = new Map();
function liveTexts(configDir, root) {
  const key = `${configDir}|${root}`;
  if (!texts.has(key)) {
    const out = [];
    for (const file of liveFiles(configDir, root)) {
      try { if (statSync(file).size < 2e6) out.push([file, norm(readFileSync(file, 'utf8'))]); } catch { /* missing file names nothing */ }
    }
    texts.set(key, out);
  }
  return texts.get(key);
}

const SELF = fileURLToPath(import.meta.url);
const HERE_ROOT = path.join(path.dirname(SELF), '..');

// null, or { path, file }: the first live file that names the target or something under it
export function findLive(target, { home = os.homedir(), configDir = claudeConfigDir(), root = process.env.CLAUDE_PROJECT_DIR || HERE_ROOT, cwd = process.cwd() } = {}) {
  let spelled = String(target).replace(/^~(?=$|[\\/])/, home);
  if (process.platform === 'win32') spelled = spelled.replace(/^\/([a-zA-Z])\//, '$1:/'); // MSYS spelling of a drive
  const t = norm(path.resolve(cwd, spelled)).replace(/\/+$/, '');
  if (!t) return null;
  // the next character must end the name, so /work/tree does not match /work/tree-old
  const re = new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w.-])');
  for (const [file, text] of liveTexts(configDir, root)) if (re.test(text)) return { path: t, file };
  return null;
}

const BLIND = `[live-path-guard] git worktree remove with a variable or glob target, so the folders cannot be read here. Put \`node "${SELF.replace(/\\/g, '/')}" --check <the same paths> &&\` in front of the removal: it stops the command when any path is live.`;

// null to allow, or the reason to refuse
export function decide(command, ctx = {}) {
  const cmd = String(command || '');
  if (!/worktree\s+remove|\brm\b|remove-item|\brmdir\b|\brd\b|\bri\b|\bdel\b/i.test(cmd)) return null;
  const checked = /live-path-guard\.mjs["']?\s+--check/.test(cmd);
  for (const seg of cmd.split(/\|\||&&|[;|\n]/)) {
    const words = [...seg.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    const low = words.map((w) => w.toLowerCase());
    const recursive = (i) => low.slice(i + 1).some((x) => /^-[a-z]{0,3}r[a-z]{0,3}$|^--recursive$|^-recurse$/.test(x));
    const wt = low.findIndex((w, i) => w === 'worktree' && low[i + 1] === 'remove' && low.slice(0, i).includes('git'));
    const at = wt >= 0 ? wt + 1 : low.findIndex((w, i) => /^(?:rm|remove-item|ri|del|rmdir|rd)$/.test(w) && recursive(i));
    if (at < 0) continue;
    for (const w of words.slice(at + 1)) {
      if (/^-|^\d*>/.test(w)) continue;
      if (/[$`*?]/.test(w)) { if (wt >= 0 && !checked) return BLIND; continue; }
      const hit = findLive(w, ctx);
      if (hit) return `[live-path-guard] Not removed: ${w} is named by ${hit.file} (the folder or something under it), so something live reads from it. If the folder is finished, take that pointer out first. There is no override.`;
    }
  }
  return null;
}

function main() {
  if (process.argv[2] === '--check') {
    let live = 0;
    for (const p of process.argv.slice(3)) { const hit = findLive(p); if (hit) { live++; console.log(`${p}\tLIVE, named by ${hit.file}`); } }
    process.exit(live ? 1 : 0);
  }
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    const command = payload && payload.tool_input && payload.tool_input.command;
    if (typeof command !== 'string') return;
    const reason = decide(command, { cwd: payload.cwd || process.cwd() });
    if (reason) writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
  } catch { /* fail open: this hook is never the reason a session cannot work */ }
}

const isMain = (() => { try { return import.meta.url === pathToFileURL(process.argv[1]).href; } catch { return false; } })();
if (isMain) { main(); process.exit(0); }
