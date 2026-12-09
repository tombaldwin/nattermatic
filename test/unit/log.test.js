// natter log: how messages and their states are put, that text from other machines can't reach the
// terminal as control characters, and that following shows new messages and changes once each.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clean, stateText, formatMessage, runLog, jsonLine } from '../../src/log.js'

/** @param {Partial<import('../../src/log.js').LogRow>} o @returns {import('../../src/log.js').LogRow} */
const row = o => ({ seq: 1, id: 'm1', role: 'outbox', from_addr: 'me@a.local', to_addr: 'api@b.local', body: 'hello', sent_at: 0, updated_at: 0, state: 'forwarded', last_error: null, ...o })

test('states say only what the store knows: a channel session is "shown", an inbox read is "read"', () => {
  assert.equal(stateText(row({})), 'sent')
  assert.equal(stateText(row({ state: 'pending', last_error: 'b.local unreachable' })), 'waiting to send (b.local unreachable)')
  assert.equal(stateText(row({ state: 'failed', last_error: 'rejected' })), 'failed: rejected')
  assert.equal(stateText(row({ role: 'inbox', state: 'queued' })), 'waiting for its session')
  assert.equal(stateText(row({ role: 'inbox', state: 'pushed' })), 'shown')
  assert.equal(stateText(row({ role: 'inbox', state: 'delivered' })), 'read')
  assert.equal(stateText(row({ role: 'inbox', state: 'expired' })), 'expired unread')
})

test('nothing a sender wrote reaches the terminal as a control character', () => {
  assert.equal(clean('a\u001b[2Jb\u0007c\u009bd‮e'), 'a?[2Jb?c?d?e')
  assert.equal(clean('two\nlines\tand a tab'), 'two\nlines\tand a tab')
  const out = formatMessage(row({ from_addr: 'x\u001b]0;pwned\u0007@a', body: 'hi\u001b[31m' }))
  assert.ok(!/[\u001b\u0007]/.test(out))
})

test('a message: heading, then its text indented; long text cut; a sent one from before kept no text', () => {
  assert.match(formatMessage(row({ body: 'one\ntwo' })), /me@a\.local → api@b\.local {2}\[sent\]\n {4}one\n {4}two$/)
  assert.match(formatMessage(row({ body: Array(45).fill('x').join('\n') })), /… \(5 more lines\)$/)
  assert.match(formatMessage(row({ body: '' })), /text not kept/)
})

test('following: what is there first, then each new message and each change once', async () => {
  const MAX = Number.MAX_SAFE_INTEGER
  /** @type {import('../../src/log.js').LogRow[]} */
  let rows = [row({ seq: 1, id: 'a', state: 'pending' })]
  const asked = []
  let t = 100
  const fetchLog = async (/** @type {string} */ query) => {
    asked.push(query)
    const p = new URLSearchParams(query)
    const after = Number(p.get('after') || 0), changed = p.has('changed') ? Number(p.get('changed')) : MAX
    return { now: t, messages: rows.filter(r => r.seq > after || r.updated_at >= changed) }
  }
  const out = /** @type {string[]} */ ([])
  const ac = new AbortController()
  const done = runLog(fetchLog, { follow: true, every: 5, print: s => out.push(s), signal: ac.signal, match: 'api' })
  await new Promise(r => setTimeout(r, 15))
  rows = [row({ seq: 1, id: 'a', state: 'forwarded', updated_at: 200 }), row({ seq: 2, id: 'b', role: 'inbox', from_addr: 'api@b.local', to_addr: 'me@a.local', body: 'back', state: 'pushed', updated_at: 200 })]
  t = 300
  await new Promise(r => setTimeout(r, 40))
  ac.abort()
  await done
  assert.equal(out.length, 3, out.join('\n---\n'))
  assert.match(out[0], /\[waiting to send\]/)
  assert.match(out[1], /↳ to api@b\.local: sent|api@b\.local → me@a\.local/)
  assert.ok(out.some(s => /↳ to api@b\.local: sent/.test(s)))
  assert.ok(out.some(s => /api@b\.local → me@a\.local {2}\[shown\]\n {4}back/.test(s)))
  assert.ok(asked.every(q => q.includes('with=api')))
})

test('--json lines escape what JSON leaves raw but a terminal would act on, and read back the same', () => {
  const v = { body: 'a\u009b2Jb\u202ec\u001bd' }
  const line = jsonLine(v)
  assert.ok(!/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/.test(line), line)
  assert.deepEqual(JSON.parse(line), v)
})
