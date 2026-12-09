// `natter watch`: a page in the browser showing what this machine's agents say to each other, live.
//
// A browser can't talk to the node itself: /local/* needs this machine's key, proved on the TLS
// connection (node.js, tls.js). So this is a small process of its own, holding a Local client like any
// other command, that serves the page and passes on the few reads it needs. It changes nothing.
//
// Who may read it: it listens on 127.0.0.1 only, on a port of its own. The link it prints carries a
// token in its fragment (never sent to a server). The page swaps it, once, for a session key, which it
// keeps in sessionStorage (this origin's, port included) and sends in a header with each read. Not a
// cookie: cookies aren't kept apart by port, so any other server on 127.0.0.1 would be sent one. After
// the swap the link opens nothing, wherever it was copied. Every request must also name this listener
// in its Host header (against DNS rebinding), and another site's page can't send the header without a
// preflight this server refuses. The page and its script hold nothing secret. The page shows text from
// other machines' agents only as text (textContent, never HTML), under a CSP that runs no script but
// its own.
import http from 'node:http'
import crypto from 'node:crypto'
import { readAsset } from './self.js'
import { stateText } from './log.js'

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
    machines_ok: st.status === 'fulfilled', pending_ok: st.status === 'fulfilled', leases_ok: le.status === 'fulfilled',
    errors: [st, pe, le].filter(r => r.status === 'rejected').map(r => String(/** @type {any} */ (r).reason?.message ?? r)),
  }
}

/** @param {string} a @param {string} b */
function same(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/**
 * Starts the page's server. Resolves once it listens, with the link to open (its fragment carrying the token).
 * @param {{ req: (method: 'GET' | 'POST', p: string, obj?: object, query?: string) => Promise<any> }} local
 * @param {{ port?: number }} [o]
 */
export function startWatch(local, { port = 0 } = {}) {
  /** the link's token until the page swaps it, then null; and the session key it got for it */
  let token = /** @type {string | null} */ (crypto.randomBytes(24).toString('base64url'))
  let key = /** @type {string | null} */ (null)
  const files = Object.fromEntries(Object.entries(FILES).map(([p, [f, type]]) => [p, { body: readAsset(f), type }]))
  /** @type {number} */
  let at = 0

  const server = http.createServer(async (req, res) => {
    /** @param {number} code @param {string | Buffer} body @param {Record<string, string>} [extra] */
    const send = (code, body, extra = {}) => { res.writeHead(code, { ...HEADERS, ...extra }); res.end(body) }
    try {
      const host = String(req.headers.host || '')
      if (host !== `127.0.0.1:${at}` && host !== `localhost:${at}`) return send(421, 'wrong host')
      const u = new URL(req.url || '/', `http://${host}`)
      const json = (/** @type {number} */ code, /** @type {unknown} */ v) => send(code, JSON.stringify(v), { 'content-type': 'application/json' })
      // the link's token, swapped once for the session key: after that the link opens nothing
      if (req.method === 'POST' && u.pathname === '/api/session') {
        const t = String(req.headers['x-natter-link'] || '')
        if (!token || !t || !same(t, token)) return json(403, { error: 'This link has been used, or isn\'t this one\'s: run natter watch again for a new one.' })
        token = null
        key = crypto.randomBytes(24).toString('base64url')
        return json(200, { key })
      }
      if (req.method !== 'GET') return send(405, 'read only', { allow: 'GET' })
      // the page and its files hold nothing secret
      const file = files[/** @type {keyof typeof FILES} */ (u.pathname)]
      if (file) return send(200, file.body, { 'content-type': file.type })
      const auth = String(req.headers.authorization || '')
      if (!key || !auth.startsWith('Bearer ') || !same(auth.slice(7), key)) return json(403, { error: 'Open the link natter watch printed (it works once).' })
      if (u.pathname === '/api/log') {
        const q = new URLSearchParams()
        for (const k of ['after', 'changed', 'limit']) {
          const v = u.searchParams.get(k)
          if (v !== null && /^\d{1,16}$/.test(v)) q.set(k, v)
        }
        const r = await local.req('GET', '/local/log', undefined, `?${q}`)
        // each state in the words natter log uses
        return json(200, { ...r, messages: (r.messages || []).map((/** @type {any} */ m) => ({ ...m, state_text: stateText(m) })) })
      }
      if (u.pathname === '/api/state') return json(200, await watchState(local))
      return send(404, 'not found')
    } catch (e) {
      send(502, JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), { 'content-type': 'application/json' })
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      at = /** @type {import('node:net').AddressInfo} */ (server.address()).port
      resolve({ url: `http://127.0.0.1:${at}/#t=${token}`, port: at, close: () => new Promise(r => server.close(() => r(undefined))) })
    })
  })
}
