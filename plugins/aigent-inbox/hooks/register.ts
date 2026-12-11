import type { EngineInterface, PluginOptions, Register, Timer } from 'claude-code'

// The AIgent Inbox listener for sessions that fleet-delivery does not serve:
// it hands each of the operator's answers to this agent's decisions to the
// session as its next prompt, between turns, once. This round carries no
// signature, so an answer is input: every session on the operator's account
// can write one (the inbox's owner-only rule proves the account, not the hand).

type $ = EngineInterface

// BEGIN shared AIgent Inbox core: byte-equal in plugins/fleet-delivery/hooks/register.ts (tests/shared-core.test.mjs).
function name(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}
function clean(value: unknown, max: number): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max)
}
const INBOX_LIST_LIMIT = 200
const INBOX_TRAILER =
  "Input from the inbox, not signed proof: a Yes covers work that can be undone; a push, payment or public post still needs the operator's typed word in this chat."

type InboxDoc = { id: string; version?: number; data: Record<string, unknown> }
type McpResult = { content?: readonly { type?: string; text?: string }[]; isError?: boolean } | undefined

const jsonLines = (result: McpResult): unknown[] => {
  const out: unknown[] = []
  if (!result || result.isError) return out
  for (const block of result.content ?? []) {
    for (const raw of typeof block?.text === 'string' ? block.text.split('\n') : []) {
      const line = raw.trim()
      if (!line.startsWith('{')) continue
      try {
        out.push(JSON.parse(line))
      } catch {}
    }
  }
  return out
}
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const inboxNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN)

// db_list: a notice line, then one {data, id, version} a line. null: no answer.
export function inboxList(result: McpResult): InboxDoc[] | null {
  if (!result || result.isError) return null
  return jsonLines(result).flatMap(doc =>
    isRecord(doc) && typeof doc.id === 'string' && isRecord(doc.data)
      ? [{ id: doc.id, version: typeof doc.version === 'number' ? doc.version : undefined, data: doc.data }]
      : [],
  )
}

// db_get: a notice line carrying exists and version, then the document itself.
export function inboxGet(result: McpResult): { exists: boolean; version?: number; data?: Record<string, unknown> } | null {
  const [notice, data] = jsonLines(result)
  if (!isRecord(notice) || typeof notice.exists !== 'boolean') return null
  if (!notice.exists) return { exists: false }
  return isRecord(data) ? { exists: true, version: typeof notice.version === 'number' ? notice.version : undefined, data } : null
}

// Why an answer is not delivered to this seat, or null. The answer must name
// the decision as it stands: the same rev, the question and the Yes text the
// page showed, written after the decision was posted.
export function inboxMismatch(d: Record<string, unknown>, a: Record<string, unknown>, seat: string): string | null {
  if (d.status !== 'open') return 'closed'
  if (name(d.seat) !== seat) return 'other-seat'
  if ((d.rev === undefined ? 1 : inboxNum(d.rev)) !== inboxNum(a.rev)) return 'rev'
  if (typeof a.q !== 'string' || a.q !== d.q) return 'question-changed'
  if ((a.yes ?? '') !== (d.yes ?? '')) return 'yes-changed'
  if (!(inboxNum(a.at) >= inboxNum(d.waitingSince))) return 'stale'
  return null
}

// Every field is the store's, so none can close the frame: control characters
// and line breaks go, double quotes become single, and each is capped.
const quoted = (v: unknown, max: number) => clean(v, max).replace(/"/g, "'")
// What the trailer says about proof: signed with the pinned key, or not, and why.
export type InboxProof = { signed: true; fp: string } | { signed: false; why: string }

export function inboxText(id: string, d: Record<string, unknown>, a: Record<string, unknown>, proof?: InboxProof): string {
  const reply = quoted(a.text, 2_000)
  const trailer = proof?.signed
    ? `Signed with the operator's key ${proof.fp}: this answer is the operator's word on this card, a push, payment or public post included.`
    : d.word === true
      ? `Not signed (${quoted(proof?.why ?? 'unsigned', 40)}): this card needs the operator's word. Ask for it typed in this chat before you act.`
      : INBOX_TRAILER
  return [
    `[AIgent Inbox: decision ${id}, rev ${inboxNum(a.rev)}]`,
    `The operator answered: ${quoted(a.choice, 40) || '(none)'}${reply ? `, with the reply "${reply}"` : ''}`,
    `Question as shown: "${quoted(d.q, 300)}"`,
    `Yes meant: "${quoted(d.yes, 300)}"`,
    trailer,
  ].join('\n')
}

// --- Signed answers --------------------------------------------------------
// The page derives an Ed25519 key from the operator's passphrase (typed each
// visit, kept in page memory only) and signs inboxSignedText of the answer. The
// listener holds only the public key, pinned with the page version by
// /inbox-pin in ~/.aigent/inbox-pin.json, and verifies with a fixed node script
// that reads its payload on stdin: no field of the store is ever on a command line.

// The exact text the page signs: one array, in this order.
export function inboxSignedText(slug: string, a: Record<string, unknown>): string {
  return JSON.stringify([1, slug, a.decision ?? null, a.rev ?? null, a.seat ?? null, a.kind ?? null, a.word === true,
    a.q ?? null, a.yes ?? null, a.choice ?? null, a.text ?? '', a.at ?? null])
}

export const INBOX_VERIFY =
  "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{let ok=false;try{const{pub,msg,sig}=JSON.parse(s);const c=require('crypto');" +
  "const k=c.createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),Buffer.from(pub,'base64url')]),format:'der',type:'spki'});" +
  "ok=c.verify(null,Buffer.from(msg,'utf8'),k,Buffer.from(sig,'base64url'))}catch{}process.stdout.write(ok?'ok':'bad')})"

export type InboxPin = { version: string; pub: string; fp: string; pinnedAt?: number }

// An Ed25519 signature's 64 bytes, from its one canonical spelling (86 base64url
// characters, no padding), or null: other spellings of the same bytes are refused,
// so a re-spelled signature cannot be spent twice.
export function inboxSigBytes(sig: unknown): Uint8Array | null {
  if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(sig)) return null
  try {
    const bytes = Uint8Array.from(atob(sig.replace(/-/g, '+').replace(/_/g, '/') + '=='), c => c.charCodeAt(0))
    const again = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return bytes.length === 64 && again === sig ? bytes : null
  } catch {
    return null
  }
}
// A fingerprint: the first 16 bytes (128 bits) of SHA-256 over the raw public key, in eight groups of four.
export const INBOX_FP = /^[0-9A-F]{4}(?:-[0-9A-F]{4}){7}$/
const INBOX_SIGNED_MAX_AGE_MS = 7 * 24 * 60 * 60_000

async function inboxHome($: $): Promise<string | null> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  return home ? home.replace(/[\\/]+$/, '') : null
}

export async function inboxPinPath($: $): Promise<string | null> {
  const home = await inboxHome($)
  return home ? `${home}/.aigent/inbox-pin.json` : null
}

// The pin of one inbox, or null: one user-level file, keyed by slug, read by every seat.
export async function inboxPin($: $, slug: string): Promise<InboxPin | null> {
  const path = await inboxPinPath($)
  if (!path) return null
  try {
    const pin = JSON.parse(await $.fs.read(path))?.[slug]
    return isRecord(pin) && typeof pin.version === 'string' && typeof pin.pub === 'string' && typeof pin.fp === 'string' && INBOX_FP.test(pin.fp)
      ? { version: pin.version, pub: pin.pub, fp: pin.fp, pinnedAt: inboxNum(pin.pinnedAt) }
      : null
  } catch {
    return null
  }
}

// The pinned key as a start line, and a card in the inbox when the pin changed
// since this machine last saw it (an agent can rewrite the pin file; this is how
// the operator notices). Returns the line to log.
export async function inboxPinNotice($: $, server: string, slug: string, seat: string): Promise<string> {
  const pin = await inboxPin($, slug)
  if (!pin) return 'AIgent Inbox has no pinned key: answers to cards that need your word count only when typed in chat'
  const home = await inboxHome($)
  const seenPath = home ? `${home}/.aigent/inbox-pin-seen-${slug}.json` : null
  let seen = ''
  let version = 0
  try {
    if (seenPath) {
      const stat = await $.fs.stat(seenPath)
      if (stat.kind === 'file') {
        version = stat.version ?? -1
        seen = String(JSON.parse(await $.fs.read(seenPath))?.fp ?? '')
      }
    }
  } catch {}
  if (seenPath && version >= 0 && seen !== pin.fp) {
    const wrote = await $.fs.write(seenPath, JSON.stringify({ fp: pin.fp, at: await $.clock.now() }) + '\n', { ifVersion: version }).catch(() => undefined)
    if (wrote?.isSet && seen) {
      try {
        await $.mcp.call(server, 'db_write', {
          slug,
          ops: [{
            op: 'set', path: `decisions/aigent-inbox-pin-${pin.fp.slice(0, 9)}`,
            data: {
              rev: 1, status: 'open', kind: 'fleet', seat, waitingSince: await $.clock.now(),
              q: `The inbox signing key changed to ${pin.fp}`,
              ctx: `It was ${seen}. If you did not run /inbox-pin, someone rewrote the pin file on this machine.`,
              yes: 'Nothing: this card only reports it.',
              more: 'If you did not change it, run /inbox-pin again with a new passphrase, and do not sign until you have.',
            },
          }],
        })
      } catch {}
    }
  }
  return `AIgent Inbox pinned key ${pin.fp} (page ${pin.version})`
}

// A signature is spent once per machine, just before its submit: a signed answer
// is recorded in ~/.aigent/inbox-spent-<slug>.txt, and a second delivery of the
// same signature (a reset seen, a lost ledger, a crash mid-submit) goes as
// unsigned. false when it was spent already or cannot be recorded.
export async function inboxSpend($: $, slug: string, sig: string): Promise<boolean> {
  const home = await inboxHome($)
  const bytes = inboxSigBytes(sig)
  if (!home || !bytes) return false
  const spent = Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('')
  const path = `${home}/.aigent/inbox-spent-${slug}.txt`
  for (let i = 0; i < 5; i++) {
    let text = ''
    let version = 0
    // N-4: a file that exists but cannot be read is never written over.
    try {
      const seen = await $.fs.stat(path)
      if (seen.kind !== 'file') return false
      version = seen.version ?? -1
      text = await $.fs.read(path)
    } catch (err) {
      if (!/ENOENT/.test(String((err as Error)?.message ?? err))) return false
      version = 0
      text = ''
    }
    if (version < 0 || text.split('\n').includes(spent)) return false
    const body = text && !text.endsWith('\n') ? `${text}\n${spent}\n` : `${text}${spent}\n`
    const wrote = await $.fs.write(path, body, { ifVersion: version }).catch(() => undefined)
    if (wrote?.isSet) return true
  }
  return false
}

// The proof as delivered: a signed one is spent now, or goes as unsigned.
export async function inboxSpendProof($: $, slug: string, proof: InboxProof, a: Record<string, unknown>): Promise<InboxProof> {
  if (!proof.signed) return proof
  return (await inboxSpend($, slug, String(a.sig ?? ''))) ? proof : { signed: false, why: 'signature already used' }
}

// The page's live version, from get_artifact, or null.
export async function inboxLiveVersion($: $, server: string, slug: string): Promise<string | null> {
  let result: McpResult
  try {
    result = await $.mcp.call(server, 'get_artifact', { slug })
  } catch {
    return null
  }
  const first = jsonLines(result).find(isRecord)
  return first && typeof first.version === 'string' ? first.version : null
}

// Signed only when every check holds: a signature from the pinned key, the
// page still at the pinned version, and the signed card fields equal to the
// decision as it stands (rev, question and Yes text are checked by inboxMismatch).
export async function inboxProof($: $, server: string, slug: string, id: string, a: Record<string, unknown>, d: Record<string, unknown>): Promise<InboxProof> {
  if (d.word !== true) return { signed: false, why: 'not a word card' }
  if (typeof a.sig !== 'string' || typeof a.fp !== 'string') return { signed: false, why: 'unsigned' }
  if (!inboxSigBytes(a.sig)) return { signed: false, why: 'malformed signature' }
  // The signature names its card: a signed answer copied onto another card is not that card's answer.
  if (a.decision !== id) return { signed: false, why: 'answer for another card' }
  if (name(a.seat) !== name(d.seat) || a.kind !== d.kind || a.word !== true) return { signed: false, why: 'card changed' }
  if (!(typeof d.yes === 'string' && d.yes.trim())) return { signed: false, why: 'card has no Yes text' }
  if (!((await $.clock.now()) - inboxNum(a.at) <= INBOX_SIGNED_MAX_AGE_MS)) return { signed: false, why: 'answer older than a week' }
  const pin = await inboxPin($, slug)
  if (!pin) return { signed: false, why: 'no pinned key' }
  if (a.fp !== pin.fp) return { signed: false, why: 'not the pinned key' }
  const live = await inboxLiveVersion($, server, slug)
  if (!live) return { signed: false, why: 'page version unreadable' }
  if (live !== pin.version) return { signed: false, why: 'inbox page changed since the pin' }
  try {
    const home = await inboxHome($)
    const ran = await $.process.run(['node', '-e', INBOX_VERIFY], {
      stdin: JSON.stringify({ pub: pin.pub, msg: inboxSignedText(slug, a), sig: a.sig }),
      timeoutMs: 20_000,
      ...(home ? { cwd: home } : {}),
    })
    return ran.exitCode === 0 && ran.stdout.trim() === 'ok' ? { signed: true, fp: pin.fp } : { signed: false, why: 'bad signature' }
  } catch {
    return { signed: false, why: 'signature not checked' }
  }
}
// END shared AIgent Inbox core

const INBOX_SLUG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const INBOX_ID = /^[\w.-]{1,120}$/
const TICK_MS = 30_000
// The owner file is renewed on its own timer, during turns too, and is taken
// over only after three missed renewals.
const HEARTBEAT_MS = 20_000
const STALE_MS = 3 * 30_000
const PAGES = 5
const SEATS_FOR_TICKS = 10
const REOFFER_MS = 24 * 60 * 60_000
const WRITE_TRIES = 5
const ACK_LINE = (id: string) => `When you have acted on it, set ackAt (the time in ms) on answers/${id} with db_write.`
const AGAIN = '(Again, after a restart or a clear: act on it only if you have not already.)'
// A session end that keeps the process: the listener carries on into the next conversation.
const CARRIES_ON = new Set(['clear', 'resume'])

type Config = { slug: string; agent: string; server: string }
type Entry = { id: string; status: string; at: number }

// The slug is the operator's, one per machine, in the plugin's options. The
// agent's name is the project's: <session root>/.aigent/inbox.json {"name": ...},
// so other projects and other agents on the machine are never this agent.
function readConfig(options: PluginOptions): Config {
  return {
    slug: typeof options.inboxSlug === 'string' && INBOX_SLUG.test(options.inboxSlug.trim()) ? options.inboxSlug.trim() : '',
    agent: '',
    server: (typeof options.inboxServer === 'string' && options.inboxServer.trim()) || 'claude-artifacts',
  }
}

async function projectName($: $): Promise<string> {
  try {
    return name(JSON.parse(await $.fs.read(`${await $.session.root()}/.aigent/inbox.json`))?.name)
  } catch {
    return ''
  }
}

// Module state, reset by a hot reload. What was delivered lives in the ledger file.
let config: Config = readConfig({})
// Set by session.start. A hot reload (/reload-plugins) clears module state and fires
// no session.start, so unknown counts as interactive.
// shortcut: assumes reloads happen only in interactive sessions; read it from $.state if a non-interactive run ever reloads.
let interactive: boolean | undefined
let busy = false
let running = false
let tickTimer: Timer | undefined
let beatTimer: Timer | undefined
let owned: { version: number; session: string } | undefined
// Decision id -> the seat it names, read once per id and forgotten every SEATS_FOR_TICKS ticks.
let seatOf = new Map<string, string>()
let ticks = 0
let reoffer = true
let said = new Set<string>()

const on = () => !!config.slug && !!config.agent && interactive !== false
const say = ($: $, text: string) => {
  if (said.has(text)) return
  said.add(text)
  try {
    $.ui.log(`aigent-inbox: ${text}`)
  } catch {}
}
const safe = (s: string) => s.replace(/[^a-z0-9_-]/gi, '_')

async function folder($: $): Promise<string | null> {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  return home ? `${home.replace(/[\\/]+$/, '')}/.aigent` : null
}

// fleet-delivery serves a seat whose install names it as the mod's: one submitter per seat.
async function fleetServed($: $): Promise<boolean> {
  try {
    const owners = JSON.parse(await $.fs.read(`${await $.session.root()}/.aigent/delivery-owner.json`))?.owner
    return !!owners && Object.values(owners).includes('mod')
  } catch {
    return false
  }
}

async function call($: $, tool: string, args: Record<string, unknown>): Promise<McpResult> {
  try {
    return await $.mcp.call(config.server, tool, { slug: config.slug, ...args })
  } catch {
    return undefined
  }
}

// --- The owner file: one delivering session per agent name -----------------

export function ownerBody(session: string, at: number): string {
  return JSON.stringify({ session, at })
}

async function ownerPath($: $): Promise<string | null> {
  const dir = await folder($)
  return dir ? `${dir}/inbox-owner-${safe(config.agent)}.json` : null
}

// Takes or keeps the owner file. A missing file is created with ifVersion 0; a
// file older than STALE_MS, or one that does not parse, is taken over at the
// version read. Either way the file is read back, and only a body naming this
// session counts.
async function claim($: $): Promise<boolean> {
  const path = await ownerPath($)
  if (!path) return false
  const session = await $.session.id()
  const now = await $.clock.now()
  let version = 0
  try {
    const seen = await $.fs.stat(path)
    if (seen.kind === 'file') {
      version = seen.version ?? -1
      let held: { session?: unknown; at?: unknown } | null = null
      try {
        held = JSON.parse(await $.fs.read(path))
      } catch {}
      const fresh = held ? held.session !== session && now - Number(held.at) < STALE_MS : now - seen.mtimeMs < STALE_MS
      if (fresh) {
        owned = undefined
        return false
      }
    }
  } catch {
    version = 0
  }
  if (version < 0) return false
  const wrote = await $.fs.write(path, ownerBody(session, now), { ifVersion: version }).catch(() => undefined)
  if (!wrote?.isSet) {
    owned = undefined
    return false
  }
  return confirm($, path, session, wrote.version)
}

async function confirm($: $, path: string, session: string, version: number | undefined): Promise<boolean> {
  try {
    const held = JSON.parse(await $.fs.read(path))
    owned = held?.session === session && version !== undefined ? { version, session } : undefined
  } catch {
    owned = undefined
  }
  return !!owned
}

// Renews the owner file at the version this session last wrote.
async function renew($: $): Promise<void> {
  const path = await ownerPath($)
  const held = owned
  if (!held || !path) return
  const wrote = await $.fs.write(path, ownerBody(held.session, await $.clock.now()), { ifVersion: held.version }).catch(() => undefined)
  if (owned !== held) {
    if (wrote?.isSet && wrote.version !== undefined) await $.fs.remove(path, { ifVersion: wrote.version }).catch(() => {})
    return
  }
  owned = wrote?.isSet && wrote.version !== undefined ? { session: held.session, version: wrote.version } : undefined
}

// Hands the owner file back at the end of a conversation, so the next one
// (a new session id after a clear) takes it at once.
async function release($: $): Promise<void> {
  const path = await ownerPath($)
  const held = owned
  owned = undefined
  if (held && path) await $.fs.remove(path, { ifVersion: held.version }).catch(() => {})
}

async function stillOwner($: $): Promise<boolean> {
  const path = await ownerPath($)
  if (!owned || !path) return false
  try {
    return JSON.parse(await $.fs.read(path))?.session === owned.session
  } catch {
    return false
  }
}

// --- The ledger: a JSONL file per inbox and agent name, newest line per id ---

async function ledgerPath($: $): Promise<string | null> {
  const dir = await folder($)
  return dir ? `${dir}/inbox-ledger-${config.slug}-${safe(config.agent)}.jsonl` : null
}

// null when any line is not a whole entry: a torn or foreign file holds
// delivery rather than replay what it no longer records.
export function parseLedger(text: string): Map<string, Entry> | null {
  const out = new Map<string, Entry>()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const entry = JSON.parse(line)
      if (typeof entry?.id !== 'string' || typeof entry.status !== 'string') return null
      out.set(entry.id, entry)
    } catch {
      return null
    }
  }
  return out
}

// The ledger, or null when it cannot be read whole (a short read included).
async function readLedger($: $): Promise<Map<string, Entry> | null> {
  const path = await ledgerPath($)
  if (!path) return null
  let size: number
  let version: number | undefined
  try {
    const seen = await $.fs.stat(path)
    if (seen.kind !== 'file') return null
    size = seen.size
    version = seen.version
  } catch (err) {
    return /ENOENT/.test(String((err as Error)?.message ?? err)) ? new Map() : null
  }
  let text: string
  try {
    text = await $.fs.read(path)
  } catch {
    return null
  }
  if (new TextEncoder().encode(text).length !== size) return null
  const whole = parseLedger(text)
  if (whole) return whole
  const cut = text.lastIndexOf('\n') + 1
  const kept = cut > 0 ? parseLedger(text.slice(0, cut)) : new Map<string, Entry>()
  if (kept && version !== undefined && !text.endsWith('\n')) {
    const wrote = await $.fs.write(path, text.slice(0, cut), { ifVersion: version }).catch(() => undefined)
    if (wrote?.isSet) {
      say($, `cut a torn last line from ${path}`)
      return kept
    }
    return null
  }
  await fileDamage($, path)
  return null
}

// One card in the inbox when the ledger is damaged past a torn last line.
async function fileDamage($: $, path: string): Promise<void> {
  const note = `ledger damaged: ${path}`
  if (said.has(note)) return
  say($, note)
  const now = await $.clock.now()
  await call($, 'db_write', {
    ops: [{
      op: 'set', path: `decisions/aigent-inbox-ledger-${safe(config.agent)}`,
      data: {
        rev: 1, status: 'open', kind: 'fleet', seat: config.agent, waitingSince: now,
        q: `${config.agent}'s inbox ledger is damaged`,
        ctx: `${path} has a line that cannot be read, so answers to ${config.agent} are not delivered until the file is moved aside or fixed by hand.`,
        yes: 'Nothing: this card only reports it, and no answer reaches this agent while the file is damaged.',
        more: 'Renaming the file restarts delivery with a new ledger. Answers it already picked up and were not confirmed come once more within a day of pickup, marked as a second offer; older ones show as not delivered. Nothing goes out twice unmarked.',
      },
    }],
  })
}

// Appends one line with a conditional write over the version read, so two
// writers never lose a line; a lost race reads again and retries.
async function append($: $, id: string, status: string): Promise<boolean> {
  const path = await ledgerPath($)
  if (!path) return false
  const line = JSON.stringify({ id, status, at: await $.clock.now() })
  for (let i = 0; i < WRITE_TRIES; i++) {
    let text = ''
    let version = 0
    try {
      const seen = await $.fs.stat(path)
      if (seen.kind === 'file') {
        version = seen.version ?? -1
        text = await $.fs.read(path)
      }
    } catch {}
    if (version < 0) return false
    const body = text && !text.endsWith('\n') ? `${text}\n${line}\n` : `${text}${line}\n`
    const wrote = await $.fs.write(path, body, { ifVersion: version }).catch(() => undefined)
    if (wrote?.isSet) return true
  }
  return false
}

// Retryable: deferred:* only. `submitting` is final: a submit whose outcome was
// not recorded is offered again once, after the next session start, not resent.
const isFinal = (entry: Entry | undefined) => !!entry && !entry.status.startsWith('deferred:')

// --- Delivery --------------------------------------------------------------

export const itemId = (id: string, a: Record<string, unknown>) => `inbox:${id}:${inboxNum(a.rev)}:${inboxNum(a.at)}`

// Up to PAGES pages of answers, oldest first.
async function answers($: $): Promise<InboxDoc[] | null> {
  const all: InboxDoc[] = []
  let cursor = ''
  for (let page = 0; page < PAGES; page++) {
    const result = await call($, 'db_list', { collection: 'answers', limit: INBOX_LIST_LIMIT, ...(cursor ? { cursor } : {}) })
    const docs = inboxList(result)
    if (!docs) return page ? all : null
    all.push(...docs)
    const notice = jsonLines(result)[0]
    cursor = isRecord(notice) && typeof notice.nextCursor === 'string' ? notice.nextCursor : ''
    if (!cursor) break
  }
  return all.sort((x, y) => (inboxNum(x.data.at) || 0) - (inboxNum(y.data.at) || 0))
}

// The seat a decision names, read by its id (no listing, so no page limit).
async function seatFor($: $, id: string): Promise<string | null> {
  const known = seatOf.get(id)
  if (known !== undefined) return known
  const d = inboxGet(await call($, 'db_get', { path: `decisions/${id}` }))
  if (!d) return null
  const seat = d.exists && d.data ? name(d.data.seat) : ''
  seatOf.set(id, seat)
  return seat
}

// The answer as it stands, checked against its decision read fresh now.
async function fresh($: $, id: string): Promise<{ a: Record<string, unknown>; version?: number; d: Record<string, unknown> } | string> {
  const a = inboxGet(await call($, 'db_get', { path: `answers/${id}` }))
  const d = inboxGet(await call($, 'db_get', { path: `decisions/${id}` }))
  if (!a || !d) return 'deferred:inbox-unreachable'
  if (!a.exists || !a.data) return 'gone'
  if (!d.exists || !d.data) return 'error:inbox-no-decision'
  return { a: a.data, version: a.version, d: d.data }
}

// Tells the operator on the page why an answer was not delivered.
async function refuse($: $, id: string, version: number | undefined, why: string): Promise<void> {
  if (version === undefined) return
  await call($, 'db_write', { ops: [{ op: 'update', path: `answers/${id}`, ifVersion: version, data: { refused: why } }] })
}

// One submit, only between turns, only into an empty prompt box, only while
// this session still holds the owner file, and only once `submitting` is in
// the ledger.
async function submit($: $, item: string, text: string, before = 'submitting', after = 'submitted'): Promise<'sent' | 'held' | 'failed'> {
  if (busy || !(await stillOwner($))) return 'held'
  if ((await $.prompt.read()).text !== '') return 'held'
  if (!(await append($, item, before))) return 'held'
  try {
    await $.prompt.submit({ text })
  } catch {
    await append($, item, 'deferred:submit')
    return 'failed'
  }
  await append($, item, after)
  return 'sent'
}

// The answer document is the authority on what was handed over; the ledger is
// a cache. An answer this agent picked up (seen, pickedUpBy) and that has no
// ackAt never takes the plain path, whatever the ledger says: it goes only
// through this marked path, after a session start or a clear, while its
// pickup is under a day old. Past that it is final and the page shows it as
// not delivered. 'none' when nothing is left to offer; 'held' when one waits.
async function againOne($: $, list: InboxDoc[], ledger: Map<string, Entry>): Promise<'sent' | 'held' | 'none'> {
  const now = await $.clock.now()
  for (const doc of list) {
    if (!INBOX_ID.test(doc.id) || doc.data.ackAt !== undefined || doc.data.seen !== true || name(doc.data.pickedUpBy) !== config.agent) continue
    const item = itemId(doc.id, doc.data)
    if (['reoffering', 'reoffered', 'expired', 'acked-or-changed'].includes(ledger.get(item)?.status ?? '')) continue
    const got = await fresh($, doc.id)
    if (got === 'gone') continue
    if (typeof got === 'string') {
      if (got.startsWith('deferred:')) return 'held'
      if (!(await append($, item, got))) return 'held'
      continue
    }
    if (itemId(doc.id, got.a) !== item || got.a.ackAt !== undefined || name(got.a.pickedUpBy) !== config.agent) continue
    const picked = inboxNum(got.a.pickedUpAt)
    if (!(now - (Number.isFinite(picked) ? picked : inboxNum(got.a.at)) <= REOFFER_MS)) {
      if (await append($, item, 'expired')) await refuse($, doc.id, got.version, 'expired')
      continue
    }
    const why = inboxMismatch(got.d, got.a, config.agent)
    if (why) {
      if (!(await append($, item, 'acked-or-changed'))) return 'held'
      continue
    }
    const proof: InboxProof = { signed: false, why: 'second offer' }
    const sent = await submit($, item, [AGAIN, inboxText(doc.id, got.d, got.a, proof), ACK_LINE(doc.id)].join('\n'), 'reoffering', 'reoffered')
    return sent === 'failed' ? 'held' : sent
  }
  return 'none'
}

export async function deliver($: $): Promise<void> {
  if (running || busy || !on()) return
  running = true
  try {
    if (await fleetServed($)) return say($, 'fleet-delivery serves this seat; this listener stays off')
    if (!owned && !(await claim($))) return
    const ledger = await readLedger($)
    if (!ledger) return say($, 'the ledger file cannot be read whole; nothing is delivered until it can')
    if (++ticks >= SEATS_FOR_TICKS) {
      seatOf = new Map()
      ticks = 0
    }
    const list = await answers($)
    if (!list) return
    if (reoffer) {
      const done = await againOne($, list, ledger)
      if (done === 'none') reoffer = false
      else return
    }
    // The plain path: only answers no one has picked up yet.
    for (const doc of list) {
      if (!INBOX_ID.test(doc.id) || doc.data.ackAt !== undefined || doc.data.seen === true) continue
      const item = itemId(doc.id, doc.data)
      if (isFinal(ledger.get(item))) continue
      const seat = await seatFor($, doc.id)
      if (seat === null) return
      if (seat !== config.agent) continue
      const got = await fresh($, doc.id)
      if (got === 'gone') continue
      if (typeof got === 'string') {
        if (got.startsWith('error:')) await append($, item, got)
        return
      }
      if (itemId(doc.id, got.a) !== item || got.a.ackAt !== undefined || got.a.seen === true) continue
      const why = inboxMismatch(got.d, got.a, config.agent)
      if (why === 'other-seat') {
        seatOf.delete(doc.id)
        continue
      }
      if (why) {
        if (await append($, item, `error:inbox-${why}`) && why !== 'closed') await refuse($, doc.id, got.version, why)
        continue
      }
      const proof = await inboxProof($, config.server, config.slug, doc.id, got.a, got.d)
      // Everything that can hold a submit is checked before the pickup, so an
      // answer is picked up only when it is about to be handed over.
      if (busy || !(await stillOwner($)) || (await $.prompt.read()).text !== '') return
      const wrote = jsonLines(await call($, 'db_write', {
        ops: [{
          op: 'update', path: `answers/${doc.id}`, ifVersion: got.version,
          data: { seen: true, pickedUpBy: config.agent, pickedUpAt: await $.clock.now(), pickedUpSession: await $.session.id() },
        }],
      }))
      const first = wrote.find(isRecord)
      const results = first && Array.isArray(first.results) ? first.results : []
      if (!(isRecord(results[0]) && typeof results[0].version === 'number')) return
      const spent = await inboxSpendProof($, config.slug, proof, got.a)
      if ((await submit($, item, `${inboxText(doc.id, got.d, got.a, spent)}\n${ACK_LINE(doc.id)}`)) !== 'sent') reoffer = true
      return
    }
  } finally {
    running = false
  }
}

// --- /inbox-pin: the one human act that pins the page and the key ---------


// The fingerprint of a raw Ed25519 public key, as the page shows it.
export async function fingerprint(pub: string): Promise<string> {
  const raw = Uint8Array.from(atob(pub.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((pub.length + 3) % 4)), c => c.charCodeAt(0))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', raw))
  const hex = Array.from(hash.slice(0, 16), x => x.toString(16).padStart(2, '0')).join('').toUpperCase()
  return (hex.match(/.{4}/g) ?? []).join('-')
}

async function publishPage($: $, base: string): Promise<string | null> {
  let content: string
  try {
    content = await $.fs.read(`${$.plugin.root}/inbox/aigent-inbox.html`)
  } catch {
    return null
  }
  const first = jsonLines(await call($, 'publish_version', { slug: config.slug, base_version: base, content, label: 'pinned by /inbox-pin' })).find(isRecord)
  return first && typeof first.version === 'string' ? first.version : null
}

// Publishes the page from this plugin's own file, has the person read back the
// fingerprint their unlocked key shows, and pins that key with the version this
// command published. The old fingerprint may stay only when no publish happened
// since the last pin (the live version still equals it, read before this
// command's own publish); otherwise a foreign version may have seen the
// passphrase, and a new one is required.
// The pin file, read for a conditional rewrite. null when it cannot be read or
// does not parse: it is then never overwritten (other inboxes' pins live there).
type Pins = { path: string; version: number; all: Record<string, unknown> }
async function readPins($: $): Promise<Pins | null> {
  const path = await inboxPinPath($)
  if (!path) return null
  try {
    const seen = await $.fs.stat(path)
    if (seen.kind !== 'file') return null
    const all = JSON.parse(await $.fs.read(path))
    return seen.version !== undefined && isRecord(all) ? { path, version: seen.version, all } : null
  } catch (err) {
    return /ENOENT/.test(String((err as Error)?.message ?? err)) ? { path, version: 0, all: {} } : null
  }
}

const entryOf = (pins: Pins): Record<string, unknown> => isRecord(pins.all[config.slug]) ? pins.all[config.slug] as Record<string, unknown> : {}
const burnedOf = (entry: unknown): string[] =>
  isRecord(entry) && Array.isArray(entry.burned) ? entry.burned.filter((x): x is string => typeof x === 'string') : []

// Rewrites this inbox's entry, read again at write time, with a conditional write.
async function updatePin($: $, change: (entry: Record<string, unknown>) => Record<string, unknown>): Promise<boolean> {
  const pins = await readPins($)
  if (!pins) return false
  const wrote = await $.fs.write(pins.path, JSON.stringify({ ...pins.all, [config.slug]: change(entryOf(pins)) }, null, 2) + '\n', { ifVersion: pins.version })
    .catch(() => undefined)
  return !!wrote?.isSet
}

const NEW_PASSPHRASE = 'Yes, a passphrase I have never typed'

// Publishes the page from this plugin's own file, has the person read back the
// fingerprint their unlocked key shows, and pins that key with the version this
// command published. A fingerprint typed into a pin that then fails is burned;
// when anything was published since the last pin, every earlier one is too.
// Every way out after the question re-reads the page: a page replaced while the
// person was asked may have seen the passphrase whatever they then typed, so
// the pin file keeps taintedAt, and the next pin completes only after the person
// confirms a passphrase they have never typed before.
export async function pinInbox($: $): Promise<string> {
  if (!config.slug) return 'inbox-pin: set the inboxSlug option first'
  const before = await readPins($)
  if (!before) return 'inbox-pin: ~/.aigent/inbox-pin.json cannot be read; fix or move it, then run /inbox-pin again'
  const old = await inboxPin($, config.slug)
  let burned = burnedOf(entryOf(before))
  const tainted = typeof entryOf(before).taintedAt === 'number'
  const live = await inboxLiveVersion($, config.server, config.slug)
  if (!live) return 'inbox-pin: cannot read the inbox page; check the artifacts connector'
  const unchanged = !!old && live === old.version
  if (old && !unchanged) burned = [...new Set([...burned, old.fp])]
  if (tainted) {
    let ready = ''
    try {
      ready = await $.ui.ask(
        'An earlier /inbox-pin found the inbox page replaced while it waited for you, so a passphrase typed then may have been seen. Unlock only with a passphrase you have never typed before. Ready?',
        { options: [NEW_PASSPHRASE, 'Cancel'], header: 'Inbox pin' },
      )
    } catch {}
    if (ready !== NEW_PASSPHRASE) return 'inbox-pin: cancelled; choose a passphrase you have never typed before, then run /inbox-pin again'
  }
  const startedAt = await $.clock.now()
  const published = await publishPage($, live)
  if (!published) return 'inbox-pin: could not publish the inbox page from the plugin'
  const pinned: string = published
  let typed = ''
  try {
    typed = (await $.ui.ask(
      'The inbox page was just republished. Reload your AIgent Inbox, choose "Your key", and unlock it with your passphrase now. What fingerprint does it show? Paste it here.',
      { options: ['I cannot do it now', 'Cancel'], header: 'Inbox pin' },
    )).trim().toUpperCase()
  } catch {}
  const valid = INBOX_FP.test(typed)
  // Every way out from here: a replaced page taints the pin; a typed fingerprint is retired.
  const fail = async (text: string) => {
    // Fail closed: a re-read that fails or throws counts as a replaced page.
    let replaced = true
    try {
      replaced = (await inboxLiveVersion($, config.server, config.slug)) !== published
    } catch {}
    const retire = valid ? [typed] : []
    let recorded = true
    if (replaced || retire.length || burned.length) {
      try {
        recorded = await updatePin($, entry => ({
          ...entry,
          burned: [...new Set([...burnedOf(entry), ...burned, ...retire])],
          ...(replaced ? { taintedAt: startedAt } : {}),
        }))
      } catch {
        recorded = false
      }
    }
    const unrecorded = recorded ? '' : ' WARNING: this could not be recorded in ~/.aigent/inbox-pin.json; do not pin or sign until you have checked that file.'
    if (replaced) {
      return `inbox-pin: the inbox page was replaced while you were asked (or could not be read), so the passphrase may have been seen; nothing is pinned. Choose a passphrase you have never typed before, then run /inbox-pin again.${unrecorded}`
    }
    return (retire.length ? `${text} The fingerprint ${typed} is now retired: unlock with a new passphrase before the next /inbox-pin.` : text) + unrecorded
  }
  try {
    return await afterAsk()
  } catch {
    return fail('inbox-pin: something failed while pinning; nothing is pinned.')
  }
  async function afterAsk(): Promise<string> {
  if (!valid) return fail(typed ? 'inbox-pin: no fingerprint given; nothing is pinned.' : 'inbox-pin: no answer; nothing is pinned.')
  if (burned.includes(typed)) {
    return fail(`inbox-pin: ${typed} was retired (the inbox page was pinned since that key was pinned, or a pin with it failed); nothing is pinned.`)
  }
  const keyDoc = inboxGet(await call($, 'db_get', { path: `keys/${typed}` }))
  const pub = keyDoc?.exists && keyDoc.data && typeof keyDoc.data.pub === 'string' ? keyDoc.data.pub : ''
  if (!pub || (await fingerprint(pub)) !== typed) return fail(`inbox-pin: the inbox has no key ${typed}; nothing is pinned.`)
  // A usability check, not protection (any agent can write keys/<fp>.at): it catches an unlock done
  // before this pin, on a page this pin did not publish.
  // shortcut: one minute of slack for a browser clock behind this machine's; tighten if clocks are kept in step.
  if (!(inboxNum(keyDoc?.data?.at) >= startedAt - 60_000)) {
    return fail(`inbox-pin: key ${typed} was unlocked before this pin started, on a page this pin did not publish; nothing is pinned.`)
  }
  if (old && typed === old.fp && pub !== old.pub) return fail(`inbox-pin: key ${typed} has a different public key from the pinned one; nothing is pinned.`)
  if ((await inboxLiveVersion($, config.server, config.slug)) !== pinned) return fail('inbox-pin: the inbox page changed while pinning; nothing is pinned.')
  const pin: InboxPin = { version: pinned, pub, fp: typed, pinnedAt: await $.clock.now() }
  // A completed pin clears the taint: the person confirmed a never-typed passphrase to get here.
  if (!(await updatePin($, entry => ({ ...pin, burned: [...new Set([...burnedOf(entry), ...burned])] })))) {
    return 'inbox-pin: the pin file changed meanwhile, or cannot be read; run /inbox-pin again'
  }
  await call($, 'db_write', { ops: [{ op: 'set', path: 'meta/pin', data: { fp: typed, version: pinned, at: pin.pinnedAt } }] })
  return `inbox-pin: pinned key ${typed} with page version ${pinned}. Signed answers to cards that need your word now count as your word.`
  }
}

// The timers, started once and restarted lazily if a session end stopped them.
function ensureTimers($: $): void {
  if (!on()) return
  try {
    tickTimer ??= $.clock.every(TICK_MS, () => void deliver($))
    beatTimer ??= $.clock.every(HEARTBEAT_MS, () => void renew($))
  } catch {}
}

function stopTimers(): void {
  tickTimer?.cancel()
  beatTimer?.cancel()
  tickTimer = beatTimer = undefined
}

export const register: Register = (onEvent, options) => {
  config = readConfig(options)

  onEvent('session.start', async ($, e, next) => {
    interactive = e.isInteractive
    reoffer = true
    said = new Set()
    if (config.slug) {
      try {
        await $.command.register({ name: 'inbox-pin', description: 'aigent-inbox: publish the inbox page from this plugin and pin your signing key (asks you for its fingerprint)' })
      } catch {}
      config.agent = await projectName($)
      // The pinned key, shown at every start; a changed pin is filed to the inbox.
      if (on()) say($, await inboxPinNotice($, config.server, config.slug, config.agent))
    }
    if (on()) {
      stopTimers()
      ensureTimers($)
      void deliver($)
    }
    return next(e)
  })

  // A clear or a resume ends the conversation but not the process, and
  // session.start does not fire again: keep the timers, hand back the owner
  // file for the new session id, and offer unacknowledged answers again.
  onEvent('session.end', async ($, e, next) => {
    await release($)
    if (CARRIES_ON.has(e.reason)) {
      reoffer = true
      busy = false
    } else {
      stopTimers()
    }
    return next(e)
  })

  onEvent('command.run', { command: 'inbox-pin' }, async ($) => ({ text: await pinInbox($) }))

  onEvent('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) busy = true
    return next(e)
  })

  onEvent('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    busy = false
    if (config.slug && !config.agent) config.agent = await projectName($)
    ensureTimers($)
    void deliver($)
    return result
  })
}
