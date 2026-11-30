// The other machines on the network: how to reach each one, and requests to them.
//
// An address is used for a member only once the machine there proves it holds that member's key.
// Addresses come from beacons, from requests members send us, from what other members tell us, and
// from configured names; each is a hint until a handshake there verifies it.
import { authedRequest, PinError, GateError, ProtoError, StartingError, MAX_BODY as MAX_REQ, MIN_RATE } from './tls.js'
import { PeerAnswered, TimeoutError } from './errors.js'
import { normHost, validAddr, errMsg, netHint, VERSION } from './config.js'
import { recId, sha256 } from './crypto.js'
import { DHT_CONNECT_MS } from './dht.js'

const MAX_REPLY = 1 << 20              // a reply to anything but a hello: only a hello carries a roster
const PROBE_RETRY_MS = 10 * 60_000     // don't re-probe an address that just failed verification
const STARTING_RETRY_MS = 30_000       // ...or, sooner, one whose node said it was starting
const MAX_PROBES = 8, MAX_PROBES_PER_HOST = 2
export const HELLO_CONCURRENCY = 2     // offline .local names tie up a DNS (libuv) thread each for seconds
const PEERS_REFRESH_MS = 3600_000      // addresses are sent to a member again after this even if unchanged
const MAX_PUSH = 200                   // records new since we were last in step with a member, sent with our digest; more, and the whole roster goes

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
 *   stats?: ReturnType<typeof import('./stats.js').createStats>,
 *   findMore?: () => void,
 *   dial?: (pub: string) => Promise<import('node:stream').Duplex>,
 *   linkSync?: { digest: () => string, state: () => unknown[], merge: (s: unknown) => boolean },
 * }} o linkSync: what this network knows about its team links (links.js), carried in hellos to and from
 *   members whenever the two machines' digests differ; kick: start the forwarding loop (a machine became reachable); stats: traffic counters (see stats.js);
 *   findMore: a member can't be reached where we thought: look it up on the DHT, if that's on (see dht.js);
 *   dial: a connection through the DHT to the member taking connections under a key (see dht.js)
 */
export function createPeers({ cfg, me, roster, q, peerRow, allPeers, now, log, isSelf, member, removedHost, adoptSelfAlias, mergeRoster, kick, stats, findMore, dial, linkSync }) {
  const addrOf = (/** @type {string} */ host) => cfg.routes[host] || peerRow(host)?.addr || `${host}:${cfg.port}`
  // A hello carries the roster's digest. Up to 0.4.6 it carried the whole roster, both ways, every
  // round: per node that grows as N², across the network as N³. Now a member whose node has shown it
  // compares digests (it sent one) gets only ours, and records only cross when the digests differ:
  // the one greeted sends all of its own, and the greeter then sends exactly those it lacked. A node
  // that sends no digest (0.4.x) is sent, and answered with, the whole roster as before.
  /** the full hello, as 0.4.x sends it, plus our digest so the other side knows we compare them */
  const helloBody = () => ({ peers: shareablePeers(), records: roster.records, version: VERSION, digest: roster.digest() })
  /** @type {Set<string>} members whose node sent a digest in its last hello or reply */
  const digesting = new Set()
  /** @type {Map<string, Set<string>>} host -> the ids of the records we held when we last found it holding the same */
  const inStep = new Map()
  /** @type {Map<string, { of: string, at: number }>} host -> the addresses (as a hash) last sent it, and when */
  const peersSent = new Map()
  /** @param {string} host @param {any} d a hello or a reply to one */
  const noteDigesting = (host, d) => { if (typeof d?.digest === 'string') digesting.add(host); else digesting.delete(host) }
  /** @type {Map<string, string>} host -> the digest of its team links it last told us */
  const linksSeen = new Map()
  /** What a hello or a reply to `host` carries about team links: our digest, and the whole if it last said another. @param {string} host @param {unknown} [theirs] */
  function linksFor(host, theirs = linksSeen.get(host)) {
    if (!linkSync) return {}
    const digest = linkSync.digest()
    const state = linkSync.state()
    return { links_digest: digest, ...(theirs !== digest && (state.length || typeof theirs === 'string') ? { links: state } : {}) }
  }
  /** Take in what a member's hello or reply says about team links. @param {string} host @param {any} d */
  function linksFrom(host, d) {
    if (!linkSync || typeof d?.links_digest !== 'string') return
    // (what we couldn't take in, a full disk say, comes again with the next hello: this one still counts)
    if (Array.isArray(d.links)) try { linkSync.merge(d.links) } catch (e) { log(`could not take in what ${host} knows about team links: ${errMsg(e)}`); return }
    linksSeen.set(host, d.links_digest)
  }
  /**
   * Our addresses for `host`, unless it has them already (sent in the last hour, unchanged). `mark`:
   * note them as sent (a hello of ours, unmarked again if it fails). A reply isn't marked: it may never
   * arrive, and we wouldn't know.
   * @param {string} host @param {boolean} [mark]
   */
  function peersFor(host, mark = true) {
    const peers = shareablePeers(), of = sha256(JSON.stringify(peers)), last = peersSent.get(host)
    if (last && last.of === of && now() - last.at < PEERS_REFRESH_MS) return undefined
    if (mark) peersSent.set(host, { of, at: now() })
    return peers
  }
  /**
   * What a hello in a round carries to `host`: to a node that compares digests, ours and the records
   * we have taken in since we last found it holding the same as us (a change it most likely lacks).
   * @param {string} host @returns {{ full: boolean, body: Record<string, unknown> }}
   */
  function helloTo(host) {
    const was = inStep.get(host)
    const fresh = was ? roster.records.filter(r => !was.has(recId(r))) : []
    if (!digesting.has(host) || fresh.length > MAX_PUSH) return { full: true, body: { ...helloBody(), peers: peersFor(host) ?? shareablePeers(), ...linksFor(host) } }
    return { full: false, body: { peers: peersFor(host), version: VERSION, digest: roster.digest(), ...(fresh.length ? { records: fresh } : {}), ...linksFor(host) } }
  }
  /**
   * Our answer to a member's hello `d` (merged already): the whole roster to a node that sent no
   * digest; to one that did, our digest, and the records only if they differ. @param {string} host @param {any} d
   */
  function helloReply(host, d) {
    const base = { host: cfg.host, version: VERSION, ...linksFor(host, d?.links_digest) }
    if (typeof d?.digest !== 'string') return { ...base, peers: shareablePeers(), records: roster.records }
    const digest = roster.digest()
    if (d.digest === digest) inStep.set(host, roster.ids)
    return { ...base, peers: peersFor(host, false), digest, ...(d.digest === digest ? {} : { records: roster.records }) }
  }
  /**
   * The records we hold that `theirs` (a member's whole roster) lacks, or holds without the link-form
   * signature ours carries (see resign in roster.js). @param {unknown} theirs
   */
  function lacking(theirs) {
    /** @type {Map<string, boolean>} id -> whether theirs carries an lsig */
    const have = new Map()
    for (const r of Array.isArray(theirs) ? theirs : []) { try { have.set(recId(r), typeof r?.lsig === 'string') } catch {} }
    return roster.records.filter(r => !have.has(recId(r)) || (!!r.lsig && !have.get(recId(r))))
  }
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
   * sender proved its key: what one machine says about another's version is never taken.
   * @param {string} host @param {unknown} v
   */
  function noteVersion(host, v) {
    if (typeof v !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,20})?$/.test(v) || !member(host) || host === cfg.host) return
    if (peerRow(host)?.version !== v) q.setVersion.run(host, now(), v)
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
   * @param {{ timeout?: number, addr?: string, deadline?: number, via?: 'dht' }} [opts]
   *   timeout: how long a silence is waited out; deadline: ms the whole request may take; via: only
   *   through the DHT
   * @returns {Promise<any>}
   */
  async function call(host, method, p, obj, { timeout = 4000, addr, deadline, via } = {}) {
    const m = member(host)
    if (!m) throw new Error(notMember(host))
    const body = obj === undefined ? '' : JSON.stringify(obj)
    timeout += Math.ceil(Buffer.byteLength(body) / MIN_RATE)   // big batches on slow links still finish
    const target = addr || addrOf(host)
    if (!validAddr(target)) throw new Error(`invalid address for ${host}: ${target}`)
    const max = p === '/v1/hello' ? MAX_REQ : MAX_REPLY
    // through the DHT (stage 1b) too, when its record gave a key: a machine behind another router has no
    // address that answers. First if that's how it was reached last, else when TCP fails. Never instead
    // of an explicit address being checked (a probe)
    const key = addr ? null : dhtKeyOf(host)
    const routes = via === 'dht' ? (key ? [key] : []) : key ? (viaDht.has(host) ? [key, ''] : ['', key]) : ['']
    if (!routes.length) throw new Error(`${host}: no DHT key for it`)
    // a second route gets time of its own: a dead address's timeout mustn't use it all up
    const until = Date.now() + (deadline ?? routes.length * (3 * timeout + max / MIN_RATE) + (key ? DHT_CONNECT_MS : 0))
    for (let i = 0; ; i++) {
      const dht = routes[i] || undefined
      const req = { host, fp: m.fp, publicKey: m.publicKey, target, method, path: p, body, timeout, max, until, probe: !!addr, dht }
      try {
        let r = await send(req)
        if (r.status === 403 && p !== '/v1/hello') {
          await call(host, 'POST', '/v1/hello', helloBody(), { timeout: 2500, addr, deadline: left(host, until), via: dht ? 'dht' : undefined })
          r = await send(req)
        }
        if (key && !addr) {
          if (dht && !viaDht.has(host)) log(`${host} reached through the DHT`)
          if (dht) viaDht.add(host); else viaDht.delete(host)
        }
        return answer(host, r)
      } catch (e) {
        // the machine answered (a refusal, another version, starting): another route reaches the same
        if (i + 1 >= routes.length || e instanceof PeerAnswered || e instanceof StartingError || e instanceof ProtoError || Date.now() >= until) throw e
      }
    }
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
   * @param {{ host: string, fp: string, publicKey: import('node:crypto').KeyObject, target: string, method: 'GET'|'POST', path: string, body: string, timeout: number, max: number, until: number, probe: boolean, dht?: string }} o
   *   dht: through the DHT, to the member taking connections under this key, not TCP to `target`
   */
  async function send({ host, fp, publicKey, target: tcpTarget, method, path, body, timeout, max, until, probe, dht }) {
    const deadline = left(host, until)   // none left is a timeout, not a failure to reach the machine
    const target = dht ? 'the DHT' : tcpTarget
    const connect = dht && dial ? () => dial(dht) : undefined
    try {
      // a connection through the DHT is kept for the next request to this machine under this key (tls.js)
      // a lease request is never sent twice (see once in tls.js): claiming, releasing or breaking again isn't the same
      const r = await authedRequest({ addr: target, connect, reuse: connect ? `dht:${dht}` : undefined, connectTimeout: connect ? DHT_CONNECT_MS : undefined, once: path === '/v1/lease', method, path, body, headers: { 'x-agentlink-port': String(cfg.port) }, identity: me, accept: new Map([[fp, publicKey]]), dks: roster.tagDks(now()), timeout: Math.min(timeout, deadline), deadline }, max)
      if (stats?.on) stats.add('out', path, Buffer.byteLength(body), Buffer.byteLength(r.text))
      if (stats?.on && connect && r.reused) stats.add('out', 'dht/reused', 0, 0)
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
      // (a version error stays one, so call() doesn't try the same machine another way for the same answer)
      if (e instanceof ProtoError) throw Object.assign(new ProtoError(e.theirs), { message: `${host}: ${reason}`, reason })
      const Kind = e instanceof TimeoutError ? TimeoutError : Error
      throw Object.assign(new Kind(`${host} at ${reason}`), { reason })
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
    if (stats?.on) stats.add('out', '/v1/hello', Buffer.byteLength(JSON.stringify(helloBody())), Buffer.byteLength(r.text))
    const m = roster.members.get(r.peerFp)
    if (!m) throw new Error(`${addr}: not a machine on this network`)
    if (r.status === 200 && m.fp !== me.fp) { try { const d = JSON.parse(r.text); mergeRoster(d.records, m.fp); learnPeers(d.peers); noteVersion(m.host, d.version) } catch {} }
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
      // (seen again at the address it had, while it's reached through the DHT: home from the café on the
      // same address. Checked as a new one would be, and TCP comes first again if it answers)
      if (cur?.addr === addr && !(refresh && viaDht.has(host))) {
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
        viaDht.delete(host)                  // an address answers again (home from the café): TCP first
        learnPeers(data.peers)
        noteVersion(host, data.version)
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
  /** @type {Map<string, { addrs: string[], pub: string, at: number, recAt?: number }>} member -> the addresses and DHT key its own DHT record gave, and when we found it */
  const published = new Map()
  const PUBLISHED_FOR_MS = 2 * 3600_000
  /** @type {Set<string>} members last reached through the DHT, not TCP: tried that way first (see call) */
  const viaDht = new Set()
  /** The DHT key member `host` takes connections under, from its fresh record, if DHT connections are on. @param {string} host */
  const dhtKeyOf = host => { const p = published.get(host); return dial && p?.pub && now() - p.at < PUBLISHED_FOR_MS ? p.pub : null }
  /**
   * Other places `host` might be when its stored address stops answering: what it was configured or
   * first found under (a Tailscale name, an IP), what other members told us, and its own name. A
   * laptop that moves between networks keeps an address that no beacon will ever replace.
   * @param {string} host
   */
  function otherAddrs(host) {
    const cur = addrOf(host)
    const names = allPeers().filter(r => r.alias_of === host).map(r => addrOf(r.host))
    // what the machine itself published on the DHT (signed by its key) first; what other members told
    // us last, newest first: any member can say anything, and can't crowd out the rest
    const pub = published.get(host)
    const own = pub && now() - pub.at < PUBLISHED_FOR_MS ? pub.addrs : []
    return [...new Set([...own, ...names, `${host}:${cfg.port}`, ...[...(heard.get(host) || [])].reverse()])].filter(a => a !== cur && validAddr(a))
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

  /**
   * Member `host`'s own DHT record gave these addresses (see dht.js; its signature is checked). Still
   * only hints: kept for when its address stops answering, and, if it isn't reachable now, tried in
   * turn until one proves it holds the key.
   * A record older than the one taken already (last hour's, left by a node that stopped uncleanly) is
   * ignored: its key no longer answers.
   * @param {string} host @param {string[]} addrs @param {string} [pub] @param {number} [recAt] when the record says it was made
   */
  async function learnPublished(host, addrs, pub = '', recAt = 0) {
    if (isSelf(host) || !member(host)) return
    const had = published.get(host)
    if (had && recAt < (had.recAt ?? 0) && now() - had.at < PUBLISHED_FOR_MS) return
    const list = addrs.filter(validAddr).slice(0, 4)
    published.set(host, { addrs: list, pub, at: now(), recAt })
    if (reach.get(host) === '' || list.includes(peerRow(host)?.addr ?? '')) return   // reached already where it is
    if (!cfg.routes[host]) for (const addr of list) {
      await probe(host, addr, { refresh: false })
      if (peerRow(host)?.addr === addr) return
    }
    // no address answers (it's behind another router, say): through the DHT
    if (dhtKeyOf(host)) await dhtHello(host)
  }
  /** Greet member `host` through the DHT; if that reaches it, anything waiting for it goes now. @param {string} host */
  async function dhtHello(host) {
    try {
      const d = await call(host, 'POST', '/v1/hello', helloBody(), { timeout: 2500, via: 'dht' })
      learnPeers(d.peers)
      noteVersion(host, d.version)
      if (q.wake.run(host).changes) kick()
    } catch {}
  }

  /** A member's hello to us: what it knows, and its version. @param {string} host @param {any} d */
  function greeted(host, d) {
    if (q.wake.run(host).changes) kick()
    noteDigesting(host, d)
    linksFrom(host, d)
    mergeRoster(d.records, member(host)?.fp ?? host)
    learnPeers(d.peers)
    noteVersion(host, d.version)
  }

  /** @param {string} host */
  async function hello(host) {
    try {
      let { full, body } = helloTo(host)
      let sentIds = roster.ids, sentDigest = roster.digest()   // what we held as we sent it
      /** @type {any} */
      let r
      try { r = await call(host, 'POST', '/v1/hello', body, { timeout: 2500 }) } catch (e) {
        // a node that doesn't know us yet (its roster was reset, say) needs the records that add us
        if (!(e instanceof PeerAnswered && e.peerStatus === 403 && !full)) throw e
        digesting.delete(host)
        full = true
        sentIds = roster.ids, sentDigest = roster.digest()
        r = await call(host, 'POST', '/v1/hello', helloBody(), { timeout: 2500 })
      }
      noteDigesting(host, r)
      linksFrom(host, r)
      // in step now, or as we were when we sent it (we have taken in more since: they go next time)
      if (r.digest === roster.digest()) inStep.set(host, roster.ids)
      else if (r.digest === sentDigest) inStep.set(host, sentIds)
      learnPeers(r.peers)
      noteVersion(host, r.version)
      if (q.wake.run(host).changes) kick()   // it's reachable: retry anything waiting for it now
      // it sent its whole roster (merged by now), not having ours: send what it lacks
      if (!full && Array.isArray(r.records)) {
        const records = lacking(r.records)
        if (records.length) {
          const r2 = await call(host, 'POST', '/v1/hello', { version: VERSION, digest: roster.digest(), records }, { timeout: 2500 })
          if (r2.digest === roster.digest()) inStep.set(host, roster.ids)
        }
      }
    } catch {
      peersSent.delete(host)
      inStep.delete(host)
      findMore?.()
      // nothing answers where we think it is: look for it. Each address must prove it holds the key.
      if (!cfg.routes[host]) await Promise.all(otherAddrs(host).slice(0, 4).map(addr => probe(host, addr)))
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
   * round already under way has greeted some machines before the change, and in a burst of removals
   * they heard of the later ones only by gossip. Changes made during one round share the next.
   */
  const tellAll = () => { void freshRound() }

  return {
    call, identify, resolveName, probe, notePeer, learnPeers, learnPublished, shareablePeers, greeted, helloReply, hello, helloAll, freshRound, tellAll,
    knownPeers, nameOf, notMember, contested, contestedNames, settle, reachedAt: (/** @type {string} */ h) => reachedAt.get(h),
    /** members last reached through the DHT rather than TCP */
    viaDht: () => [...viaDht],
  }
}
