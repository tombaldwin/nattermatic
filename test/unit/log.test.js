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

test('following: what is there first, then each new message in full and each change once, page by page', async () => {
  /** @type {import('../../src/log.js').LogRow[]} */
  let rows = [row({ seq: 1, id: 'a', state: 'pending', updated_at: 50 })]
  const asked = /** @type {string[]} */ ([])
  let t = 100
  const fetchLog = async (/** @type {string} */ query) => {
    asked.push(query)
    const p = new URLSearchParams(query), limit = Number(p.get('limit'))
    if (!p.has('t')) return { next: { t, r: 0 }, messages: rows.slice(-limit) }
    const since = rows.filter(r => r.updated_at > Number(p.get('t')) || (r.updated_at === Number(p.get('t')) && r.seq > Number(p.get('r'))))
      .sort((x, y) => x.updated_at - y.updated_at || x.seq - y.seq).slice(0, limit)
    const last = since[since.length - 1]
    return { next: since.length === limit ? { t: last.updated_at, r: last.seq } : { t, r: 0 }, messages: since }
  }
  const out = /** @type {string[]} */ ([])
  const ac = new AbortController()
  const done = runLog(fetchLog, { follow: true, every: 5, print: s => out.push(s), signal: ac.signal, match: 'api' })
  await new Promise(r => setTimeout(r, 15))
  // a's sending fails once, then it's sent; b arrives; and 1,200 messages change in one go
  rows = [row({ seq: 1, id: 'a', state: 'pending', last_error: 'no answer yet', updated_at: 200 }), row({ seq: 2, id: 'b', role: 'inbox', from_addr: 'api@b.local', to_addr: 'me@a.local', body: 'back', state: 'pushed', updated_at: 200 })]
  t = 300
  await new Promise(r => setTimeout(r, 30))
  rows = [row({ seq: 1, id: 'a', state: 'forwarded', updated_at: 400 }), rows[1], ...Array.from({ length: 1200 }, (_, i) => row({ seq: 10 + i, id: `x${i}`, body: `x${i}`, updated_at: 500 }))]
  t = 600
  await new Promise(r => setTimeout(r, 40))
  ac.abort()
  await done
  assert.match(out[0], /\[waiting to send\]/)
  assert.ok(out.some(s => /↳ to api@b\.local: waiting to send \(no answer yet\)/.test(s)), 'a new reason to wait is a change too')
  assert.ok(out.some(s => /↳ to api@b\.local: sent/.test(s)))
  assert.ok(out.some(s => /api@b\.local → me@a\.local {2}\[shown\]\n {4}back/.test(s)))
  assert.equal(out.filter(s => /\n {4}x\d+$/.test(s)).length, 1200, 'none of a big batch skipped')
  assert.equal(out.filter(s => /\n {4}back$/.test(s)).length, 1, 'each shown once')
  assert.ok(asked.every(q => q.includes('with=api')))
})

test('following: a node that stops answering is said once, and it carries on from the same point when it\'s back', async () => {
  let down = false, n = 0
  const asked = /** @type {string[]} */ ([])
  const fetchLog = async (/** @type {string} */ query) => {
    asked.push(query)
    if (down) throw new Error('connect ECONNREFUSED')
    return { next: { t: 100, r: 0 }, messages: query.startsWith('?t=') && ++n === 3 ? [row({ seq: 2, id: 'z', body: 'later', updated_at: 150 })] : [] }
  }
  const out = /** @type {string[]} */ ([])
  const ac = new AbortController()
  const done = runLog(fetchLog, { follow: true, every: 2, print: s => out.push(s), signal: ac.signal })
  const until = async (/** @type {() => boolean} */ f) => { while (!f()) await new Promise(r => setTimeout(r, 2)) }
  await until(() => asked.length >= 2)
  down = true
  let at = asked.length
  await until(() => asked.length >= at + 3)
  down = false
  at = asked.length
  await until(() => asked.length >= at + 3)
  ac.abort()
  await done
  assert.equal(out.filter(s => /isn't answering/.test(s)).length, 1)
  assert.equal(out.filter(s => /answering again/.test(s)).length, 1)
  assert.ok(asked.filter(q => q.startsWith('?t=')).every(q => q.startsWith('?t=100&r=0')))
})

test('--json lines escape what JSON leaves raw but a terminal would act on, and read back the same', () => {
  const v = { body: 'a\u009b2Jb\u202ec\u001bd' }
  const line = jsonLine(v)
  assert.ok(!/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/.test(line), line)
  assert.deepEqual(JSON.parse(line), v)
})
