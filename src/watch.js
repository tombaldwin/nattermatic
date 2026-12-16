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
import fs from 'node:fs'
import path from 'node:path'
import { readAsset } from './self.js'
import { stateText } from './log.js'
import { safeEq } from './crypto.js'
import { MAX_QUERY } from './logquery.js'
import { errMsg } from './config.js'

// the page's files: in the package under src/watch/, and embedded in the macOS app under the same names
const FILES = /** @type {const} */ ({
  '/': ['src/watch/index.html', 'text/html; charset=utf-8'],
  '/app.js': ['src/watch/app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['src/watch/app.css', 'text/css; charset=utf-8'],
  '/wordmark.svg': ['src/watch/wordmark.svg', 'image/svg+xml'],
  '/broken.svg': ['src/watch/broken.svg', 'image/svg+xml'],
  '/icon.png': ['src/watch/icon.png', 'image/png'],
})
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'cross-origin-resource-policy': 'same-origin',
}

/** How long who's online on the other machines is kept: asking reaches every one of them. */
export const PEERS_EVERY_MS = 60_000

/**
 * What the page shows besides messages: this machine, the others and their agents, what's waiting to
 * be delivered, and leases. Each part on its own, so one that fails leaves the others.
 * @param {{ req: (method: 'GET' | 'POST', p: string, obj?: object, query?: string) => Promise<any> }} local
 * @param {() => Promise<any>} [peers] who's online elsewhere (startWatch's asks at most once a minute)
 */
export async function watchState(local, peers = () => local.req('GET', '/local/peers')) {
  const [st, pe, le] = await Promise.allSettled([
    local.req('GET', '/local/status'),
    peers(),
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
    // those this machine keeps, then those its agents hold or wait for on other machines
    leases: [
      ...(l?.leases || []).map((/** @type {any} */ x) => ({ resource: x.resource, holder: x.holder, note: x.note, left_s: x.left_s })),
      ...(l?.held || []).filter((/** @type {any} */ x) => !String(x.resource).endsWith(`@${s?.host}`))
        .map((/** @type {any} */ x) => ({ resource: x.resource, holder: x.holder, note: null, left_s: null })),
    ],
    peers_at: p?.at ?? null,
    // (who's online on the other machines comes from peers: without it they'd all look offline)
    machines_ok: st.status === 'fulfilled' && pe.status === 'fulfilled', pending_ok: st.status === 'fulfilled', leases_ok: le.status === 'fulfilled',
    errors: [st, pe, le].filter(r => r.status === 'rejected').map(r => String(/** @type {any} */ (r).reason?.message ?? r)),
  }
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
  // who's online elsewhere, kept for a minute: asking reaches every machine, and the page asks every 10 s
  /** @type {{ at: number, p: Promise<any> } | null} */
  let peers = null
  const getPeers = () => {
    if (!peers || Date.now() - peers.at >= PEERS_EVERY_MS) {
      const t = Date.now()
      /** @type {{ at: number, p: Promise<any> }} */
      const mine = { at: t, p: local.req('GET', '/local/peers').then(v => ({ ...v, at: t })) }
      mine.p.catch(() => { if (peers === mine) peers = null })     // a failure isn't kept
      peers = mine
    }
    return peers.p
  }

  const server = http.createServer(async (req, res) => {
    /** @param {number} code @param {string | Buffer} body @param {Record<string, string>} [extra] */
    const send = (code, body, extra = {}) => { res.writeHead(code, { ...HEADERS, ...extra }); res.end(body) }
    try {
      const host = String(req.headers.host || '')
      // (on port 80 a browser leaves the port out)
      const names = at === 80 ? ['127.0.0.1', 'localhost', '127.0.0.1:80', 'localhost:80'] : [`127.0.0.1:${at}`, `localhost:${at}`]
      if (!names.includes(host)) return send(421, 'wrong host')
      const u = new URL(req.url || '/', `http://${host}`)
      const json = (/** @type {number} */ code, /** @type {unknown} */ v) => send(code, JSON.stringify(v), { 'content-type': 'application/json' })
      // the link's token, swapped once for the session key: after that the link opens nothing
      if (req.method === 'POST' && u.pathname === '/api/session') {
        const t = String(req.headers['x-natter-link'] || '')
        if (!token || !t || !safeEq(t, token)) return json(403, { error: 'This link has been used, or isn\'t this one\'s: run natter watch again for a new one.' })
        token = null
        key = crypto.randomBytes(24).toString('base64url')
        return json(200, { key })
      }
      if (req.method !== 'GET') return send(405, 'read only', { allow: 'GET' })
      // the page and its files hold nothing secret
      const file = files[/** @type {keyof typeof FILES} */ (u.pathname)]
      if (file) return send(200, file.body, { 'content-type': file.type })
      const auth = String(req.headers.authorization || '')
      if (!key || !auth.startsWith('Bearer ') || !safeEq(auth.slice(7), key)) return json(403, { error: 'Open the link natter watch printed (it works once).' })
      if (u.pathname === '/api/log') {
        const q = new URLSearchParams()
        for (const k of ['t', 'r', 'limit', 'before']) {
          const v = u.searchParams.get(k)
          if (v !== null && /^\d{1,16}$/.test(v)) q.set(k, v)
        }
        // the search (logquery.js): the node reads it, as it does natter log --with
        const w = u.searchParams.get('with')
        if (w) q.set('with', w.slice(0, MAX_QUERY))
        let r
        try { r = await local.req('GET', '/local/log', undefined, `?${q}`) } catch (e) {
          // a search the node can't read says why, as the page's answer, not as the node failing
          if (/** @type {any} */ (e)?.status === 400) return json(400, { error: errMsg(e), search: true })
          throw e
        }
        // each state in the words natter log uses
        return json(200, { ...r, messages: (r.messages || []).map((/** @type {any} */ m) => ({ ...m, state_text: stateText(m) })) })
      }
      if (u.pathname === '/api/activity') return json(200, await local.req('GET', '/local/activity', undefined, '?minutes=30'))
      if (u.pathname === '/api/state') return json(200, await watchState(local, getPeers))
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

/**
 * Some other person's processes on this machine (Linux: any owned by a login uid, 1000 and up, but
 * this one), who could read a command line, or null if there are none or it can't tell (macOS,
 * Windows; with /proc mounted hidepid they can't see ours, nor we theirs).
 * @param {string} [proc]
 */
export function otherUsers(proc = '/proc') {
  if (process.platform !== 'linux') return null
  const me = process.getuid?.()
  try {
    for (const d of fs.readdirSync(proc)) {
      if (!/^\d+$/.test(d)) continue
      let uid
      try { uid = fs.statSync(path.join(proc, d)).uid } catch { continue }
      if (uid >= 1000 && uid !== me && uid !== 65534) return uid
    }
  } catch {}
  return null
}

/**
 * Opens the link in the browser without putting it on a command line, where anyone on the machine
 * could read the token in `ps` and use it first. macOS: handed to osascript on stdin. Linux: xdg-open
 * takes it only as an argument, so only when no one else is logged in. Resolves to why it wasn't
 * opened, or '' if it was.
 * @param {string} url
 * @param {{ platform?: string, spawn?: typeof import('node:child_process').spawn, others?: () => number | null }} [o]
 */
export async function openLink(url, { platform = process.platform, spawn, others = otherUsers } = {}) {
  spawn ??= (await import('node:child_process')).spawn
  const run = (/** @type {string} */ cmd, /** @type {string[]} */ args, /** @type {string} */ input) => new Promise(resolve => {
    const c = /** @type {NonNullable<typeof spawn>} */ (spawn)(cmd, args, { stdio: [input ? 'pipe' : 'ignore', 'ignore', 'ignore'] })
    c.on('error', () => resolve(`couldn't run ${cmd}`))
    c.on('exit', code => resolve(code ? `${cmd} failed` : ''))
    if (input) { c.stdin?.on('error', () => {}); c.stdin?.end(input) }
  })
  if (platform === 'darwin') return run('osascript', ['-'], `open location ${JSON.stringify(url)}\n`)
  if (platform === 'linux') {
    const u = others()
    if (u !== null) return `someone else (uid ${u}) is using this machine, and could read the link from the command that opens it`
    return run('xdg-open', [url], '')
  }
  return 'no way to open a browser from here'
}
