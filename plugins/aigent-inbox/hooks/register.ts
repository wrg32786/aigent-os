import type { EngineInterface, PluginOptions, Register, Timer } from 'claude-code'

// The AIgent Inbox listener for sessions that fleet-delivery does not serve:
// it hands each of the operator's answers to this agent's decisions to the
// session as its next prompt, between turns, once. This round carries no
// signature, so an answer is input: every session on the operator's account
// can write one (the inbox's owner-only rule proves the account, not the hand).

type $ = EngineInterface

const name = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : '')
const clean = (value: unknown, max: number) =>
  String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max)

// BEGIN shared AIgent Inbox core: byte-equal in plugins/fleet-delivery/hooks/register.ts (tests/shared-core.test.mjs).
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
export function inboxText(id: string, d: Record<string, unknown>, a: Record<string, unknown>): string {
  const reply = quoted(a.text, 2_000)
  return [
    `[AIgent Inbox: decision ${id}, rev ${inboxNum(a.rev)}]`,
    `The operator answered: ${quoted(a.choice, 40) || '(none)'}${reply ? `, with the reply "${reply}"` : ''}`,
    `Question as shown: "${quoted(d.q, 300)}"`,
    `Yes meant: "${quoted(d.yes, 300)}"`,
    INBOX_TRAILER,
  ].join('\n')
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
const DECISIONS_EVERY = 10
const REOFFER_MS = 24 * 60 * 60_000
const WRITE_TRIES = 5
const ACK_LINE = (id: string) => `When you have acted on it, set ackAt (the time in ms) on answers/${id} with db_write.`
const AGAIN = '(Again, after a restart or a clear: act on it only if you have not already.)'

type Config = { slug: string; agent: string; server: string }
type Entry = { id: string; status: string; at: number }

function readConfig(options: PluginOptions): Config {
  return {
    slug: typeof options.inboxSlug === 'string' && INBOX_SLUG.test(options.inboxSlug.trim()) ? options.inboxSlug.trim() : '',
    agent: name(options.inboxName),
    server: (typeof options.inboxServer === 'string' && options.inboxServer.trim()) || 'claude-artifacts',
  }
}

// Module state, reset by a hot reload. What was delivered lives in the ledger file.
let config: Config = readConfig({})
let busy = false
let running = false
let tickTimer: Timer | undefined
let beatTimer: Timer | undefined
let owned: { version: number; session: string } | undefined
let mine = new Set<string>()
let known = new Set<string>()
let ticksSinceList = DECISIONS_EVERY
let reoffer = true
let said = new Set<string>()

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
// file older than STALE_MS is taken over at the version read. Either way the
// file is read back, and only a body naming this session counts.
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
      const held = JSON.parse(await $.fs.read(path))
      if (held?.session !== session && now - Number(held?.at) < STALE_MS) {
        owned = undefined
        return false
      }
    }
  } catch {
    version = 0
  }
  if (version < 0) return false
  const wrote = await $.fs.write(path, ownerBody(session, now), { ifVersion: version })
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
  if (!owned || !path) return
  const wrote = await $.fs.write(path, ownerBody(owned.session, await $.clock.now()), { ifVersion: owned.version }).catch(() => undefined)
  if (wrote?.isSet) owned = { ...owned, version: wrote.version }
  else owned = undefined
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

// --- The ledger: a JSONL file per inbox, newest line per id -----------------

async function ledgerPath($: $): Promise<string | null> {
  const dir = await folder($)
  return dir ? `${dir}/inbox-ledger-${config.slug}.jsonl` : null
}

export function parseLedger(text: string): Map<string, Entry> {
  const out = new Map<string, Entry>()
  for (const line of text.split('\n')) {
    try {
      const entry = JSON.parse(line)
      if (typeof entry?.id === 'string' && typeof entry.status === 'string') out.set(entry.id, entry)
    } catch {}
  }
  return out
}

async function readLedger($: $): Promise<Map<string, Entry> | null> {
  const path = await ledgerPath($)
  if (!path) return null
  try {
    return parseLedger(await $.fs.read(path))
  } catch {
    try {
      return (await $.fs.stat(path)).kind === 'file' ? null : new Map()
    } catch {
      return new Map()
    }
  }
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

async function refreshMine($: $, force: boolean): Promise<void> {
  if (!force && ticksSinceList < DECISIONS_EVERY) return
  const docs = inboxList(await call($, 'db_list', { collection: 'decisions', limit: INBOX_LIST_LIMIT }))
  if (!docs) return
  mine = new Set(docs.filter(d => name(d.data.seat) === config.agent).map(d => d.id))
  known = new Set(docs.map(d => d.id))
  ticksSinceList = 0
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

// One submit, only between turns, only into an empty prompt box, only while
// this session still holds the owner file.
async function submit($: $, text: string): Promise<boolean> {
  if (busy || !(await stillOwner($))) return false
  if ((await $.prompt.read()).text !== '') return false
  try {
    await $.prompt.submit({ text })
    return true
  } catch {
    return false
  }
}

// Answers this agent was given and has not acknowledged, offered once more
// after a session start (a restart, a clear or a resume), while under a day old.
async function reofferOne($: $, ledger: Map<string, Entry>): Promise<boolean> {
  const now = await $.clock.now()
  for (const entry of ledger.values()) {
    if (entry.status !== 'submitted' || now - entry.at > REOFFER_MS) continue
    const id = entry.id.split(':')[1] ?? ''
    const got = await fresh($, id)
    if (typeof got === 'string') continue
    if (itemId(id, got.a) !== entry.id || got.a.ackAt !== undefined || name(got.a.pickedUpBy) !== config.agent) {
      await append($, entry.id, 'acked-or-changed')
      continue
    }
    if (inboxMismatch(got.d, got.a, config.agent)) continue
    if (!(await submit($, [AGAIN, inboxText(id, got.d, got.a), ACK_LINE(id)].join('\n')))) return true
    await append($, entry.id, 'reoffered')
    return true
  }
  return false
}

export async function deliver($: $): Promise<void> {
  if (running || busy || !config.slug || !config.agent) return
  running = true
  try {
    if (await fleetServed($)) return say($, 'fleet-delivery serves this seat; this listener stays off')
    if (!owned && !(await claim($))) return
    const ledger = await readLedger($)
    if (!ledger) return say($, 'the ledger file cannot be read; nothing is delivered until it can')
    if (reoffer) {
      reoffer = false
      if (await reofferOne($, ledger)) return
    }
    ticksSinceList++
    const list = await answers($)
    if (!list) return
    const open = list.filter(a => INBOX_ID.test(a.id) && (a.data.seen !== true || name(a.data.pickedUpBy) === config.agent))
    if (!open.length) return
    // The decisions are listed again every DECISIONS_EVERY ticks, or at once when an answer names one not seen yet.
    await refreshMine($, open.some(a => !known.has(a.id)))
    for (const doc of open) {
      if (!mine.has(doc.id)) continue
      const item = itemId(doc.id, doc.data)
      if (isFinal(ledger.get(item))) continue
      const got = await fresh($, doc.id)
      if (got === 'gone') continue
      if (typeof got === 'string') {
        if (got.startsWith('error:')) await append($, item, got)
        return
      }
      if (itemId(doc.id, got.a) !== item) continue
      const picked = name(got.a.pickedUpBy) === config.agent
      if (got.a.seen === true && !picked) continue
      const why = inboxMismatch(got.d, got.a, config.agent)
      if (why) {
        await append($, item, `error:inbox-${why}`)
        continue
      }
      if (!picked) {
        const wrote = jsonLines(await call($, 'db_write', {
          ops: [{ op: 'update', path: `answers/${doc.id}`, ifVersion: got.version, data: { seen: true, pickedUpBy: config.agent, pickedUpAt: await $.clock.now() } }],
        }))
        const first = wrote.find(isRecord)
        const results = first && Array.isArray(first.results) ? first.results : []
        if (!(isRecord(results[0]) && typeof results[0].version === 'number')) return
      }
      if (!(await submit($, `${inboxText(doc.id, got.d, got.a)}\n${ACK_LINE(doc.id)}`))) return
      await append($, item, 'submitted')
      return
    }
  } finally {
    running = false
  }
}

export const register: Register = (on, options) => {
  config = readConfig(options)

  on('session.start', async ($, e, next) => {
    reoffer = true
    said = new Set()
    if (config.slug && config.agent) {
      tickTimer?.cancel()
      beatTimer?.cancel()
      try {
        tickTimer = $.clock.every(TICK_MS, () => void deliver($))
        beatTimer = $.clock.every(HEARTBEAT_MS, () => void renew($))
      } catch {}
      void deliver($)
    } else if (config.slug) {
      say($, 'inboxName is not set; nothing is delivered until it is')
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    tickTimer?.cancel()
    beatTimer?.cancel()
    tickTimer = beatTimer = undefined
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    busy = true
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    busy = false
    void deliver($)
    return result
  })
}
