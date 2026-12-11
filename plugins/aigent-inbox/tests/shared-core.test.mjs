// The AIgent Inbox core (parse, check, frame) is copied into two plugins, because a
// plugin cannot import from another plugin's folder. This keeps the copies identical.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'

const here = (rel) => fileURLToPath(new URL(rel, import.meta.url))
const core = (file) => {
  const text = readFileSync(here(file), 'utf8')
  const begin = text.indexOf('\n', text.indexOf('// BEGIN shared AIgent Inbox core'))
  const end = text.indexOf('// END shared AIgent Inbox core')
  assert.ok(begin > 0 && end > begin, `${file} has no shared core markers`)
  return text.slice(begin + 1, end)
}

test('the shared AIgent Inbox core is byte-equal in aigent-inbox and fleet-delivery', () => {
  const standalone = core('../hooks/register.ts')
  const fleet = core('../../fleet-delivery/hooks/register.ts')
  assert.ok(standalone.includes('export function inboxMismatch'))
  assert.equal(standalone, fleet)
})

// The signing path end to end, with a real key: the page's signedText and the
// listener's inboxSignedText give the same text, and the fixed verify script
// accepts the page's signature over it and rejects any change.
const source = (file) => readFileSync(here(file), 'utf8')
const fleetCode = source('../../fleet-delivery/hooks/register.ts')
const verifyScript = new Function(`return ${fleetCode.match(/export const INBOX_VERIFY =\n([\s\S]*?)\n\n/)[1]}`)()
const listenerText = new Function('slug', 'a',
  fleetCode.match(/export function inboxSignedText\(slug: string, a: Record<string, unknown>\): string \{\n([\s\S]*?)\n\}/)[1])
const pageText = new Function('slug', 'a',
  source('../inbox/aigent-inbox.html').match(/function signedText\(slug, a\) \{\n([\s\S]*?)\n\}/)[1])
const verify = (payload) => execFileSync(process.execPath, ['-e', verifyScript], { input: JSON.stringify(payload) }).toString()

const SLUG = '11111111-2222-4333-8444-555555555555'
const doc = {
  decision: 'push-lock', rev: 2, q: 'Push the lock to "main"?', yes: 'Gamma pushes it.\nThen merges.', seat: 'Gamma',
  kind: 'ship', word: true, choice: 'Yes', text: 'go, café ok', at: 1797010457758, seen: false,
}

test('the page and the listener build the same signed text', () => {
  assert.equal(pageText(SLUG, doc), listenerText(SLUG, doc))
  const sparse = { decision: 'x', choice: 'No' }
  assert.equal(pageText(SLUG, sparse), listenerText(SLUG, sparse))
})

test('the fixed verify script accepts the right signature and rejects a changed field, another key or another inbox', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pub = publicKey.export({ format: 'jwk' }).x
  const msg = pageText(SLUG, doc)
  const sig = sign(null, Buffer.from(msg, 'utf8'), privateKey).toString('base64url')
  assert.equal(verify({ pub, msg, sig }), 'ok')
  assert.equal(verify({ pub, msg: listenerText(SLUG, { ...doc, choice: 'No' }), sig }), 'bad')
  assert.equal(verify({ pub, msg: listenerText('99999999-2222-4333-8444-555555555555', doc), sig }), 'bad')
  const other = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x
  assert.equal(verify({ pub: other, msg, sig }), 'bad')
  assert.equal(verify({ pub, msg, sig: 'not-a-signature' }), 'bad')
  assert.equal(execFileSync(process.execPath, ['-e', verifyScript], { input: 'not json' }).toString(), 'bad')
})

test('the page and /inbox-pin compute the same fingerprint', async () => {
  const pageCode = source('../inbox/aigent-inbox.html')
  const b64 = pageCode.match(/const unb64u = (\(t\) => [^\n]*);/)[1]
  const pageFp = new Function(`const unb64u = ${b64}; return async function (pub) {\n${pageCode.match(/async function fingerprintOf\(pub\) \{\n([\s\S]*?)\n\}/)[1]}\n}`)()
  const pinCode = source('../hooks/register.ts')
  const pinFp = new Function(`return async function (pub) {\n${pinCode.match(/export async function fingerprint\(pub: string\): Promise<string> \{\n([\s\S]*?)\n\}/)[1]}\n}`)()
  for (let i = 0; i < 5; i++) {
    const pub = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x
    const fp = await pageFp(pub)
    assert.match(fp, /^[0-9A-F]{4}(?:-[0-9A-F]{4}){7}$/)
    assert.equal(await pinFp(pub), fp)
  }
})
