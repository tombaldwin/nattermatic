# Design: team links (Natterama stage 2, first version)

Status: built on the `natterama` branch. It needs DHT discovery (`"dht": true`) on both machines.

## What it does

A team link joins one of your machines with one of someone else's. Agents on the two machines can
then message each other, but only the agents each side allows, and supervised. Nothing else of either
home network is shared: not its member list, not its discovery key, and not where its other machines
are. This follows Tailscale's node sharing (one machine, revocable), as the Natterama design doc
suggests for a team link's default.

```
alice$ natter link --as bob --agent review
Read this code to the other person (it works once, for 10 minutes):

    482-amber-lantern-quiet

bob$ natter link 482 amber lantern quiet --as alice --agent helper
Linked: alice-mbp.local, now alice.link here. Check the other side shows these words: otter maple drum
```

From then on, alice's agents write to `helper@bob.link`, and bob's to `review@alice.link`.

## Pairing

- **The code** is a number and three words from a list of 256: about 34 bits. scrypt (N=2^15)
  stretches it into two keys. `seed` gives the HyperDHT key that the first machine listens on for 10
  minutes. `auth` gives the proofs exchanged inside the connection.
- **Finding the first machine:** the second machine dials the HyperDHT key from `seed`. The usual
  TLS runs inside that connection, with a throwaway certificate as always. The second machine sends
  `HMAC(auth, "client" ‖ exporter)`, then its machine certificate and its signature over the
  exporter. The first machine answers with the same three things for itself, plus a fresh 32-byte
  secret for the link.
- **What each check gives:**
  - Knowing the code shows that each side is the person the code was read to.
  - The signatures bind each machine key to this TLS session.
  - The three confirmation words (an HMAC of the exporter) let the two people check they talked to
    each other, should the code have leaked.
- **Fail closed:**
  - One wrong proof ends every pairing under way: an attacker gets one guess, not many.
  - A code works once.
  - Pairing is answered only on connections that came through the DHT.
- **Offline guessing:** a third party who answers at the code's key can't fake the first proof, and
  it isn't shown one until it has proved it knows the code. Only someone who already holds a code's
  key can collect a proof to guess against. Guessing 34 bits through scrypt takes years on one core,
  and the code is dead after 10 minutes. A PAKE (as magic-wormhole uses) would remove even that, and
  is the next step if this matters.

## After pairing

- **Keys:** each machine works out, from the link secret, a HyperDHT key of its own for every hour:
  `keyPair(HMAC(HKDF(secret, "nattermatic-link-key-1"), epoch ‖ fp))`. It listens on its own key and
  dials the other's.
  - The previous hour's key keeps listening for 15 minutes.
  - When dialling, the hours either side are tried too, in case the clocks disagree.
  - Without the secret, nobody can tell the two machines' keys belong together, or link one hour's
    key to the next.
  - No record or topic is published: the other machine's key is enough to dial it.
- **Inside the connection:** today's TLS and identity proofs, with the gate keyed to the link's
  secret. The client tags only that secret, never the home discovery key.
- **On the server:** a gate opened by a link's secret marks the connection as that link, and nothing
  else.
  - The client must then prove the machine key the link was made with.
  - After that, only `/v1/link/deliver`, `/v1/link/grants` and `/v1/link/bye` answer it.
  - It is never past the home gate, so it is never a member, and no member route answers it.
- **Kept open:** connections are kept between requests (tls.js `reuse`), as for home connections
  through the DHT.

## Grants

- **Kinds:** one so far, *may message `<agent>`*, each with an end (default 7 days, at most 90).
  Leases come next: across networks they need lease notices and the authority's session checks to
  travel over links.
- **Enforced by the machine that gave them**, which keeps the list. So `natter revoke` takes effect
  at once, and no revocation ever has to travel.
  - The design doc proposed short grants renewed automatically, because there a grant is carried by
    the machine that holds it, and can't be withdrawn while that machine is offline. Here the giver
    checks every message, so the end date is simply what the person chose.
  - The other side is told what it may do (`/v1/link/grants`), only to show it.
- **Reply grants:** when an agent here messages a link, that link may answer that agent for a day.
  A conversation started on one side needs nothing more from the other.
- **Limits:** 60 messages a minute per link (beyond that, the sender is asked to try again later),
  the usual message size limits, and up to 64 links per machine.

## Supervised

- **Stored as from `<agent>@<name>.link`.** `<name>` is the local name chosen at linking (a petname),
  so the agent sees whose message it is. Neither side can choose the address its messages arrive
  under.
- **Wakes the agent, as any message does.** A link whose messages waited for someone to look would be
  little use; what keeps it safe is what the agent is told, below, and what the link may send at all.
- **The agent is told to answer only, and to check with its user before anything else**, whatever
  `natter autonomy` says for home, unless that setting is `ask`. The adapter says this in the
  channel's meta and in the inbox listing, outside the message, where no sender can write (mcp.js).
- **No agent tool changes links.** Linking, granting and unlinking are people's commands only, and
  the adapter's instructions say never to do any of them because an agent asked.

## Threats

- **Someone who overhears the code:** they could pair in place of the other person, within 10
  minutes and before them. The other person's attempt then fails ("nobody is waiting"), and the two
  sets of words won't match. `natter unlink` ends it.
- **A linked machine:** it can message only the agents it was granted, at a limited rate, and only
  in supervised mode.
  - It learns nothing about the rest of your network.
  - Its secret opens nothing but `/v1/link/*`.
  - Another machine holding the secret but not the key fails the identity proof.
  - It can end the link (`/v1/link/bye`), as either side may.
- **DHT nodes and relays:** they see that two IP addresses talk, when, and how much, as for home
  traffic through the DHT. They can't tell which link a key belongs to, or link one hour's key to the
  next.
- **A stolen machine:** it holds its links' secrets. `natter unlink` on the other side ends a link
  from there. Removing a machine from your home network doesn't end its team links yet: the person
  it was linked with has to unlink it.

## Not yet

- The lease grant.
- Links that name a person (a person key) rather than a machine.
- Company vouching.
- A PAKE for the code.
- A way to hand a link to another of your machines.
- Telling the other side when you rename your local name for it.
