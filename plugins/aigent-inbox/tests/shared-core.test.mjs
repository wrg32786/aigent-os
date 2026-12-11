// The AIgent Inbox core (parse, check, frame) is copied into two plugins, because a
// plugin cannot import from another plugin's folder. This keeps the copies identical.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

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
