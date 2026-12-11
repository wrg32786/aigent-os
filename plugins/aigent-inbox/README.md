# aigent-inbox

The AIgent Inbox listener and page, for every session fleet-delivery does not serve. The AIgent Inbox is one private claude.ai page where agents post the decisions that wait on the operator, and the files they make for them.

This plugin does two things:

- it ships the page (`inbox/aigent-inbox.html`) that setup publishes;
- it hands each of the operator's answers to the agent that asked, as that session's next prompt.

Install it with:

```
/plugin install aigent-inbox --marketplace wrg32786/aigent-os
```

Setup: [`inbox/AIGENT-INBOX-SETUP.md`](../../inbox/AIGENT-INBOX-SETUP.md). The agent rules: [`skills/aigent-inbox/SKILL.md`](../../skills/aigent-inbox/SKILL.md).

## Settings

| Where | What |
|---|---|
| `inboxSlug` option, in `~/.claude/settings.json` | The inbox page's slug (a UUID), one per machine. Empty: off. |
| `inboxServer` option | The MCP server name of the claude.ai artifacts connector. Default `claude-artifacts`. |
| `<project>/.aigent/inbox.json` | `{"name": "..."}`: the name this project's agent posts its decisions under, matched without case. Each agent's project names its own agent. No file: off in that project. |

## When it runs

- **Off when** any of these holds:
  - the session is not interactive;
  - `<session root>/.aigent/delivery-owner.json` names any seat as the fleet-delivery mod's (fleet-delivery delivers there, and one submitter per seat is the rule).
- **When it checks:**
  - at session start;
  - at the end of each main turn (sub-agent turns are ignored);
  - on a 30 s timer that does nothing while a main turn is in flight.
- **After a clear or a resume.** No session start comes, but the timers carry on, the owner file is handed back for the new session, and unacknowledged answers are offered again.
- **After a reload** (`/reload-plugins`). No session start comes either: the name file is read again at the next turn's end.

## What it delivers

**Which answers.**

- It reads up to five pages of `answers/`, oldest first.
- **The answer is the authority; the ledger is a cache.** The plain path takes only answers no one has picked up (`seen` not true) and not acknowledged (`ackAt`). An answer this agent picked up and that has no `ackAt` never takes the plain path, whatever the ledger says.
- An answer is this agent's when its decision, read by id, names this agent's `seat`. Decisions are never listed, so their number has no limit.

**Checks before delivery.**

- The decision is read fresh, and the checks match fleet-delivery 0.5.0's:
  - the decision is open;
  - it is at the answer's `rev`;
  - it shows the question and Yes text the answer recorded;
  - it was posted before the answer.
- A decision that now names another seat is not this agent's: the cached seat is dropped and the answer is skipped, with nothing logged and nothing written to it.
- A closed decision is logged final as `error:inbox-closed`, with nothing written to the answer.
- Any other failure is logged final as `error:inbox-<reason>`, and the reason is written back to the answer as `refused` (at the version read), so the page says why.
- Everything that can hold a submit (a turn in flight, a lost owner file, a draft in the box) is checked before the pickup. Then the answer is marked `seen`, `pickedUpBy`, `pickedUpAt` and `pickedUpSession` with a conditional write.

**Submit.**

- `submitting` goes into the ledger first. If that write fails, nothing is submitted.
- Then one prompt, only between turns, only into an empty prompt box, and only while this session still holds the owner file.
- The prompt is fleet-delivery's five framed lines plus one: "When you have acted on it, set ackAt (the time in ms) on answers/<id> with db_write."
- `submitting` is final, so a submit whose outcome was not recorded is never resent on a tick.

**Input, unless signed.** Every session on the operator's account can write an answer: the page's owner-only rule proves the account, not the hand. So a plain Yes covers work that can be undone. A card marked `word: true` (a push, payment or public post) is answered with the operator's passphrase, and a signed answer from the pinned key is their word (below).

## Signed answers

- **The key.** The page derives an Ed25519 key from the operator's passphrase: PBKDF2-SHA256, 600,000 iterations, with a random salt kept at `meta/salt`. The passphrase must be at least four words and 20 characters. It is typed each visit and never stored; the key lives in page memory for the visit only.
- **What is signed.** `[1, slug, decision, rev, seat, kind, word, q, yes, choice, text, at]` as JSON. The answer stores those fields with `sig` and `fp`, and only signed fields are delivered.
- **The fingerprint.** The first 16 bytes (128 bits) of SHA-256 over the raw public key, shown as eight groups of four and pasted into `/inbox-pin`.
- **The pin.** `/inbox-pin` is a slash command answered by the person in a dialog. The model cannot answer that dialog; another plugin could, which is one reason the pin is shown at every start. It does six things in order:
  1. reads the live page version;
  2. publishes the page from this plugin's own `inbox/aigent-inbox.html`;
  3. asks the person to reload the inbox, unlock under **Your key**, and paste the fingerprint it shows;
  4. checks that `keys/<fp>` holds a public key that gives that fingerprint and, for a kept fingerprint, the same public key as before. It also checks that the key was written after the pin started (one minute of clock slack). That last check is a usability check, not protection: any agent can write the time;
  5. reads the live version again;
  6. writes `~/.aigent/inbox-pin.json` (`{[slug]: {version, pub, fp, burned}}`, one pin per inbox, read by every seat) and `meta/pin`.

  It retires (`burned`) every fingerprint typed into a pin that then fails, since a page that changed during the pin may have seen that passphrase. When anything was published since the last pin, it also retires every earlier fingerprint. A retired fingerprint is refused for good, so the old key is kept only when nothing was published since the pin.

  A pin file that cannot be read is never overwritten: it holds every inbox's pin.

  Every way out after the question (a cancel, a pasted line that is not a fingerprint, any refusal) reads the live version again. If the page was replaced while the person was asked, the passphrase may have been seen whatever they typed. The pin file then keeps `taintedAt`, and the next `/inbox-pin` completes only after the person confirms a passphrase they have never typed before. A completed pin clears it.
- **Delivery.** An answer counts as the operator's word only when all of these hold:
  - the card is a word card;
  - the answer names this card (`decision` equals its id), so a signed answer copied onto another card is not that card's answer;
  - its seat, kind and word match the decision;
  - it is under a week old;
  - its `fp` is the pinned one;
  - the live page version is the pinned one;
  - a fixed node script, run from the home folder and reading `{pub, msg, sig}` on stdin, verifies the signature.

  A second offer (after a restart or a clear) is never signed: `ackAt`, `pickedUpAt` and `status` are writable by any agent on the account.

  A signature must be in its one canonical spelling (64 bytes as 86 base64url characters) or it is refused before the check. It is spent once per machine, just before its submit, by its bytes, in `~/.aigent/inbox-spent-<slug>.txt`, which is never written over when it cannot be read. The same signature delivered again (a reset `seen`, a lost ledger, a crash in the middle of a submit) goes as "Not signed (signature already used)". Both listeners share the file, and fleet-delivery spends only on the load that delivers.

  Anything else on a word card is delivered as "Not signed (why)", asking for the typed word.
- **Shown at every start.** The pinned fingerprint is logged at each session start. A pin that differs from the one this machine last saw is filed to the inbox once, as "The inbox signing key changed to ...".

**Again after a start or a clear.**

- An answer this agent picked up and that has no `ackAt` goes only through this marked path, read from the answer itself, never from the ledger.
- It is offered once more after a session start or a clear, while its pickup is under a day old.
- The offer starts "(Again, after a restart or a clear: act on it only if you have not already.)".
- The marked path writes its own guard, `reoffering`, before the submit, and `reoffered` after it. A lost result line still leaves the guard, so the offer is never repeated.
- An offer held by a draft or a lost owner file waits for the next chance. So does a plain submit that did not go out after its pickup: it moves to this marked path at the next chance.
- Past a day it is final: logged `expired`, with `refused: "expired"` on the answer, so the page shows it was not confirmed.
- A ledger lost or moved aside therefore never lets an answer out unmarked.

## One session per name

`~/.aigent/inbox-owner-<name>.json` holds `{session, at}`.

- **Taking it.** A session takes it in one of three ways, each at the version it read:
  - by creating it (`ifVersion` 0);
  - by taking over a file whose `at` is older than 90 s;
  - by taking over a file that does not parse, once its mtime is older than 90 s.

  Either way it reads the file back, and only a body naming its own session counts.
- **Keeping it.** The owner renews it every 20 s on its own timer, during turns too.
- **Before each submit.** Ownership is checked again.
- **Handing it back.** It is released at each session end.

## The ledger

`~/.aigent/inbox-ledger-<slug>-<name>.jsonl` holds one line per change, newest line per id.

- One file per agent name, so one name never touches another's entries.
- Every append is a conditional write over the version read. A lost race reads again, up to five times.
- A torn last line (a write cut short) is cut off with a conditional write at the version read, and delivery goes on.
- Any other damage (a bad line before the last, or a read shorter than the file) holds delivery for that name. It also files one card to the inbox that only reports it. Renaming the file restarts delivery safely, by the rule above. Only a missing file counts as an empty ledger.
- The item id is `inbox:<decision>:<rev>:<answer time>`, so a reset `seen` replays nothing.

## Shared code

The parse, check and frame functions, with the `name` and `clean` helpers, are byte-equal with fleet-delivery's, between the `shared AIgent Inbox core` markers. `tests/shared-core.test.mjs` fails when they differ.

## Limits

- **Who can sign.** Anyone who knows the passphrase and opens the inbox signed in to the operator's account can sign a word card.
- **Lookalike pages.** A page made to look like the inbox could ask for the passphrase. The page says the passphrase is only ever asked on the operator's own inbox; type it nowhere else.
- **Spent signatures are per machine.** Two machines on one account each keep their own record, so one signed answer could be delivered as signed once on each.
- **Who can repin.** An agent that can rewrite files on this machine can rewrite the pin file. The fingerprint shown at every start is how the operator notices.
- **Unsigned cards.** Answers to cards without `word: true` are not signed, and stay input.
- **The 1,000-answer window.** Answers are never deleted, so only the first five pages (1,000 answers in the order the store lists them) are read. Past that, new answers may go unread: archive old answers from the inbox before it reaches 1,000.
- **One name on two machines.** Two config folders or two machines with the same name both deliver, because the owner file is per machine. `pickedUpSession` on the answer shows which session took it. Give each machine's agent its own name.
- **Restored page versions.** On 2026-12-11 claude.ai had no way to restore an old page version, and every publish got a new version id. If a restore that keeps old ids ever appears, the pin must detect any other version live since pinning, or it needs another root of trust.
