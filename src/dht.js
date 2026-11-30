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
// A machine announces only under the newest discovery key, never one still in its 14-day grace: a
// removed machine holds those, and on a DHT it could otherwise find every member's address anywhere in
// the world. It looks up under those older keys too, though, so a member that missed a removal (still
// announcing under the key it has) is found, and given the new roster when it's greeted.
//
// Stage 1b: each machine also accepts HyperDHT connections under its key for the hour, and a member
// that can't be reached over TCP (behind another router) is dialled through the DHT instead: HyperDHT
// punches a hole through both NATs, or pairs the two ends through a blind relay when it can't. Today's
// TLS runs unchanged inside that connection, gate and identity proofs included, so the DHT stream is
// just another way to carry the same bytes. A member that can be reached from outside can run a relay
// (dhtRelayServe); its key goes in its record, and the others use it.
import fs from 'node:fs'
import { Duplex } from 'node:stream'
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
const OLD_SERVER_MS = 15 * 60_000      // after an epoch change, the last hour's key still takes connections this long (lookups are 10 min apart)
// a connection through the DHT that carries nothing either way for this long is closed (the node keeps an
// idle one 60 s for the next request: a little longer here, so that comes first)
const CONN_IDLE_MS = 75_000
const MAX_CONNECTIONS = 256            // DHT connections taken at once (each member keeps one to us for a minute: tls.js); anyone who sees an announcement can connect (they meet the gate, as at the TCP port)
const MAX_RELAY_SESSIONS = 32          // relay sessions served at once
const DIAL_MS = 10_000                 // a hole punch takes a few round trips (DHT_CONNECT_MS counts on these)
const RELAY_DIAL_MS = 12_000           // ...and pairing through a relay a few more
const NEEDS_RELAY_MS = 10 * 60_000     // a machine no hole could be punched to is dialled through the relay straight away for this long
const RELAY_FAILED_MS = 10 * 60_000    // a relay that couldn't pair us is tried after the others for this long
const RELAYS_TRIED = 2                 // relays one dial tries, in turn
// how long a dial may take in all: a hole punch, then a relay or two (tls.js gives connecting this much)
export const DHT_CONNECT_MS = 10_000 + RELAYS_TRIED * 12_000
const URGENT_GAP = 5_000               // a lookup asked for because a known key stopped answering (a removal moved everyone)
const LOOKUP_OLD_DKS = 3               // older discovery keys (in grace) looked up, never announced under: for members that missed a removal
const RELAY_KEY = /^[0-9a-f]{64}$/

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
 * @param {{ dk: string, epoch: number, net: string, me: import('./types.js').Identity, pub: string, addrs: string[], at: number, relay?: string }} o
 *   pub: the Ed25519 key (hex) it is stored under, which it also takes connections under; relay: the key
 *   (hex) of the blind relay it runs, if any
 * @returns {Buffer}
 */
export function sealRecord({ dk, epoch, net, me, pub, addrs, at, relay = '' }) {
  const list = addrs.filter(recordAddr).slice(0, MAX_ADDRS)
  if (relay && !RELAY_KEY.test(relay)) throw new Error('bad relay key')
  const sig = signDhtRecord(me.key, { net, epoch, pub, addrs: list, at, relay })
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(dk, epoch), iv)
  const body = Buffer.concat([c.update(JSON.stringify({ v: 1, fp: me.fp, addrs: list, at, sig, ...(relay ? { relay } : {}) })), c.final()])
  const out = Buffer.concat([iv, body, c.getAuthTag()])
  if (out.length > MAX_RECORD) throw new Error('DHT record too big')
  return out
}

/**
 * A record found under `pub` in `epoch`, if it is a current member's: who it is and its addresses.
 * Null for anything else (it didn't decrypt, its signature or its binding doesn't hold, it's stale,
 * or it's ours).
 * @param {{ dk: string, epoch: number, net: string, pub: string, buf: Buffer, member: (fp: string) => import('./types.js').Member | undefined, self: string, now: number }} o
 * @returns {{ fp: string, host: string, addrs: string[], at: number, pub: string, relay: string } | null}
 *   pub: the key it takes DHT connections under this epoch; relay: its blind relay's key, or ''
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
  const relay = d.relay ?? ''
  if (relay !== '' && (typeof relay !== 'string' || !RELAY_KEY.test(relay))) return null
  if (!RELAY_KEY.test(pub)) return null
  const m = member(d.fp)
  if (!m || m.fp !== d.fp) return null
  if (!verifyDhtRecord(m.publicKey, { net, epoch, pub, addrs: d.addrs, at: d.at, relay }, d.sig)) return null
  return { fp: m.fp, host: m.host, addrs: d.addrs, at: d.at, pub, relay }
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
 * A HyperDHT connection (a streamx stream) as a Node stream, which TLS can run over. It has no
 * remoteAddress: nothing that checks for a loopback client (the local API) can mistake it for one.
 * @param {any} s @returns {Duplex}
 */
export function toNodeStream(s, idleMs = 0) {
  let last = Date.now()
  /** @type {NodeJS.Timeout | undefined} */
  let idle
  // nothing either way for idleMs: closed (whatever stage it's at: TLS, or HTTP keep-alive)
  const check = () => { if (Date.now() - last >= idleMs) d.destroy(); else idle = setTimeout(check, idleMs - (Date.now() - last)).unref?.() }
  const d = new Duplex({
    write(chunk, _enc, cb) { last = Date.now(); if (s.write(chunk) === false) s.once('drain', () => cb()); else cb() },
    final(cb) { s.end(); cb() },
    read() { s.resume() },
    destroy(err, cb) { clearTimeout(idle); s.destroy(); cb(err) },
  })
  if (idleMs) idle = setTimeout(check, idleMs).unref?.()
  s.on('data', (/** @type {Buffer} */ c) => { last = Date.now(); if (!d.push(c)) s.pause() })
  s.on('end', () => d.push(null))
  s.on('error', (/** @type {Error} */ e) => d.destroy(e))
  s.on('close', () => { if (!d.destroyed) d.destroy() })
  return d
}

/**
 * Publish this machine's record, and look up the other members'. Returns null (and logs why) if
 * HyperDHT can't be loaded: discovery then works the ways it did before.
 * @param {{
 *   cfg: import('./types.js').Config,
 *   roster: import('./roster.js').Roster,
 *   onPeer: (p: { fp: string, host: string, addrs: string[], pub: string, relay: string, at: number }) => void,
 *   serve?: (conn: Duplex, kind: 'node' | 'pair') => void,
 *   log: (...a: unknown[]) => void,
 *   stats?: ReturnType<typeof import('./stats.js').createStats>,
 *   now?: () => number,
 * }} o serve: hand a connection that came in over the DHT to the node's TLS server (or, for a team
 *   link's pairing code, to the one that answers only pairing)
 */
export async function startDht({ cfg, roster, onPeer, serve, log, stats, now = Date.now }) {
  /** @type {any} */
  let DHT
  try { DHT = (await import(/** @type {string} */ ('hyperdht'))).default } catch (e) {
    log(`DHT discovery is on, but HyperDHT could not be loaded (${errMsg(e)}): machines are found the other ways only`)
    return null
  }
  const seed = loadSeed(cfg.dir)
  if (cfg.dhtBootstrapGiven && !cfg.dhtBootstrap?.length) {
    log('DHT discovery is on, but dhtBootstrap names no node HyperDHT can use (it takes IPv4 host:port), so it stays off: the public DHT is used only when dhtBootstrap is left out')
    return null
  }
  const dht = new DHT(cfg.dhtBootstrap?.length ? { bootstrap: cfg.dhtBootstrap } : {})
  const me = cfg.identity
  /** @param {string} route @param {number} out @param {number} back */
  const count = (route, out = 0, back = 0) => { if (stats?.on) stats.add('out', `dht/${route}`, out, back) }
  /** @param {number} epoch @param {string} dk */
  const keyPairFor = (epoch, dk) => DHT.keyPair(keySeed(seed, topicFor(dk, epoch)))

  // ---- relays: our own, if we run one, and the ones members' records name ----
  /** @type {{ server: any, relay: any, publicKey: string } | null} */
  let ownRelay = null
  if (cfg.dhtRelayServe) {
    try {
      const { default: BlindRelay } = await import(/** @type {string} */ ('blind-relay'))
      const relay = new BlindRelay.Server({ createStream: (/** @type {any} */ o) => dht.createRawStream({ ...o, framed: true }) })
      // a stable key (from the seed), so members can find it whatever the hour
      const keyPair = DHT.keyPair(crypto.createHmac('sha256', seed).update('nattermatic-dht-relay-1').digest())
      let sessions = 0
      const server = dht.createServer({ accept: () => sessions < MAX_RELAY_SESSIONS }, (/** @type {any} */ sock) => {
        sessions++
        count('relayed')
        sock.on('close', () => { sessions-- })
        sock.on('error', () => {})
        const session = relay.accept(sock, { id: sock.remotePublicKey })
        session.on('error', () => {})
      })
      await server.listen(keyPair)
      ownRelay = { server, relay, publicKey: keyPair.publicKey.toString('hex') }
      log(`running a blind relay on the DHT for the other members (key ${ownRelay.publicKey.slice(0, 12)}…)`)
    } catch (e) { log('could not start the DHT relay:', errMsg(e)) }
  }
  /** @type {Map<string, { relay: string, at: number }>} member -> the relay its record named */
  const memberRelays = new Map()
  /** @type {Map<string, number>} relay -> when pairing through it last failed */
  const relayFailed = new Map()
  /**
   * Relays to pair through if no hole can be punched, in the order to try them: configured ones, and
   * ones current members run (not ours, and not a removed machine's), shuffled, those that failed
   * lately last.
   */
  function relays() {
    const fresh = [...memberRelays].filter(([fp, r]) => roster.members.has(fp) && now() - r.at < MAX_AGE_MS).map(([, r]) => r.relay)
    const all = [...new Set([...(cfg.dhtRelays ?? []).filter(k => RELAY_KEY.test(k)), ...fresh])].filter(k => k !== ownRelay?.publicKey)
    for (let i = all.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [all[i], all[j]] = [all[j], all[i]] }
    const failed = (/** @type {string} */ k) => now() - (relayFailed.get(k) ?? -Infinity) < RELAY_FAILED_MS ? 1 : 0
    return all.sort((a, b) => failed(a) - failed(b)).slice(0, RELAYS_TRIED)
  }

  // ---- taking connections under our key for the hour ----
  /** @type {Set<any>} connections open now (closed at stop: a server's close doesn't end them) */
  const conns = new Set()
  /** @param {any} keyPair @param {'node' | 'pair'} [kind] */
  async function listenOn(keyPair, kind = 'node') {
    const server = dht.createServer({ accept: () => conns.size < MAX_CONNECTIONS }, (/** @type {any} */ sock) => {
      if (!serve) return sock.destroy()
      conns.add(sock)
      count('accepted')
      sock.on('close', () => { conns.delete(sock) })
      sock.on('error', () => {})
      serve(toNodeStream(sock, CONN_IDLE_MS), kind)
    })
    await server.listen(keyPair)
    return server
  }
  /** @type {any} the server for the key we announce now */
  let server = null
  /** @type {string} the key it listens under (hex) */
  let serverKey = ''
  /** @type {Set<any>} servers for last hour's key, closing soon */
  const retiring = new Set()
  /** @type {string} the discovery key the running server's key is from */
  let heldDk = ''

  /** @type {{ dk: string, epoch: number, topic: Buffer, keyPair: any, addrs: string } | null} what we announced last */
  let current = null
  let lastAnnounce = 0, lastSeq = 0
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
    // no address to publish (only names in dhtAddrs, say): the record still says where to dial us on the DHT
    if (!addrs.length && !noAddrsLogged) { noAddrsLogged = true; log('no IP address to publish on the DHT (dhtAddrs takes IP addresses): members can still reach this machine through the DHT') }
    const prev = current
    const at = now()
    const value = sealRecord({ dk, epoch, net: cfg.net, me, pub: keyPair.publicKey.toString('hex'), addrs, at, relay: ownRelay?.publicKey ?? '' })
    // (a retry after a failed announce finds the server for this key already listening)
    if (serverKey !== keyPair.publicKey.toString('hex')) {
      const old = server
      server = await listenOn(keyPair)
      serverKey = keyPair.publicKey.toString('hex')
      // last hour's key still takes connections a while (members find the new one at their next
      // lookup); after a removal it stops at once, and so does any older one: the removed machine may know them
      if (old) {
        if (heldDk !== dk) {
          void old.close().catch(() => {})
          for (const r of retiring) { retiring.delete(r); void r.close().catch(() => {}) }
        } else { retiring.add(old); setTimeout(() => { if (retiring.delete(old)) void old.close().catch(() => {}) }, OLD_SERVER_MS).unref?.() }
      }
      heldDk = dk
    }
    await dht.announce(topic, keyPair).finished()
    count('announce')
    // seconds, but never less than the last we put: a clock stepped back would otherwise have every
    // update refused as older than what's there
    const seq = lastSeq = Math.max(Math.floor(at / 1000), lastSeq + 1)
    await dht.mutablePut(keyPair, value, { seq })
    count('put', value.length)
    current = { dk, epoch, topic, keyPair, addrs: addrs.join(',') }
    lastAnnounce = at
    // the last epoch's (or key's) announcement goes, and its record is overwritten with nothing:
    // after a removal, nothing is left under a topic the removed machine can still work out
    if (prev && !prev.topic.equals(topic)) {
      try { await dht.unannounce(prev.topic, prev.keyPair) } catch {}
      try { await dht.mutablePut(prev.keyPair, TOMBSTONE, { seq: lastSeq = lastSeq + 1 }) } catch {}
      count('retire')
    }
    // a new discovery key (a removal): every member moves to a new topic and key at about the same
    // time, so look for where they went in a moment, and again shortly
    if (prev && prev.dk !== dk) for (const wait of [3_000, 15_000]) setTimeout(() => { if (!closed) void lookupNow() }, wait).unref?.()
    if (!prev || prev.dk !== dk) log(`announced on the DHT (${addrs.length} address${addrs.length === 1 ? '' : 'es'}), and taking connections through it`)
  }
  let noAddrsLogged = false, again = false
  /**
   * Announce now, or again once the one under way is done if the discovery key changed meanwhile (it
   * read the old one). After a removal, servers under an older key stop at once: the removed machine
   * may know it.
   */
  function announceNow() {
    if (server && heldDk && heldDk !== roster.dk) {
      void server.close().catch(() => {}); server = null; serverKey = ''
      for (const r of retiring) { retiring.delete(r); void r.close().catch(() => {}) }
    }
    if (announcing) { again = true; return announcing }
    announcing = (async () => {
      do {
        again = false
        await announce().catch(e => log('DHT announce failed:', errMsg(e)))
      } while (again && !closed && current?.dk !== roster.dk)
    })().finally(() => { announcing = null })
    return announcing
  }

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

  /**
   * Look up every epoch near now; returns how many members' records were found (a member's records
   * in two epochs count once). Under the newest key, and
   * also under the older ones still in their grace (at most LOOKUP_OLD_DKS): nothing of ours is ever
   * published under those, but a member that missed a removal still announces under one, and this is how
   * it's found and brought up to date. (What the removed machine announces there names no member and is
   * refused.)
   */
  async function lookup() {
    const newest = roster.dk
    if (!newest || closed) return 0
    lastLookup = now()
    foundNow = []
    /** @type {Set<string>} */
    const found = new Set()
    const dks = [newest, ...roster.gateDks(now()).filter(k => k !== newest).reverse().slice(0, LOOKUP_OLD_DKS)]
    for (const dk of dks) for (const epoch of epochsAt(now())) {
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
          found.add(rec.fp)
          count('found')
          foundNow.push(`${rec.host} ${rec.addrs.join(',')}`)
          if (rec.relay) memberRelays.set(rec.fp, { relay: rec.relay, at: now() }); else memberRelays.delete(rec.fp)
          onPeer(rec)
        }
      }))
    }
    const sig = foundNow.sort().join(';')
    gap = sig === foundWas ? Math.min(gap * 2, LOOKUP_EVERY) : LOOKUP_GAP
    foundWas = sig
    return found.size
  }
  /** Look up now unless one is under way. */
  const lookupNow = () => looking ??= lookup().catch(e => { log('DHT lookup failed:', errMsg(e)); return 0 }).finally(() => { looking = null })
  /**
   * A member can't be reached: look it up, but no sooner than `gap` after the last (backing off while
   * nothing changes). Urgent (a key from a record stopped answering): within URGENT_GAP, whatever the backoff.
   * @param {boolean} [urgent]
   */
  function lookupSoon(urgent = false) {
    if (closed || looking) return
    const wait = Math.max(0, lastLookup + (urgent ? Math.min(gap, URGENT_GAP) : gap) - now())
    if (soon) { if (!urgent) return; clearTimeout(soon) }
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

  /** @type {Map<string, number>} DHT key -> when a hole couldn't be punched to it (dialled through the relay since) */
  const needsRelay = new Map()
  /**
   * One attempt at a connection to `pub`, through `relayThrough` if given.
   * @param {string} pub @param {Buffer | null} relayThrough @returns {Promise<Duplex>}
   */
  function connectOnce(pub, relayThrough) {
    const t = now()
    return new Promise((resolve, reject) => {
      const sock = dht.connect(Buffer.from(pub, 'hex'), relayThrough ? { relayThrough } : {})
      const timer = setTimeout(() => { sock.destroy(); reject(Object.assign(new Error('could not connect through the DHT in time'), { code: 'DIAL_TIMEOUT' })) }, relayThrough ? RELAY_DIAL_MS : DIAL_MS)
      sock.once('open', () => {
        clearTimeout(timer)
        count(relayThrough ? 'dialedWithRelay' : 'dialed', 0, now() - t)    // bytes_out: how long it took (ms)
        sock.setKeepAlive?.(5000)
        resolve(toNodeStream(sock))
      })
      sock.once('error', (/** @type {any} */ e) => { clearTimeout(timer); reject(e) })
    })
  }
  /**
   * A connection to the member taking connections under `pub` (from its record), through the DHT: a hole
   * punched through both NATs, or, if that fails and a relay is known, paired through the relay (and
   * that machine is dialled through the relay straight away for a while). Relays carry only what can't
   * go direct.
   * @param {string} pub hex @param {{ home?: boolean }} [o] home: a member's key (not found: our members
   *   may have moved, so look again soon); a team link's or a pairing code's isn't
   * @returns {Promise<Duplex>}
   */
  async function dial(pub, { home = true } = {}) {
    if (closed) throw new Error('DHT stopped')
    if (!RELAY_KEY.test(pub)) throw new Error('bad DHT key')
    // a node that hasn't bootstrapped yet finds no one (a link made right after starting, say)
    try { await dht.fullyBootstrapped() } catch {}
    const rs = relays()
    const relayFirst = rs.length > 0 && now() - (needsRelay.get(pub) ?? -Infinity) < NEEDS_RELAY_MS
    if (!relayFirst) {
      try {
        return await connectOnce(pub, null)
      } catch (e) {
        const code = String(/** @type {any} */ (e)?.code)
        // the member isn't under that key any more (a new hour, or a removal moved everyone): look again soon
        if (/PEER_NOT_FOUND/.test(code)) { count('dialFailed'); if (home) lookupSoon(true); throw new Error(`could not connect through the DHT: ${code}`) }
        if (!rs.length) { count('dialFailed'); throw new Error(`could not connect through the DHT: ${code !== 'undefined' ? code : errMsg(e)}`) }
      }
    }
    // found, but no hole could be punched (now, or lately): through a relay, the next if one fails
    /** @type {unknown} */
    let last
    for (const r of rs) {
      try {
        const conn = await connectOnce(pub, Buffer.from(r, 'hex'))
        relayFailed.delete(r)
        needsRelay.set(pub, now())                 // (again after a relay-first success: still no hole, as far as we know)
        if (needsRelay.size > 1000) for (const k of [...needsRelay.keys()].slice(0, 500)) needsRelay.delete(k)
        return conn
      } catch (e) {
        last = e
        if (/PEER_NOT_FOUND/.test(String(/** @type {any} */ (e)?.code))) break
        relayFailed.set(r, now())
        if (relayFailed.size > 100) for (const k of [...relayFailed.keys()].slice(0, 50)) relayFailed.delete(k)
      }
    }
    count('dialFailed')
    throw new Error(`could not connect through the DHT, ${relayFirst ? '' : 'directly or '}through a relay: ${/** @type {any} */ (last)?.code || errMsg(last)}`)
  }


  /** @type {Set<any>} servers listen() started (team links, pairing: links.js) */
  const extra = new Set()
  /**
   * Take connections under the key from `seed` too (a team link's key for the hour, or a pairing
   * code's), handed to `serve` as ours are. Returns a function that stops it.
   * @param {Buffer} seed @param {{ pair?: boolean }} [o] pair: a pairing code's (its connections are
   *   served apart, by what answers pairing only)
   * @returns {Promise<() => Promise<void>>}
   */
  async function listen(seed, { pair = false } = {}) {
    if (closed) throw new Error('DHT stopped')
    // a server started before the DHT has bootstrapped is announced to nobody, and so can't be found
    try { await dht.fullyBootstrapped() } catch {}
    const s = await listenOn(DHT.keyPair(seed), pair ? 'pair' : 'node')
    extra.add(s)
    return async () => { extra.delete(s); await s.close() }
  }

  return {
    dial,
    listen,
    /** The HyperDHT key pair from a seed. @param {Buffer} seed */
    keyPair: (/** @type {Buffer} */ seed) => DHT.keyPair(seed),
    /** HyperDHT's own counters: how it sees its NAT (randomized: a new port per destination), hole punches by kind, relay attempts and successes */
    dhtStats: () => ({ nat: { host: dht.host, port: dht.port, firewalled: dht.firewalled, randomized: dht.randomized }, punches: { ...dht.stats.punches }, relaying: { ...dht.stats.relaying }, relay: ownRelay ? { key: ownRelay.publicKey, ...ownRelay.relay.stats.pairings } : null }),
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
      for (const s of [server, ...retiring, ...extra, ownRelay?.server]) if (s) try { await s.close() } catch {}
      for (const c of conns) c.destroy()
      try { await dht.destroy() } catch {}
    },
  }
}
