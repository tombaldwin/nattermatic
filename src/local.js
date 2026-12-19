// Client for the local node's loopback API, plus auto-start of the node.
//
// The local API runs over TLS on 127.0.0.1 with the same in-band identity check as connections
// between machines (see tls.js): the node must prove it holds this machine's key, and so must the
// client. Only a process that can read this machine's private key (this user) gets in, and a
// process squatting on the port is refused before it is sent anything.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import net from 'node:net'
import crypto from 'node:crypto'
import { authedRequest, authedRaw, PinError, ProtoError, StartingError, PROTO } from './tls.js'
import { CHANNEL, cmpVersion, ensureHomeDir, errCode, errMsg, readIdentity, rosterPath, sleep, VERSION } from './config.js'
import { Roster } from './roster.js'
import { selfCmd } from './claude.js'

const STARTING_WAIT_MS = 15_000   // how long a node may say it's starting before it's taken for absent
const HELD_WAIT_MS = 10_000      // a node too busy to answer: how long a client waits before saying so
const MAX_LOCAL_REPLY = 64 << 20   // the most an inbox read can come to: 100 messages of 48 kB, escaped

/**
 * The running node speaks a newer protocol than this process: this process (a session's adapter
 * started before an upgrade, say) is out of date and has to be restarted. It must not replace the
 * node, which would downgrade it.
 */
export class StaleError extends Error {}

/**
 * What a client should do about the node it found. 'use' it; 'replace' it with this version (it's
 * older); or 'stale': nattermatic was upgraded while this process was running and the node speaks a
 * newer protocol, so this process has to be restarted. A node on another channel is used. A newer node that speaks the same protocol is
 * used as it is: refusing it would cut off every session running when the machine upgraded.
 * @param {import('./types.js').Health} h @returns {'use' | 'replace' | 'stale'}
 */
export function nodeAction(h) {
  const proto = h.proto ?? 0     // nodes from before the protocol number count as older
  if (proto !== PROTO) return proto > PROTO ? 'stale' : 'replace'
  // a node from another channel's install was chosen to run (programs.js: the channel this machine
  // follows), not left behind by an upgrade: its version says nothing about this one's
  if ((h.channel ?? 'stable') !== CHANNEL) return 'use'
  return h.version === VERSION || cmpVersion(h.version, VERSION) > 0 ? 'use' : 'replace'
}

/** @param {import('./types.js').Health} h */
function staleError(h) {
  return new StaleError(`nattermatic on this machine was upgraded (to ${h.version}, protocol ${h.proto}) while this program (${VERSION}, protocol ${PROTO}) was running, so it can't use the node any more`)
}

/**
 * Is `h` a node this process can use? For a node found after starting or replacing one, whose
 * program on disk may be newer than this process: one speaking a newer protocol throws.
 * @param {import('./types.js').Health | { foreign: true } | null} h @returns {h is import('./types.js').Health}
 */
function usable(h) {
  if (!h || 'foreign' in h) return false
  if (nodeAction(h) === 'stale') throw staleError(h)
  return true
}

/** @type {Map<string, { stamp: string, roster: Roster }>} roster file -> the roster, as of the stamp (one per home: a process can serve several, as a test or harness can) */
const dkCache = new Map()
/**
 * The discovery keys to tag a request to this machine's node with, read fresh (a removal elsewhere
 * rotates them while long-lived clients, like MCP adapters, keep running) but through the roster's
 * own rules, as a member's are (tagDks: the newest first, and the oldest still in grace). Replaying
 * the roster is only needed when the file has changed; which keys count is worked out each time, as
 * keys leave their grace period with the file unchanged.
 * @param {string} [dir] @returns {string[]}
 */
function readDks(dir) {
  try {
    const file = rosterPath(dir)
    const st = fs.statSync(file)
    const stamp = `${file} ${st.mtimeMs} ${st.size}`
    let c = dkCache.get(file)
    if (c?.stamp !== stamp) dkCache.set(file, c = { stamp, roster: Roster.load(file) })
    return c.roster.tagDks()
  } catch { return [] }
}

export class Local {
  /** @param {Pick<import('./types.js').Config, 'identity' | 'port' | 'dir'>} cfg */
  constructor(cfg) {
    this.cfg = cfg
    this.addr = `127.0.0.1:${cfg.port}`
    this.accept = new Map([[cfg.identity.fp, crypto.createPublicKey(cfg.identity.key)]])
    /** when a node that keeps saying it's starting stops being waited for (0: not waiting) */
    this.startingUntil = 0
    this.startingWaitMs = STARTING_WAIT_MS
    /** how long ensureNode waits for something holding the port that doesn't answer (#6) */
    this.heldWaitMs = HELD_WAIT_MS
    /**
     * A request that finds nothing on the port starts a node and is sent again (#13): for sessions and
     * commands, which would otherwise fail in the moment between one node stopping and the next
     * starting. Not for hooks, which shouldn't start a node, nor for anything that stops one.
     */
    this.startIfNone = false
  }

  /**
   * This machine's key as it is on disk now: `natter setup --new-network` (or joining another
   * network) replaces it while long-lived clients, like MCP adapters, keep running, and the node
   * they reach then proves the new key. Returns whether it changed.
   */
  reloadIdentity() {
    let id = null
    try { id = readIdentity(this.cfg.dir) } catch {}
    if (!id || id.fp === this.cfg.identity.fp) return false
    this.cfg.identity = id
    this.accept = new Map([[id.fp, crypto.createPublicKey(id.key)]])
    return true
  }

  /**
   * anyProto: only for what has to reach a node of another protocol (#5): its health (to see which it
   * is), stopping an older one, and doctor. Anything else fails with ProtoError, which wrap() explains.
   * @param {{ path: string, method?: 'GET' | 'POST', body?: string, timeout?: number, signal?: AbortSignal, anyProto?: boolean }} o
   */
  opts(o) { return { addr: this.addr, identity: this.cfg.identity, accept: this.accept, dks: readDks(this.cfg.dir), ...o } }

  /**
   * `fn`, again every 200 ms while the node says it's still starting (from binding the port until
   * it's ready: reading its database, asking Tailscale its name). A node starting up is neither
   * absent nor something else on the port. The wait is one window from when "starting" was first
   * heard, shared by every call, so a caller polling in a loop waits it out once; past it, the
   * StartingError is thrown at once. (Unproved, so a squatter saying it forever costs one window.)
   * @template T @param {() => Promise<T>} fn @returns {Promise<T>}
   */
  async whenStarted(fn) {
    for (;;) {
      try {
        const r = await fn()
        this.startingUntil = 0
        return r
      } catch (e) {
        if (!(e instanceof StartingError)) { this.startingUntil = 0; throw e }
        this.startingUntil ||= Date.now() + this.startingWaitMs
        if (Date.now() >= this.startingUntil) throw e
        await sleep(200)
      }
    }
  }

  /** @param {unknown} e */
  wrap(e) {
    if (e instanceof StartingError) return new Error(`the nattermatic node on port ${this.cfg.port} is still starting: try again in a moment`)
    // a newer protocol: this program is out of date (restart it); an older one: that node gets replaced
    if (e instanceof ProtoError) return e.theirs > PROTO
      ? new StaleError(`nattermatic on this machine was upgraded (to protocol ${e.theirs}) while this program (${VERSION}, protocol ${PROTO}) was running, so it can't use the node any more`)
      : new Error(`the nattermatic node on port ${this.cfg.port} is an older version (protocol ${e.theirs}; this program: ${PROTO}): it's replaced when a session reconnects, or by \`natter status\``)
    if (e instanceof PinError || /** @type {any} */ (e)?.code === 'EPROTO') return new Error(`port ${this.cfg.port} is not answered by this machine's nattermatic node`)
    return new Error(`cannot reach the nattermatic node on port ${this.cfg.port}: ${errMsg(e)}`)
  }

  /**
   * Request to the local node's API; throws with the node's error message on failure.
   * @param {'GET'|'POST'} method
   * @param {string} p
   * @param {object} [obj]
   * @param {boolean} [anyProto] reach a node of another protocol too (see opts)
   * @returns {Promise<any>}
   */
  async req(method, p, obj, query = '', timeout = 15_000, anyProto = false) {
    let r
    const send = () => this.whenStarted(() => authedRequest(this.opts({ method, path: p + query, body: obj === undefined ? '' : JSON.stringify(obj), timeout, anyProto }), MAX_LOCAL_REPLY))
    try {
      r = await send()
    } catch (e) {
      // refused, or cut off while the node proved itself (it stopped just as this connected): nothing
      // of the request was sent, so it can be sent again: once a node has started (#13), or with this
      // machine's key if that was replaced meanwhile
      const nothingSent = errCode(e) === 'ECONNREFUSED' || (/** @type {any} */ (e)?.unsent === true && ['ECONNRESET', 'EPIPE'].includes(errCode(e)))
      if (nothingSent && this.startIfNone && !anyProto && !fs.existsSync(path.join(this.cfg.dir, 'disabled'))) {
        try { await this.ensureNode() } catch { throw this.wrap(e) }
      } else if (!(e instanceof PinError) || !this.reloadIdentity()) throw this.wrap(e)
      try { r = await send() } catch (e2) { throw this.wrap(e2) }
    }
    /** @type {any} */
    let data = {}
    try { data = r.text ? JSON.parse(r.text) : {} } catch {}
    if (r.status < 200 || r.status >= 300) throw Object.assign(new Error(data.error || `HTTP ${r.status}`), { status: r.status })
    return data
  }

  /**
   * Is a node running on the port? null: nothing is listening. { foreign: true }: something that
   * isn't this machine's node (another network's node, another user's, or not nattermatic at all).
   * @returns {Promise<import('./types.js').Health | { foreign: true } | null>}
   */
  async health() {
    const h = await this.health1()
    // the node may be this machine's under a key replaced since this process started
    return h && 'foreign' in h && this.reloadIdentity() ? this.health1() : h
  }

  /** @returns {Promise<import('./types.js').Health | { foreign: true } | null>} */
  async health1() {
    try {
      const r = await this.whenStarted(() => authedRequest(this.opts({ path: '/health', timeout: 1000, anyProto: true })))
      return r.status === 200 ? JSON.parse(r.text) : { foreign: true }
    } catch (e) {
      // still "starting" after the whole wait: not a node that will answer (as before the wait existed)
      return e instanceof PinError || e instanceof StartingError || /** @type {any} */ (e)?.code === 'EPROTO' ? { foreign: true } : null
    }
  }

  /**
   * Does anything accept connections on the port? A node whose event loop is blocked still does: the
   * system accepts them for it, though it can't answer.
   */
  listening(timeout = 500) {
    return new Promise(resolve => {
      const c = net.connect({ host: '127.0.0.1', port: this.cfg.port, timeout }, () => { c.destroy(); resolve(true) })
      c.on('timeout', () => { c.destroy(); resolve(false) })
      c.on('error', () => resolve(false))
    })
  }

  /**
   * Nothing answered, but something holds the port: most likely this machine's node, busy (a long
   * startup, a stalled disk). Starting another would only lose the race for the port, so wait for it,
   * for one span of time however long each look takes; then say what's wrong.
   */
  async waitForSilent() {
    const until = Date.now() + this.heldWaitMs
    /** @type {Awaited<ReturnType<Local['health']>>} */
    let h = null
    while (!h && Date.now() < until && await this.listening()) {
      await sleep(250)
      h = await this.health()
    }
    if (!h && await this.listening()) throw new Error(`port ${this.cfg.port} is held by something that isn't answering, perhaps a stuck nattermatic node: see what it is with \`lsof -nP -iTCP:${this.cfg.port} -sTCP:LISTEN\``)
    return h
  }

  /** Make sure a node is running on this machine (start one in the background if not). */
  async ensureNode() {
    let h = await this.health()
    if (!h && await this.listening()) h = await this.waitForSilent()
    if (h && 'foreign' in h) throw new Error(`port ${this.cfg.port} is used by something that is not this machine's nattermatic node`)
    if (h) {
      const action = nodeAction(h)
      if (action === 'stale') throw staleError(h)
      if (action === 'use') return h
      // an older node (nattermatic was upgraded under it): replace it with this version
      try { await this.req('POST', '/local/shutdown', undefined, '', 15_000, true) } catch {}
      for (let i = 0; i < 30 && (h = await this.health()) && !('foreign' in h) && nodeAction(h) === 'replace'; i++) await sleep(100)
      if (usable(h) && nodeAction(h) === 'use') return h
    }
    if (fs.existsSync(path.join(this.cfg.dir, 'disabled'))) throw new Error('nattermatic is uninstalled on this machine (run `natter setup` to re-enable)')
    ensureHomeDir(this.cfg.dir)
    const out = fs.openSync(path.join(this.cfg.dir, 'node.log'), 'a', 0o600)
    let exited = false, spawnErr = ''
    try {
      // --on-demand: if another node wins the race for the port, this one exits instead of standing by.
      // selfCmd(): a Node path that survives upgrades (the versioned execPath may be removed by brew)
      const [cmd, ...args] = selfCmd()
      const child = spawn(cmd, [...args, 'node', '--on-demand'], { detached: true, stdio: ['ignore', out, out], env: process.env })
      child.on('error', e => { exited = true; spawnErr = errMsg(e) })   // e.g. ENOENT: must not crash the caller
      child.on('exit', () => { exited = true })
      child.unref()
    } finally { fs.closeSync(out) }
    // up to 12 s: a node may first ask the other installs here their versions, and run a newer one's (#4)
    for (let i = 0; i < 120; i++) {
      await sleep(100)
      const h2 = await this.health()
      if (usable(h2)) return h2
      if (exited && i > 5) break   // it died (lost the race to a node still starting, or failed): one last look below
    }
    const h3 = await this.health()
    if (usable(h3)) return h3
    throw new Error(`could not start the nattermatic node${spawnErr ? ` (${spawnErr})` : ''} (see ${path.join(this.cfg.dir, 'node.log')})`)
  }

  /**
   * Wait for news for the session owned by one of `pids` (and, given `cwd`, working in that folder).
   * null: there's no such session (yet).
   * @param {number[]} pids @param {string} [cwd]
   * @returns {Promise<{ event: string, name?: string, count?: number } | null>}
   */
  async wakeWait(pids, cwd) {
    let res
    try {
      ({ res } = await this.whenStarted(() => authedRaw(this.opts({ timeout: 0, path: `/local/wake?pids=${pids.join(',')}${cwd ? `&cwd=${encodeURIComponent(cwd)}` : ''}` }))))
    } catch (e) { throw e instanceof ProtoError ? this.wrap(e) : e }
    if (res.statusCode !== 200) { res.destroy(); return null }
    for await (const { event, data } of sseEvents(res)) { res.destroy(); return { event, ...data } }
    return { event: 'closed' }
  }

  /**
   * Long-lived stream of messages for session `name`; `token` lets a reconnect reclaim the same name.
   * Resolves when the stream ends.
   * @param {string} name
   * @param {string} token
   * @param {(event: string, data: any) => Promise<void> | void} onEvent
   * @param {{ signal?: AbortSignal, poll?: boolean }} [opts] poll: messages are read with the inbox tool, not pushed
   */
  async stream(name, token, onEvent, { signal, poll = false } = {}) {
    let res
    try {
      ({ res } = await this.whenStarted(() => authedRaw(this.opts({
        timeout: 0, signal,
        // owner and cwd: the session that started this adapter, so its hook can find it: Claude Code's
        // process (see wake.js), or Codex's shared app-server and the session's folder (see codex.js)
        path: `/local/stream?name=${encodeURIComponent(name)}&token=${encodeURIComponent(token)}&owner=${process.ppid}&cwd=${encodeURIComponent(process.cwd())}${poll ? '&mode=poll' : ''}`,
      }))))
    } catch (e) { throw /** @type {any} */ (e)?.name === 'AbortError' ? e : this.wrap(e) }
    if (res.statusCode !== 200) { res.destroy(); throw new Error(`stream HTTP ${res.statusCode}`) }
    for await (const { event, data } of sseEvents(res)) await onEvent(event, data)
  }
}

/** The events of a server-sent stream, as they arrive. @param {import('node:http').IncomingMessage} res */
async function* sseEvents(res) {
  const dec = new TextDecoder()
  let buf = ''
  for await (const chunk of res) {
    buf += dec.decode(chunk, { stream: true })
    let i
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, i)
      buf = buf.slice(i + 2)
      let event = 'message', data = ''
      for (const line of raw.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7)
        else if (line.startsWith('data: ')) data += line.slice(6)
      }
      if (data) yield { event, data: JSON.parse(data) }
    }
  }
}
