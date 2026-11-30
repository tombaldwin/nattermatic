import crypto from 'node:crypto'

/** Constant-time string comparison; false unless both are strings. @param {unknown} a @param {unknown} b */
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/** @param {string} s */
export const sha256 = s => crypto.createHash('sha256').update(s).digest('base64url')

/** @param {crypto.KeyLike} key @param {string} payload */
const sign = (key, payload) => crypto.sign('sha256', Buffer.from(payload), key).toString('base64url')
/** @param {crypto.KeyLike} pub @param {string} payload @param {unknown} sig */
function verify(pub, payload, sig) {
  if (typeof sig !== 'string' || sig.length > 200) return false
  try { return crypto.verify('sha256', Buffer.from(payload), pub, Buffer.from(sig, 'base64url')) } catch { return false }
}

/** @param {Omit<import('./types.js').Envelope, 'sig'>} m */
const envPayload = m => JSON.stringify(['agentlink-env-1', m.id, m.from, m.to, m.sent_at, m.expires_at, m.body])
/**
 * Envelope signature by the sending machine's key: end to end, so nobody relaying a message
 * (holders, other members) can alter it, and a member can't send as another machine.
 * @param {string} key PEM private key @param {Omit<import('./types.js').Envelope, 'sig'>} m
 */
export const signEnvelope = (key, m) => sign(key, envPayload(m))
/** @param {crypto.KeyLike} pub @param {import('./types.js').Envelope} m */
export const verifyEnvelope = (pub, m) => verify(pub, envPayload(m), m.sig)

/**
 * What a record's signature covers. A record in link form (what a linked network is sent: see
 * linkForm) carries hashes of its discovery keys in place of the keys, and is signed apart, under its
 * own label, so a link-form signature can never pass for a member record's or the other way round.
 * @param {Omit<import('./types.js').RosterRecord, 'sig'>} r
 */
const recPayload = r => r.dkh !== undefined || r.khs !== undefined
  ? JSON.stringify(['nattermatic-roster-link-1', r.type, r.host ?? '', r.fp, r.cert ?? '', r.at, r.by, r.dkh ?? '',
    ...(r.type === 'remove' ? [(r.seen ?? []).join(',')] : r.type === 'snapshot' ? [JSON.stringify(r.list), JSON.stringify(r.khs)] : [])])
  : JSON.stringify(['agentlink-roster-1', r.type, r.host ?? '', r.fp, r.cert ?? '', r.at, r.by, r.dk ?? '',
    ...(r.type === 'remove' ? [(r.seen ?? []).join(',')] : r.type === 'snapshot' ? [JSON.stringify(r.list), JSON.stringify(r.keys)] : [])])
/**
 * A discovery key's hash, as a linked network sees it: enough to tell which key a share of a link's
 * key is from (links.js), and nothing that opens anything here (gate tags, beacons and DHT topics are
 * all keyed by the discovery key itself).
 * @param {string} dk
 */
export const dkHash = dk => crypto.createHmac('sha256', Buffer.from(dk, 'base64')).update('nattermatic-link-view-1').digest('base64')
/** Does this record carry a discovery key (and so need a link-form signature to be shown to a link)? @param {Omit<import('./types.js').RosterRecord, 'sig'>} r */
export const carriesKey = r => r.dk !== undefined || r.keys !== undefined
/**
 * A record as a linked network is sent it: its discovery keys hashed, under the link-form signature
 * (lsig); a record with no key goes as it is, its own signature checking out as at home.
 * @param {import('./types.js').RosterRecord} r @returns {import('./types.js').RosterRecord | null} null: it needs an lsig and has none
 */
export function linkForm(r) {
  const { dk, keys, lsig, sig, ...rest } = r
  if (!carriesKey(r)) return { ...rest, sig }
  if (!lsig) return null
  return { ...rest, ...(dk !== undefined ? { dkh: dkHash(dk) } : {}), ...(keys !== undefined ? { khs: keys.map(([k, at]) => /** @type {[string, number]} */ ([dkHash(k), at])) } : {}), sig: lsig }
}
/** The link-form signature of a record we sign. @param {string} key @param {Omit<import('./types.js').RosterRecord, 'sig'>} r */
export const signLinkForm = (key, r) => sign(key, recPayload(/** @type {any} */ (linkForm({ ...r, sig: '', lsig: 'x' }))))
/** @param {crypto.KeyLike} pub @param {import('./types.js').RosterRecord} r */
export const verifyLinkForm = (pub, r) => { const l = linkForm({ ...r, lsig: 'x' }); return !!l && verify(pub, recPayload(l), r.lsig) }
/**
 * A short id for a roster record (what a remove record lists in `seen`): of its content, not its
 * signature. A signature can be re-encoded by anyone and still verify, so it can't say which record
 * this is, and a copy with a different signature is the same record.
 * @param {Omit<import('./types.js').RosterRecord, 'sig'>} r
 */
export const recId = r => { let id = ids.get(r); if (!id) ids.set(r, id = sha256(recPayload(r)).slice(0, 22)); return id }
// records aren't changed once made, and replaying a roster asks for each one's id several times
/** @type {WeakMap<object, string>} */
const ids = new WeakMap()
/**
 * What a check of a record is remembered under: its whole content and signature. Never the signature
 * alone, or a signature that was good for one record would pass for any other record carrying it.
 * @param {import('./types.js').RosterRecord} r
 */
export const recKey = r => sha256(JSON.stringify([recPayload(r), r.sig]))
/** @param {string} key @param {Omit<import('./types.js').RosterRecord, 'sig'>} r */
export const signRecord = (key, r) => sign(key, recPayload(r))
/** @param {crypto.KeyLike} pub @param {import('./types.js').RosterRecord} r */
export const verifyRecord = (pub, r) => verify(pub, recPayload(r), r.sig)

/**
 * What binds a DHT record (see dht.js) to the machine that wrote it: its machine key signs the
 * network, the epoch, the Ed25519 key the record is stored under, its addresses, when it was made, and
 * the blind relay it runs, if it runs one.
 * @param {{ net: string, epoch: number, pub: string, addrs: string[], at: number, relay?: string }} r
 */
const dhtPayload = r => JSON.stringify(['nattermatic-dht-1', r.net, r.epoch, r.pub, r.addrs, r.at, r.relay ?? ''])
/** @param {string} key PEM @param {{ net: string, epoch: number, pub: string, addrs: string[], at: number, relay?: string }} r */
export const signDhtRecord = (key, r) => sign(key, dhtPayload(r))
/** @param {crypto.KeyLike} pub @param {{ net: string, epoch: number, pub: string, addrs: string[], at: number, relay?: string }} r @param {unknown} sig */
export const verifyDhtRecord = (pub, r, sig) => verify(pub, dhtPayload(r), sig)

/** A fresh discovery key (shared by members, only ever sent over member TLS connections). */
export const newDiscoveryKey = () => crypto.randomBytes(32).toString('base64')

/**
 * LAN discovery beacons are encrypted under the discovery key, so people on the same network
 * (a café) see opaque packets: no machine name, nothing stable to recognise a laptop by.
 * @param {string} dk base64 key @param {object} obj
 */
export function sealBeacon(dk, obj) {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(dk, 'base64'), iv)
  const body = Buffer.concat([c.update(JSON.stringify(obj)), c.final()])
  return Buffer.concat([iv, body, c.getAuthTag()])
}
/** @param {string[]} dks keys to try @param {Buffer} buf @returns {any} the beacon, or null */
export function openBeacon(dks, buf) {
  if (buf.length < 29 || buf.length > 2048) return null
  for (const dk of [...dks].reverse()) {      // the current key is the one nearly every beacon uses
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(dk, 'base64'), buf.subarray(0, 12))
      d.setAuthTag(buf.subarray(buf.length - 16))
      return JSON.parse(Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8'))
    } catch {}
  }
  return null
}

/** A random URL- and shell-safe token. */
export const randomToken = (bytes = 18) => {
  for (;;) { const s = crypto.randomBytes(bytes).toString('base64url'); if (!s.startsWith('-')) return s }
}

// ---- in-band identity (see docs/design/unlinkable-keys.md) ----
// A node's TLS certificate is a throwaway, so the handshake itself proves nothing. Instead, on each
// connection, the client first proves it holds a discovery key (the "gate": a stranger gets a 404
// like any other path), the server then signs the connection's TLS exporter with its machine key,
// and only then does the client sign it with its own and send its request. Both signatures are
// bound to that one TLS session, so they can't be replayed or relayed onto another connection.

/** @param {string} dk */
const gateKey = dk => crypto.createHmac('sha256', Buffer.from(dk, 'base64')).update('agentlink-gate-1').digest()
/** @param {string} dk @param {Buffer} ekm */
const gateTag = (dk, ekm) => crypto.createHmac('sha256', gateKey(dk)).update(ekm).digest('base64url')
const GATE_TAGS = 4                    // tags read from a header (0.4.6 and earlier send the newest four keys')

/**
 * Which discovery keys to tag a connection with, at most GATE_TAGS of them: the newest three, for a
 * node that is up to date, ahead of us, or a few removals behind (however long ago: a node's gate
 * always takes its own newest key, so a machine that was away past the grace period can still be
 * reached and brought up to date), and the oldest we hold still in grace, for one that missed a
 * burst of removals (each brings a new key; a gate takes any key it holds that is still in grace, so
 * whatever it missed, it holds that one if it heard of anything since). Tagging only the newest few,
 * as before, left a node that missed that many removals in one round shut to the remover.
 * @param {string[]} all every key, oldest first @param {string[]} inGrace the oldest key in grace (or all of them, oldest first)
 */
export const tagKeys = (all, inGrace) => [...new Set([...all.slice(-(GATE_TAGS - 1)).reverse(), ...inGrace.slice(0, 1)])]

/**
 * Tags proving we hold the network's discovery key, for one connection (`ekm`: its TLS exporter):
 * one for each of `dks` (see tagKeys), up to the number a gate reads.
 * @param {string[]} dks @param {Buffer} ekm
 */
export const gateTags = (dks, ekm) => dks.slice(0, GATE_TAGS).map(dk => gateTag(dk, ekm)).join(',')

/**
 * Does `header` hold a tag for one of `dks`? Old keys count too: they only let a client learn which
 * member it is talking to, and anyone who ever held one already has the member list.
 * @param {string[]} dks @param {Buffer} ekm @param {unknown} header
 */
export function gateOk(dks, ekm, header) {
  if (typeof header !== 'string' || header.length > 64 * GATE_TAGS) return false
  const tags = header.split(',').slice(0, GATE_TAGS)
  return dks.some(dk => { const want = gateTag(dk, ekm); return tags.some(t => safeEq(t, want)) })
}

/** @param {'server' | 'client'} role @param {Buffer} ekm */
const authPayload = (role, ekm) => JSON.stringify(['agentlink-auth-1', role, ekm.toString('base64')])
/** Sign this connection's exporter as `role`. @param {string} key PEM @param {'server' | 'client'} role @param {Buffer} ekm */
export const proveAuth = (key, role, ekm) => sign(key, authPayload(role, ekm))
/** @param {crypto.KeyLike} pub @param {'server' | 'client'} role @param {Buffer} ekm @param {unknown} sig */
export const checkAuth = (pub, role, ekm, sig) => verify(pub, authPayload(role, ekm), sig)
