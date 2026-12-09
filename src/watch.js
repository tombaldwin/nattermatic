// `natter watch`: a page in the browser showing what this machine's agents say to each other, live.
//
// A browser can't talk to the node itself: /local/* needs this machine's key, proved on the TLS
// connection (node.js, tls.js). So this is a small process of its own, holding a Local client like any
// other command, that serves the page and passes on the few reads it needs. It changes nothing.
//
// Who may read it: it listens on 127.0.0.1 only, on a port of its own; the link it prints carries a
// token, swapped on first use for a cookie (HttpOnly, SameSite=Strict) and taken out of the address
// bar. Every other request needs that cookie and a Host header naming this listener, so another site
// open in the browser can neither read it nor reach it through DNS rebinding. The page shows text from
// other machines' agents only as text (textContent, never HTML), under a CSP that runs no script but
// its own.
import http from 'node:http'
import crypto from 'node:crypto'
import { readAsset } from './self.js'

// the page's files: in the package under src/watch/, and embedded in the macOS app under the same names
const FILES = /** @type {const} */ ({
  '/': ['src/watch/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['src/watch/app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['src/watch/app.css', 'text/css; charset=utf-8'],
})
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'cross-origin-resource-policy': 'same-origin',
}

/**
 * What the page shows besides messages: this machine, the others and their agents, what's waiting to
 * be delivered, and leases. Each part on its own, so one that fails leaves the others.
 * @param {{ req: (method: 'GET' | 'POST', p: string, obj?: object, query?: string) => Promise<any> }} local
 */
export async function watchState(local) {
  const [st, pe, le] = await Promise.allSettled([
    local.req('GET', '/local/status'),
    local.req('GET', '/local/peers'),
    local.req('POST', '/local/lease', { op: 'list' }),
  ])
  const s = st.status === 'fulfilled' ? st.value : null
  const p = pe.status === 'fulfilled' ? pe.value : null
  const l = le.status === 'fulfilled' ? le.value : null
  const remote = new Map((p?.remote || []).map((/** @type {any} */ r) => [r.host, r]))
  return {
    host: s?.host ?? null,
    version: s?.version ?? null,
    machines: (s?.members || []).map((/** @type {any} */ m) => {
      const r = remote.get(m.host)
      return {
        host: m.host, version: m.version ?? null, self: !!m.self,
        online: m.self ? true : !!r?.online,
        agents: m.self ? (p?.local ?? s?.sessions ?? []) : (r?.online ? r.sessions : []),
      }
    }),
    pending: (s?.pending || []).map((/** @type {any} */ x) => ({ to: x.to_addr, error: x.last_error ?? null })),
    leases: (l?.leases || []).map((/** @type {any} */ x) => ({ resource: x.resource, holder: x.holder, note: x.note, left_s: x.left_s })),
    errors: [st, pe, le].filter(r => r.status === 'rejected').map(r => String(/** @type {any} */ (r).reason?.message ?? r)),
  }
}

/** @param {string} a @param {string} b */
function same(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/**
 * Starts the page's server. Resolves once it listens, with the link to open (carrying the token).
 * @param {{ req: (method: 'GET' | 'POST', p: string, obj?: object, query?: string) => Promise<any> }} local
 * @param {{ port?: number }} [o]
 */
export function startWatch(local, { port = 0 } = {}) {
  const token = crypto.randomBytes(24).toString('base64url')
  const files = Object.fromEntries(Object.entries(FILES).map(([p, [f, type]]) => [p, { body: readAsset(f), type }]))
  /** @type {number} */
  let at = 0
  const cookie = () => `natter_watch_${at}`

  const server = http.createServer(async (req, res) => {
    /** @param {number} code @param {string | Buffer} body @param {Record<string, string>} [extra] */
    const send = (code, body, extra = {}) => { res.writeHead(code, { ...HEADERS, ...extra }); res.end(body) }
    try {
      const host = String(req.headers.host || '')
      if (host !== `127.0.0.1:${at}` && host !== `localhost:${at}`) return send(421, 'wrong host')
      if (req.method !== 'GET') return send(405, 'read only', { allow: 'GET' })
      const u = new URL(req.url || '/', `http://${host}`)
      // the link's token, once: swapped for a cookie, and out of the address bar and history
      const t = u.searchParams.get('t')
      if (u.pathname === '/' && t !== null) {
        if (!same(t, token)) return send(403, 'This link is not valid: run natter watch again for a new one.', { 'content-type': 'text/plain; charset=utf-8' })
        return send(303, '', { location: '/', 'set-cookie': `${cookie()}=${token}; HttpOnly; SameSite=Strict; Path=/` })
      }
      const got = (String(req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(`${cookie()}=`)) || '').slice(cookie().length + 1)
      if (!got || !same(got, token)) return send(403, 'Open the link natter watch printed.', { 'content-type': 'text/plain; charset=utf-8' })

      const file = files[/** @type {keyof typeof FILES} */ (u.pathname)]
      if (file) return send(200, file.body, { 'content-type': file.type })
      if (u.pathname === '/api/log') {
        const q = new URLSearchParams()
        for (const k of ['after', 'changed', 'limit']) {
          const v = u.searchParams.get(k)
          if (v !== null && /^\d{1,16}$/.test(v)) q.set(k, v)
        }
        const r = await local.req('GET', '/local/log', undefined, `?${q}`)
        return send(200, JSON.stringify(r), { 'content-type': 'application/json' })
      }
      if (u.pathname === '/api/state') return send(200, JSON.stringify(await watchState(local)), { 'content-type': 'application/json' })
      return send(404, 'not found')
    } catch (e) {
      send(502, JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), { 'content-type': 'application/json' })
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      at = /** @type {import('node:net').AddressInfo} */ (server.address()).port
      resolve({ url: `http://127.0.0.1:${at}/?t=${token}`, port: at, close: () => new Promise(r => server.close(() => r(undefined))) })
    })
  })
}
