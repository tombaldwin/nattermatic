# Sealed messages

Status: built for 0.6.0, after a review by Fable of an earlier draft (its changes are folded in).

## The problem

Messages are encrypted between machines (TLS 1.3, machine keys proved inside it) and signed end to end
by the sending machine, so nobody can alter one. But while the recipient's machine is offline, the
sender hands copies to up to three other members (`replicate`, src/messages.js), which store the
envelope as it is and deliver it later. Before 0.6.0 they could read it.

The aim: a message's text can be read only by the machines at its two ends. Holders still see who
is writing to whom, when, and roughly how much.

## Sealing (src/crypto.js)

Each machine's long-term P-256 identity key is in the roster's signed `add` record, so every member
has every member's public key. To seal for machine R, sender S:

1. Makes a one-off P-256 key pair and does ECDH with R's identity key.
2. Derives a 256-bit key with HKDF-SHA256: salt = the one-off public key (65-byte uncompressed
   point), info = `JSON.stringify(["nattermatic-seal-1", S fp, R fp])`.
3. Pads the text: a 2-byte length, the UTF-8 text, zeros to a multiple of 256 bytes.
4. Encrypts with AES-256-GCM, random 12-byte IV, associated data
   `JSON.stringify(["nattermatic-seal-1", id, from, to, sent_at, expires_at])`.
5. The body is `"\u0001seal1:" + base64url(keyId(8) || onePub(65) || iv(12) || ct || tag(16))`, where
   keyId is the first 8 bytes of sha256(R fp), so R can tell "sealed for a key I had before I rejoined"
   from anything else.
6. Signs the envelope as always: the signature covers the sealed body.

The rest of the envelope is unchanged, so any node, of any version, verifies, holds and hands on a
sealed envelope as it does any other. Only the recipient needs to open it.

**The identity key does ECDH as well as ECDSA.** Acceptable: the inputs are domain-separated, Node
refuses points off the curve as they're imported, P-256 has cofactor 1. A separate encryption key in
the roster would need every member to learn it before it could be sent to.

**Re-signing is no use to a member.** A member could strip a sealed body's signature and sign it as
its own, but the sender's address (associated data) and key (key derivation) are bound in, so it
wouldn't open. Nor would a sealed body moved into another envelope.

**The marker is a body prefix**, not an envelope field: holders rebuild envelopes from stored columns,
and `envPayload` signs only the known fields, so an older holder would drop a new one. A send from a
session has a leading U+0001 replaced, so no honest sender writes the prefix; a body with it that won't
open is refused, from anyone. A sender on 0.5.0 can only spoil its own message that way.

**Size.** Every node checks 64 KB on the envelope body. A sealed body is 7 + base64(101 + padded text),
so the most text that fits is 48,894 bytes; the limit on what a session sends is now 48,000 bytes, to
any machine.

## Who gets sealed messages

A machine's hello carries `seal: 1` from 0.6.0; a hello without it says the machine can't open sealed
messages. Only a machine's own hello counts (`noteVersion`, src/peers.js), so no member can speak for
another. The peers table keeps `version` and `seal`.

A message for another machine is stored unsigned and signed as it's first handed over (`signed`,
src/messages.js), to the machine or to a holder:

- the recipient has said it opens sealed messages: sealed, then signed;
- it has said it runs a version that doesn't: signed as it is. A direct send's answer says so, and
  the node log notes it once per machine (a send that was queued, and lease notices, aren't reported
  to an agent);
- it hasn't said (never heard from, or `seal` is NULL: last heard from before this machine was
  upgraded, by a version that didn't keep it): left unsigned. It waits on the sender, and **no copy goes to another machine**,
  since a copy then could only be unsealed. Before handing anything over, the sender says hello to a
  machine it hasn't heard from (`deliver`, and `localSend` for a direct send, up to 3 s), so this only
  lasts while the machine is unreachable.

Once signed, a row is sent unchanged on every try.

## Storage (src/store.js)

`messages.text` (nullable): the text, where `body` isn't it. `body` is always what went over the wire,
which `same()` compares when a copy arrives again; storing opened text in `body` would make a
resent copy look like a different message, and the sender would mark it failed.

- Sender: `text` is set at send. Once handed over, `body` is wiped and `text` kept for `natter log`;
  `dropSentText` wipes both when the store is full.
- Recipient: `accept` opens a sealed body for this machine before storing it, and sets `text`. A copy
  held here that turns out to be for this machine is opened then (`accept` with a held row, and
  `takeIn`). Lease notices are parsed from the opened text.
- Holder: unchanged. `text` is null, and `body` is wiped once handed over.
- Readers use `text ?? body`: the session pump, `/local/history`, `natter log` and `watch`.
- Rows from older versions have `text` null and read as before.

## Refusals

- Won't open (wrong sender, envelope or key, tampered, malformed): `null`, so the sender doesn't retry
  and marks it failed. `unseal` never throws: an exception in `accept` would read as a storage
  failure, and the sender would retry forever.
- Sealed for this machine's previous key: `'rekeyed'`, listed in `/v1/deliver`'s answer; the sender
  marks it failed with a reason that says so.

## Limits (SECURITY.md, Known limitations)

- Holders see sender, recipient, time, and size to within 256 bytes.
- No forward secrecy beyond the one-off sender key: a member that keeps a held copy and later gets the
  recipient's `node.key` can open it. Store and forward rules out agreeing a key with the recipient.
- Machines on 0.5.0 or earlier get messages unsealed; one upgraded while others were offline may get
  a few until it's heard from.
- "End to end" is machine to machine: both ends keep the text.
- A machine that goes back to 0.5.0 after saying it opens sealed messages can't open what was sealed
  for it in between; those are shown to its agents as sealed text. Others stop sealing for it once
  they hear its next hello.

## Tests

test/unit/seal.test.js: round trip; every bound field, the sender and the recipient key checked;
tampered bytes, a point off the curve and junk refused without throwing; padding; the size limit; a
holder's store has no text, the recipient opens it, the sender's later copy is taken as the same
message; mail for a machine not yet heard from waits and isn't copied; an older recipient gets it
plain and a direct send's answer says so; the U+0001 scrub; a rekeyed refusal reaches the sender; a held copy for
an alias is opened on `takeIn`; the store's text column. test/unit/lease-notice.test.js: a lease
notice is sealed and parsed from the opened text. test/e2e/messaging.js: a real holder's database
holds the copy sealed, without its text.
