# aigent-inbox

The AIgent Inbox listener and page, for every session fleet-delivery does not serve. The AIgent Inbox is one private claude.ai page where agents post the decisions that wait on the operator, and the files they make for them.

This plugin does two things:

- it ships the page (`inbox/aigent-inbox.html`) that setup publishes;
- it hands each of the operator's answers to the agent that asked, as that session's next prompt.

Setup: [`inbox/AIGENT-INBOX-SETUP.md`](../../inbox/AIGENT-INBOX-SETUP.md). The agent rules: [`skills/aigent-inbox/SKILL.md`](../../skills/aigent-inbox/SKILL.md).

## Settings

| Setting | Meaning |
|---|---|
| `inboxSlug` | The inbox page's slug (a UUID). Empty: off. |
| `inboxName` | The name this agent posts its decisions under, matched without case. Required: empty keeps the listener off. Each agent on a machine needs its own. |
| `inboxServer` | The MCP server name of the claude.ai artifacts connector. Default `claude-artifacts`. |

## What it delivers

The listener runs at session start, at each turn's end, and on a 30 s timer that does nothing while a turn is in flight.

**Off.** It stays off where `<session root>/.aigent/delivery-owner.json` names any seat as the fleet-delivery mod's. fleet-delivery delivers there, and one submitter per seat is the rule.

**Which answers.**

- It reads up to five pages of `answers/`, oldest first.
- An answer is this agent's when its decision's `seat` matches `inboxName`.
- The answer must be unseen, or picked up by this agent and not yet final in the ledger.

**Checks before delivery.**

- The decision is read fresh, and the checks match fleet-delivery 0.5.0's:
  - the decision is open;
  - it is at the answer's `rev`;
  - it shows the question and Yes text the answer recorded;
  - it was posted before the answer.
- A failure is logged final as `error:inbox-<reason>`.
- The answer is then marked `seen`, `pickedUpBy` and `pickedUpAt` with a conditional write.

**Submit.**

- One prompt, only between turns, only into an empty prompt box, and only while this session still holds the owner file (below).
- The prompt is fleet-delivery's five framed lines plus one: "When you have acted on it, set ackAt (the time in ms) on answers/<id> with db_write."

**Input, not approval.** Every session on the operator's account can write an answer: the page's owner-only rule proves the account, not the hand. So a Yes covers work that can be undone. A push, payment or public post still needs the operator's typed word.

**Again after a start.**

- After a session start (a restart, a clear or a resume), an answer this agent was given but never acknowledged is offered once more, while it is under a day old.
- The offer starts "(Again, after a restart or a clear: act on it only if you have not already.)".
- An acknowledged or changed answer is logged `acked-or-changed` and never offered again.

## One session per name

`~/.aigent/inbox-owner-<name>.json` holds `{session, at}`.

- **Taking it.** A session takes it by creating it (`ifVersion` 0), or by taking over a file older than 90 s at the version it read. Either way it reads the file back, and only a body naming its own session counts.
- **Keeping it.** The owner renews it every 20 s on its own timer, during turns too, so no other session takes over mid-turn.
- **Before each submit.** Ownership is checked again.

## The ledger

`~/.aigent/inbox-ledger-<slug>.jsonl` holds one line per change, newest line per id.

- Every append is a conditional write over the version read. A lost race reads again, up to five times, so two writers never drop a line.
- The item id is `inbox:<decision>:<rev>:<answer time>`, so a reset `seen` replays nothing.
- It is a file, so it outlives a clear and a restart.

## Shared code

The parse, check and frame functions are byte-equal with fleet-delivery's, between the `shared AIgent Inbox core` markers. `tests/shared-core.test.mjs` fails when they differ.

## Limits

- Signed answers are not in this version. Until they are, the page cannot prove an answer came from the person.
- Answers past five pages of 200 wait until earlier ones are delivered.
- If claude.ai ever adds a restore that keeps old version ids, a page pin (planned with signed answers) must detect any other version live since pinning, or it needs another root of trust.
