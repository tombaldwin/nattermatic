// natter watch's server: the printed link's token is swapped once for a session key, sent in a header
// (never a cookie, which other servers on 127.0.0.1 would be sent too); requests must name this
// listener (no DNS rebinding); it reads only, and passes on only the reads the page needs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { startWatch, watchState } from '../../src/watch.js'

/** @param {number} port @param {string} p @param {Record<string, string>} [headers] @param {string} [method] @returns {Promise<any>} */
function get(port, p, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
      let body = ''
      res.on('data', d => { body += d })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    })
    r.on('error', reject)
    r.end()
  })
}

const fake = () => {
  /** @type {string[]} */
  const asked = []
  return {
    asked,
    /** @param {'GET' | 'POST'} method @param {string} p @param {any} [obj] @param {string} [query] */
    req: async (method, p, obj, query = '') => {
      asked.push(`${method} ${p}${query}${obj ? ` ${JSON.stringify(obj)}` : ''}`)
      if (p === '/local/log') return { now: 5, messages: [{ seq: 1, id: 'm', role: 'inbox', state: 'pushed', body: '<img src=x onerror=alert(1)>' }] }
      if (p === '/local/status') return { host: 'a.local', version: '9', members: [{ host: 'a.local', self: true, version: '9' }, { host: 'b.local', version: '8' }], sessions: ['api'], pending: [{ to_addr: 'x@b.local', last_error: 'down' }] }
      if (p === '/local/peers') return { local: ['api'], remote: [{ host: 'b.local', online: true, sessions: ['rev'] }] }
      if (p === '/local/lease') throw new Error('no leases today')
      throw new Error(`unexpected ${p}`)
    },
  }
}

test('the link works once: its token buys one session key; reads need the key; nothing under another host name', async () => {
  const local = fake()
  const w = await startWatch(local)
  try {
    const url = new URL(w.url)
    assert.equal(url.search, '', 'the token is in the fragment, which no server is sent')
    const token = /^#t=(.+)$/.exec(url.hash)?.[1] || ''
    assert.ok(token)
    // the page and its script hold nothing secret
    const page = await get(w.port, '/')
    assert.equal(page.status, 200)
    assert.match(page.headers['content-security-policy'], /script-src 'self'/)
    assert.equal((await get(w.port, '/app.js')).status, 200)
    assert.equal((await get(w.port, '/api/log')).status, 403, 'no key')
    assert.equal((await get(w.port, '/api/session', { 'x-natter-link': 'wrong' }, 'POST')).status, 403)
    assert.equal((await get(w.port, '/api/session', { 'x-natter-link': token, host: `evil.example:${w.port}` }, 'POST')).status, 421, 'a rebound name is refused')
    const s = await get(w.port, '/api/session', { 'x-natter-link': token }, 'POST')
    assert.equal(s.status, 200)
    assert.ok(!s.headers['set-cookie'], 'no cookie')
    const { key } = JSON.parse(s.body)
    assert.equal((await get(w.port, '/api/session', { 'x-natter-link': token }, 'POST')).status, 403, 'the link opens nothing a second time')
    const auth = { authorization: `Bearer ${key}` }
    assert.equal((await get(w.port, '/api/log', { authorization: `Bearer ${token}` })).status, 403, 'the token is not the key')
    assert.equal((await get(w.port, '/', auth, 'PUT')).status, 405, 'read only')
    assert.equal((await get(w.port, '/../src/watch.js', auth)).status, 404)
    // only the numbers the page sends are passed on; states in natter log's words
    const log = await get(w.port, '/api/log?t=3&r=4&limit=10&with=x&after=1&limit=abc', auth)
    assert.equal(log.status, 200)
    const m = JSON.parse(log.body).messages[0]
    assert.equal(m.body, '<img src=x onerror=alert(1)>', 'text passed on as it is: the page shows it as text')
    assert.equal(m.state_text, 'shown')
    assert.ok(local.asked.includes('GET /local/log?t=3&r=4&limit=10'), local.asked.join('\n'))
  } finally { await w.close() }
})

test('the state: machines with their agents, what is waiting, and a part that fails says so', async () => {
  const s = await watchState(fake())
  assert.equal(s.host, 'a.local')
  assert.deepEqual(s.machines.map(m => [m.host, m.online, m.agents]), [['a.local', true, ['api']], ['b.local', true, ['rev']]])
  assert.deepEqual(s.pending, [{ to: 'x@b.local', error: 'down' }])
  assert.equal(s.leases_ok, false)
  assert.equal(s.machines_ok, true)
  const noPeers = await watchState({ req: async (/** @type {any} */ m, /** @type {string} */ p) => { if (p === '/local/peers') throw new Error('x'); return fake().req(m, p) } })
  assert.equal(noPeers.machines_ok, false, 'without peers, the others would all look offline')
  assert.deepEqual(s.errors, ['no leases today'])
})
