// natter watch's server: only the browser that opened the printed link can read it, through this
// listener's own name (no DNS rebinding), reading only; it passes on only the reads the page needs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { startWatch, watchState } from '../../src/watch.js'

/** @param {number} port @param {string} p @param {Record<string, string>} [headers] @param {string} [method] */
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
      if (p === '/local/log') return { now: 5, messages: [{ seq: 1, id: 'm', body: '<img src=x onerror=alert(1)>' }] }
      if (p === '/local/status') return { host: 'a.local', version: '9', members: [{ host: 'a.local', self: true, version: '9' }, { host: 'b.local', version: '8' }], sessions: ['api'], pending: [{ to_addr: 'x@b.local', last_error: 'down' }] }
      if (p === '/local/peers') return { local: ['api'], remote: [{ host: 'b.local', online: true, sessions: ['rev'] }] }
      if (p === '/local/lease') throw new Error('no leases today')
      throw new Error(`unexpected ${p}`)
    },
  }
}

test('the link\'s token becomes a cookie once; nothing is served without it, or under another host name', async () => {
  const local = fake()
  const w = await startWatch(local)
  try {
    const token = new URL(w.url).searchParams.get('t')
    assert.equal((await get(w.port, '/')).status, 403, 'no cookie')
    assert.equal((await get(w.port, '/?t=wrong')).status, 403, 'wrong token')
    assert.equal((await get(w.port, `/?t=${token}`, { host: `evil.example:${w.port}` })).status, 421, 'a rebound name is refused')
    const r = /** @type {any} */ (await get(w.port, `/?t=${token}`))
    assert.equal(r.status, 303)
    assert.equal(r.headers.location, '/', 'the token leaves the address bar')
    const c = String(r.headers['set-cookie']).split(';')[0]
    assert.match(String(r.headers['set-cookie']), /HttpOnly; SameSite=Strict/)
    const page = /** @type {any} */ (await get(w.port, '/', { cookie: c }))
    assert.equal(page.status, 200)
    assert.match(page.headers['content-security-policy'], /script-src 'self'/)
    assert.match(page.body, /<script src="\/app\.js"/)
    assert.equal((/** @type {any} */ (await get(w.port, '/app.js', { cookie: c }))).status, 200)
    assert.equal((/** @type {any} */ (await get(w.port, '/api/log', { cookie: 'natter_watch_1=nope' }))).status, 403)
    assert.equal((/** @type {any} */ (await get(w.port, '/', { cookie: c }, 'POST'))).status, 405, 'read only')
    assert.equal((/** @type {any} */ (await get(w.port, '/../src/watch.js', { cookie: c }))).status, 404)
    // only the numbers the page sends are passed on
    const log = /** @type {any} */ (await get(w.port, '/api/log?after=3&changed=4&limit=10&with=x&after2=1&limit=abc', { cookie: c }))
    assert.equal(log.status, 200)
    assert.equal(JSON.parse(log.body).messages[0].body, '<img src=x onerror=alert(1)>', 'text passed on as it is: the page shows it as text')
    assert.ok(local.asked.includes('GET /local/log?after=3&changed=4&limit=10'), local.asked.join('\n'))
  } finally { await w.close() }
})

test('the state: machines with their agents, what is waiting, and a part that fails leaves the rest', async () => {
  const s = await watchState(fake())
  assert.equal(s.host, 'a.local')
  assert.deepEqual(s.machines.map(m => [m.host, m.online, m.agents]), [['a.local', true, ['api']], ['b.local', true, ['rev']]])
  assert.deepEqual(s.pending, [{ to: 'x@b.local', error: 'down' }])
  assert.deepEqual(s.leases, [])
  assert.deepEqual(s.errors, ['no leases today'])
})
