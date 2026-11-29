// Team links (Natterama stage 2, first version): one of your machines linked with one of someone
// else's, so agents on the two can message each other, but only the agents each side allows, and
// supervised. Nothing of either home network is shared: not its member list, not its discovery key,
// not where its other machines are.
//
// Linking. One side runs `natter link --as bob` and reads out the code it prints (482-amber-lantern-
// quiet); the other runs `natter link <code> --as alice`. The code is stretched (scrypt) into two keys:
// one gives the HyperDHT key the first side listens on for the next 10 minutes, the other proves, inside
// the TLS connection the two then make, that each side knows the code (an HMAC of the connection's
// exporter), so a third party who answers at that key learns nothing it can use and can't pass for
// either. Each side also signs the exporter with its machine key and sends its certificate, and both
// are shown the same three words from the exporter to compare. A wrong code ends every pairing under
// way (fail closed: one guess, not a million), and a code works once.
//
// Afterwards. The first side made a secret for the link and sent it; from it each machine works out a
// HyperDHT key for itself for every hour, listens on its own, and dials the other's. Nobody without the
// secret can tell the two keys belong together, or link one hour's to the next. Inside each connection
// runs today's TLS, with the gate keyed to the link's secret (a tag for it alone, never the home
// network's key) and both machines' identity proofs; the server then knows the client as that link and
// nothing else, and only /v1/link/* answers it.
//
// Grants. What a link may do here is a list of grants this machine keeps and enforces: "may message
// <agent>", each with an end. `natter grant` and `natter revoke` change them; a revoke takes effect at
// once, as the machine that enforces a grant is the one that gave it. When an agent here messages a
// link, that link may answer that agent for a day (a reply grant), so a conversation one side started
// needs nothing more from the other. The other side is told what we allow, to show it, but that list
// decides nothing there.
//
// Supervised. A message from a link is stored as from <agent>@<name>.link: the agent sees whose it is.
// It wakes an idle session like any message (else a link would be no use), and the agent is told to answer it only,
// and check with its user before doing anything else it asks, or more carefully still if its user
// chose so (mcp.js).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import https from 'node:https'
import { fingerprint } from './cert.js'
import { proveAuth, checkAuth, gateOk } from './crypto.js'
import { authedRequest, exporterOf, StreamAgent } from './tls.js'
import { writeAtomic, errMsg, sanitizeName } from './config.js'

export const LINK_SUFFIX = '.link'
export const CODE_MS = 10 * 60_000                 // a code works this long
export const GRANT_MS = 7 * 86400_000              // a grant given without an end lasts this long
export const MAX_GRANT_MS = 90 * 86400_000
export const REPLY_MS = 86400_000                  // a link may answer an agent here that messaged it, this long
const MAX_LINKS = 64
const MAX_GRANTS = 32                              // per link, each way
const MAX_IN_PER_MIN = 60                          // messages a link may deliver here a minute
const EPOCH_MS = 3600_000
const OLD_KEY_MS = 15 * 60_000                     // last hour's key keeps taking connections this long
const NAME = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/

// 256 short words, easy to say and hear: a code is a number and three of them (about 34 bits, stretched)
export const WORDS = (
  'acid acorn actor agent alarm album alley amber anchor angle apple apron arena arrow aspen atlas ' +
  'attic autumn avenue badge bagel baker balmy bamboo banjo barley basil basket beach beacon beaver bench ' +
  'berry bicycle birch biscuit blanket blossom border bottle breeze brick bridge brook bucket buffalo bunny ' +
  'butter button cabin cactus camera canal candle canoe canyon carbon carpet carrot castle cedar cello ' +
  'chalk cherry chess chimney cider cinema circus citrus cliff clover cobalt cocoa comet copper coral ' +
  'cotton cousin crane crayon cricket crystal cube curtain cymbal daisy dancer delta denim desert diamond ' +
  'dolphin donkey dragon drum eagle easel echo eclipse elbow ember engine falcon feather fern fiddle ' +
  'fig flute forest fossil fountain fox galaxy garden garlic gecko ginger glacier globe goblet gopher ' +
  'granite grape gravel guitar habit hammock harbor harvest hazel helmet heron hollow honey horizon ' +
  'iceberg igloo indigo island ivory jacket jaguar jasmine jelly jigsaw jungle kayak kernel kettle kite ' +
  'koala ladder lagoon lantern lemon lily linen lizard lobster locket lotus lunar magnet mango maple ' +
  'marble meadow melon meteor mint mirror mitten monkey mosaic moss muffin museum nectar needle nickel ' +
  'noodle nutmeg oak oasis ocean olive onion opal orbit orchid otter oyster paddle panda paper parrot ' +
  'peach pebble pepper piano pickle pigeon pillow pine planet plum pocket pony poppy prism pumpkin ' +
  'puzzle quartz quill rabbit radish rainbow raven reef ribbon river robin rocket saddle salmon ' +
  'sapphire scarf shadow silver sketch sparrow spider spruce squash statue tiger timber tulip turtle ' +
  'tango toast tomato topaz torch tower trumpet tuba umbrella valley vanilla velvet violin wagon walnut willow'
).split(' ')
if (WORDS.length !== 256 || new Set(WORDS).size !== 256) throw new Error(`WORDS: ${WORDS.length} words, ${new Set(WORDS).size} distinct`)

/** A new code: a number and three words. */
export function newCode() {
  return [crypto.randomInt(100, 1000), ...[0, 1, 2].map(() => WORDS[crypto.randomInt(WORDS.length)])].join('-')
}
/** A code as typed (spaces or dashes, any case), or null if it isn't one. @param {unknown} s */
export function normCode(s) {
  const parts = String(s ?? '').trim().toLowerCase().split(/[\s-]+/).filter(Boolean)
  if (parts.length !== 4 || !/^[1-9]\d\d$/.test(parts[0]) || !parts.slice(1).every(w => WORDS.includes(w))) return null
  return parts.join('-')
}
/**
 * The two keys a code stands for, stretched so that guessing codes offline is slow: `seed` for the
 * HyperDHT key the first side listens on, `auth` for the proofs inside the connection.
 * @param {string} code (normalised)
 */
export function codeKeys(code) {
  const k = crypto.scryptSync(code, 'nattermatic-link-code-1', 64, { N: 1 << 15, r: 8, p: 1, maxmem: 64 << 20 })
  return { seed: k.subarray(0, 32), auth: k.subarray(32) }
}
/** One side's proof that it knows the code, for this connection. @param {Buffer} auth @param {'server'|'client'} role @param {Buffer} ekm */
export const codeProof = (auth, role, ekm) => crypto.createHmac('sha256', auth).update(`nattermatic-link-pair-1:${role}:`).update(ekm).digest('base64url')
/** The three words both sides are shown, from the connection they paired over. @param {Buffer} auth @param {Buffer} ekm */
export function confirmWords(auth, ekm) {
  const h = crypto.createHmac('sha256', auth).update('nattermatic-link-confirm-1:').update(ekm).digest()
  return [h[0], h[1], h[2]].map(b => WORDS[b]).join(' ')
}
/**
 * The seed of the HyperDHT key the machine `fp` listens on for a link in `epoch`: from the link's
 * secret, so only the two machines can work it out.
 * @param {string} secret base64 @param {number} epoch @param {string} fp
 */
export function linkKeySeed(secret, epoch, fp) {
  const k = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret, 'base64'), Buffer.alloc(0), 'nattermatic-link-key-1', 32))
  return crypto.createHmac('sha256', k).update(`${epoch}:${fp}`).digest()
}
const epochOf = (/** @type {number} */ t) => Math.floor(t / EPOCH_MS)

/** "bob" -> "bob.link"; null unless it's a name a link can have. @param {unknown} n */
export function linkHost(n) {
  const s = String(n ?? '').trim().toLowerCase().replace(/\.link$/, '')
  return NAME.test(s) ? s + LINK_SUFFIX : null
}
/** Is this the host part of a link's address? @param {unknown} h */
export const isLinkHost = h => typeof h === 'string' && h.endsWith(LINK_SUFFIX)

/** "7d", "12h", "30m", "2w" -> ms, or null. @param {unknown} s */
export function parseFor(s) {
  const m = String(s ?? '').trim().match(/^(\d+)\s*([mhdw])$/i)
  if (!m) return null
  const ms = Number(m[1]) * { m: 60_000, h: 3600_000, d: 86400_000, w: 7 * 86400_000 }[/** @type {'m'|'h'|'d'|'w'} */ (m[2].toLowerCase())]
  return ms > 0 && ms <= MAX_GRANT_MS ? ms : null
}

/**
 * @typedef {{ kind: 'message', agent: string, until: number, reply?: boolean }} Grant
 *   reply: made by this machine because an agent here messaged the link (see REPLY_MS)
 * @typedef {{
 *   name: string, fp: string, cert: string, host: string, secret: string, at: number,
 *   out: Grant[], in: Grant[], lastSeen?: number, lastError?: string,
 * }} Link
 *   name: ours for it (its address is <agent>@<name>.link); host: what it calls itself (shown only);
 *   out: what we allow it here; in: what it says it allows us there (shown only: it decides)
 */

/** Grants still in force, kept to the limits. @param {unknown} v @param {number} t @returns {Grant[]} */
function cleanGrants(v, t) {
  if (!Array.isArray(v)) return []
  /** @type {Grant[]} */
  const out = []
  for (const g of v) {
    if (g?.kind !== 'message' || typeof g.agent !== 'string' || !Number.isSafeInteger(g.until) || g.until <= t) continue
    out.push({ kind: 'message', agent: sanitizeName(g.agent), until: Math.min(g.until, t + MAX_GRANT_MS), ...(g.reply ? { reply: true } : {}) })
    if (out.length >= MAX_GRANTS) break
  }
  return out
}

/**
 * @param {{
 *   cfg: import('./types.js').Config,
 *   now?: () => number,
 *   log: (...a: unknown[]) => void,
 *   dht: () => any,
 *   taken: (host: string) => boolean,
 *   deliverIn: (env: { id: string, from: string, to: string, body: string, sent_at: number, expires_at: number }) => 'live' | 'queued' | 'full' | 'expired' | null,
 * }} o
 *   dht: the running DHT (dht.js), or null; taken: is this host already a name here (this machine, a
 *   member)?; deliverIn: store a message from a link for a session here (messages.js)
 */
export function createLinks({ cfg, now = Date.now, log, dht, taken, deliverIn }) {
  const me = cfg.identity
  const file = path.join(cfg.dir, 'links.json')
  /** @type {Link[]} */
  let links = []
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const l of Array.isArray(d?.links) ? d.links : []) {
      if (!linkHost(l?.name) || typeof l.fp !== 'string' || typeof l.cert !== 'string' || typeof l.secret !== 'string') continue
      try { if (fingerprint(l.cert) !== l.fp) continue } catch { continue }
      links.push({ name: l.name, fp: l.fp, cert: l.cert, host: String(l.host || ''), secret: l.secret, at: Number(l.at) || 0, out: cleanGrants(l.out, now()), in: cleanGrants(l.in, now()), lastSeen: Number(l.lastSeen) || 0 })
    }
  } catch {}
  /** @type {Map<string, import('node:crypto').KeyObject>} */
  const pubs = new Map()
  /** @param {Link} l */
  const pubOf = l => { let k = pubs.get(l.fp); if (!k) pubs.set(l.fp, k = new crypto.X509Certificate(l.cert).publicKey); return k }
  const save = () => writeAtomic(file, JSON.stringify({ links: links.map(({ lastError, ...l }) => l) }, null, 1) + '\n', 0o600)

  /** @param {string} host e.g. bob.link */
  const byHost = host => links.find(l => l.name + LINK_SUFFIX === host)
  /** @param {string} fp */
  const byFp = fp => links.find(l => l.fp === fp)

  // ---- listening: each link's key for the hour (and the last hour's, a while) ----
  /** @type {Map<string, { epoch: number, close: () => Promise<void> }[]>} link fp -> listeners */
  const listening = new Map()
  async function listenAll() {
    const d = dht()
    if (!d) return
    const e = epochOf(now())
    for (const l of links) {
      const ls = listening.get(l.fp) ?? []
      listening.set(l.fp, ls)
      if (!ls.some(x => x.epoch === e)) {
        try { ls.push({ epoch: e, close: await d.listen(linkKeySeed(l.secret, e, me.fp)) }) } catch (err) { log(`could not listen for ${l.name}${LINK_SUFFIX}: ${errMsg(err)}`) }
      }
      // last hour's goes after a while (the other side may still dial it, with a clock behind ours)
      for (const x of [...ls]) if (x.epoch < e && now() - e * EPOCH_MS > OLD_KEY_MS) { ls.splice(ls.indexOf(x), 1); void x.close().catch(() => {}) }
    }
    for (const [fp, ls] of listening) if (!byFp(fp)) { listening.delete(fp); for (const x of ls) void x.close().catch(() => {}) }
  }

  // ---- calling a link ----
  /**
   * A request to a link, through the DHT: its key for this hour, or (clocks disagree) the hour's either side.
   * @param {Link} l @param {string} p @param {object} body @param {number} [timeout]
   */
  async function call(l, p, body, timeout = 4000) {
    const d = dht()
    if (!d) throw new Error('the DHT is off on this machine (it needs "dht": true in config.json)')
    const e = epochOf(now())
    const connect = async () => {
      let last
      for (const ep of [e, e - 1, e + 1]) {
        const pub = d.keyPair(linkKeySeed(l.secret, ep, l.fp)).publicKey.toString('hex')
        try { return await d.dial(pub) } catch (err) { last = err; if (!/PEER_NOT_FOUND/.test(errMsg(err))) throw err }
      }
      throw last
    }
    const r = await authedRequest({
      addr: l.name + LINK_SUFFIX, connect, reuse: `link:${l.fp}`, method: 'POST', path: p, body: JSON.stringify(body),
      identity: me, accept: new Map([[l.fp, pubOf(l)]]), dks: [l.secret], timeout,
    })
    let data = null
    try { data = JSON.parse(r.text) } catch {}
    if (r.status !== 200) throw Object.assign(new Error(data?.error || `${l.name}${LINK_SUFFIX} answered ${r.status}`), { status: r.status })
    l.lastSeen = now(); l.lastError = undefined
    return data ?? {}
  }

  /** Tell a link what we allow it now (best effort: it only shows it). @param {Link} l */
  const tellGrants = l => call(l, '/v1/link/grants', { grants: l.out }).catch(e => { l.lastError = errMsg(e) })

  // ---- pairing ----
  /** @type {Map<string, { auth: Buffer, name: string, grants: Grant[], until: number, close: () => Promise<void>, done: (r: object) => void, fail: (e: Error) => void, result: Promise<object> }>} code -> pairing under way here */
  const pending = new Map()
  /** End every pairing under way here (a wrong code, or stopping). @param {string} why */
  function endPending(why) {
    for (const [code, p] of pending) { pending.delete(code); void p.close().catch(() => {}); p.fail(new Error(why)) }
  }

  /** @param {unknown} name @returns {string} the bare name */
  function checkName(name) {
    const host = linkHost(name)
    if (!host) throw httpErr(400, 'a link needs a name: --as <name> (letters, digits and dashes, up to 32), what you call the other person or machine')
    if (byHost(host) || [...pending.values()].some(p => p.name + LINK_SUFFIX === host)) throw httpErr(409, `there's already a link called ${host}`)
    if (taken(host)) throw httpErr(409, `${host} is a machine on this network`)
    if (links.length + pending.size >= MAX_LINKS) throw httpErr(429, `this machine has ${MAX_LINKS} links: remove one first (natter unlink)`)
    return host.slice(0, -LINK_SUFFIX.length)
  }
  /** @param {unknown} agents @param {number} until @returns {Grant[]} */
  const grantsFor = (agents, until) => (Array.isArray(agents) ? agents : agents ? [agents] : []).map(a => ({ kind: /** @type {const} */ ('message'), agent: sanitizeName(a), until }))

  /**
   * Start a pairing here: a code to read out, good for CODE_MS. Resolves `result` when the other side
   * comes with it.
   * @param {{ name: unknown, agents?: unknown, forMs?: unknown }} o
   */
  async function start({ name, agents, forMs }) {
    const d = dht()
    if (!d) throw httpErr(409, 'linking needs the DHT, which is off on this machine: add "dht": true to config.json, then restart the node')
    const bare = checkName(name)
    const code = newCode()
    const { seed, auth } = codeKeys(code)
    /** @type {(r: object) => void} */
    let done = () => {}
    /** @type {(e: Error) => void} */
    let fail = () => {}
    const result = new Promise((res, rej) => { done = res; fail = rej })
    result.catch(() => {})
    const close = await d.listen(seed)
    const until = now() + CODE_MS
    pending.set(code, { auth, name: bare, grants: grantsFor(agents, now() + (Number(forMs) > 0 ? Math.min(Number(forMs), MAX_GRANT_MS) : GRANT_MS)), until, close, done, fail, result })
    setTimeout(() => { const p = pending.get(code); if (p) { pending.delete(code); void p.close().catch(() => {}); p.fail(new Error('the code expired before the other side used it')) } }, CODE_MS).unref?.()
    return { code, until }
  }
  /** Wait for the pairing started with `code`. @param {unknown} code */
  async function wait(code) {
    const p = pending.get(String(code))
    if (!p) throw httpErr(404, 'no pairing under way with that code here (it was used, expired, or ended by a wrong code)')
    return p.result
  }

  /**
   * The server's side of pairing (POST /v1/link/pair, over a DHT connection only): the other side
   * proves it knows a code under way here, and both sides' details are exchanged.
   * @param {import('node:tls').TLSSocket} sock @param {unknown} proof @param {any} d
   */
  function pairIn(sock, proof, d) {
    const ekm = exporterOf(sock)
    const hit = [...pending.entries()].find(([, p]) => typeof proof === 'string' && safeEq(proof, codeProof(p.auth, 'client', ekm)))
    if (!hit) { if (pending.size) { log('a wrong link code was tried: every pairing under way here is ended'); endPending('a wrong code was tried, so this one was ended too: start again') } return null }
    const [code, p] = hit
    pending.delete(code)
    void p.close().catch(() => {})
    let fp = ''
    try { fp = fingerprint(String(d?.cert)) } catch {}
    const pub = fp ? new crypto.X509Certificate(String(d.cert)).publicKey : null
    if (!pub || fp !== d?.fp || !checkAuth(pub, 'client', ekm, d?.sig)) { p.fail(new Error('the other side\'s machine key didn\'t check out')); return null }
    if (fp === me.fp) { p.fail(new Error('that was this machine')); return null }
    if (byFp(fp)) { p.fail(new Error(`that machine is already linked, as ${byFp(fp)?.name}${LINK_SUFFIX}`)); return null }
    const secret = crypto.randomBytes(32).toString('base64')
    /** @type {Link} */
    const l = { name: p.name, fp, cert: String(d.cert), host: String(d.host || '').slice(0, 253), secret, at: now(), out: p.grants, in: cleanGrants(d.grants, now()), lastSeen: now() }
    links.push(l)
    save()
    void listenAll()
    const words = confirmWords(p.auth, ekm)
    log(`linked with ${l.host || 'a machine'} as ${l.name}${LINK_SUFFIX}`)
    p.done({ name: l.name + LINK_SUFFIX, host: l.host, words, grants: l.out })
    return { v: 1, proof: codeProof(p.auth, 'server', ekm), fp: me.fp, cert: me.cert, host: cfg.host, sig: proveAuth(me.key, 'server', ekm), secret, grants: l.out }
  }

  /**
   * The other side of pairing: find the machine listening under `code`, prove we know it, check it does.
   * @param {{ code: unknown, name: unknown, agents?: unknown, forMs?: unknown }} o
   */
  async function join({ code: raw, name, agents, forMs }) {
    const d = dht()
    if (!d) throw httpErr(409, 'linking needs the DHT, which is off on this machine: add "dht": true to config.json, then restart the node')
    const code = normCode(raw)
    if (!code) throw httpErr(400, 'that isn\'t a link code: a number and three words, like 482-amber-lantern-quiet')
    const bare = checkName(name)
    const { seed, auth } = codeKeys(code)
    const grants = grantsFor(agents, now() + (Number(forMs) > 0 ? Math.min(Number(forMs), MAX_GRANT_MS) : GRANT_MS))
    let stream
    try { stream = await d.dial(d.keyPair(seed).publicKey.toString('hex')) } catch (e) {
      throw httpErr(404, `nobody is waiting with that code (${errMsg(e)}): check it, or ask for a new one`)
    }
    const r = await pairOut(stream, ekm => ({
      headers: { 'x-agentlink-link': codeProof(auth, 'client', ekm) },
      body: { v: 1, fp: me.fp, cert: me.cert, host: cfg.host, sig: proveAuth(me.key, 'client', ekm), grants },
    }))
    const x = r.data
    let fp = ''
    try { fp = fingerprint(String(x?.cert)) } catch {}
    if (r.status !== 200 || typeof x?.proof !== 'string' || !safeEq(x.proof, codeProof(auth, 'server', r.ekm))) throw httpErr(403, 'the machine at that code didn\'t prove it knows it: nothing was linked')
    const pub = fp ? new crypto.X509Certificate(String(x.cert)).publicKey : null
    if (!pub || fp !== x.fp || !checkAuth(pub, 'server', r.ekm, x.sig) || typeof x.secret !== 'string' || Buffer.from(x.secret, 'base64').length !== 32) throw httpErr(403, 'the other machine\'s key didn\'t check out: nothing was linked')
    if (byFp(fp)) throw httpErr(409, `that machine is already linked, as ${byFp(fp)?.name}${LINK_SUFFIX}`)
    /** @type {Link} */
    const l = { name: bare, fp, cert: String(x.cert), host: String(x.host || '').slice(0, 253), secret: x.secret, at: now(), out: grants, in: cleanGrants(x.grants, now()), lastSeen: now() }
    links.push(l)
    save()
    void listenAll()
    log(`linked with ${l.host || 'a machine'} as ${l.name}${LINK_SUFFIX}`)
    return { name: l.name + LINK_SUFFIX, host: l.host, words: confirmWords(auth, r.ekm), grants: l.out, theirs: l.in }
  }

  // ---- what a link may do here ----
  /** @type {Map<string, number[]>} link fp -> when its recent messages came */
  const recent = new Map()
  /**
   * Messages a link delivers (POST /v1/link/deliver): each stored for its agent here if a grant allows
   * it, as from <agent>@<link name>.link.
   * @param {Link} l @param {unknown} msgs
   * @returns {{ results: Record<string, string>, refused: Record<string, string>, full: string[] }}
   */
  function deliver(l, msgs) {
    /** @type {Record<string, string>} */
    const results = {}
    /** @type {Record<string, string>} */
    const refused = {}
    /** @type {string[]} */
    const full = []
    const t = now()
    const times = (recent.get(l.fp) ?? []).filter(x => x > t - 60_000)
    recent.set(l.fp, times)
    l.lastSeen = t
    for (const m of Array.isArray(msgs) ? msgs.slice(0, 100) : []) {
      const id = typeof m?.id === 'string' && /^[\w-]{8,64}$/.test(m.id) ? m.id : null
      if (!id) continue
      const to = sanitizeName(m.to), from = sanitizeName(m.from)
      if (typeof m.body !== 'string' || !Number.isSafeInteger(m.sent_at) || !Number.isSafeInteger(m.expires_at)) { refused[id] = 'malformed'; continue }
      if (!l.out.some(g => g.kind === 'message' && g.agent === to && g.until > t)) { refused[id] = `not-granted: ${cfg.host} doesn't let ${l.name}${LINK_SUFFIX} message ${to}`; continue }
      if (times.length >= MAX_IN_PER_MIN) { full.push(id); continue }
      const st = deliverIn({ id, from: `${from}@${l.name}${LINK_SUFFIX}`, to: `${to}@${cfg.host}`, body: m.body, sent_at: m.sent_at, expires_at: Math.min(m.expires_at, m.sent_at + 7 * 86400_000) })
      if (st === 'full') full.push(id)
      else if (st === 'live' || st === 'queued') { results[id] = st; times.push(t) }
      else refused[id] = st === 'expired' ? 'expired' : 'rejected'
    }
    return { results, refused, full }
  }

  /** An agent here messaged link `host`: it may answer that agent for a while. @param {string} host @param {string} agent */
  function noteOutgoing(host, agent) {
    const l = byHost(host)
    if (!l) return
    const t = now(), until = t + REPLY_MS
    const g = l.out.find(x => x.kind === 'message' && x.agent === agent)
    if (g) { if (g.reply && g.until < until) { g.until = until; save() } return }
    l.out = [...cleanGrants(l.out, t), { kind: /** @type {const} */ ('message'), agent, until, reply: true }].slice(-MAX_GRANTS)
    save()
  }

  /**
   * Hand messages to link `host` (the forwarding loop and direct sends, messages.js). Envelopes from
   * agents here; what crosses is the agent names, the body and the times: the link knows who we are by
   * the connection.
   * @param {string} host @param {{ id: string, from: string, to: string, body: string, sent_at: number, expires_at: number }[]} envs
   */
  async function send(host, envs) {
    const l = byHost(host)
    if (!l) throw new Error(`${host} isn't linked with this machine (natter links)`)
    for (const e of envs) noteOutgoing(host, e.from.slice(0, e.from.lastIndexOf('@')))
    try {
      return await call(l, '/v1/link/deliver', { messages: envs.map(e => ({ id: e.id, from: e.from.slice(0, e.from.lastIndexOf('@')), to: e.to.slice(0, e.to.lastIndexOf('@')), body: e.body, sent_at: e.sent_at, expires_at: e.expires_at })) })
    } catch (e) { l.lastError = errMsg(e); throw e }
  }

  /** Allow or stop a link messaging an agent here. @param {unknown} host @param {unknown} agent @param {number | null} forMs (null: revoke) */
  function grant(host, agent, forMs) {
    const l = byHost(linkHost(host) ?? '')
    if (!l) throw httpErr(404, `no link called ${String(host)} (natter links)`)
    const a = sanitizeName(agent)
    const t = now()
    const before = l.out.length
    l.out = cleanGrants(l.out, t).filter(g => !(g.kind === 'message' && g.agent === a))
    if (forMs !== null) l.out.push({ kind: 'message', agent: a, until: t + Math.min(forMs || GRANT_MS, MAX_GRANT_MS) })
    else if (l.out.length === cleanGrants(l.out, t).length && before === l.out.length) throw httpErr(404, `${l.name}${LINK_SUFFIX} may not message ${a} here anyway`)
    save()
    void tellGrants(l)
    return { name: l.name + LINK_SUFFIX, grants: l.out }
  }

  /** End a link; the other side is told if it can be reached. @param {unknown} host */
  async function remove(host) {
    const l = byHost(linkHost(host) ?? '')
    if (!l) throw httpErr(404, `no link called ${String(host)} (natter links)`)
    await call(l, '/v1/link/bye', {}, 3000).catch(() => {})
    return drop(l, false)
  }
  /** @param {Link} l @param {boolean} told the other side ended it */
  function drop(l, told) {
    links = links.filter(x => x !== l)
    save()
    void listenAll()
    log(`${told ? `${l.name}${LINK_SUFFIX} ended its link` : `ended the link with ${l.name}${LINK_SUFFIX}`}`)
    return { name: l.name + LINK_SUFFIX }
  }

  /** For the node's gate: the link whose secret this tag is for, if any. @param {Buffer} ekm @param {unknown} header */
  const gate = (ekm, header) => links.find(l => gateOk([l.secret], ekm, header)) ?? null

  const timer = setInterval(() => { void listenAll() }, 60_000)
  timer.unref?.()

  return {
    start, wait, join, pairIn, deliver, send, grant, remove, gate,
    /** The link ended it from its side (POST /v1/link/bye). @param {Link} l */
    ended: (/** @type {Link} */ l) => drop(l, true), noteOutgoing, listenAll,
    byFp, byHost, pubOf,
    has: (/** @type {string} */ host) => !!byHost(host),
    hosts: () => links.map(l => l.name + LINK_SUFFIX),
    tellGrants,
    /** For `natter links` and status: no secrets. */
    list: () => links.map(l => ({ name: l.name + LINK_SUFFIX, host: l.host, fp: l.fp, since: l.at, lastSeen: l.lastSeen || null, lastError: l.lastError || null, out: cleanGrants(l.out, now()), in: cleanGrants(l.in, now()) })),
    /** A link told us what it allows us. @param {Link} l @param {unknown} grants */
    theirGrants(l, grants) { l.in = cleanGrants(grants, now()); save() },
    async stop() {
      clearInterval(timer)
      endPending('this machine\'s node is stopping')
      for (const ls of listening.values()) for (const x of ls) await x.close().catch(() => {})
      listening.clear()
    },
  }
}

/** Constant-time comparison of two strings. @param {string} a @param {string} b */
function safeEq(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}
/** @param {number} status @param {string} message */
function httpErr(status, message) { return Object.assign(new Error(message), { status }) }

/**
 * One request over a fresh stream (pairing): TLS on it, then POST /v1/link/pair with what `make`
 * builds from the connection's exporter. The agent runs TLS over the stream it's given and dials nothing.
 * @param {import('node:stream').Duplex} stream
 * @param {(ekm: Buffer) => { headers: Record<string, string>, body: object }} make
 * @returns {Promise<{ status: number, data: any, ekm: Buffer }>}
 */
function pairOut(stream, make) {
  return new Promise((resolve, reject) => {
    const agent = new StreamAgent({ keepAlive: false, maxSockets: 1, rejectUnauthorized: false, minVersion: 'TLSv1.3' }, stream)
    /** @type {Buffer | null} */
    let ekm = null
    const finish = (/** @type {Error | null} */ e, /** @type {any} */ v = null) => { clearTimeout(timer); agent.destroy(); if (e) reject(e); else resolve(v) }
    const req = https.request({ host: 'localhost', port: 1, servername: '', agent, method: 'POST', path: '/v1/link/pair', timeout: 15_000 }, res => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', c => { buf += c; if (buf.length > 64 << 10) res.destroy() })
      res.on('end', () => { let data = null; try { data = JSON.parse(buf) } catch {} finish(null, { status: res.statusCode || 0, data, ekm }) })
      res.on('error', e => finish(e))
    })
    const timer = setTimeout(() => req.destroy(new Error('the other machine didn\'t answer in time')), 15_000)
    req.on('error', e => finish(e))
    req.on('socket', s => s.once('secureConnect', () => {
      try {
        ekm = exporterOf(/** @type {import('node:tls').TLSSocket} */ (s))
        const { headers, body } = make(ekm)
        const text = JSON.stringify(body)
        for (const [k, v] of Object.entries({ ...headers, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) })) req.setHeader(k, v)
        req.end(text)
      } catch (e) { req.destroy(/** @type {Error} */ (e)) }
    }))
  })
}
