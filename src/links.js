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
// Who's who. Each network keeps a copy of the other's member list, in link form (see linkForm in
// crypto.js): the signed records, with each discovery key replaced by its hash, so a linked network
// never learns a key that opens anything here. They're checked as our own are, and brought up to date
// over the link whenever the two differ. A connection under the link key must prove the machine key of
// a current member of the linked network, on that connection, and then may use /v1/link/* only: it is
// never a member here.
//
// The link key. Each network's share of it is worked out from the hash of its current discovery key:
// side = HMAC(dk hash, link id). So no share is ever sent or taken on anyone's word: each side works
// out the other's from its copy of the other's list, whose newest key hash a removal there brings in,
// signed by the machine that made it. The two shares make the link key K, from which every machine of
// either network has a HyperDHT key of its own for each hour (it listens on it; the other network's
// machines dial it), and which opens the link's gate. Nothing is published. A removal at home brings
// a new discovery key, so a new share and a new K, which the removed machine can't work out. Our
// machines keep listening under the keys from our discovery keys still in grace (a removed machine of
// ours is refused there anyway: it isn't a member of theirs), so the other network finds us under the
// old K until it has our new list, which every hello it makes then brings it; and ours greet theirs
// until one has it.
//
// Shared at home. What a network knows about its links (their names here, the grants each way, and the
// hash of their newest key, so a machine with no copy of their list yet can reach them and fetch one)
// goes from machine to machine with the usual hellos (see peers.js, linkSync); each machine keeps its
// own copy of the other networks' member lists.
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
import { proveAuth, checkAuth, gateOk, sha256, dkHash } from './crypto.js'
import { authedRequest, exporterOf, StreamAgent, MIN_RATE, MAX_BODY } from './tls.js'
import { DHT_CONNECT_MS } from './dht.js'
import { Roster, recordBudget, MAX_ROSTER_BYTES } from './roster.js'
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
const LISTEN_KEYS = 3                              // of our keys in grace, the newest this many are listened under (any opens the gate)
/** @type {Record<string, number>} the largest answer taken to each request (others: 64 KiB): only a hello carries a member list */
const ROUTE_MAX = { '/v1/link/hello': 2 * MAX_ROSTER_BYTES + (64 << 10), '/v1/link/roster': 4 << 10, '/v1/link/bye': 4 << 10 }
const REFRESH_MS = 60_000                          // a copy of a linked network's list is fetched again, to look for a machine it lacks, at most this often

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
/** A network's share of a link's key, from the hash of its discovery key (dkHash). @param {string} dkh @param {string} id */
export const sideOf = (dkh, id) => crypto.createHmac('sha256', Buffer.from(dkh, 'base64')).update(`nattermatic-link-side-2:${id}`).digest('base64')
/**
 * The link key, from both networks' shares, in an order both work out the same (by network id).
 * @param {string} id @param {string} netA @param {string} sideA @param {string} netB @param {string} sideB
 */
export function linkKey(id, netA, sideA, netB, sideB) {
  const [x, y] = netA < netB ? [sideA, sideB] : [sideB, sideA]
  return crypto.createHmac('sha256', Buffer.from(id, 'base64url')).update(`nattermatic-link-key-3:${x}:${y}`).digest('base64')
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
 *   key: string, keyAt: number,
 *   out: Record<string, Grant>,
 *   in: { list: { kind: 'message' | 'lease', agent: string, host: string, until: number }[], updated: number },
 * }} Link
 *   net: the other network; id: the link's (both networks'); name: ours for it; paired: the fp of the
 *   machine of theirs it was made with (what <agent>@<name>.link reaches), and its certificate (so any
 *   machine here can reach it, and from it the rest, before it has a copy of their list); updated/by: when and by
 *   which machine name, paired or removed last changed; key/keyAt: the hash of their newest discovery
 *   key that we know of, and when it came in (only for a machine here with no copy of their list
 *   yet: the copy, checked, is what counts); out: what we allow it, by
 *   <agent>@<our machine>; in: what it says it allows us (shown only: it decides)
 */

/** @param {any} g @param {number} t @returns {Grant | null} */
// (kept as given, not clamped to this machine's clock: two machines whose clocks differ must still hold the same)
const cleanGrant = (g, t) => Number.isSafeInteger(g?.until) && Number.isSafeInteger(g?.updated) && g.updated <= t + 86400_000 && g.until >= 0 && g.until <= t + MAX_GRANT_MS + 86400_000
  ? { until: g.until, updated: g.updated, ...(g.reply ? { reply: true } : {}) } : null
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
  if (!linkHost(l.name) || typeof l.paired !== 'string' || typeof l.pairedCert !== 'string') return null
  const key = typeof l.key === 'string' && l.key.length === 44 && Buffer.from(l.key, 'base64').length === 32 ? l.key : ''
  try { if (fingerprint(l.pairedCert) !== l.paired) return null } catch { return null }
  /** @type {Record<string, Grant>} */
  const out = {}
  for (const [k, g] of Object.entries(l.out && typeof l.out === 'object' ? l.out : {}).slice(0, MAX_GRANTS * 4)) { const c = cleanGrant(g, t); if (c && GRANT_KEY.test(k)) out[k] = c }
  const list = cleanIn(l.in?.list)
  return {
    net: l.net, id: l.id, name: String(linkHost(l.name)).slice(0, -LINK_SUFFIX.length), paired: l.paired, pairedCert: l.pairedCert, at: Number(l.at) || 0,
    updated: Number(l.updated) || 0, by: String(l.by || ''), ...(l.removed ? { removed: true } : {}),
    key, keyAt: key && Number.isSafeInteger(l.keyAt) ? l.keyAt : 0, out: pruned(out, t), in: { list, updated: Number(l.in?.updated) || 0 },
  }
}
/**
 * A link's grants as kept: at most MAX_GRANTS in force (the newest), and as many ended or revoked
 * ones, only while their end still has to spread (as long as an ended link is remembered). One that
 * has ended never pushes out one in force.
 * @param {Record<string, Grant>} out @param {number} t
 */
function pruned(out, t) {
  const newest = (/** @type {[string, Grant][]} */ es) => es.length > MAX_GRANTS ? es.sort(([, a], [, b]) => b.updated - a.updated).slice(0, MAX_GRANTS) : es
  const all = Object.entries(out)
  return Object.fromEntries([...newest(all.filter(([, g]) => g.until > t)), ...newest(all.filter(([, g]) => g.until <= t && g.updated > t - TOMBSTONE_MS))])
}
/** The order grants are listed and compared in. @param {{ kind: string, agent: string, host: string }} a @param {{ kind: string, agent: string, host: string }} b */
const byGrant = (a, b) => { const x = `${a.kind} ${a.host} ${a.agent}`, y = `${b.kind} ${b.host} ${b.agent}`; return x < y ? -1 : x > y ? 1 : 0 }
/**
 * What a linked network says it allows us (shown only), each entry checked: a kind, an agent or a
 * resource name, and a machine name of the plain characters a member name has. (Which of their
 * machines it names is checked against our copy of their list where it's shown.)
 * @param {unknown} raw @returns {{ kind: 'message' | 'lease', agent: string, host: string, until: number }[]}
 */
function cleanIn(raw) {
  return (Array.isArray(raw) ? raw : []).slice(0, MAX_GRANTS).filter((/** @type {any} */ g) => typeof g?.agent === 'string' && typeof g.host === 'string' && /^[a-z0-9.-]{1,253}$/.test(g.host) && Number.isSafeInteger(g.until))
    .map((/** @type {any} */ g) => ({ kind: /** @type {'message' | 'lease'} */ (g.kind === 'lease' ? 'lease' : 'message'), agent: g.kind === 'lease' ? resourceName(g.agent) ?? '' : sanitizeName(g.agent), host: String(g.host), until: g.until }))
    .filter(g => g.agent)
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
 *   linkChanged?: (isLink: (h: string) => boolean, to: ((h: string) => string) | null) => void,
 * }} o
 *   roster: this network's; dht: the running DHT (dht.js), or null; taken: is this host already a name
 *   here?; deliverIn: store a message from a link for a session here (messages.js); changed: what we
 *   know about links changed (the next hellos carry it); leaseIn: a lease request from a linked machine,
 *   held under its link address (lease-api.js remoteLease); sidsHolding: the sessions here, live, that
 *   hold leases on that authority's resources (what it may ask, to know a holder has gone);
 *   linkChanged: a link ended (to: null) or was renamed, so what's kept here under its names (leases,
 *   waits, queued messages) is ended or follows it, and never goes to another link that takes the name
 */
export function createLinks({ cfg, roster, now = Date.now, log, dht, taken, deliverIn, changed = () => {}, leaseIn = () => { throw httpErr(501, 'no leases here') }, sidsHolding = () => [], linkChanged = () => {} }) {
  const me = cfg.identity
  const file = path.join(cfg.dir, 'links.json')
  const copiesDir = path.join(cfg.dir, 'links')
  /** @type {Map<string, Link>} their network -> link */
  const links = new Map()
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'))
    // another network's (this machine was in it before): none of its links are this one's
    if (d?.net === undefined || d.net === cfg.net) for (const raw of Array.isArray(d?.links) ? d.links : []) { const l = cleanLink(raw, now()); if (l) links.set(l.net, l) }
  } catch {}
  /** @type {Map<string, { lastSeen: number, lastError: string }>} their network -> how it went last (this machine's) */
  const health = new Map()
  // records of a linked network's list taken in, per link a minute (each costs a signature check)
  const budget = recordBudget({ now })
  /**
   * Write what we know about links. `tell`: a change made here, which our other machines hear of with
   * a hello round at once; one learnt from them (or a linked network) goes with the usual rounds, or
   * every change would cost a round from every machine.
   * @param {boolean} [tell]
   */
  const save = (tell = true) => {
    for (const l of links.values()) {
      l.out = pruned(l.out, now())
      // an ended link is forgotten once every machine here has had time to hear it ended
      if (l.removed && now() - l.updated > TOMBSTONE_MS) { links.delete(l.net); copies.delete(l.net); try { fs.rmSync(copyFile(l.net), { force: true }) } catch {} }
    }
    writeAtomic(file, JSON.stringify({ net: cfg.net, links: [...links.values()] }, null, 1) + '\n', 0o600)
    if (tell) changed()
  }
  /** The host names link `name` gives (<machine>.<name>.link, <name>.link). @param {string} name */
  const namesOf = name => (/** @type {string} */ h) => h === name + LINK_SUFFIX || h.endsWith(`.${name}${LINK_SUFFIX}`)
  /** Link `name` ended here: what's kept under its names ends with it. @param {string} name */
  const ended = name => { try { linkChanged(namesOf(name), null) } catch (e) { log(`tidying up after the link ${name}${LINK_SUFFIX}: ${errMsg(e)}`) } }
  /** Link `from` is called `to` now: what's kept under its names follows it. @param {string} from @param {string} to */
  const renamed = (from, to) => {
    if (from === to) return
    try { linkChanged(namesOf(from), h => h.slice(0, -(from.length + LINK_SUFFIX.length)) + to + LINK_SUFFIX) } catch (e) { log(`renaming ${from}${LINK_SUFFIX}: ${errMsg(e)}`) }
  }

  // ---- the other networks' member lists (this machine's copies, in link form) ----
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
      if (d?.net === net && Array.isArray(d.records)) r = new Roster({ net, records: d.records, link: true })
    } catch {}
    r ??= new Roster({ net, records: [], link: true })
    copies.set(net, r)
    return r
  }
  /**
   * Take in records of network `net`'s member list (checked as our own are, and as many a minute as
   * `by`'s allowance lets: each costs a signature check). Returns whether anything changed.
   * @param {string} net @param {unknown} records @param {string} [by]
   */
  function mergeCopy(net, records, by = '') {
    if (!Array.isArray(records)) return false
    const r = copyOf(net)
    let list = r.unseen(records)
    if (by) list = list.slice(0, budget.take(by, list.length))
    if (!list.length || !r.merge(list)) return false
    fs.mkdirSync(copiesDir, { recursive: true, mode: 0o700 })
    writeAtomic(copyFile(net), JSON.stringify({ net, records: r.records }) + '\n', 0o600)
    const l = links.get(net)
    if (l) keyFromCopy(l)
    return true
  }
  /**
   * Their newest key, as our copy of their list now has it, for the machines here with none yet. The
   * copy is checked, so it wins over what we were told even if that's dated later (concurrent removals
   * there: the one that counts isn't always the latest); it's passed on as newer than what it replaces.
   * @param {Link} l
   */
  function keyFromCopy(l) {
    const c = copyOf(l.net), at = c.dkAt.at(-1) ?? 0
    if (!c.dk || c.dk === l.key) return false
    l.key = c.dk; l.keyAt = Math.max(at, l.keyAt + 1)
    save(false)
    void listenAll()
    return true
  }

  /**
   * Our member list as linked networks are sent it. Fail closed: if a record in it can't be shown in
   * link form yet, none of it is sent (it could leave out a removal).
   */
  function view() {
    const v = roster.linkView()
    if (v.missing.length) {
      const who = v.missing.map(fp => roster.ranked.get(fp)?.host ?? 'a machine no longer on the network').join(', ')
      throw httpErr(409, `this network's member list can't be shown to linked networks yet: ${who} made a change to it on an older nattermatic. Upgrade ${v.missing.length === 1 ? 'it' : 'them'} (each signs its changes again when it starts), or run \`natter compact\` on the founding machine`)
    }
    return v
  }
  /** view(), or null (logged once a while) if it can't be sent. */
  let viewWarned = 0
  function viewOrNull() {
    try { return view() } catch (e) {
      if (now() - viewWarned > 3600_000) { viewWarned = now(); log(errMsg(e)) }
      return null
    }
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
    if (!parts.length) {
      // the machine we linked with, while it's theirs; once it isn't (removed, or reinstalled), the one
      // of theirs that joined first (every machine here with the same copy picks the same)
      const m = copy.members.get(l.paired) ?? (copy.members.size ? [...copy.members.values()].sort((a, b) => a.rank - b.rank)[0] : undefined)
      return { link: l, fp: m?.fp ?? l.paired, host: m?.host ?? '' }
    }
    const label = parts.join('.')
    const m = [...copy.members.values()].find(x => machineLabel(x.host) === label)
    return { link: l, fp: m?.fp ?? '', host: m?.host ?? '' }
  }
  /** The key machine `fp` of a link proves: from our copy of their list, or the certificate of the one we paired with. @param {Link} l @param {string} fp */
  const machineKey = (l, fp) => copyOf(l.net).members.get(fp)?.publicKey ?? (fp === l.paired && !copyOf(l.net).members.size ? new crypto.X509Certificate(l.pairedCert).publicKey : null)
  /** @param {Link} l @param {string} theirHost */
  const addrOf = (l, theirHost) => `${machineLabel(theirHost)}.${l.name}${LINK_SUFFIX}`
  /** The hash of their newest key: our copy's (checked), or what another machine here told us if we have none. @param {Link} l */
  const theirKey = l => copyOf(l.net).dk || l.key
  /** Our discovery keys still in grace, newest first. */
  const ourDks = () => roster.gateDks(now()).slice().reverse()
  /** The link key from one of our discovery keys (the current one by default) and their newest key's hash. @param {Link} l @param {string} [dk] */
  const linkKeyOf = (l, dk = roster.dk) => {
    const t = theirKey(l)
    return t && dk ? linkKey(l.id, cfg.net, sideOf(dkHash(dk), l.id), l.net, sideOf(t, l.id)) : ''
  }
  /** The link keys we take connections under (from our keys still in grace: newest first). @param {Link} l @param {number} [n] */
  const linkKeysOf = (l, n = Infinity) => [...new Set(ourDks().slice(0, n).map(dk => linkKeyOf(l, dk)))].filter(Boolean)

  /**
   * When a request to a linked machine must be done by, from now: a connection through the DHT, then
   * the exchange at no less than MIN_RATE (one that trickles out its answer is cut off then).
   * @param {string} p @param {object} body @param {number} [timeout]
   */
  const deadlineFor = (p, body, timeout = 4000) => now() + DHT_CONNECT_MS + 3 * timeout + Math.ceil((Buffer.byteLength(JSON.stringify(body)) + (ROUTE_MAX[p] ?? 64 << 10)) / MIN_RATE)

  // ---- listening: each link's keys for this machine, this hour (and the last, a while) ----
  /** @type {Map<string, { key: string, epoch: number, close: () => Promise<void> }[]>} their network -> listeners */
  const listening = new Map()
  let listenBusy = false, listenAgain = false
  async function listenAll() {
    const d = dht()
    if (!d || !roster.dk) return
    if (listenBusy) { listenAgain = true; return }
    listenBusy = true
    try {
      do {
        listenAgain = false
        const e = epochOf(now())
        for (const l of links.values()) {
          const ls = listening.get(l.net) ?? []
          listening.set(l.net, ls)
          const want = live(l) ? linkKeysOf(l, LISTEN_KEYS) : []
          for (const k of want) {
            if (ls.some(x => x.key === k && x.epoch === e)) continue
            try { ls.push({ key: k, epoch: e, close: await d.listen(machineSeed(k, e, me.fp)) }) } catch (err) { log(`could not listen for ${l.name}${LINK_SUFFIX}: ${errMsg(err)}`) }
          }
          // a key no longer ours (out of grace, a removal there, or the link ended): at once; last hour's: after 15 minutes
          for (const x of [...ls]) {
            if (!want.includes(x.key) || (x.epoch < e && now() - e * EPOCH_MS > 15 * 60_000)) { ls.splice(ls.indexOf(x), 1); void x.close().catch(() => {}) }
          }
        }
      } while (listenAgain)
    } finally { listenBusy = false }
  }

  // ---- calling a machine of a linked network ----
  /**
   * A request to machine `fp` of a linked network, through the DHT, under the link key. If that machine
   * isn't found under it, the keys from our discovery keys still in grace are tried: after a removal
   * here, the other network listens under the old key until it has our new list. What it answers is
   * kept to its status and a code (`remote` marks it as its answer): none of its words are passed on as
   * ours. However slowly it answers, all of it ends by `until`, and an answer is at most ROUTE_MAX.
   * @param {Link} l @param {string} fp @param {string} p @param {object} body @param {number} [timeout] @param {number} [until]
   */
  async function callOnce(l, fp, p, body, timeout = 4000, until = deadlineFor(p, body, timeout)) {
    const d = dht()
    if (!d) throw noDht()
    const key = machineKey(l, fp)
    if (!key) throw httpErr(404, `no machine of ${l.name}${LINK_SUFFIX} with that key (its member list here may be behind)`)
    const host = copyOf(l.net).members.get(fp)?.host
    const addr = host ? addrOf(l, host) : l.name + LINK_SUFFIX
    const text = JSON.stringify(body)
    const t = timeout + Math.ceil(Buffer.byteLength(text) / MIN_RATE)      // big batches on slow links still finish
    const e = epochOf(now())
    const keys = linkKeysOf(l)
    if (!keys.length) throw new Error(`no copy of ${l.name}${LINK_SUFFIX}'s member list here yet`)
    /** @type {any} */
    let last
    for (const k of keys) {
      // the hour it is, and either side of it (clocks differ), at once
      const connect = async () => {
        let won = false
        const tries = [e, e - 1, e + 1].map(ep => d.dial(d.keyPair(machineSeed(k, ep, fp)).publicKey.toString('hex'), { home: false })
          .then((/** @type {any} */ s) => { if (won) { s.destroy(); throw new Error('another connection was made first') } won = true; return s }))
        try { return await Promise.any(tries) } catch (agg) {
          const errs = /** @type {AggregateError} */ (agg).errors ?? [agg]
          throw errs.find(x => !/PEER_NOT_FOUND/.test(errMsg(x))) ?? errs[0]
        }
      }
      const ms = until - now()
      if (ms <= 0) { last ??= Object.assign(new Error(`${addr} didn't answer in time`), { code: 'timeout' }); break }
      try {
        const r = await authedRequest({
          addr, connect, connectTimeout: DHT_CONNECT_MS, reuse: `link:${l.net}:${fp}:${k.slice(0, 8)}`, method: 'POST', path: p, body: text,
          identity: me, accept: new Map([[fp, key]]), dks: [k], timeout: Math.min(t, ms), deadline: ms, once: p === '/v1/link/lease',
        }, ROUTE_MAX[p] ?? 64 << 10)
        let data = null
        try { data = JSON.parse(r.text) } catch {}
        if (r.status !== 200) {
          const code = typeof data?.code === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(data.code) ? data.code : undefined
          throw Object.assign(new Error(`${addr} refused the request (${r.status}${code ? `, ${code}` : ''})`), { status: r.status, code, remote: true })
        }
        health.set(l.net, { lastSeen: now(), lastError: '' })
        return data && typeof data === 'object' ? data : {}
      } catch (x) { last = x; if (/** @type {any} */ (x)?.status !== undefined) break }      // it answered: another key won't do better
    }
    health.set(l.net, { lastSeen: health.get(l.net)?.lastSeen ?? 0, lastError: errMsg(last) })
    throw last
  }
  /**
   * callOnce, telling it our member list first if it doesn't know this machine yet: the whole within
   * the time of one request and one list.
   * @param {Link} l @param {string} fp @param {string} p @param {object} body @param {number} [timeout]
   */
  async function call(l, fp, p, body, timeout) {
    const until = deadlineFor(p, body, timeout)
    try { return await callOnce(l, fp, p, body, timeout, until) } catch (e) {
      if (/** @type {any} */ (e)?.code !== 'link-unknown-member') throw e
      const records = view().records
      const more = until + (deadlineFor('/v1/link/roster', { records }, timeout) - now())
      await callOnce(l, fp, '/v1/link/roster', { records }, timeout, more)
      return callOnce(l, fp, p, body, timeout, more)
    }
  }

  /** @param {Link} l @returns {{ kind: 'message' | 'lease', agent: string, host: string, until: number }[]} */
  const grantsOut = l => Object.entries(l.out).filter(([, g]) => g.until > now()).map(([k, g]) => ({ ...fromKey(k), until: g.until })).sort(byGrant)
  /** What we say in a link hello: our list's digest (link form), our copy's of theirs, and what we allow. @param {Link} l */
  const helloBody = l => ({ digest: viewOrNull()?.digest ?? '', have: copyOf(l.net).digest(), grants: grantsOut(l) })

  /** What they say they allow us, of their machines that we know. @param {Link} l @param {unknown} list */
  function theirGrants(l, list) {
    const hosts = new Set([...copyOf(l.net).members.values()].map(m => m.host))
    const c = cleanIn(list).filter(g => hosts.has(g.host)).sort(byGrant)
    if (JSON.stringify(c) === JSON.stringify(l.in.list)) return false
    l.in = { list: c, updated: now() }
    return true
  }

  /**
   * Greet machine `fp` of a link: grants, and member lists where they differ. Returns whether it has
   * our list as it is now.
   * @param {Link} l @param {string} fp
   */
  async function greet(l, fp) {
    const r = await call(l, fp, '/v1/link/hello', helloBody(l))
    if (Array.isArray(r.records)) mergeCopy(l.net, r.records, l.net)
    if (theirGrants(l, r.grants)) save(false)
    const v = viewOrNull()
    if (!v) return false
    if (!r.need) return true
    const x = await call(l, fp, '/v1/link/roster', { records: v.records })
    return x?.digest === v.digest
  }
  /** Their machines to greet: the one we linked with first (if it's still theirs), then the rest. @param {Link} l */
  const targets = l => {
    const fps = [...copyOf(l.net).members.keys()]
    return fps.includes(l.paired) || !fps.length ? [l.paired, ...fps.filter(f => f !== l.paired)] : fps
  }
  /** @type {Set<string>} links that don't have our list as it is now, as far as we know (after a removal here) */
  const behind = new Set()
  /** @type {Map<string, number>} link -> which of their machines the regular greeting goes to next */
  const turn = new Map()
  /**
   * Greet every live link: one machine of each, in turn (and the next if it doesn't answer), or after a
   * removal here (`all`), every machine of theirs we know, so each has our new list at once. A link
   * that doesn't have it yet is greeted so every minute until one of its machines does.
   * @param {boolean} [all]
   */
  async function greetAll(all = false) {
    await Promise.all([...links.values()].filter(live).map(async l => {
      const fps = targets(l)
      if (all || behind.has(l.net)) {
        for (const fp of fps.slice(0, 32)) { if (await greet(l, fp).catch(() => false)) behind.delete(l.net) }
        return
      }
      const i = turn.get(l.net) ?? 0
      for (let j = 0; j < Math.min(3, fps.length); j++) {
        turn.set(l.net, i + j + 1)
        if (await greet(l, fps[(i + j) % fps.length]).then(() => true, () => false)) return
      }
    }))
  }

  // ---- pairing ----
  /** @type {Map<string, { auth: Buffer, name: string, agents: string[], resources: string[], forMs: number, close: () => Promise<void>, done: (r: object) => void, fail: (e: Error) => void, result: Promise<object> }>} code -> pairing under way here */
  const pending = new Map()
  /** End every pairing under way here (a wrong code, or stopping). @param {string} why @param {number} status */
  function endPending(why, status) {
    for (const [code, p] of pending) { pending.delete(code); void p.close().catch(() => {}); p.fail(httpErr(status, why)) }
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
  const noDht = () => cfg.dht
    ? httpErr(503, 'linking needs the DHT, which hasn\'t started on this machine yet (or couldn\'t be loaded: node.log says): try again in a minute')
    : httpErr(409, 'linking needs the DHT, which is off on this machine: add "dht": true to config.json, then restart the node')

  /**
   * Start a pairing here: a code to read out, good for CODE_MS. `wait` resolves when the other side
   * comes with it.
   * @param {{ name: unknown, agents?: unknown, resources?: unknown, forMs?: unknown }} o
   */
  async function start({ name, agents, resources, forMs }) {
    const d = dht()
    if (!d) throw noDht()
    view()                                          // our list must be one we can send
    const bare = checkName(name)
    const code = newCode()
    const { seed, auth } = codeKeys(code)
    /** @type {(r: object) => void} */
    let done = () => {}
    /** @type {(e: Error) => void} */
    let fail = () => {}
    const result = new Promise((res, rej) => { done = res; fail = rej })
    result.catch(() => {})
    // a name held while the DHT bootstraps, so a second `natter link --as` with it is refused
    pending.set(code, { auth, name: bare, agents: agentList(agents), resources: resourceList(resources), forMs: Number(forMs) || 0, close: async () => {}, done, fail, result })
    try {
      const close = await d.listen(seed, { pair: true })
      const p = pending.get(code)
      if (!p) { void close().catch(() => {}); throw httpErr(410, 'the pairing was ended before it started') }
      p.close = close
    } catch (e) { pending.delete(code); throw e }
    setTimeout(() => { const p = pending.get(code); if (p) { pending.delete(code); void p.close().catch(() => {}); p.fail(httpErr(410, 'the code expired before the other side used it')) } }, CODE_MS).unref?.()
    return { code, until: now() + CODE_MS }
  }
  /** Wait for the pairing started with `code`. @param {unknown} code */
  async function wait(code) {
    const p = pending.get(String(code))
    if (!p) throw httpErr(404, 'no pairing under way with that code here (it was used, expired, or ended by a wrong code)')
    return p.result
  }
  /** End the pairing started with `code` (the person gave up waiting): the code stops working. @param {unknown} code */
  function cancel(code) {
    const p = pending.get(String(code))
    if (!p) return false
    pending.delete(String(code))
    void p.close().catch(() => {})
    p.fail(httpErr(410, 'the pairing was cancelled'))
    return true
  }

  /**
   * The pairing under way that this connection's proof is for, before anything else is read: a wrong
   * proof ends every pairing under way. The code works once: it's taken off at once, and its listener
   * is closed by the caller once the answer has gone (closing it first would cut a connection paired
   * through a relay).
   * @param {import('node:tls').TLSSocket} sock @param {unknown} proof
   */
  function pairProof(sock, proof) {
    const ekm = exporterOf(sock)
    const hit = [...pending.entries()].find(([, p]) => typeof proof === 'string' && safeEq(proof, codeProof(p.auth, 'client', ekm)))
    if (!hit) { if (pending.size) { log('a wrong link code was tried: every pairing under way here is ended'); endPending('a wrong code was tried, so this one was ended too: start again', 409) } return null }
    pending.delete(hit[0])
    return { ...hit[1], ekm }
  }

  /**
   * Check the other side's machine and member list, as sent in pairing: its certificate, its signature
   * over this connection, and that it's a member of the network it names (by that network's records).
   * @param {any} d @param {Buffer} ekm @param {'client'|'server'} role @returns {{ why: string } | { why: null, host: string }}
   */
  function checkPeer(d, ekm, role) {
    let fp = '', pub = null
    try { const x = new crypto.X509Certificate(String(d?.cert)); fp = fingerprint(x); pub = x.publicKey } catch {}
    if (!pub || fp !== d?.fp || !checkAuth(pub, role, ekm, d?.sig)) return { why: 'its machine key didn\'t check out' }
    if (typeof d.net !== 'string' || d.net === cfg.net) return { why: d?.net === cfg.net ? 'it is a machine of this network' : 'it named no network' }
    if (!Array.isArray(d.records)) return { why: 'its member list is missing' }
    const r = new Roster({ net: d.net, records: [], link: true })
    r.merge(d.records)
    const m = r.members.get(fp)
    if (!m) return { why: 'it isn\'t a member of the network it names' }
    return { why: null, host: m.host }
  }

  /**
   * A new link (or one that ended, made again: its grants each way start afresh). A pairing proved by a
   * code replaces a link still live with that network (one side may have lost the other's bye, or
   * the answer to a pairing): what was kept under its name ends with it.
   * @param {{ net: string, id: string, name: string, paired: string, pairedCert: string, out: Record<string, Grant>, theirs: unknown, records: unknown }} o
   */
  function made({ net, id, name, paired, pairedCert, out, theirs, records }) {
    const old = links.get(net)
    if (old && live(old)) { log(`the link with that network, ${old.name}${LINK_SUFFIX}, is replaced by the new one`); ended(old.name); behind.delete(net) }
    copies.delete(net)
    try { fs.rmSync(copyFile(net), { force: true }) } catch {}
    /** @type {Link} */
    const l = { net, id, name, paired, pairedCert, at: now(), updated: now(), by: me.fp, key: '', keyAt: 0, out, in: { list: [], updated: now() } }
    links.set(net, l)
    mergeCopy(net, records)
    const c = copyOf(net)
    l.key = c.dk ?? ''; l.keyAt = c.dkAt.at(-1) ?? 0
    theirGrants(l, theirs)
    save()
    void listenAll()
    return l
  }

  /**
   * The server's side of pairing (POST /v1/link/pair, on a pairing code's own listener), once pairProof
   * found the pairing: check the other side and answer with ours. The link is made (`commit`) only
   * once the other side has checked our answer, made it too, and said so on the same connection
   * (POST /v1/link/pair-confirm), so neither side has a link the other hasn't.
   * @param {NonNullable<ReturnType<typeof pairProof>>} p @param {any} d
   * @returns {{ body: object, commit: () => void } | null}
   */
  function pairIn(p, d) {
    const c = checkPeer(d, p.ekm, 'client')
    /** @type {ReturnType<typeof view> | null} */
    let v = null
    try { v = view() } catch (e) { p.fail(/** @type {Error} */ (e)); return null }
    if (c.why !== null || typeof d.id !== 'string' || !/^[\w-]{16,64}$/.test(d.id)) {
      p.fail(c.why !== null ? httpErr(403, `the other side didn't check out: ${c.why}`) : httpErr(403, 'the other side sent a link we can\'t use'))
      return null
    }
    const out = grantsFor(p.agents, p.resources, p.forMs)
    const offered = Object.entries(out).map(([k, g]) => ({ ...fromKey(k), until: g.until })).sort(byGrant)
    const host = c.host
    return {
      body: { v: 4, proof: codeProof(p.auth, 'server', p.ekm), fp: me.fp, cert: me.cert, sig: proveAuth(me.key, 'server', p.ekm), net: cfg.net, records: v.records, grants: offered },
      commit: () => {
        const l = made({ net: d.net, id: d.id, name: p.name, paired: d.fp, pairedCert: String(d.cert), out, theirs: d.grants, records: d.records })
        log(`linked with ${host}'s network as ${l.name}${LINK_SUFFIX}`)
        p.done({ name: l.name + LINK_SUFFIX, host, words: confirmWords(p.auth, p.ekm), grants: grantsOut(l) })
      },
    }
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
    const v = view()
    const bare = checkName(name)
    const { seed, auth } = codeKeys(code)
    const id = crypto.randomBytes(16).toString('base64url')
    const out = grantsFor(agentList(agents), resourceList(resources), Number(forMs) || 0)
    const offered = Object.entries(out).map(([k, g]) => ({ ...fromKey(k), until: g.until }))
    let stream
    try { stream = await d.dial(d.keyPair(seed).publicKey.toString('hex'), { home: false }) } catch (e) {
      throw httpErr(404, `nobody is waiting with that code (${errMsg(e)}): check it, or ask for a new one`)
    }
    const pair = pairOut(stream)
    try {
      let r
      try {
        r = await pair.post('/v1/link/pair', ekm => ({
          headers: { 'x-agentlink-link': codeProof(auth, 'client', ekm) },
          body: { v: 4, fp: me.fp, cert: me.cert, sig: proveAuth(me.key, 'client', ekm), net: cfg.net, records: v.records, id, grants: offered },
        }))
      } catch (e) { throw httpErr(502, `the machine at that code didn't answer (${errMsg(e)}): nothing was linked`) }
      const x = r.data
      if (r.status === 409 && x?.code === 'pair-refused') throw httpErr(409, 'the machine at that code refused the link (this machine didn\'t check out there, or its member list can\'t be shown to linked networks yet; its owner sees why): nothing was linked')
      if (r.status !== 200 || typeof x?.proof !== 'string' || !safeEq(x.proof, codeProof(auth, 'server', r.ekm))) throw httpErr(403, 'the machine at that code didn\'t prove it knows it: nothing was linked')
      const c = checkPeer(x, r.ekm, 'server')
      if (c.why !== null) throw httpErr(403, `the other machine didn't check out (${c.why}): nothing was linked`)
      // it makes the link once we say we have (on this connection): if that doesn't get there, neither side has it
      let ok
      try { ok = await pair.post('/v1/link/pair-confirm', () => ({ headers: {}, body: {} })) } catch (e) { throw httpErr(502, `the machine at that code didn't confirm the link (${errMsg(e)}): nothing was linked here (if it shows the link there, run natter link again: a new link replaces it)`) }
      if (ok.status !== 200) throw httpErr(502, 'the machine at that code didn\'t confirm the link: nothing was linked')
      const l = made({ net: x.net, id, name: bare, paired: x.fp, pairedCert: String(x.cert), out, theirs: x.grants, records: x.records })
      log(`linked with ${c.host}'s network as ${l.name}${LINK_SUFFIX}`)
      return { name: l.name + LINK_SUFFIX, host: c.host, words: confirmWords(auth, r.ekm), grants: grantsOut(l), theirs: l.in.list.map(g => ({ ...g, address: `${g.agent}@${addrOf(l, g.host)}` })) }
    } finally { pair.close() }
  }

  // ---- a linked network's machine, calling here ----
  /**
   * Which link a connection's gate tag is for (under any of our keys still in grace), if any.
   * @param {Buffer} ekm @param {unknown} header @returns {Link | null}
   */
  const gate = (ekm, header) => [...links.values()].find(l => live(l) && gateOk(linkKeysOf(l), ekm, header)) ?? null
  /**
   * The member of the linked network that `fp` is, if it is one now. (Checked on every request: a
   * removal there that we've heard of cuts it off at once.) @param {Link} l @param {string} fp
   */
  const memberOf = (l, fp) => live(l) ? copyOf(l.net).members.get(fp) : undefined
  /** @type {Map<string, number[]>} link net -> when its recent messages came */
  const recent = new Map()

  /**
   * A request from machine `fp` of link `l` (the node has checked the gate, and the machine's key on
   * the connection). /v1/link/roster is taken before we know the machine: records prove themselves,
   * and a link may have only so many checked a minute.
   * @param {Link} l @param {string} fp @param {string} p @param {any} d
   * @returns {{ status: number, body: object }}
   */
  function handle(l, fp, p, d) {
    if (p === '/v1/link/roster') { mergeCopy(l.net, d?.records, fp ? l.net : `${l.net}?`); return { status: 200, body: { ok: true, digest: copyOf(l.net).digest() } } }
    const m = memberOf(l, fp)
    if (!m) return { status: 403, body: { error: 'not a machine of that network, as far as this machine knows', code: 'link-unknown-member' } }
    health.set(l.net, { lastSeen: now(), lastError: '' })
    switch (p) {
      case '/v1/link/hello': {
        if (theirGrants(l, d?.grants)) save(false)
        const v = viewOrNull()
        return { status: 200, body: { digest: v?.digest ?? '', grants: grantsOut(l), need: d?.digest !== copyOf(l.net).digest(), ...(v && d?.have !== v.digest ? { records: v.records } : {}) } }
      }
      case '/v1/link/deliver': return { status: 200, body: deliver(l, m.host, d?.messages) }
      case '/v1/link/lease': {
        // a claim, renewal or check needs a grant for that resource; letting go never does
        const op = String(d?.op || ''), res = String(d?.resource || '')
        if (!['claim', 'renew', 'release', 'rebind', 'check'].includes(op)) return { status: 403, body: { error: 'a team link may not list or break leases here', code: 'link-not-allowed' } }
        if (op !== 'release' && !((l.out[grantKey('lease', res, cfg.host)]?.until ?? 0) > now())) return { status: 403, body: { error: `${l.name}${LINK_SUFFIX} may not claim ${res} on ${cfg.host}`, code: 'link-not-granted' } }
        try { return { status: 200, body: leaseIn(addrOf(l, m.host), d) } } catch (e) {
          return { status: /** @type {any} */ (e)?.status || 500, body: { error: errMsg(e), ...(/** @type {any} */ (e)?.code ? { code: /** @type {any} */ (e).code } : {}) } }
        }
      }
      // which of the sessions here that hold leases there are still here (so it can end a gone one's)
      case '/v1/link/sessions': return { status: 200, body: { sids: sidsHolding(addrOf(l, m.host)) } }
      case '/v1/link/bye': {
        endLink(l)
        log(`${l.name}${LINK_SUFFIX} ended its link`)
        return { status: 200, body: { ok: true } }
      }
    }
    return { status: 404, body: { error: 'not found' } }
  }

  /**
   * Messages a linked machine delivers: each stored for its agent here if a grant allows it, as from
   * <agent>@<its machine>.<link name>.link. Refusals are by code only (their words are the sender's).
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
      if (!((l.out[`${to}@${cfg.host}`]?.until ?? 0) > t)) { refused[id] = 'not-granted'; continue }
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
    l.out[k] = { until: Math.max(until, g?.until ?? 0), updated: now(), ...(!g || g.until <= now() || g.reply ? { reply: true } : {}) }
    save()
  }
  /** @type {Map<string, number>} link -> when its list was last fetched to look for a machine our copy lacks */
  const refreshed = new Map()
  /**
   * The link (and the machine of theirs) a host names, learning their list first if this machine has
   * none yet, or fetching it again (now and then) if it doesn't name that machine: a machine they
   * added lately. A machine name they don't have is refused (with the ones they do), but only once
   * their list says so: if it can't be had, that's an error to try again after, not a refusal.
   * @param {string} host
   */
  async function target(host) {
    let r = resolve(host)
    if (!r) throw httpErr(404, `${host} isn't a link of this network's (natter links)`)
    const l = r.link
    const empty = !copyOf(l.net).members.size
    if (empty || (!r.fp && now() - (refreshed.get(l.net) ?? 0) >= REFRESH_MS)) {
      refreshed.set(l.net, now())
      try { await greetAny(l) } catch (e) {
        if (empty) throw Object.assign(new Error(`${l.name}${LINK_SUFFIX} can't be reached to learn its machines yet (${errMsg(e)})`), { status: 503 })
      }
      r = resolve(host) ?? r
    }
    if (!r.fp) {
      if (!copyOf(l.net).members.size) throw Object.assign(new Error(`${l.name}${LINK_SUFFIX} can't be reached to learn its machines yet`), { status: 503 })
      const known = [...copyOf(l.net).members.values()].map(m => addrOf(l, m.host))
      throw httpErr(404, `${host} isn't a machine of ${l.name}${LINK_SUFFIX}: its machines are ${known.join(', ')}`)
    }
    return r
  }
  /** Greet a link's machines in turn until one answers (to learn their list). @param {Link} l */
  async function greetAny(l) {
    /** @type {unknown} */
    let last = new Error('no machine of it is known here')
    for (const fp of targets(l).slice(0, 3)) { try { await greet(l, fp); return } catch (e) { last = e } }
    throw last
  }
  /**
   * Hand messages to a machine of a link (the forwarding loop and direct sends, messages.js). What
   * crosses is the agent names, the body and the times: who we are, the connection shows. What comes
   * back is kept to ids and codes.
   * @param {string} host <machine>.<name>.link or <name>.link
   * @param {{ id: string, from: string, to: string, body: string, sent_at: number, expires_at: number }[]} envs
   * @returns {Promise<{ results: Record<string, 'live' | 'queued'>, refused: Record<string, 'not-granted' | 'malformed' | 'expired' | 'rejected'>, full: string[] }>}
   */
  async function send(host, envs) {
    const r = await target(host)
    for (const e of envs) noteOutgoing(r.link, e.from.slice(0, e.from.lastIndexOf('@')))
    const at = (/** @type {string} */ a) => a.slice(0, a.lastIndexOf('@'))
    const res = await call(r.link, r.fp, '/v1/link/deliver', { messages: envs.map(e => ({ id: e.id, from: at(e.from), to: at(e.to), body: e.body, sent_at: e.sent_at, expires_at: e.expires_at })) })
    const ids = new Set(envs.map(e => e.id))
    /** @type {Record<string, 'live' | 'queued'>} */
    const results = {}
    /** @type {Record<string, 'not-granted' | 'malformed' | 'expired' | 'rejected'>} */
    const refused = {}
    for (const [id, v] of Object.entries(res.results && typeof res.results === 'object' ? res.results : {})) if (ids.has(id)) results[id] = v === 'live' ? 'live' : 'queued'
    for (const [id, v] of Object.entries(res.refused && typeof res.refused === 'object' ? res.refused : {})) {
      if (!ids.has(id) || results[id]) continue
      const code = String(v)
      refused[id] = code.startsWith('not-granted') ? 'not-granted' : code === 'malformed' || code === 'expired' ? code : 'rejected'
    }
    const full = (Array.isArray(res.full) ? res.full : []).filter((/** @type {unknown} */ id) => typeof id === 'string' && ids.has(id) && !results[id] && !refused[id])
    return { results, refused, full }
  }

  /**
   * The name a linked machine's resources go by here, <machine>.<name>.link (whatever form `host`
   * took), so leases, interest and notices are all kept under one. Learns their list first if need be.
   * @param {string} host
   */
  async function canonical(host) {
    if (!resolve(host)) return null
    const r = await target(host)
    return r.fp && r.host ? addrOf(r.link, r.host) : null
  }
  /**
   * A lease request to a linked machine, about one of its resources (lease-api.js askAuthority). A
   * claim or renewal lets that machine's notices through to the agent that asked (they come from
   * leases@ there).
   * @param {string} host @param {Record<string, unknown>} body
   */
  async function lease(host, body) {
    const r = resolve(host)
    if (!r?.fp) throw httpErr(404, `${host} isn't a machine of a link of this network's`)
    if (typeof body.name === 'string' && body.name && (body.op === 'claim' || body.op === 'renew' || body.op === 'rebind')) noteOutgoing(r.link, sanitizeName(body.name))
    return call(r.link, r.fp, '/v1/link/lease', body, 5000)
  }
  /** The sessions of ours holding leases on a linked machine's resources that are still here, as it asks. @param {string} host */
  async function sessionsOf(host) {
    const r = resolve(host)
    if (!r?.fp) throw new Error(`${host} isn't a machine of a link of this network's`)
    return call(r.link, r.fp, '/v1/link/sessions', {}, 3000)
  }
  /** The link name of a holder's address (<agent's machine>.<name>.link -> <name>.link), or null. @param {string} holderHost */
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
      // (a lease grant that has run out is still revoked: the lease taken under it ends with it)
      if (!((l.out[k]?.until ?? 0) > now()) && !(kind === 'lease' && l.out[k])) throw httpErr(404, `${l.name}${LINK_SUFFIX} may not ${kind === 'lease' ? 'claim' : 'message'} ${a} here anyway`)
      l.out[k] = { until: 0, updated: now() }
    } else {
      if (!((l.out[k]?.until ?? 0) > now()) && Object.values(l.out).filter(g => g.until > now()).length >= MAX_GRANTS) throw httpErr(429, `${l.name}${LINK_SUFFIX} has ${MAX_GRANTS} grants: revoke some first`)
      l.out[k] = { until: now() + Math.min(forMs || GRANT_MS, MAX_GRANT_MS), updated: now() }
    }
    save()
    void greet(l, l.paired).catch(() => {})
    return { name: l.name + LINK_SUFFIX, what: a, until: l.out[k].until, grants: grantsOut(l) }
  }
  /**
   * A link ends: every grant it had is revoked with it, so a link made again starts with none, and
   * what's kept here under its names (leases each way, waits, queued messages) ends too.
   * @param {Link} l
   */
  function endLink(l) {
    l.removed = true; l.updated = now(); l.by = me.fp
    for (const k of Object.keys(l.out)) l.out[k] = { until: 0, updated: now() }
    behind.delete(l.net)
    save()
    ended(l.name)
    void listenAll()
  }
  /**
   * End a link, for every machine here, at once; then the other network is told, by the first of its
   * machines that answers (the one we linked with may have gone).
   * @param {unknown} host
   */
  async function remove(host) {
    const l = byName(host)
    endLink(l)
    log(`ended the link with ${l.name}${LINK_SUFFIX}`)
    let told = false
    for (const fp of targets(l).slice(0, 4)) {
      if (await call(l, fp, '/v1/link/bye', {}, 3000).then(() => true, () => false)) { told = true; break }
    }
    return { name: l.name + LINK_SUFFIX, told }
  }

  // ---- shared at home (peers.js carries these in hellos) ----
  const shareable = () => [...links.values()].filter(l => live(l) || now() - l.updated < TOMBSTONE_MS).sort((a, b) => a.net < b.net ? -1 : a.net > b.net ? 1 : 0)
  /** A digest of what we know, in one order whatever order it was learnt in: a hello carries the whole only when the other machine's differs. */
  const digest = () => sha256(JSON.stringify(shareable().map(l => [l.net, l.id, l.name, l.updated, l.by, l.key, l.keyAt, l.paired,
    Object.entries(l.out).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, g]) => [k, g.until, g.updated, !!g.reply]), l.in.updated, !!l.removed])))
  /**
   * Two live links with one name (each made on another machine of ours before they heard of the
   * other), or a link named as a machine here: the one made first keeps it, and the other is renamed,
   * the same way on every machine. Returns whether any was.
   */
  function settleNames() {
    let any = false
    const order = [...links.values()].filter(live).sort((a, b) => a.at - b.at || (a.net < b.net ? -1 : 1))
    /** @type {Set<string>} */
    const used = new Set()
    for (const l of order) {
      if (!used.has(l.name) && !taken(l.name + LINK_SUFFIX)) { used.add(l.name); continue }
      const base = l.name.slice(0, 28)
      let n = 2
      while (used.has(`${base}-${n}`) || taken(`${base}-${n}${LINK_SUFFIX}`) || order.some(x => x !== l && x.name === `${base}-${n}`)) n++
      log(`two links were called ${l.name}${LINK_SUFFIX}: the newer is now ${base}-${n}${LINK_SUFFIX} (natter links)`)
      renamed(l.name, `${base}-${n}`)
      l.name = `${base}-${n}`; l.updated = now(); l.by = me.fp
      used.add(l.name)
      any = true
    }
    return any
  }
  /**
   * What another machine of ours knows: newer wins, field by field (name and the rest by when they last
   * changed; their key's hash by when it came in; each grant by when it was given or revoked). A link
   * made again (another id) replaces the old one whole if it's newer, and is ignored if it's older.
   * @param {unknown} list
   */
  function merge(list) {
    let dirty = false
    for (const raw of Array.isArray(list) ? list.slice(0, MAX_LINKS * 2) : []) {
      const x = cleanLink(raw, now())
      if (!x) continue
      const l = links.get(x.net)
      if (!l) {
        if (!x.removed && [...links.values()].filter(live).length >= MAX_LINKS) continue
        links.set(x.net, x); dirty = true; continue
      }
      const newer = x.updated > l.updated || (x.updated === l.updated && x.by > l.by)
      if (x.id !== l.id) {
        // made again (or ended and made again): the old one's leases and queued messages end with it
        if (newer) { if (live(l)) ended(l.name); links.set(x.net, x); behind.delete(x.net); dirty = true }
        continue
      }
      if (newer) {
        if (live(l) && x.removed) ended(l.name)
        else if (live(l) && x.name !== l.name) renamed(l.name, x.name)
        Object.assign(l, { name: x.name, paired: x.paired, pairedCert: x.pairedCert, at: x.at, updated: x.updated, by: x.by })
        if (x.removed) { l.removed = true; behind.delete(l.net) } else delete l.removed
        dirty = true
      }
      if (x.key && x.keyAt > l.keyAt) { l.key = x.key; l.keyAt = x.keyAt; dirty = true }
      for (const [k, g] of Object.entries(x.out)) if (!l.out[k] || g.updated > l.out[k].updated) { l.out[k] = g; dirty = true }
      if (x.in.updated > l.in.updated) { l.in = x.in; dirty = true }
    }
    dirty = settleNames() || dirty
    if (dirty) { save(false); void listenAll() }
    return dirty
  }

  // ---- keeping up ----
  let lastHello = 0
  const timer = setInterval(() => {
    for (const n of behind) if (!links.get(n) || !live(/** @type {Link} */ (links.get(n)))) behind.delete(n)
    void listenAll()
    if (now() - lastHello >= HELLO_EVERY) { lastHello = now(); void greetAll() }
    else if (behind.size) void greetAll()
  }, 60_000)
  timer.unref?.()
  let dkWas = roster.dk

  return {
    start, wait, cancel, join, pairProof, pairIn, gate, handle, send, grant, remove, listenAll, greetAll, merge, digest,
    canonical, lease, sessionsOf, linkOfHolder,
    /** @param {string} net */
    get: (/** @type {string} */ net) => links.get(net),
    has: (/** @type {string} */ host) => !!resolve(host),
    hosts: () => [...links.values()].filter(live).flatMap(l => [l.name + LINK_SUFFIX, ...[...copyOf(l.net).members.values()].map(m => addrOf(l, m.host))]),
    /**
     * A lease holder at a linked machine, as that network names it (<agent>@<its machine>), by the
     * name it goes by here; one not of that network is marked as named there.
     * @param {string} authority @param {string} holder
     */
    holderName(authority, holder) {
      const r = resolve(authority)
      if (!r) return holder
      const at = holder.lastIndexOf('@'), h = holder.slice(at + 1)
      const m = [...copyOf(r.link.net).members.values()].find(x => x.host === h)
      return m ? `${holder.slice(0, at)}@${addrOf(r.link, m.host)}` : `${holder} (as ${r.link.name}${LINK_SUFFIX} names it)`
    },
    /** The machine key a linked network's machine proves (the node's identity check). @param {Link} l @param {string} fp */
    keyOf: (/** @type {Link} */ l, /** @type {string} */ fp) => machineKey(l, fp),
    /** For the hellos at home: what we know about links. */
    state: () => shareable(),
    /** Our discovery key changed (a removal here): new keys; every linked network is told at once, and until one of its machines has our new list. */
    rotated() {
      if (roster.dk === dkWas) return
      dkWas = roster.dk
      for (const l of links.values()) if (live(l)) behind.add(l.net)
      void listenAll()
      void greetAll(true)
    },
    /** For `natter links`, status and the peers tool: no secrets. */
    list: () => {
      const problem = roster.linkView().missing.length ? 'this network\'s member list can\'t be shown to linked networks yet (a machine on an older nattermatic changed it): upgrade it, or run `natter compact` on the founding machine' : null
      return [...links.values()].filter(live).map(l => {
        const hosts = new Set([...copyOf(l.net).members.values()].map(m => m.host))
        return {
          name: l.name + LINK_SUFFIX, net: l.net, since: l.at, lastSeen: health.get(l.net)?.lastSeen || null, lastError: health.get(l.net)?.lastError || null,
          ...(problem ? { problem } : {}),
          machines: [...hosts].map(h => addrOf(l, h)),
          out: grantsOut(l).map(g => ({ ...g, reply: !!l.out[grantKey(g.kind, g.agent, g.host)]?.reply })),
          in: l.in.list.filter(g => g.until > now() && hosts.has(g.host)).map(g => ({ ...g, address: `${g.agent}@${addrOf(l, g.host)}` })),
        }
      })
    },
    async stop() {
      clearInterval(timer)
      endPending('this machine\'s node is stopping', 503)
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
 * Requests over a fresh stream (pairing), one connection for all: TLS on it, then each `post` with
 * what `make` builds from the connection's exporter. The agent runs TLS over the stream it's given and
 * dials nothing; a request that would go on any other connection fails.
 * @param {import('node:stream').Duplex} stream
 */
function pairOut(stream) {
  const agent = new StreamAgent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: false, minVersion: 'TLSv1.3' }, stream)
  /** @type {import('node:tls').TLSSocket | null} the connection the first request made */
  let conn = null
  /**
   * @param {string} p @param {(ekm: Buffer) => { headers: Record<string, string>, body: object }} make
   * @returns {Promise<{ status: number, data: any, ekm: Buffer }>}
   */
  const post = (p, make) => new Promise((resolve, reject) => {
    /** @type {Buffer | null} */
    let ekm = null
    let settled = false
    const finish = (/** @type {Error | null} */ e, /** @type {any} */ v = null) => { if (settled) return; settled = true; clearTimeout(timer); if (e) { agent.destroy(); reject(e) } else resolve(v) }
    const req = https.request({ host: 'localhost', port: 1, servername: '', agent, method: 'POST', path: p, timeout: 15_000 }, res => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', c => { buf += c; if (buf.length > MAX_BODY) { finish(new Error('the other machine\'s answer was too big')); res.destroy() } })
      res.on('end', () => { let data = null; try { data = JSON.parse(buf) } catch {} finish(null, { status: res.statusCode || 0, data, ekm }) })
      res.on('error', e => finish(e))
    })
    const timer = setTimeout(() => { finish(new Error('the other machine didn\'t answer in time')); req.destroy() }, 15_000)
    req.on('error', e => finish(e))
    const send = (/** @type {import('node:tls').TLSSocket} */ t) => {
      try {
        if (conn && t !== conn) throw new Error('the connection was lost')
        conn = t
        ekm = exporterOf(t)
        const { headers, body } = make(ekm)
        const text = JSON.stringify(body)
        for (const [k, v] of Object.entries({ ...headers, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) })) req.setHeader(k, v)
        req.end(text)
      } catch (e) { req.destroy(/** @type {Error} */ (e)) }
    }
    req.on('socket', s => {
      const t = /** @type {import('node:tls').TLSSocket} */ (s)
      if (conn) return send(t)                       // the same connection, kept: TLS is up
      t.once('secureConnect', () => send(t))
    })
  })
  return { post, close: () => agent.destroy() }
}
