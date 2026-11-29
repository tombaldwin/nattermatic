#!/usr/bin/env node
// A NAT lab in Docker (Natterama stage 1b): two machines, each behind a router of its own, and a pretend
// internet between them with nothing on it but a HyperDHT testnet and a blind relay. Runs
// scripts/dht-pair.mjs on each machine, so each pings the other through whatever HyperDHT manages:
// a hole punched through both NATs, or the relay.
//
//   node scripts/nat-lab.mjs [--nat cone-cone,cone-symmetric,symmetric-symmetric] [--for 60] [--switch]
//                            [--every 2] [--dht-only]
//
//   --nat      which pairs of routers to try, each run in turn (default: all three):
//                cone        MASQUERADE: one public port per inside port, whoever it sends to (most home
//                            routers); answers only from where it sent (port-restricted)
//                symmetric   MASQUERADE --random-fully: a new public port for each destination (some
//                            carrier and corporate NATs); no hole can be punched between two of these
//   --for      seconds each run pings for (default 60)
//   --switch   halfway, move machine b to a third network behind another router (a laptop changing
//              Wi-Fi), and see how long until pings are answered again
//   --dht-only machines publish no address that answers, so only a DHT connection can reach them (by
//              default they publish what they would: the router's public address and their LAN address,
//              neither reachable from the other side)
//
// Isolation: nothing here can reach the real internet, so nothing touches the public DHT. The networks
// (natlab-*) are Docker bridges with Docker's masquerading off, and every container's route out through
// Docker is deleted (a machine's only way out is its router, and a router's goes nowhere). (Docker's
// "internal" networks can't be used: they drop anything addressed outside their own subnet, routers
// included.) The networks are and everything made is labelled nattermatic-natlab=<run> and removed
// at the end; nothing else is touched. Results go to results/nat-lab/<run>/. Needs Docker; the image
// (node:24 with iproute2 and iptables) is built once, which needs the internet.
//
// Inside the containers: `node scripts/nat-lab.mjs wan` runs the pretend internet's DHT and relay.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sleep = (/** @type {number} */ ms) => new Promise(r => setTimeout(r, ms))
const log = (/** @type {unknown[]} */ ...a) => console.error(new Date().toISOString().slice(11, 19), ...a)
const args = process.argv.slice(2)
const opt = (/** @type {string} */ k, /** @type {string} */ d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d }
const flag = (/** @type {string} */ k) => args.includes(`--${k}`)

const WAN_DHT = '10.250.0.10', DHT_PORT = 49737, RELAY_SEED = 'nattermatic-nat-lab-relay'

// ---- inside the "wan" container: a DHT of a few nodes, and a blind relay, on the pretend internet ----
if (args[0] === 'wan') {
  const { default: createTestnet } = await import(/** @type {string} */ ('hyperdht/testnet.js'))
  const { default: DHT } = await import(/** @type {string} */ ('hyperdht'))
  const { default: BlindRelay } = await import(/** @type {string} */ ('blind-relay'))
  const crypto = await import('node:crypto')
  const tn = await createTestnet(12, { host: WAN_DHT, port: DHT_PORT })
  const node = new DHT({ bootstrap: [`${WAN_DHT}:${DHT_PORT}`], ephemeral: false, firewalled: false })
  await node.fullyBootstrapped()
  const keyPair = DHT.keyPair(crypto.createHash('sha256').update(RELAY_SEED).digest())
  const relay = new BlindRelay.Server({ createStream: (/** @type {any} */ o) => node.createRawStream({ ...o, framed: true }) })
  const server = node.createServer({ shareLocalAddress: false }, (/** @type {any} */ sock) => {
    const session = relay.accept(sock, { id: sock.remotePublicKey })
    session.on('error', () => {})
  })
  await server.listen(keyPair)
  console.log(`ready relay=${keyPair.publicKey.toString('hex')}`)
  setInterval(() => console.log(`relay pairings ${JSON.stringify(relay.stats?.pairings ?? null)}`), 10_000).unref()
  process.on('SIGTERM', async () => { await server.close(); await node.destroy(); await tn.destroy(); process.exit(0) })
  await new Promise(() => {})
}

// ---- on the Mac: build the lab, run each pairing, tear down ----
const RUN = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const LABEL = `nattermatic-natlab=${RUN}`
const IMAGE = 'nattermatic-natlab:1'
const OUT = path.join(REPO, 'results', 'nat-lab', RUN)
const every = opt('every', '2'), seconds = Number(opt('for', '60'))
const kinds = opt('nat', 'cone-cone,cone-symmetric,symmetric-symmetric').split(',')
for (const k of kinds) if (!/^(cone|symmetric)-(cone|symmetric)$/.test(k)) throw new Error(`--nat ${k}: cone-cone, cone-symmetric, symmetric-cone or symmetric-symmetric`)

/** docker, failing loudly. @param {string[]} a @param {{ ok?: boolean }} [o] */
function docker(a, o = {}) {
  const r = spawnSync('docker', a, { encoding: 'utf8' })
  if (r.status !== 0 && !o.ok) throw new Error(`docker ${a.join(' ')}: ${r.stderr || r.stdout}`)
  return (r.stdout || '').trim()
}

function buildImage() {
  if (docker(['images', '-q', IMAGE])) return
  log(`building ${IMAGE} (once)`)
  const r = spawnSync('docker', ['build', '-t', IMAGE, '-'], { input: 'FROM node:24\nRUN apt-get update && apt-get install -y --no-install-recommends iproute2 iptables && rm -rf /var/lib/apt/lists/*\n', stdio: ['pipe', 'inherit', 'inherit'] })
  if (r.status !== 0) throw new Error('docker build failed')
}

const NETS = { wan: '10.250.0', a: '10.250.1', b: '10.250.2', c: '10.250.3' }
/** The networks: no masquerading by Docker, so nothing from them could reach the real internet even with a route. */
function makeNets() {
  for (const [k, sub] of Object.entries(NETS)) {
    docker(['network', 'rm', `natlab-${k}`], { ok: true })
    docker(['network', 'create', '--label', LABEL, '--subnet', `${sub}.0/24`, '-o', 'com.docker.network.bridge.enable_ip_masquerade=false', `natlab-${k}`])
  }
}

/** A container on the lab's networks. @param {string} name @param {string} net @param {string} ip @param {string[]} cmd @param {string[]} [extra] */
function run(name, net, ip, cmd, extra = []) {
  docker(['rm', '-f', name], { ok: true })
  docker(['run', '-d', '--name', name, '--label', LABEL, '--network', `natlab-${net}`, '--ip', ip, '--cap-add', 'NET_ADMIN',
    '-v', `${REPO}:/repo:ro`, '-v', `${OUT}:/out`, '-w', '/repo', ...extra, IMAGE, ...cmd])
}
/** @param {string} name @param {string} sh */
const exec = (name, sh) => docker(['exec', name, 'sh', '-c', sh])

/**
 * A router between the pretend internet (.0.<n>) and a LAN (<lan>.1 is Docker's; the router is <lan>.2).
 * @param {string} name @param {'a'|'b'|'c'} lan @param {number} n @param {'cone'|'symmetric'} kind
 */
function router(name, lan, n, kind) {
  run(name, 'wan', `${NETS.wan}.${n}`, ['sleep', 'infinity'], ['--sysctl', 'net.ipv4.ip_forward=1'])
  docker(['network', 'connect', '--ip', `${NETS[lan]}.2`, `natlab-${lan}`, name])
  const wanIf = `$(ip -o -4 addr show | awk '/ ${NETS.wan}\\./ {print $2}')`, lanIf = `$(ip -o -4 addr show | awk '/ ${NETS[lan]}\\./ {print $2}')`
  exec(name, [
    `(ip route del default 2>/dev/null; true)`,
    `iptables -t nat -A POSTROUTING -o ${wanIf} -j MASQUERADE${kind === 'symmetric' ? ' --random-fully' : ''}`,
    `iptables -P FORWARD DROP`,
    // as a real router: nothing new from outside reaches the router itself either. (Accepting it would leave
    // a conntrack entry for the very flow a hole punch then opens from inside, and the NAT would move that
    // flow to another port: a punch never gets through.)
    `iptables -A INPUT -i ${wanIf} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`,
    `iptables -A INPUT -i ${wanIf} -j DROP`,
    `iptables -A FORWARD -i ${lanIf} -o ${wanIf} -j ACCEPT`,
    `iptables -A FORWARD -i ${wanIf} -o ${lanIf} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT`,
  ].join(' && '))
}

/** Remove everything this run made. */
function teardown() {
  const ids = docker(['ps', '-aq', '--filter', `label=${LABEL}`], { ok: true }).split('\n').filter(Boolean)
  if (ids.length) docker(['rm', '-f', ...ids], { ok: true })
  for (const k of Object.keys(NETS)) docker(['network', 'rm', `natlab-${k}`], { ok: true })
}
process.on('SIGINT', () => { teardown(); process.exit(130) })

/** Wait for a line in a container's log. @param {string} name @param {RegExp} re @param {number} ms */
async function waitLog(name, re, ms) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const m = docker(['logs', name], { ok: true }).match(re)
    if (m) return m
    await sleep(500)
  }
  throw new Error(`${name}: no ${re} in ${ms / 1000} s:\n${docker(['logs', '--tail', '30', name], { ok: true })}`)
}

/** One pairing: a behind one kind of router, b behind another. @param {string} kind */
async function pairing(kind) {
  const [ka, kb] = /** @type {['cone'|'symmetric', 'cone'|'symmetric']} */ (kind.split('-'))
  const dir = path.join(OUT, kind)
  fs.mkdirSync(dir, { recursive: true })
  log(`${kind}: routers up (a: ${ka}, b: ${kb}${flag('switch') ? ', then b moves behind another ' + kb : ''})`)
  router('natlab-ra', 'a', 2, ka)
  router('natlab-rb', 'b', 3, kb)
  if (flag('switch')) router('natlab-rc', 'c', 4, kb)
  const common = ['--bootstrap', `${WAN_DHT}:${DHT_PORT}`, '--relays', relayKey, '--every', every, '--for', String(seconds), '--out', `/out/${kind}`, ...(flag('dht-only') ? ['--dht-only'] : [])]
  /** @param {string} gw @param {string[]} pair */
  const sh = (gw, pair) => `ip route replace default via ${gw} && exec node --no-warnings scripts/dht-pair.mjs ${pair.join(' ')} > /out/${kind}/$(hostname).log 2>&1`
  run('natlab-a', 'a', `${NETS.a}.10`, ['sh', '-c', sh(`${NETS.a}.2`, ['host', ...common])], ['--hostname', 'a'])
  const invite = path.join(dir, 'dht-pair-invite.json')
  for (let i = 0; i < 120 && !fs.existsSync(invite); i++) await sleep(500)
  if (!fs.existsSync(invite)) throw new Error(`${kind}: no invite from a:\n${docker(['logs', 'natlab-a'], { ok: true })}`)
  run('natlab-b', 'b', `${NETS.b}.10`, ['sh', '-c', sh(`${NETS.b}.2`, ['join', `/out/${kind}/dht-pair-invite.json`, ...common])], ['--hostname', 'b'])
  if (flag('switch')) {
    await sleep(seconds * 500)
    log(`${kind}: b moves to another network`)
    docker(['network', 'disconnect', 'natlab-b', 'natlab-b'])
    docker(['network', 'connect', '--ip', `${NETS.c}.10`, 'natlab-c', 'natlab-b'])
    exec('natlab-b', `ip route replace default via ${NETS.c}.2`)
  }
  // both stop themselves after --for and write their summaries
  for (const name of ['natlab-a', 'natlab-b']) {
    docker(['wait', name], { ok: true })
  }
  fs.rmSync(invite, { force: true })                    // it holds b's (throwaway) key
  for (const name of ['natlab-ra', 'natlab-rb', 'natlab-rc', 'natlab-a', 'natlab-b']) docker(['rm', '-f', name], { ok: true })
  /** @type {Record<string, any>} */
  const res = {}
  for (const side of ['host', 'join']) {
    const f = path.join(dir, `dht-pair-${side}.json`)
    res[side] = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null
  }
  return res
}

let relayKey = ''
const rows = []
try {
  buildImage()
  fs.mkdirSync(OUT, { recursive: true })
  makeNets()
  run('natlab-wan', 'wan', WAN_DHT, ['sh', '-c', 'ip route del default 2>/dev/null; exec node --no-warnings scripts/nat-lab.mjs wan'])
  relayKey = (await waitLog('natlab-wan', /ready relay=([0-9a-f]{64})/, 60_000))[1]
  log(`pretend internet up: DHT at ${WAN_DHT}:${DHT_PORT}, relay ${relayKey.slice(0, 12)}…`)
  for (const kind of kinds) {
    const r = await pairing(kind)
    for (const side of /** @type {const} */ (['host', 'join'])) {
      const s = r[side]
      rows.push({ nat: kind, side: side === 'host' ? 'a' : 'b', ...(s ? {
        answered: `${s.answered}/${s.pings}`, rttP50: s.rttMs?.p50, rttP95: s.rttMs?.p95, longestGapS: Math.round(s.longestGapMs / 100) / 10,
        via: s.via, randomized: s.nat?.randomized, punches: s.punches, relaying: s.relaying,
        dials: `${s.dialed} direct / ${s.dialedWithRelay} relay / ${s.dialFailed} failed`, reused: s.reused, dialMeanMs: s.dialMeanMs,
      } : { answered: 'no summary' }) })
    }
    log(`${kind}: ${rows.slice(-2).map(x => `${x.side} ${x.answered} answered, p50 ${x.rttP50} ms, longest gap ${x.longestGapS} s, ${x.dials}, ${x.reused} reused`).join('; ')}`)
  }
  rows.push({ relayLog: docker(['logs', '--tail', '1', 'natlab-wan'], { ok: true }) })
} finally {
  teardown()
}
fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ run: RUN, every: Number(every), seconds, switch: flag('switch'), dhtOnly: flag('dht-only'), rows }, null, 1) + '\n')
console.log(JSON.stringify(rows, null, 1))
log(`wrote ${path.join(OUT, 'summary.json')}`)
