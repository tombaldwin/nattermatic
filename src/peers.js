// The other machines on the network: how to reach each one, and requests to them.
//
// An address is used for a member only once the machine there proves it holds that member's key.
// Addresses come from beacons, from requests members send us, from what other members tell us, and
// from configured names; each is a hint until a handshake there verifies it.
import { authedRequest, PinError, GateError, ProtoError, StartingError, MAX_BODY as MAX_REQ, MIN_RATE } from './tls.js'
import { PeerAnswered, TimeoutError } from './errors.js'
import { normHost, validAddr, errMsg, netHint, VERSION } from './config.js'

const MAX_REPLY = 1 << 20              // a reply to anything but a hello: only a hello carries a roster
const PROBE_RETRY_MS = 10 * 60_000     // don't re-probe an address that just failed verification
const STARTING_RETRY_MS = 30_000       // ...or, sooner, one whose node said it was starting
const MAX_PROBES = 8, MAX_PROBES_PER_HOST = 2
export const HELLO_CONCURRENCY = 2     // offline .local names tie up a DNS (libuv) thread each for seconds

/** @typedef {import('./types.js').PeerRow} PeerRow */

/**
 * @param {{
 *   cfg: import('./types.js').Config,
 *   me: import('./types.js').Identity,
 *   roster: import('./roster.js').Roster,
 *   q: ReturnType<typeof import('./store.js').queries>,
 *   peerRow: (host: string) => PeerRow | undefined,
 *   allPeers: () => PeerRow[],
 *   now: () => number,
 *   log: (...a: unknown[]) => void,
 *   isSelf: (h: string) => boolean,
 *   member: (h: string) => import('./types.js').Member | undefined,
 *   removedHost: (h: string) => boolean,
 *   adoptSelfAlias: (name: string) => boolean,
 *   mergeRoster: (records: unknown, from?: string) => boolean,
 *   kick: () => void,
 *   onVersion?: (host: string, version: string) => void,
 * }} o kick: start the forwarding loop (a machine became reachable); onVersion: a member's own hello said its version
 */
export function createPeers({ cfg, me, roster, q, peerRow, allPeers, now, log, isSelf, member, removedHost, adoptSelfAlias, mergeRoster, kick, onVersion = () => {} }) {
  const addrOf = (/** @type {string} */ host) => cfg.routes[host] || peerRow(host)?.addr || `${host}:${cfg.port}`
  const helloBody = () => ({ peers: shareablePeers(), records: roster.records, version: VERSION, seal: 1 })
  const knownPeers = () => [...roster.members.values()].filter(m => m.fp !== me.fp).map(m => m.host)

  /** @type {Map<string, string>} host -> why it was last unreachable ('' once reached) */
  const reach = new Map()
  /** @type {Map<string, number>} host -> when it last answered */
  const reachedAt = new Map()
  /**
   * Log when a machine becomes unreachable, or reachable again (not every attempt).
   * @param {string} host @param {string | null} reason null: reached
   */
  function noteReach(host, reason) {
    if (reason === null) reachedAt.set(host, now())
    const prev = reach.get(host)
    if (reason === null) {
      if (prev) log(`${host} is reachable again`)
      reach.set(host, '')
    } else if (prev !== reason) {
      log(`cannot reach ${host}: ${reason}`)
      reach.set(host, reason)
    }
  }

  /**
   * The version a member says it runs. Only from that member's own hello (request or reply), whose
   * sender proved its key: what one machine says about another's version is never taken. With it,
   * whether it opens sealed messages (0.6.0 on): a hello without `seal` says it doesn't. A hello
   * without a version it can say changes nothing, except that a machine nothing is known of yet (one
   * before 0.3.0, which says no version) is taken as one that can't, so its mail isn't held forever.
   * @param {string} host @param {unknown} v @param {unknown} seal
   */
  function noteVersion(host, v, seal) {
    if (!member(host) || host === cfg.host) return
    const p = peerRow(host)
    if (typeof v !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,20})?$/.test(v)) {
      if (p?.seal == null && p?.version == null) q.setVersion.run(host, now(), null, 0)
      return
    }
    const s = seal === 1 ? 1 : 0
    if (p?.version !== v || p?.seal !== s) q.setVersion.run(host, now(), v, s)
    onVersion(host, v)
  }

  /**
   * Two current members claim `host`: it's one's name on the member list, and the other has answered
   * under it (an alias proved by its key: its Tailscale name, say, or an address). An add says only
   * that some member called a key by that name, and a member can call a machine it adds by another
   * member's Tailscale name; an alias can be stale, or come from a spoofed lookup. Neither claim
   * settles who the user means, so nothing is sent under the name until one of them is removed.
   * @param {string} host @returns {{ named: import('./types.js').Member, answered: import('./types.js').Member } | null}
   */
  function contested(host) {
    const named = member(host)
    const answered = named && member(peerRow(host)?.alias_of || '')
    return named && answered && answered.fp !== named.fp ? { named, answered } : null
  }
  /** The member name `host` is, or stands for: an address or nickname a member answered at (by key) stands for that member. @param {string} host */
  const nameOf = host => member(host) ? host : peerRow(host)?.alias_of || host
  /**
   * The names two machines claim now, whose rows carry the contest: gc keeps them, so a contest
   * outlasts a quiet month, and ends only as below or when one of the two is removed.
   */
  const contestedNames = () => allPeers().filter(r => r.alias_of && contested(r.host)).map(r => r.host)
  /**
   * Member `m` answered at contested name `host` (by its key). The listed machine answering there ends
   * the contest: the alias was stale (a Tailscale name passed on to a new machine), and the name is its
   * alone (no alias). Another member answering there is the one the name stands for now, and the
   * contest goes on under that machine's name. The machine the alias already names, changes nothing;
   * nor does this machine: the name is a listed member's, and can't become one of ours (its mail would
   * come to sessions here), so the contest stays until a person removes one of the two.
   * @param {string} host @param {import('./types.js').Member} m
   */
  function settle(host, m) {
    const c = contested(host)
    if (!c || m.fp === c.answered.fp) return
    if (m.fp === me.fp) { log(`${host} is answered by this machine, but is listed as another's: still two machines' name`); return }
    q.setAlias.run(m.fp === c.named.fp ? null : m.host, host)
    log(m.fp === c.named.fp ? `${host} is answered by the machine listed under it: the name is its` : `${host} is answered by ${m.host} now`)
  }
  /**
   * Who answers at contested name `host` now? Asked by the name itself (or a configured route), never
   * the row's address: the listed machine's requests put its address there, and it mustn't settle the
   * contest by answering at its own address.
   * @param {string} host
   */
  async function recheck(host) {
    let m
    try { m = await identify(cfg.routes[host] || `${host}:${cfg.port}`) } catch { return }
    settle(host, m)
  }

  /** Why `host` can't be sent to. @param {string} host */
  const notMember = host => {
    const name = nameOf(host)
    const c = contested(name)
    if (c) {
      const adder = roster.members.get(c.named.by)?.host ?? roster.ranked.get(c.named.by)?.host ?? 'a machine since removed'
      // `natter remove <name>` takes the one on the list: the other keeps its own name
      return `${host === name ? '' : `${host} is answered by the machine listed as ${name}, and `}${name} is two machines' name: ${c.answered.host} has answered under it, and a machine added by ${adder} is listed as ${name}. Nothing is sent to it until one of them is removed (natter remove ${name} removes the listed one, natter remove ${c.answered.host} the other)`
    }
    return removedHost(host) ? `${host} was removed from the network` : `${host} is not a known machine on this network (yet)`
  }

  /**
   * Request to another member. The machine at the address must prove it holds that member's key
   * before we say who we are or send the request: anyone else gets nothing.
   * `addr` dials an explicit, not yet verified address instead of the stored route for `host`.
   * A member that hasn't heard we joined yet answers 403: it's told (a hello carries the records that
   * add us) and asked once more, all within the one request's time.
   * @param {string} host
   * @param {'GET'|'POST'} method
   * @param {string} p
   * @param {object} [obj]
   * @param {{ timeout?: number, addr?: string, deadline?: number }} [opts]
   *   timeout: how long a silence is waited out; deadline: ms the whole request may take
   * @returns {Promise<any>}
   */
  async function call(host, method, p, obj, { timeout = 4000, addr, deadline } = {}) {
    const m = member(host)
    if (!m) throw new Error(notMember(host))
    const body = obj === undefined ? '' : JSON.stringify(obj)
    timeout += Math.ceil(Buffer.byteLength(body) / MIN_RATE)   // big batches on slow links still finish
    const target = addr || addrOf(host)
    if (!validAddr(target)) throw new Error(`invalid address for ${host}: ${target}`)
    const max = p === '/v1/hello' ? MAX_REQ : MAX_REPLY
    const until = Date.now() + (deadline ?? 3 * timeout + max / MIN_RATE)
    const req = { host, fp: m.fp, publicKey: m.publicKey, target, method, path: p, body, timeout, max, until, probe: !!addr }
    let r = await send(req)
    if (r.status === 403 && p !== '/v1/hello') {
      await call(host, 'POST', '/v1/hello', helloBody(), { timeout: 2500, addr, deadline: left(host, until) })
      r = await send(req)
    }
    return answer(host, r)
  }

  /** What's left of a request's time, or a TimeoutError if none is. @param {string} host @param {number} until */
  function left(host, until) {
    const ms = until - Date.now()
    if (ms <= 0) throw new TimeoutError(`${host}: timed out`)
    return ms
  }

  /**
   * One exchange with a member, noting whether it could be reached (unless it was a probe of an
   * address not yet verified: that says nothing about the machine).
   * @param {{ host: string, fp: string, publicKey: import('node:crypto').KeyObject, target: string, method: 'GET'|'POST', path: string, body: string, timeout: number, max: number, until: number, probe: boolean }} o
   */
  async function send({ host, fp, publicKey, target, method, path, body, timeout, max, until, probe }) {
    const deadline = left(host, until)   // none left is a timeout, not a failure to reach the machine
    try {
      const r = await authedRequest({ addr: target, method, path, body, headers: { 'x-agentlink-port': String(cfg.port) }, identity: me, accept: new Map([[fp, publicKey]]), dks: roster.tagDks(now()), timeout: Math.min(timeout, deadline), deadline }, max)
      if (!probe) noteReach(host, null)
      return r
    } catch (e) {
      // its node is starting (unproved): not unreachable, and not to be logged as if it were
      if (e instanceof StartingError) throw Object.assign(new StartingError(`${host} at ${target}: its node is starting`), { reason: `${target}: its node is starting` })
      // reason: why the machine can't be reached, without its name (peers shows it next to the name).
      // a shut gate is what a stranger gets: no node there, or one of us is behind on removals
      const reason = e instanceof GateError ? `${target}: ${e.message}`
        : e instanceof PinError ? `${target} is answered by a different machine (not ${host}'s key)`
        : e instanceof ProtoError ? e.message
        : `${target}: ${errMsg(e)}${netHint(e)}`
      if (!probe) noteReach(host, reason)
      // no cause: errMsg would add the connection's details a second time
      const Kind = e instanceof TimeoutError ? TimeoutError : Error
      throw Object.assign(new Kind(e instanceof ProtoError ? `${host}: ${reason}` : `${host} at ${reason}`), { reason })
    }
  }

  /** A member's answer: its data, or PeerAnswered for an error status. @param {string} host @param {{ status: number, text: string }} r */
  function answer(host, r) {
    /** @type {any} */
    let data = {}
    try { data = r.text ? JSON.parse(r.text) : {} } catch { throw new Error(`${host}: bad reply`) }
    // only the status, and a code if it gave one: what another machine writes here would reach sessions and terminals as our own words
    if (r.status < 200 || r.status >= 300) throw new PeerAnswered(host, r.status, data?.code)
    q.upsertPeer.run(host, null, now(), 0)
    if (data.records) mergeRoster(data.records, member(host)?.fp ?? host)
    return data
  }

  /**
   * Which machine answers at `addr`? Any member is accepted (including us); returns that
   * member, or throws. Used for names that aren't member names: IPs, Tailscale names, configured peers.
   * @param {string} addr
   */
  async function identify(addr, timeout = 2500) {
    if (!validAddr(addr)) throw new Error(`invalid address ${addr}`)
    const accept = new Map([...roster.members.values()].map(m => [m.fp, m.publicKey]))
    let r
    try {
      r = await authedRequest({ addr, method: 'POST', path: '/v1/hello', body: JSON.stringify(helloBody()), headers: { 'x-agentlink-port': String(cfg.port) }, identity: me, accept, dks: roster.tagDks(now()), timeout }, MAX_REQ)
    } catch (e) { throw new Error(e instanceof PinError && !(e instanceof GateError) ? `${addr}: not a machine on this network` : `${addr}: ${errMsg(e)}`) }
    const m = roster.members.get(r.peerFp)
    if (!m) throw new Error(`${addr}: not a machine on this network`)
    if (r.status === 200 && m.fp !== me.fp) { try { const d = JSON.parse(r.text); mergeRoster(d.records, m.fp); learnPeers(d.peers); noteVersion(m.host, d.version, d.seal) } catch {} }
    return m
  }

  /**
   * Work out which member a non-member name (IP, Tailscale name, configured peer) refers to, and
   * remember it. Returns the member's host (cfg.host if it's us), or null.
   * @param {string} name
   */
  async function resolveName(name) {
    const real = peerRow(name)?.alias_of
    if (real && (member(real) || real === cfg.host)) return real
    const addr = addrOf(name)
    let m
    try { m = await identify(addr) } catch { return null }
    if (m.fp === me.fp) return adoptSelfAlias(name) ? cfg.host : null
    q.upsertPeer.run(name, addr, now(), 0)
    q.setAlias.run(m.host, name)
    if (!cfg.routes[m.host]) q.upsertPeer.run(m.host, addr, now(), 0)
    log(`${name} is ${m.host}`)
    return m.host
  }

  const probing = new Set()
  /** @type {Map<string, number>} "host addr" -> when verification last failed */
  const probeFailed = new Map()
  /**
   * Start routing member `host` to `addr`, but only once the machine there proves it holds its key.
   * @param {string} host @param {string} addr @param {{ refresh?: boolean }} [opts] refresh: a fresh sighting (beacon, request)
   */
  async function probe(host, addr, { refresh = true } = {}) {
    if (!validAddr(addr) || isSelf(host) || !member(host)) return
    const key = `${host} ${addr}`
    try {   // nothing awaits this, so a failed write here (a full disk) must stop here too
      const cur = peerRow(host)
      if (cur?.addr === addr) {
        if (!refresh) return
        q.upsertPeer.run(host, null, now(), 0)
        if (q.wake.run(host).changes) kick()
        return
      }
      if (probing.has(key) || now() - (probeFailed.get(key) || 0) < PROBE_RETRY_MS) return
      // a few at a time, and few per machine: beacons can be replayed from any address on the LAN,
      // and each probe is a connection and a copy of the roster (a real move is seen again in 30 s)
      if (probing.size >= MAX_PROBES || [...probing].filter(k => k.startsWith(`${host} `)).length >= MAX_PROBES_PER_HOST) return
      probing.add(key)
      try {
        const data = await call(host, 'POST', '/v1/hello', helloBody(), { addr, timeout: 2500 })
        if (!cfg.routes[host]) q.upsertPeer.run(host, addr, now(), 0)
        learnPeers(data.peers)
        noteVersion(host, data.version, data.seal)
        log(`${host} is at ${addr}`)
        if (q.wake.run(host).changes) kick()
      } catch (e) {
        // a node still starting hasn't failed the check: it may be tried again sooner. Not at once: the
        // claim is unproved, and an address that always makes it mustn't get past the throttle
        probeFailed.set(key, e instanceof StartingError ? now() - PROBE_RETRY_MS + STARTING_RETRY_MS : now())
      } finally { probing.delete(key) }
      // forget the oldest failures, never all of them: clearing them would end the throttle under a flood
      if (probeFailed.size > 1000) for (const k of [...probeFailed.keys()].slice(0, probeFailed.size - 1000)) probeFailed.delete(k)
    } catch (e) { log('probe error', errMsg(e)) }
  }

  /** Track a member that sent us a request from `remoteIp` (its listening port in the header). @param {string} host @param {string | undefined} remoteIp @param {unknown} portHdr */
  function notePeer(host, remoteIp, portHdr) {
    q.upsertPeer.run(host, null, now(), 0)
    const ip = String(remoteIp || '').replace(/^::ffff:/, '')
    const port = Number(portHdr)
    if (ip && !/^(127\.|::1$)/.test(ip) && Number.isInteger(port) && port > 0 && port < 65536) {
      const addr = ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`
      if (peerRow(host)?.addr !== addr && !cfg.routes[host]) probe(host, addr)
    }
  }

  /** @type {Map<string, Set<string>>} member -> addresses other members have told us about */
  const heard = new Map()
  /**
   * Other places `host` might be when its stored address stops answering: what it was configured or
   * first found under (a Tailscale name, an IP), what other members told us, and its own name. A
   * laptop that moves between networks keeps an address that no beacon will ever replace.
   * @param {string} host
   */
  function otherAddrs(host) {
    const cur = addrOf(host)
    const names = allPeers().filter(r => r.alias_of === host).map(r => addrOf(r.host))
    // what we were told comes last, newest first: any member can say anything, and can't crowd out the rest
    return [...new Set([...names, `${host}:${cfg.port}`, ...[...(heard.get(host) || [])].reverse()])].filter(a => a !== cur && validAddr(a))
  }

  /** Addresses worth telling other members about (so every node learns the whole network). */
  function shareablePeers() {
    const cutoff = now() - 86400_000
    return allPeers().filter(r => member(r.host) && r.last_seen >= cutoff && r.addr).map(r => ({ host: r.host, addr: /** @type {string} */ (r.addr) }))
  }
  /**
   * Addresses another member told us about. They may be stale (DHCP reuse) or wrong, so they are
   * never used directly: each is probed, and only used once the handshake there presents the key.
   * @param {unknown} list
   */
  function learnPeers(list) {
    for (const pe of Array.isArray(list) ? list.slice(0, 200) : []) {
      if (typeof pe?.host !== 'string' || !validAddr(pe?.addr)) continue
      let h
      try { h = normHost(pe.host) } catch { continue }
      if (!member(h) || cfg.routes[h]) continue
      if (!peerRow(h)?.addr) probe(h, pe.addr, { refresh: false })
      else if (pe.addr !== peerRow(h)?.addr) {
        if (!heard.has(h)) heard.set(h, new Set())
        const known = /** @type {Set<string>} */ (heard.get(h))
        known.delete(pe.addr)
        known.add(pe.addr)                                    // newest last; the oldest makes way
        if (known.size > 8) known.delete(/** @type {string} */ (known.values().next().value))
      }
    }
  }

  /** A member's hello to us: what it knows, and its version. @param {string} host @param {any} d */
  function greeted(host, d) {
    if (q.wake.run(host).changes) kick()
    mergeRoster(d.records, member(host)?.fp ?? host)
    learnPeers(d.peers)
    noteVersion(host, d.version, d.seal)
  }

  /** Say hello to member `host`. Null if it answered, else why it didn't. @param {string} host @returns {Promise<string | null>} */
  async function hello(host) {
    try {
      const r = await call(host, 'POST', '/v1/hello', helloBody(), { timeout: 2500 })
      learnPeers(r.peers)
      noteVersion(host, r.version, r.seal)
      if (q.wake.run(host).changes) kick()   // it's reachable: retry anything waiting for it now
      return null
    } catch (e) {
      // nothing answers where we think it is: look for it. Each address must prove it holds the key.
      if (!cfg.routes[host]) await Promise.all(otherAddrs(host).slice(0, 4).map(addr => probe(host, addr)))
      return errMsg(e)
    }
  }
  /** @type {Promise<void> | null} */
  let helloing = null
  /** Say hello to everyone: finished when the round in progress, or a new one, is. */
  const helloAll = () => helloing ??= helloRound().finally(() => { helloing = null })
  async function helloRound() {
    try {
      // configured names that aren't member names (an IP, a Tailscale name): find out who they are
      for (const pe of cfg.peers) if (!member(pe.host) && !isSelf(pe.host) && !peerRow(pe.host)?.alias_of) await resolveName(pe.host)
      const hosts = knownPeers(), names = contestedNames()
      let i = 0, j = 0
      await Promise.all([
        ...Array.from({ length: Math.min(HELLO_CONCURRENCY, hosts.length) }, async () => {
          while (i < hosts.length) await hello(hosts[i++])
        }),
        // names two machines claim: does the listed one answer at the name by now? Alongside the hellos,
        // one at a time: a name nothing answers at waits out its timeout, and mustn't hold the hellos up
        (async () => { while (j < names.length) await recheck(names[j++]) })(),
      ])
    } catch (e) { log('hello error', errMsg(e)) }
  }
  /** A hello round begun after this is called: what every machine knows now. */
  const freshRound = async () => { await helloing; await helloAll() }
  /**
   * Tell everyone about a change just made here (an add, a removal, a compaction). Not helloAll: a
   * round already under way has greeted some machines before the change, and they would hear of it
   * only by gossip. Changes made during one round share the next.
   */
  const tellAll = () => { void freshRound() }

  return {
    call, identify, resolveName, probe, notePeer, learnPeers, shareablePeers, greeted, hello, helloAll, freshRound, tellAll,
    knownPeers, nameOf, notMember, contested, contestedNames, settle, reachedAt: (/** @type {string} */ h) => reachedAt.get(h),
  }
}
