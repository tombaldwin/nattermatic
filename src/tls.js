// Connections between nattermatic machines.
//
// Nodes present a throwaway TLS certificate (a fresh key per connection), so someone who connects
// to a node's port learns nothing they could recognise the machine by later, on another network.
// Who is who is settled inside the encrypted connection instead (authedRaw): the client proves it
// belongs to the network, the server proves it is the machine expected, and only then does the
// client reveal itself and send its request. Each proof signs the connection's TLS exporter, so it
// is worthless on any other connection, and a relay in the middle (two TLS sessions) can't pass it on.
//
// Pinned TLS (pinnedRaw) is kept for joining: an invite names the key the inviting node presents
// while invites are open, and the joining machine (and curl) accept only that key.
import https from 'node:https'
import tls from 'node:tls'
import net from 'node:net'
import crypto from 'node:crypto'
import { fingerprint } from './cert.js'
import { gateTags, proveAuth, checkAuth } from './crypto.js'
import { TimeoutError } from './errors.js'

/** Split "host:port" / "[v6]:port". @param {string} addr */
function splitAddr(addr) {
  const m = addr.match(/^\[([0-9a-f:.]+)\]:(\d+)$/i) || addr.match(/^([^:]+):(\d+)$/)
  if (!m) throw new Error(`invalid address ${addr}`)
  return { host: m[1], port: Number(m[2]) }
}

export class PinError extends Error {}
/**
 * The gate stayed shut: a 404 to the first step, which is what a node answers anyone who doesn't
 * show a discovery key it holds, and what anything that isn't a node answers.
 */
export class GateError extends PinError {
  constructor() { super('the gate did not open: not a nattermatic node, or this machine or that one has missed removals (one away more than 14 days needs a new invite)') }
}
/**
 * The node at the address says it's still starting (it answers every request that way until it's
 * ready). Unproved, like anything before the identity check: believing it only means waiting a little.
 */
export class StartingError extends Error {}
/** The other machine speaks a different version of the protocol. */
export class ProtoError extends Error {
  /** @param {number} theirs */
  constructor(theirs) {
    super(`it runs ${theirs > PROTO ? 'a newer' : 'an older'} version of nattermatic (protocol ${theirs}; this machine: ${PROTO}). Upgrade the older machine: re-run the installer, or \`npm install -g nattermatic\` and \`natter setup\``)
    this.theirs = theirs
  }
}

/**
 * The version of the protocol: between machines (the identity exchange, roster and message formats)
 * and between a node and the programs on its own machine (the /local/* routes, their events and
 * the ack/told/nack/wake rules). Machines exchange it first, so a mismatch is reported as such
 * instead of looking like a stranger. Bump it on any incompatible change to either: a session's
 * adapter started before an upgrade keeps using the new node while the protocol is the same (see
 * nodeAction in local.js).
 */
export const PROTO = 1
/** The largest request or response between machines. A roster always fits (see roster.js). */
export const MAX_BODY = 8 << 20
/** The slowest link we wait for, in bytes per ms (about 200 kbit/s). */
export const MIN_RATE = 25
const notExpected = () => new PinError('not the expected machine (key mismatch)')
/**
 * A failure before a byte of the request was written (while the server proved itself), marked so
 * the caller knows it can safely send the request again: nothing of it reached anyone.
 * @template T @param {Promise<T>} p @returns {Promise<T>}
 */
const unsent = p => p.catch(e => { throw e && typeof e === 'object' ? Object.assign(e, { unsent: true }) : e })

/** A connection's TLS exporter: the value both identity proofs sign. @param {tls.TLSSocket} sock */
export const exporterOf = sock => sock.exportKeyingMaterial(32, 'EXPORTER-agentlink-auth', Buffer.alloc(0))

/** @param {unknown} e */
function mapErr(e) {
  const code = /** @type {any} */ (e)?.code
  // the far end doesn't speak TLS (a plain HTTP server answers our handshake with garbage)
  if (code === 'EPROTO' || /^ERR_SSL_/.test(code || '')) return Object.assign(new Error('not a nattermatic node (no TLS)'), { code: 'EPROTO' })
  return e
}

/** @param {import('node:http').IncomingMessage} res @param {number} max */
async function readAll(res, max) {
  if (Number(res.headers['content-length']) > max) { res.destroy(); throw new Error('response too large') }
  /** @type {Buffer[]} */
  const chunks = []
  let n = 0
  for await (const c of res) {
    n += c.length
    if (n > max) { res.destroy(); throw new Error('response too large') }
    chunks.push(c)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * @typedef {{
 *   addr: string, method?: 'GET' | 'POST', path: string, body?: string, headers?: Record<string, string>,
 *   identity: import('./types.js').Identity,
 *   accept: Map<string, crypto.KeyObject>, dks: string[], timeout?: number, signal?: AbortSignal,
 *   anyProto?: boolean, deadline?: number,
 *   connect?: () => Promise<import('node:stream').Duplex>, reuse?: string, connectTimeout?: number, once?: boolean,
 * }} AuthOpts
 * accept: the machines we are willing to be talking to (fingerprint -> public key)
 * dks: the network's discovery keys (oldest first), which open the gate
 * anyProto: talk to a node with a different protocol version (the local node after an upgrade, to
 *   stop it); otherwise that fails with ProtoError
 * deadline: ms the whole exchange may take (authedRequest), when the caller can't wait for the usual limit
 * connect: run the connection over this stream (a HyperDHT connection, see dht.js) instead of TCP to
 *   `addr`, which then only names it in messages. The TLS and both identity proofs inside are the same
 * connectTimeout: with `connect`, how long making the stream may take (a DHT dial: dht.js
 *   DHT_CONNECT_MS); the exchange's own limits start after it, within `deadline`
 * once: the request mustn't be sent twice (a lease request): on a kept connection that goes quiet
 *   once it's written, it fails rather than being sent again on a new one
 * reuse: keep the connection afterwards, under this name, and send the next request with the same name
 *   on it if it's still open (see `idle`)
 */

// ---- connections kept for reuse ----
// A connection through the DHT costs a lookup and a hole punch (or a relay session) before TLS even
// starts, so with `reuse` the connection is kept once its response is read, and the next request under
// the same name goes on it: the server has already proved itself on it, and our proof is bound to it.
// The server keeps it at its end as long as it keeps any connection (node.js), and checks on every
// request that we're still a member; we check, before reusing it, that we still accept the machine
// that proved itself on it. One idle connection per name: a request while it's in use makes another.
const IDLE_MS = 45_000                 // less than the server keeps an idle DHT connection (node.js: 60 s)
const REUSED_WAIT = 1_500              // silence waited out on a kept connection before trying a new one
/** @typedef {{ agent: https.Agent, sock: tls.TLSSocket, peerFp: string, base: { host: string, port: number, agent: https.Agent, servername: string }, parkedAs?: string }} Conn parkedAs: the name it was last kept under (its close is watched once, whatever it's kept under) */
/** @type {Map<string, { conn: Conn, timer: ReturnType<typeof setTimeout> }>} */
const idle = new Map()
/** An idle connection under `name` to a machine we still accept, or null. @param {string} name @param {Map<string, crypto.KeyObject>} accept */
function takeIdle(name, accept) {
  const e = idle.get(name)
  if (!e) return null
  idle.delete(name)
  clearTimeout(e.timer)
  if (e.conn.sock.destroyed || !e.conn.sock.writable || !accept.has(e.conn.peerFp)) { e.conn.agent.destroy(); return null }
  return e.conn
}
/** @param {string} name @param {Conn} conn */
function park(name, conn) {
  if (idle.has(name) || conn.sock.destroyed) return conn.agent.destroy()
  const timer = setTimeout(() => { if (idle.get(name)?.conn === conn) idle.delete(name); conn.agent.destroy() }, IDLE_MS)
  timer.unref?.()
  idle.set(name, { conn, timer })
  if (conn.parkedAs === undefined) {
    conn.sock.once('close', () => {
      const n = /** @type {string} */ (conn.parkedAs), e = idle.get(n)
      if (e?.conn === conn) { clearTimeout(e.timer); idle.delete(n) }
    })
  }
  conn.parkedAs = name
}
/** Close every idle connection (a node stopping, a test ending). */
export function closeIdle() { for (const [name, e] of idle) { clearTimeout(e.timer); idle.delete(name); e.conn.agent.destroy() } }
/** A reused connection broke before any answer: the request is sent again on a new one. */
class Stale extends Error {}

/** An agent whose one connection is TLS over a stream it's given, not a TCP connection it makes. */
export class StreamAgent extends https.Agent {
  /** @param {import('node:https').AgentOptions} opts @param {import('node:stream').Duplex} stream */
  constructor(opts, stream) { super(opts); this.stream = stream }
  /** @param {any} options */
  createConnection(options) { return tls.connect({ ...options, socket: this.stream }) }
}

/**
 * A request to the machine at `addr`, which must prove it holds one of `accept`'s keys before we
 * reveal who we are or send a byte of the request. Resolves once the response headers arrive.
 * @param {AuthOpts} o
 * @returns {Promise<{ res: import('node:http').IncomingMessage, peerFp: string, reused: boolean }>}
 */
export async function authedRaw(o) {
  if (o.reuse) {
    const conn = takeIdle(o.reuse, o.accept)
    if (conn) {
      try { return { res: await secondStep(o, conn, true), peerFp: conn.peerFp, reused: true } } catch (e) {
        conn.agent.destroy()
        if (!(e instanceof Stale)) throw e
      }
    }
  }
  // The first step answers to anyone at the address, who has proved nothing yet. The timeout below only
  // notices silence, so someone sending a byte now and then would otherwise hold this open for good.
  const first = new AbortController()
  // (connecting through the DHT has a budget of its own, a hole punch then a relay: see connectTimeout)
  let limit = setTimeout(() => first.abort(), o.connect && o.connectTimeout ? o.connectTimeout : 2 * (o.timeout || 4000))
  /** @type {https.Agent | null} */
  let agent = null
  try {
    // one connection for both steps; no SNI: it would show the machine's name to anyone watching
    const agentOpts = { keepAlive: true, maxSockets: 1, rejectUnauthorized: false, minVersion: /** @type {const} */ ('TLSv1.3') }
    /** @type {{ host: string, port: number, agent: https.Agent, servername: string }} */
    let base
    if (o.connect) {
      const connect = o.connect
      const stop = o.signal ? AbortSignal.any([o.signal, first.signal]) : first.signal
      const stream = await unsent(new Promise((resolve, reject) => {
        stop.addEventListener('abort', () => reject(new TimeoutError()), { once: true })
        connect().then(s => { if (stop.aborted) s.destroy(); else resolve(s) }, reject)
      }))
      if (o.connectTimeout) { clearTimeout(limit); limit = setTimeout(() => first.abort(), 2 * (o.timeout || 4000)) }
      agent = new StreamAgent(agentOpts, /** @type {import('node:stream').Duplex} */ (stream))
      base = { host: 'localhost', port: 1, agent, servername: '' }
    } else {
      const { host, port } = splitAddr(o.addr)
      agent = new https.Agent(agentOpts)
      base = { host, port, agent, servername: '' }
    }
    // 1. the gate: show we belong to the network; the server answers with its signed identity
    /** @type {tls.TLSSocket | null} */
    let sock = null
    const r1 = await unsent(new Promise((resolve, reject) => {
      // the timeout option, not req.setTimeout: that one only starts once the connection is up, so a
      // silently dropped connect would wait out the OS's limit (over a minute)
      const signal = o.signal ? AbortSignal.any([o.signal, first.signal]) : first.signal
      const req = https.request({ ...base, signal, method: 'GET', path: '/v1/auth', headers: { 'x-agentlink-proto': String(PROTO) }, timeout: o.timeout || 4000 }, resolve)
      req.on('timeout', () => req.destroy(new TimeoutError()))
      req.on('error', e => reject(mapErr(e)))
      req.on('socket', s => {
        const t = /** @type {tls.TLSSocket} */ (s)
        t.once('secureConnect', () => {
          sock = t
          try { req.setHeader('x-agentlink-gate', gateTags(o.dks, exporterOf(t))); req.end() } catch (e) { req.destroy(/** @type {Error} */ (e)) }
        })
      })
    }))
    const text = await unsent(readAll(r1, 4096))
    if (!sock) throw notExpected()
    const ekm = exporterOf(sock)
    /** @type {any} */
    let who = null
    try { who = JSON.parse(text) } catch {}
    if (r1.statusCode === 503 && who?.error === 'starting') throw new StartingError('its node is starting')
    // a member of our network running another version (the claim is only used for the message)
    if (r1.statusCode === 200 && Number.isSafeInteger(who?.proto) && who.proto !== PROTO && !o.anyProto) throw new ProtoError(who.proto)
    if (r1.statusCode === 404) throw new GateError()
    const key = r1.statusCode === 200 && typeof who?.fp === 'string' ? o.accept.get(who.fp) : undefined
    if (!key || !checkAuth(key, 'server', ekm, who.sig)) throw notExpected()
    const peerFp = String(who.fp)
    clearTimeout(limit)
    return { res: await secondStep(o, { agent, sock, peerFp, base }, false), peerFp, reused: false }
  } catch (e) {
    clearTimeout(limit)
    agent?.destroy()
    throw first.signal.aborted ? new TimeoutError() : e
  }
}

/**
 * 2. the request, carrying our own signed identity, on the connection the server proved itself on only.
 * The connection is closed once the response is read, or kept under `o.reuse`.
 * @param {AuthOpts} o @param {Conn} conn @param {boolean} reused (a failure before any answer is then Stale)
 * @returns {Promise<import('node:http').IncomingMessage>}
 */
async function secondStep(o, conn, reused) {
  const { sock, base } = conn
  const body = o.body ?? ''
  const proof = `${o.identity.fp}.${proveAuth(o.identity.key, 'client', exporterOf(sock))}`
  /** @type {import('node:http').IncomingMessage} */
  const res = await new Promise((resolve, reject) => {
    const req = https.request({
      ...base, signal: o.signal, method: o.method || 'GET', path: o.path,
      headers: { ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}), ...o.headers, 'x-agentlink-auth': proof },
    }, resolve)
    let written = false
    // on a kept connection, silence is given less time: it may have gone with a network change (but
    // not for a request that mustn't be sent twice: that one gets the usual time, then fails)
    req.setTimeout(reused && !o.once ? Math.min(o.timeout ?? 4000, REUSED_WAIT) : o.timeout ?? 4000, () => req.destroy(new TimeoutError()))
    // a kept connection that closed meanwhile, or went quiet: sent again on a new one. No answer came,
    // so this can send a request twice if the server acted on it and the answer was lost: safe for
    // most requests between members (a message carries its id, a hello says the same again), but not
    // for a lease request (`once`), which is sent again only if it was never written
    req.on('error', e => reject(reused && !o.signal?.aborted && (!written || !o.once) ? new Stale(String(/** @type {any} */ (e)?.message ?? e)) : mapErr(e)))
    // nothing is written until the request has the connection the server proved itself on
    req.on('socket', s => {
      if (s !== sock) return req.destroy(reused ? new Stale('closed') : new PinError('the connection was replaced before the request was sent'))
      if (reused && (sock.destroyed || !sock.writable)) return req.destroy(new Stale('closed'))
      written = true
      req.end(body)
    })
  })
  const name = o.reuse
  res.once('close', () => {
    if (name && res.complete && res.headers.connection !== 'close' && !sock.destroyed) park(name, conn)
    else conn.agent.destroy()
  })
  return res
}

/**
 * authedRaw, reading the (bounded) response body.
 * @param {AuthOpts} o @param {number} [max] largest response body accepted
 * @returns {Promise<{ status: number, text: string, peerFp: string, reused: boolean }>}
 */
export async function authedRequest(o, max = MAX_BODY) {
  // the whole exchange has an end, however slowly the other side trickles it out
  const whole = new AbortController()
  const limit = setTimeout(() => whole.abort(), o.deadline ?? 3 * (o.timeout || 4000) + max / MIN_RATE)
  try {
    const { res, peerFp, reused } = await authedRaw({ ...o, signal: o.signal ? AbortSignal.any([o.signal, whole.signal]) : whole.signal })
    const text = await readAll(res, max)
    if (whole.signal.aborted) throw new TimeoutError()     // a body with no length just stops: that isn't its end
    return { status: res.statusCode || 0, text, peerFp, reused }
  } catch (e) {
    throw whole.signal.aborted ? new TimeoutError() : e
  } finally { clearTimeout(limit) }
}

/**
 * A request whose server must present one of `trust`, checked inside the handshake: on a mismatch
 * nothing is sent. Used to join through an invite (which names the key to expect).
 * @param {{ addr: string, method?: 'GET' | 'POST', path: string, body?: string, trust: { pem: string, fp: string }[], timeout?: number }} o
 * @param {number} [max]
 * @returns {Promise<{ status: number, text: string, peerFp: string }>}
 */
export async function pinnedRequest(o, max = MAX_BODY) {
  const { host, port } = splitAddr(o.addr)
  const allowed = new Set(o.trust.map(t => t.fp))
  const body = o.body ?? ''
  let pinFailed = false
  const res = await new Promise((resolve, reject) => {
    const req = https.request({
      host, port, method: o.method || 'GET', path: o.path, agent: false,
      headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {},
      timeout: o.timeout ?? 4000,                // covers connecting too (see authedRaw)
      ca: o.trust.map(t => t.pem),               // only these certificates can validate
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,                  // said outright: left out, NODE_TLS_REJECT_UNAUTHORIZED=0 turns the pin off
      checkServerIdentity: (_h, c) => {
        if (allowed.has(fingerprint(new crypto.X509Certificate(c.raw)))) return undefined
        pinFailed = true
        return notExpected()
      },
    }, resolve)
    req.on('timeout', () => req.destroy(new TimeoutError()))
    req.on('error', e => {
      const code = /** @type {any} */ (e).code
      // a server whose certificate isn't one of ours fails CA validation before the identity check
      if (pinFailed || e instanceof PinError || /SELF_SIGNED|UNABLE_TO_VERIFY|CERT_/.test(code || '')) reject(notExpected())
      else reject(mapErr(e))
    })
    req.end(body)
  })
  return { status: res.statusCode || 0, text: await readAll(res, max), peerFp: '' }
}

/**
 * The certificate the server at `addr` presents, without sending it anything (used to check an
 * invite's pinned fingerprint before talking to the inviting machine).
 * @param {string} addr @returns {Promise<{ pem: string, fp: string }>}
 */
export function peerCertificate(addr, timeout = 5000) {
  const { host, port } = splitAddr(addr)
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port, rejectUnauthorized: false, minVersion: 'TLSv1.2', ...(net.isIP(host) ? {} : { servername: host }) }, () => {
      const x = sock.getPeerX509Certificate()
      sock.destroy()
      if (!x) return reject(new Error(`${addr} presented no certificate`))
      resolve({ pem: x.toString(), fp: fingerprint(x) })
    })
    sock.setTimeout(timeout, () => sock.destroy(new TimeoutError(`timed out connecting to ${addr}`)))
    sock.on('error', reject)
  })
}
