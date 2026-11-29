// Finding members on HyperDHT (Natterama stage 1a): each machine publishes where it can be reached,
// and the others look it up and dial those addresses over today's TLS connections. Nothing about the
// transport changes, and a machine on 0.4.x is found the ways it always was.
//
// A DHT answer is only a hint. DHT nodes can lie, drop records or crowd ours out, so:
//   - The topic is derived from the network's newest discovery key and the hour (the epoch). Outsiders
//     can't tell which network a topic belongs to, or link one hour's to the next.
//   - Each machine announces under an Ed25519 key of its own for that topic (derived from a seed that
//     never leaves the machine), so its records can't be linked across hours by key either.
//   - The record stored under that key is encrypted under a key derived from the discovery key and the
//     epoch, and signed by the machine key (P-256, the one on the roster), binding it to the Ed25519 key
//     it is stored under, the network, the epoch and its addresses. Anything that doesn't decrypt, or
//     isn't signed by a current member, is dropped.
//   - An address in a record goes to the same probe as a LAN beacon's: it is used for the member only
//     once the machine there proves it holds the member's key.
// Only the newest discovery key is used, never the ones still in their 14-day grace: a removed machine
// holds those, and on a DHT it could otherwise find every member's address anywhere in the world. A
// machine that missed a removal finds the others the ways it does today (LAN, names, gossip).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { signDhtRecord, verifyDhtRecord } from './crypto.js'
import { localIPv4s, errMsg } from './config.js'

export const EPOCH_MS = 3600_000
const SKEW_MS = 10 * 60_000            // near an epoch's edge, the neighbouring epoch is looked up too (clocks differ)
const ANNOUNCE_EVERY = 10 * 60_000     // HyperDHT forgets an announcement after 20 minutes
const CHECK_EVERY = 60_000             // has the epoch, the discovery key or an address changed?
const LOOKUP_EVERY = 10 * 60_000
const LOOKUP_GAP = 60_000              // asked for sooner (a member can't be reached): at most this often
const START_LOOKUPS = [5_000, 20_000]  // after the first lookup, while members are missing: machines started together announce at about the same time
const MAX_AGE_MS = 2 * EPOCH_MS        // a record older than this is stale
const MAX_AHEAD_MS = EPOCH_MS          // ...and one further ahead than this, from a bad clock
const MAX_ADDRS = 4
const MAX_FOUND = 256                  // keys taken from one lookup: anyone can announce under a topic they know
const GET_CONCURRENCY = 8
const MAX_RECORD = 1000                // what a DHT node stores
const TOMBSTONE = Buffer.from([0])

/** @param {number} t */
export const epochOf = t => Math.floor(t / EPOCH_MS)

/** @param {string} dk base64 @param {string} info */
const derive = (dk, info) => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(dk, 'base64'), Buffer.alloc(0), info, 32))

/** The topic members announce under in `epoch`. @param {string} dk @param {number} epoch */
export const topicFor = (dk, epoch) => crypto.createHmac('sha256', derive(dk, 'nattermatic-dht-topic-1')).update(String(epoch)).digest()

/** The key records in `epoch` are encrypted under. @param {string} dk @param {number} epoch */
const sealKey = (dk, epoch) => derive(dk, `nattermatic-dht-record-1:${epoch}`)

/** The seed of this machine's Ed25519 key under `topic`: only this machine can make it. @param {Buffer} seed @param {Buffer} topic */
export const keySeed = (seed, topic) => crypto.createHmac('sha256', seed).update('nattermatic-dht-key-1').update(topic).digest()

/** The epochs a lookup at `t` asks about: the current one, and a neighbour within SKEW_MS of its edge. @param {number} t */
export function epochsAt(t) {
  const e = epochOf(t), out = [e]
  if (t - e * EPOCH_MS < SKEW_MS) out.push(e - 1)
  if ((e + 1) * EPOCH_MS - t < SKEW_MS) out.push(e + 1)
  return out
}

/**
 * An address a record may carry: an IP literal and a port. Never a name: a record must not be able to
 * make a node look a name up (an address a member gossips already can; a DHT record needn't add to it).
 * @param {unknown} a
 */
export function recordAddr(a) {
  if (typeof a !== 'string' || a.length > 60) return false
  const m = a.match(/^(?:(\d{1,3}(?:\.\d{1,3}){3})|\[([0-9a-f:.]+)\]):(\d{1,5})$/i)
  if (!m) return false
  if (m[1] && !m[1].split('.').every(o => Number(o) <= 255)) return false
  if (m[2] && !m[2].includes(':')) return false
  const port = Number(m[3])
  return port > 0 && port < 65536
}

/**
 * The record this machine stores under its key for `epoch`.
 * @param {{ dk: string, epoch: number, net: string, me: import('./types.js').Identity, pub: string, addrs: string[], at: number }} o
 *   pub: the Ed25519 key (hex) it is stored under
 * @returns {Buffer}
 */
export function sealRecord({ dk, epoch, net, me, pub, addrs, at }) {
  const list = addrs.filter(recordAddr).slice(0, MAX_ADDRS)
  const sig = signDhtRecord(me.key, { net, epoch, pub, addrs: list, at })
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(dk, epoch), iv)
  const body = Buffer.concat([c.update(JSON.stringify({ v: 1, fp: me.fp, addrs: list, at, sig })), c.final()])
  const out = Buffer.concat([iv, body, c.getAuthTag()])
  if (out.length > MAX_RECORD) throw new Error('DHT record too big')
  return out
}

/**
 * A record found under `pub` in `epoch`, if it is a current member's: who it is and its addresses.
 * Null for anything else (it didn't decrypt, its signature or its binding doesn't hold, it's stale,
 * or it's ours).
 * @param {{ dk: string, epoch: number, net: string, pub: string, buf: Buffer, member: (fp: string) => import('./types.js').Member | undefined, self: string, now: number }} o
 * @returns {{ fp: string, host: string, addrs: string[], at: number } | null}
 */
export function openRecord({ dk, epoch, net, pub, buf, member, self, now }) {
  if (!Buffer.isBuffer(buf) || buf.length < 29 || buf.length > MAX_RECORD) return null
  /** @type {any} */
  let d
  try {
    const dec = crypto.createDecipheriv('aes-256-gcm', sealKey(dk, epoch), buf.subarray(0, 12))
    dec.setAuthTag(buf.subarray(buf.length - 16))
    d = JSON.parse(Buffer.concat([dec.update(buf.subarray(12, buf.length - 16)), dec.final()]).toString('utf8'))
  } catch { return null }
  if (!d || d.v !== 1 || typeof d.fp !== 'string' || d.fp === self || !Number.isSafeInteger(d.at)) return null
  if (!Array.isArray(d.addrs) || d.addrs.length > MAX_ADDRS || !d.addrs.every(recordAddr)) return null
  if (d.at < now - MAX_AGE_MS || d.at > now + MAX_AHEAD_MS) return null
  const m = member(d.fp)
  if (!m || m.fp !== d.fp) return null
  if (!verifyDhtRecord(m.publicKey, { net, epoch, pub, addrs: d.addrs, at: d.at }, d.sig)) return null
  return { fp: m.fp, host: m.host, addrs: d.addrs, at: d.at }
}

/** This machine's DHT seed, made on first use and kept (readable only by its user). @param {string} dir */
export function loadSeed(dir) {
  const file = path.join(dir, 'dht.seed')
  try {
    const b = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64')
    if (b.length === 32) return b
  } catch {}
  const b = crypto.randomBytes(32)
  fs.writeFileSync(file, b.toString('base64') + '\n', { mode: 0o600 })
  return b
}

/**
 * Where this machine can be reached, as published: the configured list if there is one, or else the
 * public address the DHT sees (with our port: reachable only through a forwarded port, or on IPv6),
 * then the LAN and Tailscale ones.
 * @param {import('./types.js').Config} cfg @param {string | null} publicIp
 */
export function publishAddrs(cfg, publicIp) {
  if (cfg.dhtAddrs?.length) return cfg.dhtAddrs.filter(recordAddr).slice(0, MAX_ADDRS)
  const ips = [...(publicIp ? [publicIp] : []), ...localIPv4s().filter(ip => !ip.startsWith('127.'))]
  return [...new Set(ips.map(ip => ip.includes(':') ? `[${ip}]:${cfg.port}` : `${ip}:${cfg.port}`))].filter(recordAddr).slice(0, MAX_ADDRS)
}

/**
 * Publish this machine's record, and look up the other members'. Returns null (and logs why) if
 * HyperDHT can't be loaded: discovery then works the ways it did before.
 * @param {{
 *   cfg: import('./types.js').Config,
 *   roster: import('./roster.js').Roster,
 *   onPeer: (p: { fp: string, host: string, addrs: string[] }) => void,
 *   log: (...a: unknown[]) => void,
 *   stats?: ReturnType<typeof import('./stats.js').createStats>,
 *   now?: () => number,
 * }} o
 */
export async function startDht({ cfg, roster, onPeer, log, stats, now = Date.now }) {
  /** @type {any} */
  let DHT
  try { DHT = (await import(/** @type {string} */ ('hyperdht'))).default } catch (e) {
    log(`DHT discovery is on, but HyperDHT could not be loaded (${errMsg(e)}): machines are found the other ways only`)
    return null
  }
  const seed = loadSeed(cfg.dir)
  const dht = new DHT(cfg.dhtBootstrap?.length ? { bootstrap: cfg.dhtBootstrap } : {})
  const me = cfg.identity
  /** @param {string} route @param {number} out @param {number} back */
  const count = (route, out = 0, back = 0) => { if (stats?.on) stats.add('out', `dht/${route}`, out, back) }
  /** @param {number} epoch @param {string} dk */
  const keyPairFor = (epoch, dk) => DHT.keyPair(keySeed(seed, topicFor(dk, epoch)))

  /** @type {{ dk: string, epoch: number, topic: Buffer, keyPair: any, addrs: string } | null} what we announced last */
  let current = null
  let lastAnnounce = 0
  let closed = false
  /** @type {Promise<void> | null} */
  let announcing = null

  async function announce() {
    const dk = roster.dk
    if (!dk || closed) return                       // fail closed: no key, nothing published
    const epoch = epochOf(now()), topic = topicFor(dk, epoch)
    const keyPair = keyPairFor(epoch, dk)
    const pubIp = typeof dht.host === 'string' && dht.host ? dht.host : null
    const addrs = publishAddrs(cfg, pubIp)
    if (!addrs.length) return
    const prev = current
    const at = now()
    const value = sealRecord({ dk, epoch, net: cfg.net, me, pub: keyPair.publicKey.toString('hex'), addrs, at })
    await dht.announce(topic, keyPair).finished()
    count('announce')
    await dht.mutablePut(keyPair, value, { seq: Math.floor(at / 1000) })
    count('put', value.length)
    current = { dk, epoch, topic, keyPair, addrs: addrs.join(',') }
    lastAnnounce = at
    // the last epoch's (or key's) announcement goes, and its record is overwritten with nothing:
    // after a removal, nothing is left under a topic the removed machine can still work out
    if (prev && !prev.topic.equals(topic)) {
      try { await dht.unannounce(prev.topic, prev.keyPair) } catch {}
      try { await dht.mutablePut(prev.keyPair, TOMBSTONE, { seq: Math.floor(at / 1000) + 1 }) } catch {}
      count('retire')
    }
    if (!prev || prev.dk !== dk) log(`announced on the DHT (${addrs.length} address${addrs.length === 1 ? '' : 'es'})`)
  }
  /** Announce now unless one is under way. */
  const announceNow = () => announcing ??= announce().catch(e => log('DHT announce failed:', errMsg(e))).finally(() => { announcing = null })

  /** Re-announce when the epoch, the discovery key or our addresses change, and before the last one expires. */
  function check() {
    if (closed) return
    const dk = roster.dk
    const pubIp = typeof dht.host === 'string' && dht.host ? dht.host : null
    if (!current || current.dk !== dk || current.epoch !== epochOf(now()) || current.addrs !== publishAddrs(cfg, pubIp).join(',') || now() - lastAnnounce >= ANNOUNCE_EVERY) announceNow()
  }

  let lastLookup = 0
  // a lookup asked for because a member can't be reached: no more often than `gap`, which doubles (to
  // LOOKUP_EVERY) while lookups find nothing new, so a machine that's off for days costs little
  let gap = LOOKUP_GAP
  let foundWas = ''
  /** @type {string[]} what this lookup found, as host and addresses */
  let foundNow = []
  /** @type {Promise<number> | null} */
  let looking = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let soon = null

  /** Look up every epoch near now under the newest key; returns how many member records were found. */
  async function lookup() {
    const dk = roster.dk
    if (!dk || closed) return 0
    lastLookup = now()
    foundNow = []
    let found = 0
    for (const epoch of epochsAt(now())) {
      const topic = topicFor(dk, epoch)
      const mine = keyPairFor(epoch, dk).publicKey.toString('hex')
      /** @type {Set<string>} */
      const keys = new Set()
      try {
        for await (const r of dht.lookup(topic)) {
          for (const p of r.peers || []) {
            const k = Buffer.isBuffer(p.publicKey) ? p.publicKey.toString('hex') : ''
            if (k && k !== mine && keys.size < MAX_FOUND) keys.add(k)
          }
        }
      } catch (e) { log('DHT lookup failed:', errMsg(e)); continue }
      count('lookup', 0, keys.size)
      const list = [...keys]
      let i = 0
      await Promise.all(Array.from({ length: Math.min(GET_CONCURRENCY, list.length) }, async () => {
        while (i < list.length && !closed) {
          const pub = list[i++]
          let got
          try { got = await dht.mutableGet(Buffer.from(pub, 'hex'), { latest: true }) } catch { continue }
          const buf = got?.value
          count('get', 0, Buffer.isBuffer(buf) ? buf.length : 0)
          if (!Buffer.isBuffer(buf)) continue
          const rec = openRecord({ dk, epoch, net: cfg.net, pub, buf, member: fp => roster.members.get(fp), self: me.fp, now: now() })
          if (!rec) { if (buf.length > 1) count('rejected'); continue }
          found++
          count('found')
          foundNow.push(`${rec.host} ${rec.addrs.join(',')}`)
          onPeer(rec)
        }
      }))
    }
    const sig = foundNow.sort().join(';')
    gap = sig === foundWas ? Math.min(gap * 2, LOOKUP_EVERY) : LOOKUP_GAP
    foundWas = sig
    return found
  }
  /** Look up now unless one is under way. */
  const lookupNow = () => looking ??= lookup().catch(e => { log('DHT lookup failed:', errMsg(e)); return 0 }).finally(() => { looking = null })
  /** A member can't be reached: look it up, but no more often than LOOKUP_GAP. */
  function lookupSoon() {
    if (closed || soon || looking) return
    const wait = Math.max(0, lastLookup + gap - now())
    soon = setTimeout(() => { soon = null; void lookupNow() }, wait)
    soon.unref?.()
  }

  const timers = [setInterval(check, CHECK_EVERY), setInterval(() => { if (now() - lastLookup >= LOOKUP_EVERY) void lookupNow() }, CHECK_EVERY)]
  for (const t of timers) t.unref?.()
  void (async () => {
    try { await dht.fullyBootstrapped() } catch {}
    if (closed) return
    await announceNow()
    // the first lookup comes before most machines started with us have announced: look again soon while any member is missing
    for (const wait of [0, ...START_LOOKUPS]) {
      if (wait) await new Promise(r => setTimeout(r, wait).unref?.())
      if (closed) return
      const found = await lookupNow()
      if (found >= roster.members.size - 1) return
    }
  })()

  return {
    announce: announceNow,
    lookup: lookupNow,
    lookupSoon,
    /** how long a lookup asked for by lookupSoon waits after the last (tests) */
    lookupGap: () => gap,
    /** what was announced last, for status and tests */
    announced: () => current && { epoch: current.epoch, addrs: current.addrs.split(','), pub: current.keyPair.publicKey.toString('hex') },
    async stop() {
      closed = true
      timers.forEach(clearInterval)
      if (soon) clearTimeout(soon)
      if (current) try { await dht.unannounce(current.topic, current.keyPair) } catch {}
      try { await dht.destroy() } catch {}
    },
  }
}
