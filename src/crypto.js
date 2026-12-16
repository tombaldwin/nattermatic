import crypto from 'node:crypto'

/** Constant-time string comparison; false unless both are strings. @param {unknown} a @param {unknown} b */
export function safeEq(a, b) {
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

/** @param {Omit<import('./types.js').RosterRecord, 'sig'>} r */
const recPayload = r => JSON.stringify(['agentlink-roster-1', r.type, r.host ?? '', r.fp, r.cert ?? '', r.at, r.by, r.dk ?? '',
  ...(r.type === 'remove' ? [(r.seen ?? []).join(',')] : r.type === 'snapshot' ? [JSON.stringify(r.list), JSON.stringify(r.keys)] : [])])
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

// ---- sealed messages (see docs/design/sealed-messages.md) ----
// A message for another machine is sealed to that machine's identity key, so the members that hold
// copies of it while it's offline (and anything relaying it) can't read it: P-256 ECDH with a one-off
// key, HKDF-SHA256, AES-256-GCM. The envelope's other fields are the associated data, and the
// sender's and recipient's keys are in the key derivation, so a sealed body opens only in the envelope
// it was sealed in, from the machine that sealed it. The sender signs the sealed body as any other.
// The text is padded to a multiple of 256 bytes, so its length says little (a lease notice, say).

/** What a sealed body starts with: a session's own text never does (a send replaces a leading U+0001). */
export const SEAL_PREFIX = '\u0001seal1:'
const SEAL_LABEL = 'nattermatic-seal-1'
const KEY_ID = 8, POINT = 65, IV = 12, TAG = 16, PAD = 256
/** The most text that seals within MAX_MSG (64 KB) of envelope body: 48,894 bytes; the limit is a round 48 kB. */
export const MAX_SEALED_TEXT = 48_000

/** @param {string} fp */
const keyId = fp => crypto.createHash('sha256').update(fp).digest().subarray(0, KEY_ID)
/** @param {{ id: string, from: string, to: string, sent_at: number, expires_at: number }} m */
const sealAad = m => Buffer.from(JSON.stringify([SEAL_LABEL, m.id, m.from, m.to, m.sent_at, m.expires_at]))
/** @param {Buffer} secret @param {Buffer} onePub @param {string} fromFp @param {string} toFp */
const sealKey = (secret, onePub, fromFp, toFp) => Buffer.from(crypto.hkdfSync('sha256', secret, onePub, JSON.stringify([SEAL_LABEL, fromFp, toFp]), 32))

/** @param {string} body */
export const isSealed = body => body.startsWith(SEAL_PREFIX)

/**
 * Seal `text` for the machine with public key `toPub` (fingerprint `toFp`), from this machine (`fromFp`),
 * in the envelope `m` (its fields other than body and sig).
 * @param {{ id: string, from: string, to: string, sent_at: number, expires_at: number }} m
 * @param {string} text @param {string} fromFp @param {crypto.KeyObject} toPub @param {string} toFp
 */
export function seal(m, text, fromFp, toPub, toFp) {
  const plain = Buffer.from(text, 'utf8')
  if (plain.length > MAX_SEALED_TEXT) throw new Error(`too long to seal (${plain.length} bytes; at most ${MAX_SEALED_TEXT})`)
  const padded = Buffer.alloc(Math.ceil((plain.length + 2) / PAD) * PAD)
  padded.writeUInt16BE(plain.length, 0)
  plain.copy(padded, 2)
  const one = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const onePub = rawPoint(one.publicKey)
  const secret = crypto.diffieHellman({ privateKey: one.privateKey, publicKey: toPub })
  const iv = crypto.randomBytes(IV)
  const c = crypto.createCipheriv('aes-256-gcm', sealKey(secret, onePub, fromFp, toFp), iv)
  c.setAAD(sealAad(m))
  const ct = Buffer.concat([c.update(padded), c.final()])
  return SEAL_PREFIX + Buffer.concat([keyId(toFp), onePub, iv, ct, c.getAuthTag()]).toString('base64url')
}

/** A P-256 public key as an uncompressed point (0x04 || x || y). @param {crypto.KeyObject} pub */
function rawPoint(pub) {
  const j = /** @type {{ x: string, y: string }} */ (pub.export({ format: 'jwk' }))
  return Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')])
}

/**
 * Open a sealed body addressed to this machine. Never throws: the text, or why it won't open
 * ('rekeyed': sealed for another key of this machine's, from before it rejoined; 'bad': anything else).
 * @param {{ id: string, from: string, to: string, sent_at: number, expires_at: number }} m
 * @param {string} body @param {string} fromFp the key that signed the envelope
 * @param {string} myKey PEM private key @param {string} myFp
 * @returns {{ text: string } | { error: 'rekeyed' | 'bad' }}
 */
export function unseal(m, body, fromFp, myKey, myFp) {
  try {
    const b64 = body.slice(SEAL_PREFIX.length)
    if (!isSealed(body) || !/^[A-Za-z0-9_-]+$/.test(b64)) return { error: 'bad' }
    const buf = Buffer.from(b64, 'base64url')
    const head = KEY_ID + POINT + IV
    if (buf.length < head + PAD + TAG || (buf.length - head - TAG) % PAD) return { error: 'bad' }
    if (!buf.subarray(0, KEY_ID).equals(keyId(myFp))) return { error: 'rekeyed' }
    const onePub = buf.subarray(KEY_ID, KEY_ID + POINT)
    if (onePub[0] !== 4) return { error: 'bad' }
    // the point is checked to be on the curve as it's imported
    const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: onePub.subarray(1, 33).toString('base64url'), y: onePub.subarray(33).toString('base64url') }, format: 'jwk' })
    const secret = crypto.diffieHellman({ privateKey: crypto.createPrivateKey(myKey), publicKey: pub })
    const d = crypto.createDecipheriv('aes-256-gcm', sealKey(secret, onePub, fromFp, myFp), buf.subarray(KEY_ID + POINT, head))
    d.setAAD(sealAad(m))
    d.setAuthTag(buf.subarray(buf.length - TAG))
    const padded = Buffer.concat([d.update(buf.subarray(head, buf.length - TAG)), d.final()])
    const n = padded.readUInt16BE(0)
    if (n + 2 > padded.length || padded.subarray(n + 2).some(x => x !== 0)) return { error: 'bad' }
    const text = padded.subarray(2, n + 2).toString('utf8')
    // as a session's send would have left it, or the store couldn't give it back unchanged
    if (!text || !/** @type {any} */ (text).isWellFormed() || text.includes('\0') || Buffer.byteLength(text) !== n || isSealed(text)) return { error: 'bad' }
    return { text }
  } catch { return { error: 'bad' } }
}
