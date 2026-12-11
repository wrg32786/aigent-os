# AIgent Inbox setup

Hand this file to your Claude Code agent and say: **Set up the AIgent Inbox from this file.**

The AIgent Inbox is one private page on claude.ai. Your agents post every decision that waits on you there, and every page or file they make for you. You answer from your desk or your phone, and the agent that asked gets your answer within about 30 seconds.

Running aigent-os? Update it, then tell your agent: **Open my AIgent Inbox.** It follows these same steps the first time.

---

## Instructions for the agent

Do these steps in order. Ask the person one thing, in step 4. If a step fails, stop and tell them which step and the exact error.

### 1. Check the artifacts connector

You need the claude.ai artifacts tools: `publish_files` (or `publish_version`), `declare_capabilities`, `db_write`, `db_list` and `get_artifact`. Claude Code has them when it is signed in to a claude.ai account.

- If you do not have them, stop. Tell the person the inbox needs Claude Code signed in with their claude.ai account.
- If the `aigent-inbox@aigent-os` plugin already has an `inboxSlug` option set in `~/.claude/settings.json`, the inbox exists. Skip to step 4 to name this project's agent if `.aigent/inbox.json` is missing, then open the inbox: `get_artifact` on that slug gives its `url`.

### 2. Install the plugin

```
claude plugin marketplace add wrg32786/aigent-os
claude plugin install aigent-inbox@aigent-os
```

If the marketplace is already added, skip the first line.

The plugin holds three things:

- the inbox page;
- the listener that hands each answer to the agent that asked;
- nothing else until its options are set.

The agent rules come from the `aigent-inbox` skill in aigent-os. Outside aigent-os, copy its "Ask", "Files", "Answers" and "Rules" sections into the project's CLAUDE.md.

### 3. Publish the inbox page

1. Find `inbox/aigent-inbox.html` inside the installed plugin, under `~/.claude/plugins/` (search for the file name).
2. Read the whole file.
3. Publish it with `publish_files`:
   - title `AIgent Inbox`;
   - icon `inbox`;
   - the file served as `index.html`.

   Keep the `slug` and `url` the result returns.
4. Lock the page so only the person's account can write to it. Call `declare_capabilities` on that slug, at the version the publish returned:

```json
{ "db": { "rules": [ { "path": "", "read": "admin", "write": "owner" } ] } }
```

The page stays private to the person's account. Do not share it.

### 4. Set the slug and name the agent

1. Set the slug once per machine in `~/.claude/settings.json`. Edit the JSON, keep every other key, and never print the file:

```json
"pluginConfigs": { "aigent-inbox@aigent-os": { "options": { "inboxSlug": "<slug>" } } }
```

2. Ask the person one question: what name should this agent sign its messages with? Offer the project folder's name as the default. Each agent on the machine needs a different name.
3. Write `<project folder>/.aigent/inbox.json`:

```json
{ "name": "<name>" }
```

The name lives in the project, so only sessions opened in this project act as this agent. Other projects stay off until they get their own file. Sessions that are not interactive (`claude -p`) stay off.

4. If the project is a git repository and `.gitignore` does not already ignore `.aigent/`, add a line `.aigent/`. A committed `inbox.json` would give every clone of the project the same agent name.

### 5. Put a welcome file in it

With `db_write` on the slug, set `files/welcome`:

```json
{ "title": "Welcome to your AIgent Inbox", "link": "<url>", "seat": "<name>", "kind": "page",
  "note": "Your agents post decisions and files here. Pin this page on your phone.", "madeAt": <now in ms>, "openedAt": null }
```

### 6. Open it

1. Open the `url` in the person's default browser: `start` on Windows, `open` on macOS, `xdg-open` on Linux.
2. Tell them in one line that the inbox is ready, and to pin it on their phone.
3. Tell them the listener starts when Claude Code next starts, or after `/reload-plugins`.

---

## What a Yes means, for now

An answer in the inbox reaches the agent as input. Every agent session on the person's account can write to the inbox, so the page cannot yet prove an answer came from the person.

- A Yes covers work that can be undone.
- A push, a payment or a public post still needs the person's typed word in that agent's chat.

Signed answers will lift this.
