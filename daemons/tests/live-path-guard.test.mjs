// live-path-guard.test.mjs -- proves daemons/live-path-guard.mjs refuses removing a folder live config points at.
//
//   - a folder named by a plugin registry file is refused, and the reason names that file
//   - a folder that holds a file a project or user settings file names is refused (the target is an ancestor)
//   - an idle folder passes; so does a folder whose name only starts like a live one
//   - paths compare case-insensitively except on Linux
//   - git -C <repo> is not a removal target; MSYS and backslash spellings are read
//   - a worktree removal whose target is a variable is refused until the list went through --check
//   - commands that remove nothing pass; bad input fails open
//   - in one segment, a removal word wherever it stands (behind sudo, env, command, or as /bin/rm or a quoted rm.exe path)
//     with its recursive marker and a live folder is refused; a removal and a live folder in different segments pass
//   - words are read through quotes and escapes; quoted text is one word; an & next to > is a redirection, not a separator
//   - a word cut at 8 KB is dropped; a bare drive root keeps its slash; an absolute settings word keeps an = in it
//   - the deadline is checked once more before a deny is written
//   - registries are parsed: a malformed file names nothing, and plugin is not plugin space
//   - an unnamed child of a live folder passes; git -C <dir> resolves a relative worktree target
//   - a 200 KB command, a FIFO among the config files and a passed deadline do not hang the hook
//   - --check exits 1 for a live path and 0 otherwise, and reads CLAUDE_CONFIG_DIR, not ~/.claude, when it is set
//
// Every file it reads lives under a temp dir: HOME, CLAUDE_CONFIG_DIR and the project are all fixtures.
// Run: node daemons/tests/live-path-guard.test.mjs (exit 0 = PASS)

import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as guard from '../live-path-guard.mjs';

const { decide, findLive } = guard;

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'live-path-guard.mjs');
const TMP = path.join(os.tmpdir(), `live-path-guard-test-${process.pid}`);
const home = path.join(TMP, 'home'), configDir = path.join(TMP, 'config'), root = path.join(TMP, 'root'), dev = path.join(TMP, 'dev');
const market = path.join(dev, 'market-wt'), tool = path.join(dev, 'tool-wt'), user = path.join(dev, 'user-wt');
const idle = path.join(dev, 'idle-wt'), sibling = path.join(dev, 'market-wt-old'), homeOnly = path.join(dev, 'home-only-wt');
const spaced = path.join(dev, 'plugin space'), plain = path.join(dev, 'plugin'), broken = path.join(dev, 'broken-wt');
const fwd = (p) => p.replace(/\\/g, '/');
const msys = (p) => fwd(p).replace(/^([A-Za-z]):/, (m, d) => '/' + d.toLowerCase());

for (const d of [market, tool, user, idle, sibling, homeOnly, path.join(configDir, 'plugins'), path.join(home, '.claude', 'plugins'), path.join(root, '.claude')]) mkdirSync(d, { recursive: true });
writeFileSync(path.join(configDir, 'plugins', 'known_marketplaces.json'), JSON.stringify({ ours: { source: { source: 'directory', path: market }, installLocation: market }, spaced: { installLocation: spaced } }));
writeFileSync(path.join(configDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {} }));
const eqDir = path.join(dev, 'p=blue');
writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({
  statusLine: { type: 'command', command: `bash "${fwd(user)}/status.sh"` },
  // an absolute command word with an = inside the path: the whole word is the path
  hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: `node "${fwd(eqDir)}/check.mjs"` }] }] },
}));
writeFileSync(path.join(root, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: `node "${tool}/hooks/check.mjs"` }] }] } }));
// a settings file that does not parse, so Claude Code reads nothing from it
writeFileSync(path.join(root, '.claude', 'settings.json'), `{ "statusLine": { "command": "bash ${fwd(broken)}/s.sh" }, `);
// a registry in the default spot that CLAUDE_CONFIG_DIR replaces, so the hook must not read it
writeFileSync(path.join(home, '.claude', 'plugins', 'known_marketplaces.json'), JSON.stringify({ old: { installLocation: homeOnly } }));
const ctx = { home, configDir, root, cwd: dev };

let failed = 0;
const ok = (name, cond, detail = '') => { if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '  ' + detail}`); };

const m = findLive(market, ctx);
ok('registry-named folder is live', !!m && /known_marketplaces\.json$/.test(m.file), JSON.stringify(m));
const t = findLive(tool, ctx);
ok('folder holding a file the project settings name is live', !!t && /settings\.local\.json$/.test(t.file), JSON.stringify(t));
const u = findLive(user, ctx);
ok('folder holding a file the user settings name is live', !!u && u.file === path.join(configDir, 'settings.json'), JSON.stringify(u));
ok('an ancestor of a live folder is live', !!findLive(dev, ctx));
ok('idle folder is not live', findLive(idle, ctx) === null);
ok('name-prefix sibling is not live', findLive(sibling, ctx) === null);
ok('case is folded except on Linux', !!findLive(market.toUpperCase(), ctx) === (process.platform !== 'linux'));

ok('worktree remove of a live folder is refused', /known_marketplaces\.json/.test(decide(`git -C "${fwd(root)}" worktree remove --force "${fwd(market)}"`, ctx) || ''));
ok('git -C <live repo> with an idle target passes', decide(`git -C "${fwd(tool)}" worktree remove "${fwd(idle)}"`, ctx) === null);
ok('rm -rf in MSYS spelling is refused', !!decide(`cd /tmp && rm -rf "${msys(market)}"`, ctx));
ok('Remove-Item -Recurse with backslashes is refused', !!decide(`Remove-Item -LiteralPath '${market}' -Recurse -Force`, ctx));
ok('a relative target resolves against cwd', !!decide('rm -r market-wt', ctx));
ok('rm -rf of an idle folder passes', decide(`rm -rf "${fwd(idle)}" 2>/dev/null`, ctx) === null);
ok('variable worktree target is refused', /--check/.test(decide('for d in $LIST; do git worktree remove "$d"; done', ctx) || ''));
ok('variable worktree target passes after --check', decide('node daemons/live-path-guard.mjs --check $LIST && for d in $LIST; do git worktree remove "$d"; done', ctx) === null);
ok('a listing passes', decide(`ls "${fwd(market)}"`, ctx) === null);
ok('rm of one file passes', decide(`rm "${fwd(market)}/notes.txt"`, ctx) === null);
ok('a quoted removal is one word and passes', decide(`echo "rm -rf ${fwd(market)}"`, ctx) === null);
ok('git log of a live path passes', decide(`git log -- "${fwd(market)}"`, ctx) === null && decide(`git log --grep="cleanup; rm -r old" -- "${fwd(market)}"`, ctx) === null);
ok('rm -r of a live path with spaces is refused', !!decide(`rm -r "${fwd(spaced)}"`, ctx) && !!decide(`rm -r "${fwd(dev)}"/"plugin space"`, ctx) && !!decide(`rm -r "${fwd(dev)}"/plugin\\ space`, ctx));
// table row 2: the removal word wherever it stands in the segment, matched by file name; no wrapper list
const RM_EXE = '"C:/Program Files/Git/usr/bin/rm.exe"';
ok('a removal behind a wrapper or as a path is refused', [
  `sudo -n rm -rf "${fwd(market)}"`, `env MODE=x rm -rf "${fwd(market)}"`, `command rm -rf "${fwd(market)}"`,
  `/bin/rm -rf "${fwd(market)}"`, `${RM_EXE} -rf "${fwd(market)}"`, `sudo git worktree remove "${fwd(market)}"`,
].every((c) => !!decide(c, ctx)));
// table row 3: 2>&1 is a redirection, so the folder after it is still in the segment
ok('a redirection before the folder does not end the command', !!decide(`rm -rf 2>&1 "${fwd(market)}"`, ctx));
// table row 4: a live folder in another segment passes
ok('a live folder in another segment passes', decide(`rm -rf "${fwd(idle)}" && cd "${fwd(market)}" && npm test`, ctx) === null);
// table row 6, a written limit: an unquoted echo of a removal reads as a removal
ok('an unquoted echo of a removal is refused (written limit)', !!decide(`echo rm -rf "${fwd(market)}"`, ctx));
// table row 7: the 8 KB cut falls inside "<live>-old"; the partial word is dropped, not read as <live>
const head = `rm -rf "${fwd(market)}`;
const cut = ' '.repeat(8192 - head.length) + `${head}-old"`;
ok('a word cut at 8 KB is dropped', cut.length > 8192 && decide(cut, ctx) === null);
// table row 9: git -C on a bare drive root keeps its slash (c: alone would be drive-relative)
const driveRoot = process.platform === 'win32' ? fwd(market).slice(0, 3) : '/';
ok('git -C on a bare drive root resolves', !!decide(`git -C ${driveRoot} worktree remove "${fwd(market).slice(driveRoot.length)}"`, { ...ctx, cwd: root }));
// table row 10: an absolute settings command word keeps the = in its path
ok('an absolute settings word keeps its =', !!findLive(eqDir, ctx));
ok('plugin is not plugin space', findLive(plain, ctx) === null && decide(`rm -r "${fwd(plain)}"`, ctx) === null);
ok('a settings file that does not parse names nothing', findLive(broken, ctx) === null);
ok('an unnamed child of a live folder passes, its parent is refused', decide(`rm -r "${fwd(market)}/cache"`, ctx) === null && !!decide(`rm -r "${fwd(dev)}"`, ctx));
ok('git -C <dir> resolves a relative worktree target', !!decide(`git -C "${fwd(dev)}" worktree remove market-wt`, { ...ctx, cwd: root }) && !!decide(`git -C "${fwd(TMP)}" -C dev worktree remove market-wt`, { ...ctx, cwd: root }) && decide('git worktree remove market-wt', { ...ctx, cwd: root }) === null);
ok('PowerShell keeps backslashes', !!decide(`Remove-Item "${market}" -Recurse`, { ...ctx, tool: 'PowerShell' }));
let late = null;
try { decide(`rm -r "${fwd(market)}"`, { ...ctx, deadline: 0 }); } catch (e) { late = e; }
ok('a check past its deadline throws, so the hook allows', /deadline/.test(String(late)), String(late));
// table row 12: an answer ready only after the deadline is not written as a deny
const livePayload = { tool_name: 'Bash', cwd: dev, tool_input: { command: `rm -r "${fwd(market)}"` } };
ok('the deadline is checked again before the deny', typeof guard.hookOutput === 'function'
  && /"deny"/.test(guard.hookOutput(livePayload, { ...ctx, deadline: Date.now() + 60000 }))
  && guard.hookOutput(livePayload, { ...ctx, deadline: Date.now() + 60000, now: () => Infinity }) === '');

const env = { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_CONFIG_DIR: configDir, CLAUDE_PROJECT_DIR: root };
const hook = (payload, extra = {}) => spawnSync(process.execPath, [HOOK], { input: payload, env: { ...env, ...extra }, encoding: 'utf8', timeout: 5000 });
const denied = hook(JSON.stringify({ tool_name: 'Bash', cwd: dev, tool_input: { command: `git worktree remove "${fwd(market)}"` } }));
let out = null;
try { out = JSON.parse(denied.stdout).hookSpecificOutput; } catch { /* checked below */ }
ok('hook denies a live removal', denied.status === 0 && out?.hookEventName === 'PreToolUse' && out.permissionDecision === 'deny' && /known_marketplaces\.json/.test(out.permissionDecisionReason), denied.stdout + denied.stderr);
const allowed = hook(JSON.stringify({ tool_name: 'PowerShell', cwd: dev, tool_input: { command: `Remove-Item '${idle}' -Recurse` } }));
ok('hook is silent on an idle removal', allowed.status === 0 && allowed.stdout === '', allowed.stdout + allowed.stderr);
const junk = hook('not json');
ok('hook fails open on bad input', junk.status === 0 && junk.stdout === '', junk.stdout + junk.stderr);
const t0 = Date.now();
const long = hook(JSON.stringify({ tool_name: 'Bash', cwd: dev, tool_input: { command: 'rm '.repeat(70000) } }));
ok('a 200 KB command finishes well under 1 s', long.status === 0 && Date.now() - t0 < 1000, `status ${long.status} after ${Date.now() - t0} ms`);
const fifoRoot = path.join(TMP, 'fifo-root');
mkdirSync(path.join(fifoRoot, '.claude'), { recursive: true });
if (process.platform !== 'win32' && spawnSync('mkfifo', [path.join(fifoRoot, '.claude', 'settings.local.json')]).status === 0) {
  const f0 = Date.now();
  const fifo = hook(JSON.stringify({ tool_name: 'Bash', cwd: dev, tool_input: { command: `rm -r "${fwd(market)}"` } }), { CLAUDE_PROJECT_DIR: fifoRoot });
  ok('a FIFO among the config files does not hang the hook', fifo.status === 0 && Date.now() - f0 < 3000 && /known_marketplaces/.test(fifo.stdout), `status ${fifo.status} ${fifo.stdout}`);
} else console.log('SKIP  a FIFO among the config files does not hang the hook (no mkfifo here)');
const cli = spawnSync(process.execPath, [HOOK, '--check', market, idle, homeOnly], { env, encoding: 'utf8' });
ok('--check exits 1 and lists only the live path', cli.status === 1 && cli.stdout.includes('market-wt') && !cli.stdout.includes('idle-wt') && !cli.stdout.includes('home-only-wt'), cli.stdout + cli.stderr);
const clean = spawnSync(process.execPath, [HOOK, '--check', idle, homeOnly], { env, encoding: 'utf8' });
ok('--check exits 0 when no path is live', clean.status === 0 && clean.stdout === '', clean.stdout + clean.stderr);

rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
