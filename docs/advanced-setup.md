# Advanced Setup

For users who want manual control, optional features, or deeper configuration beyond the one-line installer.

---

## Hook configuration

Hooks run silently in the background on every Claude Code event. The installer creates `.claude/settings.json` with paths pre-resolved. If you installed manually or need to reconfigure:

1. Copy `.claude/settings.json.template` to `.claude/settings.json`
2. Replace every occurrence of the placeholder `__AIGENT_ROOT__` with your actual install path. Note the double underscores: `__AIGENT_ROOT__` is the substitutable placeholder, while the bare `AIGENT_ROOT` (and `AIGENT_VAULT`) env-key names must stay literal; the installer only rewrites `__AIGENT_ROOT__`.

```bash
# From your aigent-OS directory:
sed -i "s|__AIGENT_ROOT__|$(pwd)|g" .claude/settings.json
```

3. Verify no unrendered placeholder remains:

```bash
grep -c "__AIGENT_ROOT__" .claude/settings.json  # should print 0
```
(Do not grep for bare `AIGENT_ROOT`; a correctly-rendered file still contains it as an env-key name, so it will never be 0.)

### What each hook does

| Hook | Event | Purpose |
|------|-------|---------|
| `daemons/prompt-context.sh` | UserPromptSubmit | Prints the `[CLOCK]` line and starts memory capture in the background |
| `daemons/live-path-guard.mjs` | PreToolUse (Bash, PowerShell) | Refuses `git worktree remove`, `rm -r` or `Remove-Item -Recurse` of a literal folder that a plugin registry or a user or project settings file names, or that holds something one names. Fails open. `node daemons/live-path-guard.mjs --check <path>...` runs the same check for scripts |
| `hooks/suggest-compact.sh` | PostToolUse | Nudges context management before hitting limits |
| `hooks/auto-capture.sh` | PostToolUse | Logs actions to daily note automatically |
| `hooks/session-capture-summary.sh` | Stop | Writes session summary at conversation end |
| `hooks/session-end-check.sh` | (not wired) | Legacy end-of-session check: present in the tree but NOT registered by the installer; superseded by the rolling capsule autosave (`daemons/stop-capsule-writer.mjs`); `/close` is retired |
| `hooks/log-token-usage.sh` | Stop | Logs token cost to vault |

---

## Semantic search setup

Semantic search lets you query the vault by meaning, not keywords. Requires Node.js 18+.

**Install:**
```bash
bash install.sh --target <vault>   # installs or repairs the dependencies safely
cd daemons/semantic-search
node embed-vault.js   # builds initial index (~30s for a full vault)
```

**Search from the command line:**
```bash
node daemons/semantic-search/search-vault.js "what did we decide about pricing"
```

**From Claude Code:**
```
/semantic-search what did we decide about pricing
```

**Rebuild the index** after adding significant new vault content:
```bash
node daemons/semantic-search/embed-vault.js
```

The model used is `all-MiniLM-L6-v2` (local). No API calls. No data leaves your machine.

---

## Obsidian vault setup

Obsidian gives you a visual graph of the vault's knowledge connections. Optional: the vault works without it.

1. [Download Obsidian](https://obsidian.md/) (free)
2. Open Obsidian → "Open folder as vault"
3. Select the `vault/` directory inside your aigent-OS install

You'll see the knowledge graph: memory files, concept notes, project notes, and daily session logs connected by wikilinks.

**Recommended Obsidian plugins (optional):**
- Graph View: visualize the link graph
- Dataview: query vault notes like a database
- Templater: faster note creation with templates

---

## Skills: source vs runtime

There are two locations for skills:

| Location | Purpose |
|----------|---------|
| `skills/` | Source templates in this repo. Versioned, shareable. |
| `.claude/skills/` | Runtime location. Claude Code reads from here for slash commands. |

The installer copies `skills/` to `.claude/skills/` during setup. If you add a new skill manually:

1. Create `skills/<name>/SKILL.md` (for versioning)
2. Also create `.claude/skills/<name>/SKILL.md` (for runtime)

Give it a precise `description` (see Skill matching below); that is what makes it findable.

---

## Skill matching

Claude Code matches skills natively: each session lists every installed skill with its `description`, and the model invokes the one that fits. There is no index to maintain. What matters is the description: say what the skill does in a few words, then "Use when" and the phrases that should trigger it, in about 200 characters. The listing has a shared character budget, so long descriptions push other skills out of view; `/context` shows any that were excluded.

(Caddy, the keyword hook that matched prompts to skills before this was native, was retired on 2026-11-05. `.claude/skill-index.json` is still installed for `/skill-recall` and `/skill-audit`.)

---

## Memory-heat daemon

The memory-heat daemon ranks vault notes by recency + frequency of access, so a resume knows what to surface. Output lives at `HEAT_INDEX.json` under the memory root (`vault/memory/` by default; see the configured memory root in `docs/two-verb-lifecycle.md`).

**Run manually:**
```bash
node daemons/memory-heat/compute-heat.js
```

**Schedule weekly** (optional): add to cron or use the `/schedule` skill to set a recurring trigger.

---

## Troubleshooting

### Doctor script

Run this from your aigent-OS directory for a full health check:

```bash
bash scripts/doctor.sh
```

Checks: kernel files, vault, CLAUDE.md, skills, hooks, settings.json path resolution, Node availability, semantic search install, shell syntax, JSON validity.

### Common issues

**`__AIGENT_ROOT__` literal in settings.json:**
The installer didn't run path substitution. Fix:
```bash
sed -i "s|__AIGENT_ROOT__|$(pwd)|g" .claude/settings.json
```

**Skills not showing as slash commands:**
Confirm the skill is in `.claude/skills/<name>/SKILL.md` (not just `skills/`). Claude Code only reads from `.claude/skills/`.

**Hook permission errors on Linux/Mac:**
```bash
chmod +x hooks/*.sh daemons/*.sh scripts/*.sh
```

**Semantic search `embed-vault.js` fails:**
Node version must be 18+. Check: `node --version`. If behind: `nvm install 18 && nvm use 18`.
