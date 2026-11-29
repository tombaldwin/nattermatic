// Team links (Natterama stage 2): your network linked with someone else's, so agents on your machines
// and on theirs can message each other, but only the agents each side allows, and supervised. A link
// joins two networks, not two machines: any of your machines can use it, a machine you remove is cut
// off from every link at once, and a machine you invite again is back on them, with nothing more to do.
//
// Linking. On one of your machines `natter link --as bob` prints a code to read out (482-amber-lantern-
// quiet); on one of theirs, `natter link <code> --as alice`. The code is stretched (scrypt) into two
// keys: one gives the HyperDHT key the first machine listens on for 10 minutes, the other the proofs,
// inside the TLS connection the two then make, that each side knows the code (an HMAC of the
// connection's exporter). Each machine also signs the exporter with its machine key and sends its
// certificate and its network's member list, and both people are shown the same three words to
// compare. A wrong code ends every pairing under way (fail closed: one guess, not a million), and a
// code works once.
//
// The link key. Each network has its own share of a link's key, worked out from its current home
// discovery key (so every machine of the network can work it out, and only they): side =
// HMAC(dk, link id). The two shares, swapped when the link is made, combine into the link key K, from
// which every machine of either network has a HyperDHT key of its own for each hour (it listens on
// it; the other network's machines dial it), and which opens the link's gate. Nothing is published:
// knowing K and the other network's member list is enough to dial any of its machines. A removal at
// home brings a new discovery key, so a new share and a new K, which the removed machine can't work
// out. The machines that stay tell the other network the new share at once (dialling it under the
// old K, which it still listens on), with the member list that now leaves the machine out.
//
// Who's who. Each network keeps a copy of the other's member list (signed records, checked as its own
// are), brought up to date over the link whenever the two differ. A connection under K must prove the
// machine key of a current member of the linked network, on that connection, and then may use
// /v1/link/* only: it is never a member here.
//
// Shared at home. What a network knows about its links (their names here, the other side's share, the
// grants each way) goes from machine to machine with the usual hellos (see peers.js, linkSync); each
// machine keeps its own copy of the other networks' member lists.
//
// Grants. What a link may do here is a list of grants: "may message <agent> on <machine>" and "may
// claim lease <resource> on <machine>", each with an end. A linked machine's lease is kept by the
// resource's machine as any other (leases.js), held by <agent>@<its machine>.<name>.link; notices about
// it go back as messages from leases@, which the claim lets through (as a reply grant would). `natter grant` and `natter revoke` change them; the machine that delivers checks every
// message, so a revoke takes effect as soon as that machine has heard of it. When an agent here
// messages a link, that link may answer that agent for a day (a reply grant).
//
// Supervised. A message from a link is stored as from <agent>@<machine>.<name>.link, so the agent sees
// whose it is, and the agent is told to answer it, and check with its user before doing anything else
// it asks, or more carefully still if its user chose so (mcp.js). It wakes the agent as any message does.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import https from 'node:https'
import { fingerprint } from './cert.js'
import { proveAuth, checkAuth, gateOk, sha256 } from './crypto.js'
import { authedRequest, exporterOf, StreamAgent } from './tls.js'
import { Roster, MAX_ROSTER_BYTES } from './roster.js'
import { writeAtomic, errMsg, sanitizeName, NODE_NAMES } from './config.js'
import { parseResource } from './leases.js'

export const LINK_SUFFIX = '.link'
export const CODE_MS = 10 * 60_000                 // a code works this long
export const GRANT_MS = 7 * 86400_000              // a grant given without an end lasts this long
export const MAX_GRANT_MS = 90 * 86400_000
export const REPLY_MS = 86400_000                  // a link may answer an agent here that messaged it, this long
const MAX_LINKS = 64
const MAX_GRANTS = 256                             // per link, each way (for all of a network's machines)
const MAX_IN_PER_MIN = 60                          // messages a link may deliver to one machine here a minute
const EPOCH_MS = 3600_000
const HELLO_EVERY = 10 * 60_000                    // each machine greets each link this often (more on a change)
const TOMBSTONE_MS = 30 * 86400_000                // an ended link is remembered (so every machine here hears) this long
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
 * HyperDHT key the first machine listens on, `auth` for the proofs inside the connection.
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
/** A network's share of a link's key, from its discovery key. @param {string} dk @param {string} id */
export const sideOf = (dk, id) => crypto.createHmac('sha256', Buffer.from(dk, 'base64')).update(`nattermatic-link-side-1:${id}`).digest('base64')
/**
 * The link key, from both networks' shares, in an order both work out the same (by network id).
 * @param {string} id @param {string} netA @param {string} sideA @param {string} netB @param {string} sideB
 */
export function linkKey(id, netA, sideA, netB, sideB) {
  const [x, y] = netA < netB ? [sideA, sideB] : [sideB, sideA]
  return crypto.createHmac('sha256', Buffer.from(id, 'base64url')).update(`nattermatic-link-key-2:${x}:${y}`).digest('base64')
}
/** The seed of the HyperDHT key machine `fp` listens on for a link in `epoch`. @param {string} k link key @param {number} epoch @param {string} fp */
export function machineSeed(k, epoch, fp) {
  const h = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(k, 'base64'), Buffer.alloc(0), 'nattermatic-link-dht-2', 32))
  return crypto.createHmac('sha256', h).update(`${epoch}:${fp}`).digest()
}
const epochOf = (/** @type {number} */ t) => Math.floor(t / EPOCH_MS)
/** A machine's name in a link address: its member name, less ".local". @param {string} host */
export const machineLabel = host => host.replace(/\.local$/, '')

/** "bob" -> "bob.link"; null unless it's a name a link can have. @param {unknown} n */
export function linkHost(n) {
  const s = String(n ?? '').trim().toLowerCase().replace(/\.link$/, '')
  return NAME.test(s) ? s + LINK_SUFFIX : null
}

/** "7d", "12h", "30m", "2w" -> ms, or null. @param {unknown} s */
export function parseFor(s) {
  const m = String(s ?? '').trim().match(/^(\d+)\s*([mhdw])$/i)
  if (!m) return null
  const ms = Number(m[1]) * { m: 60_000, h: 3600_000, d: 86400_000, w: 7 * 86400_000 }[/** @type {'m'|'h'|'d'|'w'} */ (m[2].toLowerCase())]
  return ms > 0 && ms <= MAX_GRANT_MS ? ms : null
}

/**
 * What a network knows about one of its links, shared between its machines.
 * @typedef {{ until: number, reply?: boolean, updated: number }} Grant  until 0: revoked (kept so the revoke spreads)
 * @typedef {{
 *   net: string, id: string, name: string, paired: string, pairedCert: string, at: number, updated: number, by: string, removed?: boolean,
 *   side: string, sideN: number,
 *   out: Record<string, Grant>,
 *   in: { list: { kind: 'message' | 'lease', agent: string, host: string, until: number }[], updated: number },
 * }} Link
 *   net: the other network; id: the link's (both networks'); name: ours for it; paired: the fp of the
 *   machine of theirs it was made with (what <agent>@<name>.link reaches), and its certificate (so any
 *   machine here can reach it, and from it the rest, before it has a copy of their list); updated/by: when and by
 *   which machine name, paired or removed last changed; side/sideN: their share of the key, and which
 *   of their discovery keys it's from (the count, so a newer one wins); out: what we allow it, by
 *   <agent>@<our machine>; in: what it says it allows us (shown only: it decides)
 */

/** @param {any} g @param {number} t @returns {Grant | null} */
const cleanGrant = (g, t) => Number.isSafeInteger(g?.until) && Number.isSafeInteger(g?.updated) && g.updated <= t + 86400_000
  ? { until: Math.min(Math.max(g.until, 0), t + MAX_GRANT_MS), updated: g.updated, ...(g.reply ? { reply: true } : {}) } : null
const GRANT_KEY = /^(?:[a-z0-9._-]{1,48}|lease:[a-z0-9._:/+-]{1,200})@[a-z0-9.-]{1,253}$/
/** A grant's key: what it's for (an agent, or `lease:` and a resource) on one of our machines. @param {'message' | 'lease'} kind @param {string} what @param {string} host */
const grantKey = (kind, what, host) => `${kind === 'lease' ? 'lease:' : ''}${what}@${host}`
/** @param {string} k @returns {{ kind: 'message' | 'lease', agent: string, host: string }} agent: the agent, or the resource */
function fromKey(k) {
  const at = k.lastIndexOf('@'), what = k.slice(0, at)
  return { kind: what.startsWith('lease:') ? 'lease' : 'message', agent: what.replace(/^lease:/, ''), host: k.slice(at + 1) }
}
/** A resource name as leases.js makes it, or null. @param {unknown} r */
const resourceName = r => { try { return parseResource(String(r ?? '').split('@')[0], 'x.local').name } catch { return null } }

/** A link as another machine of ours told it, or null if it isn't one. @param {any} l @param {number} t @returns {Link | null} */
function cleanLink(l, t) {
  if (typeof l?.net !== 'string' || !/^[\w+/=-]{20,64}$/.test(l.net) || typeof l.id !== 'string' || !/^[\w-]{16,64}$/.test(l.id)) return null
  if (!linkHost(l.name) || typeof l.paired !== 'string' || typeof l.side !== 'string' || !Number.isSafeInteger(l.sideN) || typeof l.pairedCert !== 'string') return null
  try { if (fingerprint(l.pairedCert) !== l.paired) return null } catch { return null }
  /** @type {Record<string, Grant>} */
  const out = {}
  for (const [k, g] of Object.entries(l.out && typeof l.out === 'object' ? l.out : {}).slice(0, MAX_GRANTS)) { const c = cleanGrant(g, t); if (c && GRANT_KEY.test(k)) out[k] = c }
  const list = (Array.isArray(l.in?.list) ? l.in.list : []).slice(0, MAX_GRANTS).filter((/** @type {any} */ g) => typeof g?.agent === 'string' && typeof g.host === 'string' && Number.isSafeInteger(g.until))
    .map((/** @type {any} */ g) => ({ kind: /** @type {'message' | 'lease'} */ (g.kind === 'lease' ? 'lease' : 'message'), agent: g.kind === 'lease' ? resourceName(g.agent) ?? 'x' : sanitizeName(g.agent), host: String(g.host).toLowerCase().slice(0, 253), until: g.until }))
  return {
    net: l.net, id: l.id, name: String(linkHost(l.name)).slice(0, -LINK_SUFFIX.length), paired: l.paired, pairedCert: l.pairedCert, at: Number(l.at) || 0,
    updated: Number(l.updated) || 0, by: String(l.by || ''), ...(l.removed ? { removed: true } : {}),
    side: l.side, sideN: l.sideN, out, in: { list, updated: Number(l.in?.updated) || 0 },
  }
}

/**
 * @param {{
 *   cfg: import('./types.js').Config,
 *   roster: import('./roster.js').Roster,
 *   now?: () => number,
 *   log: (...a: unknown[]) => void,
 *   dht: () => any,
 *   taken: (host: string) => boolean,
 *   deliverIn: (env: { id: string, from: string, to: string, body: string, sent_at: number, expires_at: number }) => 'live' | 'queued' | 'full' | 'expired' | null,
 *   changed?: () => void,
 *   leaseIn?: (holderHost: string, d: Record<string, unknown>) => object,
 *   sidsHolding?: (authority: string) => string[],
 * }} o
 *   roster: this network's; dht: the running DHT (dht.js), or null; taken: is this host already a name
 *   here?; deliverIn: store a message from a link for a session here (messages.js); changed: what we
 *   know about links changed (the next hellos carry it); leaseIn: a lease request from a linked machine,
 *   held under its link address (lease-api.js remoteLease); sidsHolding: the sessions here, live, that
 *   hold leases on that authority's resources (what it may ask, to know a holder has gone)
 */
export function createLinks({ cfg, roster, now = Date.now, log, dht, taken, deliverIn, changed = () => {}, leaseIn = () => { throw httpErr(501, 'no leases here') }, sidsHolding = () => [] }) {
  const me = cfg.identity
  const file = path.join(cfg.dir, 'links.json')
  const copiesDir = path.join(cfg.dir, 'links')
  /** @type {Map<string, Link>} their network -> link */
  const links = new Map()
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const raw of Array.isArray(d?.links) ? d.links : []) { const l = cleanLink(raw, now()); if (l) links.set(l.net, l) }
  } catch {}
  /** @type {Map<string, { lastSeen: number, lastError: string }>} their network -> how it went last (this machine's) */
  const health = new Map()
  const save = () => { writeAtomic(file, JSON.stringify({ links: [...links.values()] }, null, 1) + '\n', 0o600); changed() }

  // ---- the other networks' member lists (this machine's copies) ----
  /** @type {Map<string, Roster>} */
  const copies = new Map()
  /** @param {string} net */
  const copyFile = net => path.join(copiesDir, `${sha256(net).slice(0, 22)}.json`)
  /** Our copy of a network's member list (empty if we have none yet). @param {string} net */
  function copyOf(net) {
    let r = copies.get(net)
    if (r) return r
    try {
      const d = JSON.parse(fs.readFileSync(copyFile(net), 'utf8'))
      if (d?.net === net && Array.isArray(d.records)) r = new Roster({ net, records: d.records })
    } catch {}
    r ??= new Roster({ net, records: [] })
    copies.set(net, r)
    return r
  }
  /** Take in records of network `net`'s member list (checked as our own are). Returns whether anything changed. @param {string} net @param {unknown} records */
  function mergeCopy(net, records) {
    if (!Array.isArray(records) || JSON.stringify(records).length > MAX_ROSTER_BYTES) return false
    const r = copyOf(net)
    if (!r.merge(records)) return false
    fs.mkdirSync(copiesDir, { recursive: true, mode: 0o700 })
    writeAtomic(copyFile(net), JSON.stringify({ net, records: r.records }) + '\n', 0o600)
    return true
  }

  // ---- names and keys ----
  /** @param {Link} l */
  const live = l => !l.removed
  /** @param {string} host e.g. bob.link or desk.bob.link -> the link, and the machine of theirs it names */
  function resolve(host) {
    if (!host.endsWith(LINK_SUFFIX)) return null
    const parts = host.slice(0, -LINK_SUFFIX.length).split('.')
    const name = parts.pop() ?? ''
    const l = [...links.values()].find(x => live(x) && x.name === name)
    if (!l) return null
    const copy = copyOf(l.net)
    if (!parts.length) { const m = copy.members.get(l.paired); return { link: l, fp: l.paired, host: m?.host ?? pairedHost(l) } }
    const label = parts.join('.')
    const m = [...copy.members.values()].find(x => machineLabel(x.host) === label)
    return { link: l, fp: m?.fp ?? '', host: m?.host ?? '' }
  }
  /** The member name of the machine a link was made with, before we have their list: from its certificate's subject, or none. @param {Link} l */
  const pairedHost = l => copyOf(l.net).members.get(l.paired)?.host ?? ''
  /** The key machine `fp` of a link proves: from our copy of their list, or the certificate of the one we paired with. @param {Link} l @param {string} fp */
  const machineKey = (l, fp) => copyOf(l.net).members.get(fp)?.publicKey ?? (fp === l.paired && !copyOf(l.net).members.size ? new crypto.X509Certificate(l.pairedCert).publicKey : null)
  /** @param {Link} l @param {string} theirHost */
  const addrOf = (l, theirHost) => `${machineLabel(theirHost)}.${l.name}${LINK_SUFFIX}`
  /** Our share of a link's key: from our current discovery key, or one still in grace. @param {Link} l @param {string} [dk] */
  const ourSide = (l, dk = roster.dk) => sideOf(dk, l.id)
  /** @param {Link} l @param {string} [dk] */
  const keyOf = (l, dk = roster.dk) => linkKey(l.id, cfg.net, ourSide(l, dk), l.net, l.side)

  // ---- listening: each link's key for this machine, this hour (and the last, a while) ----
  /** @type {Map<string, { key: string, epoch: number, close: () => Promise<void> }[]>} their network -> listeners */
  const listening = new Map()
  let listenBusy = false
  async function listenAll() {
    const d = dht()
    if (!d || listenBusy || !roster.dk) return
    listenBusy = true
    try {
      const e = epochOf(now())
      for (const l of links.values()) {
        const ls = listening.get(l.net) ?? []
        listening.set(l.net, ls)
        const k = live(l) ? keyOf(l) : ''
        if (k && !ls.some(x => x.key === k && x.epoch === e)) {
          try { ls.push({ key: k, epoch: e, close: await d.listen(machineSeed(k, e, me.fp)) }) } catch (err) { log(`could not listen for ${l.name}${LINK_SUFFIX}: ${errMsg(err)}`) }
        }
        // another key (a removal here or there, or the link ended): at once; last hour's: after 15 minutes
        for (const x of [...ls]) {
          if (x.key !== k || (x.epoch < e && now() - e * EPOCH_MS > 15 * 60_000)) { ls.splice(ls.indexOf(x), 1); void x.close().catch(() => {}) }
        }
      }
    } finally { listenBusy = false }
  }

  // ---- calling a machine of a linked network ----
  /**
   * A request to machine `fp` of a linked network, through the DHT, under the link key. If that machine
   * isn't found under it, the keys from our discovery keys still in grace are tried: after a removal
   * here, the other network listens under the old key until we tell it our new share.
   * @param {Link} l @param {string} fp @param {string} p @param {object} body @param {number} [timeout]
   */
  async function callOnce(l, fp, p, body, timeout = 4000) {
    const d = dht()
    if (!d) throw new Error('the DHT is off on this machine (it needs "dht": true in config.json)')
    const key = machineKey(l, fp)
    if (!key) throw new Error(`no machine of ${l.name}${LINK_SUFFIX} with that key (its member list here may be behind)`)
    const m = { host: copyOf(l.net).members.get(fp)?.host ?? 'its machine', publicKey: key }
    const e = epochOf(now())
    const keys = [...new Set([roster.dk, ...roster.gateDks(now()).reverse()].filter(Boolean).map(dk => keyOf(l, dk)))]
    let last
    for (const k of keys) {
      const connect = async () => {
        let err
        for (const ep of [e, e - 1, e + 1]) {
          try { return await d.dial(d.keyPair(machineSeed(k, ep, fp)).publicKey.toString('hex')) } catch (x) { err = x; if (!/PEER_NOT_FOUND/.test(errMsg(x))) throw x }
        }
        throw err
      }
      try {
        const r = await authedRequest({
          addr: addrOf(l, m.host), connect, reuse: `link:${l.net}:${fp}:${k.slice(0, 8)}`, method: 'POST', path: p, body: JSON.stringify(body),
          identity: me, accept: new Map([[fp, m.publicKey]]), dks: [k], timeout,
        })
        let data = null
        try { data = JSON.parse(r.text) } catch {}
        if (r.status !== 200) throw Object.assign(new Error(data?.error || `${addrOf(l, m.host)} answered ${r.status}`), { status: r.status, code: data?.code })
        health.set(l.net, { lastSeen: now(), lastError: '' })
        return data ?? {}
      } catch (x) { last = x; if (!/PEER_NOT_FOUND/.test(errMsg(x))) break }
    }
    health.set(l.net, { lastSeen: health.get(l.net)?.lastSeen ?? 0, lastError: errMsg(last) })
    throw last
  }
  /** callOnce, telling it our member list first if it doesn't know this machine yet. @param {Link} l @param {string} fp @param {string} p @param {object} body @param {number} [timeout] */
  async function call(l, fp, p, body, timeout) {
    try { return await callOnce(l, fp, p, body, timeout) } catch (e) {
      if (/** @type {any} */ (e)?.code !== 'link-unknown-member') throw e
      await callOnce(l, fp, '/v1/link/roster', { records: roster.records }, timeout)
      return callOnce(l, fp, p, body, timeout)
    }
  }

  /** @param {Link} l @returns {{ kind: 'message' | 'lease', agent: string, host: string, until: number }[]} */
  const grantsOut = l => Object.entries(l.out).filter(([, g]) => g.until > now()).map(([k, g]) => ({ ...fromKey(k), until: g.until }))
  /** What we say in a link hello: our share, our member list's digest, our copy's of theirs, and what we allow. @param {Link} l */
  const helloBody = l => ({ side: ourSide(l), sideN: roster.dks.length, digest: roster.digest(), have: copyOf(l.net).digest(), grants: grantsOut(l) })

  /** Their share, as they told it: kept if it's from a newer discovery key of theirs. @param {Link} l @param {unknown} side @param {unknown} n */
  function theirSide(l, side, n) {
    if (typeof side !== 'string' || Buffer.from(side, 'base64').length !== 32 || !Number.isSafeInteger(n)) return false
    if (/** @type {number} */ (n) < l.sideN || (n === l.sideN && side === l.side)) return false
    l.side = side; l.sideN = /** @type {number} */ (n)
    return true
  }
  /** @param {Link} l @param {unknown} list */
  function theirGrants(l, list) {
    const c = cleanLink({ ...l, in: { list, updated: now() } }, now())
    if (!c || JSON.stringify(c.in.list) === JSON.stringify(l.in.list)) return false
    l.in = c.in
    return true
  }

  /**
   * Greet machine `fp` of a link (or the one it was made with): swap shares, grants, and member lists
   * where they differ.
   * @param {Link} l @param {string} [fp]
   */
  async function greet(l, fp = l.paired) {
    const r = await call(l, fp, '/v1/link/hello', helloBody(l))
    let dirty = theirSide(l, r.side, r.sideN)
    dirty = theirGrants(l, r.grants) || dirty
    if (Array.isArray(r.records)) mergeCopy(l.net, r.records)
    if (r.need) await call(l, fp, '/v1/link/roster', { records: roster.records })
    if (dirty) { save(); void listenAll() }
    return r
  }
  /** Greet every live link now (a removal here: tell them at once, every machine of theirs we know). @param {boolean} [all] */
  async function greetAll(all = false) {
    await Promise.all([...links.values()].filter(live).map(async l => {
      const fps = all ? [...copyOf(l.net).members.keys()] : [l.paired]
      for (const fp of fps.slice(0, 32)) await greet(l, fp).catch(() => {})
    }))
  }

  // ---- pairing ----
  /** @type {Map<string, { auth: Buffer, name: string, agents: string[], resources: string[], forMs: number, close: () => Promise<void>, done: (r: object) => void, fail: (e: Error) => void, result: Promise<object> }>} code -> pairing under way here */
  const pending = new Map()
  /** End every pairing under way here (a wrong code, or stopping). @param {string} why */
  function endPending(why) {
    for (const [code, p] of pending) { pending.delete(code); void p.close().catch(() => {}); p.fail(new Error(why)) }
  }
  /** @param {unknown} name @returns {string} the bare name */
  function checkName(name) {
    const host = linkHost(name)
    if (!host) throw httpErr(400, 'a link needs a name: --as <name> (letters, digits and dashes, up to 32), what you call the other person or network')
    const bare = host.slice(0, -LINK_SUFFIX.length)
    if ([...links.values()].some(l => live(l) && l.name === bare) || [...pending.values()].some(p => p.name === bare)) throw httpErr(409, `there's already a link called ${host}`)
    if (taken(host)) throw httpErr(409, `${host} is a machine on this network`)
    if ([...links.values()].filter(live).length + pending.size >= MAX_LINKS) throw httpErr(429, `this network has ${MAX_LINKS} links: end one first (natter unlink)`)
    return bare
  }
  /** @param {unknown} agents @returns {string[]} */
  const agentList = agents => (Array.isArray(agents) ? agents : agents ? [agents] : []).map(a => sanitizeName(a)).slice(0, 16)
  /** @param {unknown} rs @returns {string[]} */
  const resourceList = rs => (Array.isArray(rs) ? rs : rs ? [rs] : []).map(resourceName).filter(r => r !== null).slice(0, 16)
  /** Grants for agents (messages) and resources (leases) on this machine. @param {string[]} agents @param {string[]} resources @param {number} forMs @returns {Record<string, Grant>} */
  const grantsFor = (agents, resources, forMs) => {
    const g = () => ({ until: now() + (forMs > 0 ? Math.min(forMs, MAX_GRANT_MS) : GRANT_MS), updated: now() })
    return Object.fromEntries([...agents.map(a => [grantKey('message', a, cfg.host), g()]), ...resources.map(r => [grantKey('lease', r, cfg.host), g()])])
  }
  const noDht = () => httpErr(409, 'linking needs the DHT, which is off on this machine: add "dht": true to config.json, then restart the node')

  /**
   * Start a pairing here: a code to read out, good for CODE_MS. `wait` resolves when the other side
   * comes with it.
   * @param {{ name: unknown, agents?: unknown, resources?: unknown, forMs?: unknown }} o
   */
  async function start({ name, agents, resources, forMs }) {
    const d = dht()
    if (!d) throw noDht()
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
    pending.set(code, { auth, name: bare, agents: agentList(agents), resources: resourceList(resources), forMs: Number(forMs) || 0, close, done, fail, result })
    setTimeout(() => { const p = pending.get(code); if (p) { pending.delete(code); void p.close().catch(() => {}); p.fail(new Error('the code expired before the other side used it')) } }, CODE_MS).unref?.()
    return { code, until: now() + CODE_MS }
  }
  /** Wait for the pairing started with `code`. @param {unknown} code */
  async function wait(code) {
    const p = pending.get(String(code))
    if (!p) throw httpErr(404, 'no pairing under way with that code here (it was used, expired, or ended by a wrong code)')
    return p.result
  }

  /**
   * The pairing under way that this connection's proof is for, before anything else is read: a wrong
   * proof ends every pairing under way.
   * @param {import('node:tls').TLSSocket} sock @param {unknown} proof
   */
  function pairProof(sock, proof) {
    const ekm = exporterOf(sock)
    const hit = [...pending.entries()].find(([, p]) => typeof proof === 'string' && safeEq(proof, codeProof(p.auth, 'client', ekm)))
    if (!hit) { if (pending.size) { log('a wrong link code was tried: every pairing under way here is ended'); endPending('a wrong code was tried, so this one was ended too: start again') } return null }
    pending.delete(hit[0])
    void hit[1].close().catch(() => {})
    return { ...hit[1], ekm }
  }

  /**
   * Check the other side's machine and member list, as sent in pairing: its certificate, its signature
   * over this connection, and that it's a member of the network it names (by that network's records).
   * @param {any} d @param {Buffer} ekm @param {'client'|'server'} role
   */
  function checkPeer(d, ekm, role) {
    let fp = ''
    try { fp = fingerprint(String(d?.cert)) } catch {}
    const pub = fp ? new crypto.X509Certificate(String(d.cert)).publicKey : null
    if (!pub || fp !== d?.fp || !checkAuth(pub, role, ekm, d?.sig)) return 'its machine key didn\'t check out'
    if (typeof d.net !== 'string' || d.net === cfg.net) return d?.net === cfg.net ? 'it is a machine of this network' : 'it named no network'
    if (!Array.isArray(d.records) || JSON.stringify(d.records).length > MAX_ROSTER_BYTES) return 'its member list is missing or too big'
    const r = new Roster({ net: d.net, records: [] })
    r.merge(d.records)
    if (!r.members.has(fp)) return 'it isn\'t a member of the network it names'
    return null
  }

  /**
   * A new link (or one that ended, made again: its grants each way start afresh).
   * @param {{ net: string, id: string, name: string, paired: string, pairedCert: string, side: string, sideN: number, out: Record<string, Grant>, theirs: unknown, records: unknown }} o
   */
  function made({ net, id, name, paired, pairedCert, side, sideN, out, theirs, records }) {
    /** @type {Link} */
    const l = { net, id, name, paired, pairedCert, at: now(), updated: now(), by: me.fp, side, sideN, out, in: { list: [], updated: now() } }
    theirGrants(l, theirs)
    copies.delete(net)
    try { fs.rmSync(copyFile(net), { force: true }) } catch {}
    mergeCopy(net, records)
    links.set(net, l)
    save()
    void listenAll()
    return l
  }

  /**
   * The server's side of pairing (POST /v1/link/pair, over a DHT connection only), once pairProof found
   * the pairing: check the other side, make the link, answer with ours.
   * @param {NonNullable<ReturnType<typeof pairProof>>} p @param {any} d
   */
  function pairIn(p, d) {
    const why = checkPeer(d, p.ekm, 'client')
    const old = typeof d?.net === 'string' ? links.get(d.net) : undefined
    if (why || (old && live(old)) || typeof d.id !== 'string' || !/^[\w-]{16,64}$/.test(d.id) || typeof d.side !== 'string' || !Number.isSafeInteger(d.sideN)) {
      p.fail(new Error(why ? `the other side didn't check out: ${why}` : old && live(old) ? `that network is already linked, as ${old.name}${LINK_SUFFIX}` : 'the other side sent a link we can\'t use'))
      return null
    }
    const l = made({ net: d.net, id: d.id, name: p.name, paired: d.fp, pairedCert: String(d.cert), side: d.side, sideN: d.sideN, out: grantsFor(p.agents, p.resources, p.forMs), theirs: d.grants, records: d.records })
    const host = String(d.host || '').slice(0, 253)
    log(`linked with ${host || 'a machine'}'s network as ${l.name}${LINK_SUFFIX}`)
    p.done({ name: l.name + LINK_SUFFIX, host, words: confirmWords(p.auth, p.ekm), grants: grantsOut(l) })
    return { v: 2, proof: codeProof(p.auth, 'server', p.ekm), fp: me.fp, cert: me.cert, host: cfg.host, sig: proveAuth(me.key, 'server', p.ekm), net: cfg.net, records: roster.records, side: ourSide(l), sideN: roster.dks.length, grants: grantsOut(l) }
  }

  /**
   * The other side of pairing: find the machine listening under `code`, prove we know it, check it does.
   * @param {{ code: unknown, name: unknown, agents?: unknown, resources?: unknown, forMs?: unknown }} o
   */
  async function join({ code: raw, name, agents, resources, forMs }) {
    const d = dht()
    if (!d) throw noDht()
    const code = normCode(raw)
    if (!code) throw httpErr(400, 'that isn\'t a link code: a number and three words, like 482-amber-lantern-quiet')
    const bare = checkName(name)
    const { seed, auth } = codeKeys(code)
    const id = crypto.randomBytes(16).toString('base64url')
    const out = grantsFor(agentList(agents), resourceList(resources), Number(forMs) || 0)
    const offered = Object.entries(out).map(([k, g]) => ({ ...fromKey(k), until: g.until }))
    let stream
    try { stream = await d.dial(d.keyPair(seed).publicKey.toString('hex')) } catch (e) {
      throw httpErr(404, `nobody is waiting with that code (${errMsg(e)}): check it, or ask for a new one`)
    }
    const r = await pairOut(stream, ekm => ({
      headers: { 'x-agentlink-link': codeProof(auth, 'client', ekm) },
      body: { v: 2, fp: me.fp, cert: me.cert, host: cfg.host, sig: proveAuth(me.key, 'client', ekm), net: cfg.net, records: roster.records, id, side: sideOf(roster.dk, id), sideN: roster.dks.length, grants: offered },
    }))
    const x = r.data
    if (r.status !== 200 || typeof x?.proof !== 'string' || !safeEq(x.proof, codeProof(auth, 'server', r.ekm))) throw httpErr(403, 'the machine at that code didn\'t prove it knows it: nothing was linked')
    const why = checkPeer(x, r.ekm, 'server')
    if (why) throw httpErr(403, `the other machine didn't check out (${why}): nothing was linked`)
    const old = links.get(x.net)
    if (old && live(old)) throw httpErr(409, `that network is already linked, as ${old.name}${LINK_SUFFIX}`)
    if (typeof x.side !== 'string' || !Number.isSafeInteger(x.sideN)) throw httpErr(403, 'the other machine sent a link we can\'t use')
    const l = made({ net: x.net, id, name: bare, paired: x.fp, pairedCert: String(x.cert), side: x.side, sideN: x.sideN, out, theirs: x.grants, records: x.records })
    const host = String(x.host || '').slice(0, 253)
    log(`linked with ${host || 'a machine'}'s network as ${l.name}${LINK_SUFFIX}`)
    return { name: l.name + LINK_SUFFIX, host, words: confirmWords(auth, r.ekm), grants: grantsOut(l), theirs: l.in.list.map(g => ({ ...g, address: `${g.agent}@${addrOf(l, g.host)}` })) }
  }

  // ---- a linked network's machine, calling here ----
  /**
   * Which link a connection's gate tag is for (under our current share), if any. @param {Buffer} ekm @param {unknown} header
   * @returns {Link | null}
   */
  const gate = (ekm, header) => [...links.values()].find(l => live(l) && gateOk([keyOf(l)], ekm, header)) ?? null
  /**
   * The member of the linked network that `fp` is, if it is one now. (Checked on every request: a
   * removal there that we've heard of cuts it off at once.) @param {Link} l @param {string} fp
   */
  const memberOf = (l, fp) => live(l) ? copyOf(l.net).members.get(fp) : undefined
  /** @type {Map<string, number[]>} link net -> when its recent messages came */
  const recent = new Map()

  /**
   * A request from machine `fp` of link `l` (the node has checked the gate, and the machine's key on
   * the connection). /v1/link/roster is taken before we know the machine: records prove themselves.
   * @param {Link} l @param {string} fp @param {string} p @param {any} d
   * @returns {{ status: number, body: object }}
   */
  function handle(l, fp, p, d) {
    if (p === '/v1/link/roster') { mergeCopy(l.net, d?.records); return { status: 200, body: { ok: true, digest: copyOf(l.net).digest() } } }
    const m = memberOf(l, fp)
    if (!m) return { status: 403, body: { error: 'not a machine of that network, as far as this machine knows', code: 'link-unknown-member' } }
    health.set(l.net, { lastSeen: now(), lastError: '' })
    switch (p) {
      case '/v1/link/hello': {
        let dirty = theirSide(l, d?.side, d?.sideN)
        dirty = theirGrants(l, d?.grants) || dirty
        if (dirty) { save(); void listenAll() }
        const mine = roster.digest()
        return { status: 200, body: { side: ourSide(l), sideN: roster.dks.length, digest: mine, grants: grantsOut(l), need: d?.digest !== copyOf(l.net).digest(), ...(d?.have !== mine ? { records: roster.records } : {}) } }
      }
      case '/v1/link/deliver': return { status: 200, body: deliver(l, m.host, d?.messages) }
      case '/v1/link/lease': {
        // a claim, renewal or check needs a grant for that resource; letting go never does
        const op = String(d?.op || ''), res = String(d?.resource || '')
        if (!['claim', 'renew', 'release', 'rebind', 'check'].includes(op)) return { status: 403, body: { error: `a link may not ${op || 'do that'} here`, code: 'link-not-granted' } }
        if (op !== 'release' && !((l.out[grantKey('lease', res, cfg.host)]?.until ?? 0) > now())) return { status: 403, body: { error: `${l.name}${LINK_SUFFIX} may not claim ${res} on ${cfg.host}`, code: 'link-not-granted' } }
        try { return { status: 200, body: leaseIn(addrOf(l, m.host), d) } } catch (e) {
          return { status: /** @type {any} */ (e)?.status || 500, body: { error: errMsg(e), ...(/** @type {any} */ (e)?.code ? { code: /** @type {any} */ (e).code } : {}) } }
        }
      }
      // which of the sessions here that hold leases there are still here (so it can end a gone one's)
      case '/v1/link/sessions': return { status: 200, body: { sids: sidsHolding(addrOf(l, m.host)) } }
      case '/v1/link/bye': {
        l.removed = true; l.updated = now(); l.by = me.fp
        save(); void listenAll()
        log(`${l.name}${LINK_SUFFIX} ended its link`)
        return { status: 200, body: { ok: true } }
      }
    }
    return { status: 404, body: { error: 'not found' } }
  }

  /**
   * Messages a linked machine delivers: each stored for its agent here if a grant allows it, as from
   * <agent>@<its machine>.<link name>.link.
   * @param {Link} l @param {string} theirHost @param {unknown} msgs
   */
  function deliver(l, theirHost, msgs) {
    /** @type {Record<string, string>} */
    const results = {}
    /** @type {Record<string, string>} */
    const refused = {}
    /** @type {string[]} */
    const full = []
    const t = now()
    const times = (recent.get(l.net) ?? []).filter(x => x > t - 60_000)
    recent.set(l.net, times)
    for (const m of Array.isArray(msgs) ? msgs.slice(0, 100) : []) {
      const id = typeof m?.id === 'string' && /^[\w-]{8,64}$/.test(m.id) ? m.id : null
      if (!id) continue
      const to = sanitizeName(m.to), from = sanitizeName(m.from)
      if (typeof m.body !== 'string' || !Number.isSafeInteger(m.sent_at) || !Number.isSafeInteger(m.expires_at)) { refused[id] = 'malformed'; continue }
      if (!((l.out[`${to}@${cfg.host}`]?.until ?? 0) > t)) { refused[id] = `not-granted: ${l.name}${LINK_SUFFIX} may not message ${to} on ${cfg.host}`; continue }
      if (times.length >= MAX_IN_PER_MIN) { full.push(id); continue }
      const st = deliverIn({ id, from: `${from}@${addrOf(l, theirHost)}`, to: `${to}@${cfg.host}`, body: m.body, sent_at: m.sent_at, expires_at: Math.min(m.expires_at, m.sent_at + 7 * 86400_000) })
      if (st === 'full') full.push(id)
      else if (st === 'live' || st === 'queued') { results[id] = st; times.push(t) }
      else refused[id] = st === 'expired' ? 'expired' : 'rejected'
    }
    return { results, refused, full }
  }

  // ---- sending ----
  /** An agent here messaged a link: it may answer that agent for a while. @param {Link} l @param {string} agent */
  function noteOutgoing(l, agent) {
    if (NODE_NAMES.has(agent)) return              // the node's own (leases@): nothing answers it
    const k = grantKey('message', agent, cfg.host), g = l.out[k], until = now() + REPLY_MS
    if (g && g.until > now() && (!g.reply || g.until >= until - 3600_000)) return     // granted already, or renewed within the hour
    l.out[k] = { until: Math.max(until, g?.until ?? 0), reply: !g || g.until <= now() || !!g.reply, updated: now() }
    save()
  }
  /**
   * Hand messages to a machine of a link (the forwarding loop and direct sends, messages.js). What
   * crosses is the agent names, the body and the times: who we are, the connection shows.
   * @param {string} host <machine>.<name>.link or <name>.link
   * @param {{ id: string, from: string, to: string, body: string, sent_at: number, expires_at: number }[]} envs
   */
  async function send(host, envs) {
    const r = resolve(host)
    if (!r) throw new Error(`${host} isn't a link of this network's (natter links)`)
    // a machine here that has only heard of the link (from another of ours) learns their list first
    if (!copyOf(r.link.net).members.size) { await greet(r.link); const again = resolve(host); if (again) Object.assign(r, again) }
    else if (!r.fp) throw new Error(`${host} isn't a machine of ${r.link.name}${LINK_SUFFIX} that this machine knows`)
    for (const e of envs) noteOutgoing(r.link, e.from.slice(0, e.from.lastIndexOf('@')))
    const at = (/** @type {string} */ a) => a.slice(0, a.lastIndexOf('@'))
    return call(r.link, r.fp, '/v1/link/deliver', { messages: envs.map(e => ({ id: e.id, from: at(e.from), to: at(e.to), body: e.body, sent_at: e.sent_at, expires_at: e.expires_at })) })
  }

  /**
   * The name a linked machine's resources go by here, <machine>.<name>.link (whatever form `host`
   * took), so leases, interest and notices are all kept under one. Learns their list first if need be.
   * @param {string} host
   */
  async function canonical(host) {
    let r = resolve(host)
    if (r && !copyOf(r.link.net).members.size) { await greet(r.link).catch(() => {}); r = resolve(host) }
    return r?.fp && r.host ? addrOf(r.link, r.host) : null
  }
  /**
   * A lease request to a linked machine, about one of its resources (lease-api.js askAuthority). A
   * claim lets that machine's notices through to the agent that claimed (they come from leases@ there).
   * @param {string} host @param {Record<string, unknown>} body
   */
  async function lease(host, body) {
    const r = resolve(host)
    if (!r?.fp) throw httpErr(404, `${host} isn't a machine of a link of this network's`)
    if (typeof body.name === 'string' && body.name && body.op !== 'release') noteOutgoing(r.link, sanitizeName(body.name))
    return call(r.link, r.fp, '/v1/link/lease', body, 5000)
  }
  /** The sessions of ours holding leases on a linked machine's resources that are still here, as it asks. @param {string} host */
  async function sessionsOf(host) {
    const r = resolve(host)
    if (!r?.fp) throw new Error(`${host} isn't a machine of a link of this network's`)
    return call(r.link, r.fp, '/v1/link/sessions', {}, 3000)
  }
  /** Did link `host` (a holder's address) end up holding resource leases here we should end? The link name of an address. @param {string} holderHost */
  const linkOfHolder = holderHost => holderHost.endsWith(LINK_SUFFIX) ? holderHost.slice(0, -LINK_SUFFIX.length).split('.').pop() + LINK_SUFFIX : null

  // ---- people's commands ----
  /** @param {unknown} host */
  function byName(host) {
    const h = linkHost(host)
    const l = h ? [...links.values()].find(x => live(x) && x.name + LINK_SUFFIX === h) : undefined
    if (!l) throw httpErr(404, `no link called ${String(host)} (natter links)`)
    return l
  }
  /**
   * Allow or stop a link messaging an agent on this machine, or claiming leases on one of its resources.
   * @param {unknown} host @param {unknown} what an agent, or a resource @param {number | null} forMs null: revoke
   * @param {'message' | 'lease'} [kind]
   */
  function grant(host, what, forMs, kind = 'message') {
    const l = byName(host)
    const a = kind === 'lease' ? resourceName(what) : sanitizeName(what)
    if (!a) throw httpErr(400, `"${String(what)}" isn't a resource name`)
    const k = grantKey(kind, a, cfg.host)
    if (forMs === null) {
      if (!((l.out[k]?.until ?? 0) > now())) throw httpErr(404, `${l.name}${LINK_SUFFIX} may not ${kind === 'lease' ? 'claim' : 'message'} ${a} here anyway`)
      l.out[k] = { until: 0, updated: now() }
    } else l.out[k] = { until: now() + Math.min(forMs || GRANT_MS, MAX_GRANT_MS), updated: now() }
    save()
    void greet(l).catch(() => {})
    return { name: l.name + LINK_SUFFIX, what: a, grants: grantsOut(l) }
  }
  /** End a link, for every machine here; the other network is told if it can be reached. @param {unknown} host */
  async function remove(host) {
    const l = byName(host)
    await call(l, l.paired, '/v1/link/bye', {}, 3000).catch(() => {})
    l.removed = true; l.updated = now(); l.by = me.fp
    save()
    void listenAll()
    log(`ended the link with ${l.name}${LINK_SUFFIX}`)
    return { name: l.name + LINK_SUFFIX }
  }

  // ---- shared at home (peers.js carries these in hellos) ----
  const shareable = () => [...links.values()].filter(l => live(l) || now() - l.updated < TOMBSTONE_MS)
  /** A digest of what we know: a hello carries the whole only when the other machine's differs. */
  const digest = () => sha256(JSON.stringify(shareable().map(l => [l.net, l.updated, l.by, l.sideN, l.side, Object.entries(l.out).sort(), l.in.updated, !!l.removed])))
  /**
   * What another machine of ours knows: newer wins, field by field (name and the rest by when they last
   * changed; their share by which discovery key it's from; each grant by when it was given or revoked).
   * @param {unknown} list
   */
  function merge(list) {
    let dirty = false
    for (const raw of Array.isArray(list) ? list.slice(0, MAX_LINKS * 2) : []) {
      const x = cleanLink(raw, now())
      if (!x) continue
      const l = links.get(x.net)
      if (!l) { links.set(x.net, x); dirty = true; continue }
      if (x.updated > l.updated || (x.updated === l.updated && x.by > l.by)) {
        Object.assign(l, { id: x.id, name: x.name, paired: x.paired, pairedCert: x.pairedCert, at: x.at, updated: x.updated, by: x.by })
        if (x.removed) l.removed = true; else delete l.removed
        dirty = true
      }
      dirty = theirSide(l, x.side, x.sideN) || dirty
      for (const [k, g] of Object.entries(x.out)) if (!l.out[k] || g.updated > l.out[k].updated) { l.out[k] = g; dirty = true }
      if (x.in.updated > l.in.updated) { l.in = x.in; dirty = true }
    }
    if (dirty) { save(); void listenAll() }
    return dirty
  }

  // ---- keeping up ----
  let lastHello = 0
  const timer = setInterval(() => {
    void listenAll()
    if (now() - lastHello >= HELLO_EVERY) { lastHello = now(); void greetAll() }
  }, 60_000)
  timer.unref?.()
  let dkWas = roster.dk

  return {
    start, wait, join, pairProof, pairIn, gate, handle, send, grant, remove, listenAll, greetAll, merge, digest,
    canonical, lease, sessionsOf, linkOfHolder,
    /** @param {string} net */
    get: (/** @type {string} */ net) => links.get(net),
    has: (/** @type {string} */ host) => !!resolve(host),
    hosts: () => [...links.values()].filter(live).flatMap(l => [l.name + LINK_SUFFIX, ...[...copyOf(l.net).members.values()].map(m => addrOf(l, m.host))]),
    /** The machine key a linked network's machine proves (the node's identity check). @param {Link} l @param {string} fp */
    keyOf: (/** @type {Link} */ l, /** @type {string} */ fp) => machineKey(l, fp),
    /** For the hellos at home: what we know about links. */
    state: () => shareable(),
    /** Our discovery key changed (a removal here): new shares, new keys; tell every linked network now. */
    rotated() {
      if (roster.dk === dkWas) return
      dkWas = roster.dk
      void listenAll()
      void greetAll(true)
    },
    /** For `natter links`, status and the peers tool: no secrets. */
    list: () => [...links.values()].filter(live).map(l => ({
      name: l.name + LINK_SUFFIX, net: l.net, since: l.at, lastSeen: health.get(l.net)?.lastSeen || null, lastError: health.get(l.net)?.lastError || null,
      machines: [...copyOf(l.net).members.values()].map(m => addrOf(l, m.host)),
      out: grantsOut(l).map(g => ({ ...g, reply: !!l.out[grantKey(g.kind, g.agent, g.host)]?.reply })),
      in: l.in.list.filter(g => g.until > now()).map(g => ({ ...g, address: `${g.agent}@${addrOf(l, g.host)}` })),
    })),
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
      res.on('data', c => { buf += c; if (buf.length > MAX_ROSTER_BYTES + (64 << 10)) res.destroy() })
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
