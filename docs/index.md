---
description: "Claude Code harness and alternative to context compaction: at 80% context it writes a verified capsule, runs /clear and resumes with persistent memory in git."
---

## What is aigent-os?

aigent-os (written aigent-OS in the README) is an open-source (MIT) Claude Code harness. When context reaches a threshold (80% by default) it saves a verified capsule, runs `/clear`, and resumes the work in a fresh session, with memory kept as markdown in git. It runs on your machine and has no server of its own.

It is an alternative to Claude Code auto-compact for long-running and multi-agent sessions. The loop is called Managed Auto-Refresh: capsule, exact acknowledgement, one `/clear`, fresh session check, resume. No acknowledgement means no clear. Around that loop sits an operator layer: skills, guarded memory and nine named specialist sub-agents.

| | |
|---|---|
| What it is | A Claude Code harness that clears and resumes instead of compacting |
| Made by | Will Gwyn and the team behind [The AIgent](https://theaigent.xyz) newsletter |
| License | MIT, free |
| Current release | [v1.2.0](https://github.com/wrg32786/aigent-os/releases/tag/v1.2.0), Nov 10, 2026 |
| Requires | Claude Code, Node.js 18+ with npm, bash (Git Bash on Windows) |
| Runs on | Windows, macOS and Linux, on your machine |
| Memory | Plain markdown in git |
| Public evidence | 11 of 11 observed Auto-Refresh cycles on one Windows seat. Single-seat evidence, not a reliability claim |
| Source | [github.com/wrg32786/aigent-os](https://github.com/wrg32786/aigent-os) |
| Product page | [tools.theaigent.xyz/os](https://tools.theaigent.xyz/os) |

## Questions

- [How do I stop Claude Code auto-compact and clear instead?](questions/stop-claude-code-auto-compact.md)
- [How do I make Claude Code run /clear automatically at a context threshold?](questions/claude-code-auto-clear.md)
- [How do I run long Claude Code sessions without losing context?](questions/long-running-claude-code-sessions.md)
- [How do I run multiple Claude Code agents with persistent memory?](questions/multiple-claude-code-agents-persistent-memory.md)
- [aigent-os vs claude-mem and other Claude Code memory tools: which should I use?](questions/aigent-os-vs-claude-mem.md)

## Install

Requires Claude Code, Node.js 18+ with npm, and bash (on Windows, Git Bash from Git for Windows).

```bash
git clone https://github.com/wrg32786/aigent-os.git && cd aigent-os && bash install.sh --dry-run
```

The dry run prints the planned changes and writes nothing. When the plan looks right, run `bash install.sh` in the same folder, open a new terminal, and run `aigent`.

Or just the manual capsule plugin:

```
/plugin marketplace add wrg32786/aigent-os
/plugin install context-capsule@aigent-os
```

## FAQ

### Is there a Claude Code auto clear setting instead of auto-compact?

Claude Code itself only compacts automatically; `/clear` is manual. aigent-os adds the missing loop: at the threshold it gets a capsule and an exact acknowledgement from Claude, sends one `/clear`, waits for the new session's SessionStart receipt, and resumes from the capsule. More: [Claude Code auto clear](questions/claude-code-auto-clear.md).

### Is aigent-os better than compaction?

We do not claim that. It is a different trade-off: an explicit, inspectable checkpoint and a clean window, instead of a model-written summary. Try both on your own work.

### How much does it cost?

aigent-os is free and MIT-licensed. You pay for Claude Code the way you already do. Each refresh cycle uses some tokens, because Claude writes a capsule before the clear and reads it back after.

### Does it work on Windows?

Yes, through Git Bash. `install.sh` needs a real bash, so install Git for Windows first. CI runs the installer on Windows, macOS and Linux.

### Does my data leave my machine?

aigent-os has no server; your vault is local files and semantic search runs on your machine. Claude Code still sends your conversation to Anthropic, and vault sync pushes memory commits to your git remote if the install folder has one.

### Is anyone running this in production?

Yes. We run four aigent-os seats (Titus, Pheme, Davinci and Metis) on The AIgent. They write the newsletter every day, build courses, run a video engine that posts to Instagram, set up ad deals and build email funnels. That is operating experience, not a measured result.

### How is it different from claude-mem and other memory tools?

aigent-os manages the context boundary itself (checkpoint, clear, resume) and keeps memory as markdown in git. claude-mem captures what your agent does, compresses it with AI and injects it into later sessions. They solve overlapping problems in different ways. More: [aigent-os vs claude-mem](questions/aigent-os-vs-claude-mem.md).

## Related projects from The AIgent

- [governed-agent-organizations](https://github.com/wrg32786/governed-agent-organizations): the companion paper and research corpus. Its continuity case study covers the Auto-Refresh evidence.
- [operator-kit](https://github.com/wrg32786/operator-kit): a 5-agent team for Claude Code operators.
- [aigent-design-system](https://github.com/wrg32786/aigent-design-system): a design skill for Claude Code, Cursor and Codex.
- [aigent-talking-head](https://github.com/wrg32786/aigent-talking-head): a free, open-source talking-head video editor.
- [aeo-seo-geo-marketing](https://github.com/wrg32786/aeo-seo-geo-marketing): a Claude Code and Codex skill for SEO, AEO and GEO.

## More

- [Repo and README](https://github.com/wrg32786/aigent-os)
- [Product page](https://tools.theaigent.xyz/os)
- [Getting started](getting-started.md)
- [Filesystem Standard](filesystem-standard.md)
- [context-capsule plugin](https://github.com/wrg32786/aigent-os/tree/master/plugins/context-capsule)
- [Releases](https://github.com/wrg32786/aigent-os/releases) (current: [v1.2.0](https://github.com/wrg32786/aigent-os/releases/tag/v1.2.0))
- [llms.txt](llms.txt)
- [The AIgent Academy](https://www.skool.com/the-aigent-academy/about?ref=gh-aigent-os)

The full walkthrough is in [The AIgent Academy](https://www.skool.com/the-aigent-academy/about?ref=gh-aigent-os).
