#!/usr/bin/env node
// Two machines, two routers (Natterama stage 1b): does a DHT connection get through, and how? Runs a
// throwaway two-machine network, one node on each machine, and pings across it until Ctrl-C:
//
//   machine 1:  node scripts/dht-pair.mjs host [--dht-only] [--relay] [--every 10] [--port-base 21000]
//               (writes results/dht-pair-invite.json: copy it to machine 2)
//   machine 2:  node scripts/dht-pair.mjs join dht-pair-invite.json [--every 10]
//
// Each side's session pings the other's every few seconds and answers pings, and each side reports the
// round trip, whether the other was reached by TCP or through the DHT, HyperDHT's hole punches by kind,
// dials made directly or through a relay, and the longest gap without an answer (switch networks, or
// sleep a laptop, to measure reconnecting). The summary goes to results/dht-pair-<side>.json.
//   --dht-only   publish an address nothing answers at, so only a DHT connection can reach this machine
//   --relay      this machine runs a blind relay for the other (it must be reachable from outside)
//   --relays k,… blind relays (HyperDHT keys, hex) to use when no hole can be punched
//   --bootstrap host:port,…  DHT bootstrap nodes instead of the public ones (scripts/nat-lab.mjs's own DHT)
//   --for s      stop after this many seconds, as Ctrl-C would
//   --out dir    where the invite and the summary go (default results/)
//
// Isolation, as scripts/scale.mjs: a temp home made for the run (never ~/.nattermatic), a port of its
// own (never 7777 or the end-to-end tests' 17771–17950), NATTERMATIC_* from the environment dropped,
// the public DHT used only for this network, made now and thrown away; only the node it started is
// killed. The invite file holds the second machine's (throwaway) key: delete it after.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { newIdentity } from '../src/cert.js'
import { Roster } from '../src/roster.js'
import { Local } from '../src/local.js'
import { readIdentity } from '../src/config.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIN = path.join(REPO, 'bin', 'natter.js')
const sleep = (/** @type {number} */ ms) => new Promise(r => setTimeout(r, ms))
const log = (/** @type {unknown[]} */ ...a) => console.error(new Date().toISOString().slice(11, 19), ...a)
const HOSTS = { host: 'pair-a.test', join: 'pair-b.test' }

const [mode, ...rest] = process.argv.slice(2)
if (mode !== 'host' && mode !== 'join') { console.error('usage: dht-pair.mjs host [--dht-only] [--relay] [--every s] [--port-base p] | join <invite.json> [--every s] [--dht-only]'); process.exit(2) }
const opt = (/** @type {string} */ k, /** @type {string} */ d) => { const i = rest.indexOf(`--${k}`); return i >= 0 ? rest[i + 1] : d }
const flag = (/** @type {string} */ k) => rest.includes(`--${k}`)
const every = Number(opt('every', '10')) * 1000
const port = Number(opt('port-base', '21000'))
const list = (/** @type {string} */ k) => opt(k, '').split(',').filter(Boolean)
const OUT = path.resolve(opt('out', path.join(REPO, 'results')))
if (!(port >= 1024 && port < 65536) || port === 7777 || (port >= 17771 && port <= 17950)) throw new Error(`--port-base ${port}: not 7777, not 17771–17950`)

// ---- the network: made by the host, carried to the other machine in the invite file ----
let invite
if (mode === 'host') {
  const a = newIdentity(), b = newIdentity()
  const net = Roster.genesis(a, HOSTS.host)
  net.add(a, HOSTS.join, b.cert)
  invite = { net: net.net, records: net.records, a: { key: a.key, cert: a.cert }, b: { key: b.key, cert: b.cert } }
  const file = path.join(OUT, 'dht-pair-invite.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ ...invite, a: undefined }), { mode: 0o600 })
  log(`wrote ${file}: copy it to the other machine and run: node scripts/dht-pair.mjs join dht-pair-invite.json`)
} else {
  const file = rest.find((x, i) => !x.startsWith('--') && x.endsWith('.json') && !rest[i - 1]?.startsWith('--'))
  if (!file) throw new Error('join needs the invite file')
  invite = JSON.parse(fs.readFileSync(file, 'utf8'))
}
const id = mode === 'host' ? invite.a : invite.b
const self = HOSTS[mode], other = mode === 'host' ? HOSTS.join : HOSTS.host

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nattermatic-pair-'))
fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
  host: self, port, discovery: false, routes: {}, peers: [], autoAliases: false, dht: true,
  ...(flag('dht-only') ? { dhtAddrs: ['127.0.0.1:1'] } : {}), ...(flag('relay') ? { dhtRelayServe: true } : {}),
  ...(list('relays').length ? { dhtRelays: list('relays') } : {}), ...(list('bootstrap').length ? { dhtBootstrap: list('bootstrap') } : {}),
}))
fs.writeFileSync(path.join(root, 'node.key'), id.key, { mode: 0o600 })
fs.writeFileSync(path.join(root, 'node.crt'), id.cert)
fs.writeFileSync(path.join(root, 'roster.json'), JSON.stringify({ net: invite.net, records: invite.records }))

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NATTERMATIC_')))
const out = fs.openSync(path.join(root, 'node.log'), 'a')
const proc = spawn(process.execPath, ['--no-warnings', BIN, 'node'], { env: { ...env, NATTERMATIC_HOME: root, NATTERMATIC_STATS: '1' }, stdio: ['ignore', out, out] })
const local = new Local({ identity: /** @type {any} */ (readIdentity(root)), port, dir: root })
let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  try { proc.kill('SIGTERM') } catch {}
  await Promise.race([new Promise(r => proc.once('exit', r)), sleep(4000)])
  try { proc.kill('SIGKILL') } catch {}
  try { fs.copyFileSync(path.join(root, 'node.log'), path.join(OUT, `dht-pair-${mode}-node.log`)) } catch {}
  fs.rmSync(root, { recursive: true, force: true })
}
process.on('exit', () => { try { proc.kill('SIGKILL') } catch {} })

for (let i = 0; i < 100 && !(await local.health()); i++) await sleep(100)
log(`node up as ${self} on port ${port} (home ${root}); pinging ${other} every ${every / 1000} s. Ctrl-C to stop`)

// ---- the session: answer pings, time pongs ----
/** @type {{ seq: number, sentAt: number, rtt: number | null, via: string }[]} */
const pings = []
let lastPong = Date.now(), longestGap = 0, seq = 0
const token = crypto.randomUUID()
const ac = new AbortController()
void (async () => {
  while (!stopping) {
    try {
      await local.stream('pair', token, async (ev, d) => {
        if (ev !== 'message') return
        await local.req('POST', '/local/ack', { name: 'pair', ids: [d.id], state: 'delivered' }).catch(() => {})
        let m = null
        try { m = JSON.parse(d.body) } catch {}
        if (m?.kind === 'ping') await local.req('POST', '/local/send', { from: 'pair', to: d.from, body: JSON.stringify({ kind: 'pong', seq: m.seq }) }).catch(() => {})
        if (m?.kind === 'pong') {
          const p = pings.find(x => x.seq === m.seq)
          if (p && p.rtt === null) {
            p.rtt = Date.now() - p.sentAt
            longestGap = Math.max(longestGap, Date.now() - lastPong)
            lastPong = Date.now()
          }
        }
      }, { signal: ac.signal })
    } catch {}
    await sleep(500)
  }
})()

/** What the node says about the DHT, and how the other machine was reached last. */
async function dhtNow() {
  const st = /** @type {any} */ (await local.req('GET', '/local/status').catch(() => null))
  const o = st?.stats?.out || {}
  return {
    via: st?.dht?.via?.includes(other) ? 'dht' : st?.peers?.some((/** @type {any} */ p) => p.host === other && p.addr) ? 'tcp' : '?',
    nat: st?.dht?.nat, punches: st?.dht?.punches, relaying: st?.dht?.relaying, relay: st?.dht?.relay ? { ...st.dht.relay, key: undefined } : null,
    dialed: o['dht/dialed']?.requests ?? 0, dialedWithRelay: o['dht/dialedWithRelay']?.requests ?? 0, dialFailed: o['dht/dialFailed']?.requests ?? 0, reused: o['dht/reused']?.requests ?? 0,
    dialMeanMs: o['dht/dialed']?.requests ? Math.round(o['dht/dialed'].bytes_out / o['dht/dialed'].requests) : null,
  }
}

function summary(/** @type {any} */ d) {
  const rtts = pings.map(p => p.rtt).filter(x => x !== null).sort((a, b) => /** @type {number} */ (a) - /** @type {number} */ (b))
  const at = (/** @type {number} */ q) => rtts.length ? rtts[Math.min(rtts.length - 1, Math.floor(q * rtts.length))] : null
  return {
    side: mode, self, other, at: new Date().toISOString(), dhtOnly: flag('dht-only'), relay: flag('relay'),
    pings: pings.length, answered: rtts.length, rttMs: { p50: at(0.5), p95: at(0.95), max: rtts.at(-1) ?? null },
    viaDhtShare: pings.length ? Math.round(pings.filter(p => p.via === 'dht').length / pings.length * 100) / 100 : null,
    longestGapMs: Math.max(longestGap, Date.now() - lastPong), ...d,
  }
}

async function finish() {
  if (stopping) return
  ac.abort()
  const s = summary(await dhtNow())
  const file = path.join(OUT, `dht-pair-${mode}.json`)
  fs.writeFileSync(file, JSON.stringify({ ...s, pingLog: pings }, null, 1) + '\n')
  console.log(JSON.stringify(s, null, 1))
  log(`wrote ${file}`)
  await stop()
  process.exit(0)
}
process.on('SIGINT', finish)
process.on('SIGTERM', finish)
if (Number(opt('for', '0')) > 0) setTimeout(finish, Number(opt('for', '0')) * 1000)

while (!stopping) {
  const d = await dhtNow()
  const p = { seq: ++seq, sentAt: Date.now(), rtt: null, via: d.via }
  pings.push(p)
  const r = /** @type {any} */ (await local.req('POST', '/local/send', { from: 'pair', to: `pair@${other}`, body: JSON.stringify({ kind: 'ping', seq: p.seq }) }).catch(e => ({ status: String(e.message || e) })))
  const prev = pings.at(-2)
  log(`#${p.seq} ${r?.status ?? '?'} via ${d.via}; last rtt ${prev?.rtt ?? '-'} ms; dials ${d.dialed} direct / ${d.dialedWithRelay} relay / ${d.dialFailed} failed (mean ${d.dialMeanMs ?? '-'} ms), ${d.reused} on kept connections; punches ${JSON.stringify(d.punches)}; relaying ${JSON.stringify(d.relaying)}`)
  await sleep(every)
}
