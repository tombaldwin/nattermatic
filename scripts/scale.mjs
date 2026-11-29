#!/usr/bin/env node
// Scale harness (track 1: limits). Starts N real nodes on this machine, each in a throwaway home on
// its own port, with a fake session per node connected through the node's local API as a Claude Code
// channel is; runs load scenarios against them; writes what it measured as JSON. Not part of npm test.
//
//   node scripts/scale.mjs --n 50 --scenarios steady,fanout,mesh --out results/scale-50.json
//   node scripts/scale.mjs --n 100 --seeds 3 --steady-min 3 --out results/scale-100-seeds3.json
//   node scripts/scale.mjs stop            # kill the nodes a run left behind (its own pidfile only)
//   node scripts/scale.mjs fit results/*.json   # how gossip grows with N, from several runs
//
// Isolation: every node's home is under one temp folder made for the run; ports start at --port-base
// (20000) and never touch 7777 or the end-to-end tests' 17771–17950; NATTERMATIC_* from the
// environment is dropped; only the processes this run spawned are ever killed, by pid, and they are
// killed on exit and on Ctrl-C. See docs/scale.md.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { newIdentity, certDer } from '../src/cert.js'
import { Roster, MAX_ROSTER_BYTES } from '../src/roster.js'
import { Local } from '../src/local.js'
import { readIdentity, VERSION } from '../src/config.js'
import { peerCertificate, pinnedRequest } from '../src/tls.js'
import { epochsAt, topicFor, openRecord } from '../src/dht.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIN = path.join(REPO, 'bin', 'natter.js')
const PIDFILE = path.join(REPO, 'results', 'scale.pids')
const HELLO_EVERY_MS = 120_000           // src/node.js HELLO_EVERY: the mean gossip period (each wait is 0.5–1.5× it) the measurements are read against
const E2E_PORTS = [17771, 17950]
const ALL = ['steady', 'dht', 'join', 'fanout', 'mesh', 'leases', 'churn', 'removal']   // run in this order: removal leaves machines off the network
const sleep = ms => new Promise(r => setTimeout(r, ms))
const now = () => Date.now()
const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a)

// ---------------- arguments ----------------
function parseArgs(argv) {
  const o = {
    n: 10, scenarios: ['steady', 'fanout', 'mesh'], out: '', seeds: 0, portBase: 20000, batch: 10, sessions: 1,
    steadyMin: 5, meshSec: 60, meshRate: 0.2, churnSec: 20, churnMsgs: 2, leaseSec: 30, leaseNames: 10, removeN: 0,
    convergeMaxMin: 5, keep: false, healthSec: 90, legacy: '', legacyEvery: 2, dht: '', noRoutes: false, dhtLingerMin: 3, dhtOnly: false, dhtRelay: false,
  }
  const words = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { words.push(a); continue }
    const k = a.slice(2), v = argv[i + 1]
    const num = () => { i++; const x = Number(v); if (!Number.isFinite(x)) throw new Error(`--${k} needs a number`); return x }
    switch (k) {
      case 'n': o.n = num(); break
      case 'scenarios': i++; o.scenarios = v === 'all' ? [...ALL] : v.split(',').map(s => s.trim()).filter(Boolean); break
      case 'out': i++; o.out = v; break
      case 'seeds': o.seeds = num(); break
      case 'port-base': o.portBase = num(); break
      case 'batch': o.batch = num(); break
      case 'sessions': o.sessions = num(); break
      case 'steady-min': o.steadyMin = num(); break
      case 'mesh-sec': o.meshSec = num(); break
      case 'mesh-rate': o.meshRate = num(); break
      case 'churn-sec': o.churnSec = num(); break
      case 'churn-msgs': o.churnMsgs = num(); break
      case 'lease-sec': o.leaseSec = num(); break
      case 'lease-names': o.leaseNames = num(); break
      case 'remove': o.removeN = num(); break
      case 'converge-max-min': o.convergeMaxMin = num(); break
      case 'health-sec': o.healthSec = num(); break
      case 'keep': o.keep = true; break
      case 'legacy': i++; o.legacy = path.resolve(v); break
      case 'legacy-every': o.legacyEvery = num(); break
      case 'dht': i++; o.dht = v; break
      case 'no-routes': o.noRoutes = true; break
      case 'dht-linger-min': o.dhtLingerMin = num(); break
      case 'dht-only': o.dhtOnly = true; break
      case 'dht-relay': o.dhtRelay = true; break
      default: throw new Error(`unknown option --${k}`)
    }
  }
  for (const s of o.scenarios) if (!ALL.includes(s)) throw new Error(`unknown scenario ${s} (one of ${ALL.join(', ')})`)
  if (o.n < 2) throw new Error('--n must be at least 2')
  if (o.legacy && !fs.existsSync(path.join(o.legacy, 'bin', 'natter.js'))) throw new Error(`--legacy ${o.legacy}: no bin/natter.js there`)
  if (o.legacy && o.legacyEvery < 1) throw new Error('--legacy-every must be at least 1')
  if (o.dht && o.dht !== 'local' && o.dht !== 'public') throw new Error('--dht is local (a HyperDHT testnet in this process) or public (the real DHT, for this run\'s throwaway network)')
  if (o.noRoutes && !o.dht) throw new Error('--no-routes needs --dht: nodes would have no way to find each other')
  if (o.scenarios.includes('dht') && !o.dht) throw new Error('the dht scenario needs --dht')
  if ((o.dhtOnly || o.dhtRelay) && !o.dht) throw new Error('--dht-only and --dht-relay need --dht')
  if (o.dhtOnly) o.noRoutes = true
  if (!o.out) o.out = path.join('results', `scale-${o.n}${o.seeds ? `-seeds${o.seeds}` : ''}.json`)
  return { ...o, words }
}

// ---------------- small helpers ----------------
/** Run fn over items, at most `limit` at a time. */
async function pmap(items, limit, fn) {
  const out = new Array(items.length)
  let i = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k) }
  }))
  return out
}
const pct = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))] }
const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
const round = (x, d = 1) => x === null || x === undefined ? null : Number(x.toFixed(d))
const stats = xs => ({ n: xs.length, mean: round(mean(xs)), p50: round(pct(xs, 50)), p99: round(pct(xs, 99)), max: xs.length ? round(Math.max(...xs)) : null })
const MB = b => round(b / 2 ** 20, 2)
const pick = (arr, k, rnd = Math.random) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] } return a.slice(0, k) }

/** rss (KB) and cpu time (s) of these pids, from ps. */
function psOf(pids) {
  const out = new Map()
  if (!pids.length) return out
  let text = ''
  try { text = execFileSync('ps', ['-o', 'pid=,rss=,time=', '-p', pids.join(',')], { encoding: 'utf8' }) } catch (e) { text = e.stdout || '' }
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)$/)
    if (!m) continue
    const parts = m[3].split(':').map(Number)     // mm:ss.ss or hh:mm:ss
    const cpu = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1]
    out.set(Number(m[1]), { rssKB: Number(m[2]), cpuS: cpu })
  }
  return out
}

function readPidfile() {
  try { return JSON.parse(fs.readFileSync(PIDFILE, 'utf8')) } catch { return null }
}
function writePidfile(root, pids) {
  fs.mkdirSync(path.dirname(PIDFILE), { recursive: true })
  fs.writeFileSync(PIDFILE, JSON.stringify({ root, pids: [...pids], at: now() }))
}
/** Is this pid one of our nodes (a natter node whose home is under `root`)? Never kill anything else. */
function ours(pid, root) {
  try {
    const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
    if (!/natter\.js node/.test(cmd)) return false
    const env = execFileSync('ps', ['-E', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })   // macOS: the environment too
    return env.includes(`NATTERMATIC_HOME=${root}`)
  } catch { return false }
}
async function killPids(pids, root) {
  const alive = pids.filter(p => ours(p, root))
  for (const p of alive) try { process.kill(p, 'SIGTERM') } catch {}
  for (let i = 0; i < 20 && alive.some(p => { try { process.kill(p, 0); return true } catch { return false } }); i++) await sleep(100)
  for (const p of alive) try { process.kill(p, 'SIGKILL') } catch {}
  return alive.length
}

// ---------------- stop / fit ----------------
async function stop() {
  const pf = readPidfile()
  if (!pf) { console.log(`no pidfile at ${PIDFILE}: nothing to stop`); return }
  const n = await killPids(pf.pids, pf.root)
  if (pf.root && path.basename(pf.root).startsWith('nattermatic-scale-') && path.dirname(pf.root) === path.resolve(os.tmpdir())) fs.rmSync(pf.root, { recursive: true, force: true })
  fs.rmSync(PIDFILE, { force: true })
  console.log(`stopped ${n} node(s) of ${pf.pids.length} recorded; removed ${pf.root}`)
}

/** Fit y = a·N^b through the runs' steady-state gossip figures (least squares on logs). */
function fit(files) {
  const rows = files.map(f => JSON.parse(fs.readFileSync(f, 'utf8'))).filter(r => r.scenarios?.steady?.network).map(r => ({
    n: r.config.n, perNode: r.scenarios.steady.perNode.appBytesPerMin.mean, network: r.scenarios.steady.network.appBytesPerMin,
    wire: r.scenarios.steady.network.wireBytesPerMin, hello: r.scenarios.steady.perNode.helloBytesPerRequest?.mean,
    perRound: r.scenarios.steady.perRound?.networkBytes, rounds: r.scenarios.steady.perRound?.roundsInWindow, roundS: r.scenarios.steady.roundDuration?.max,
  })).sort((a, b) => a.n - b.n)
  if (rows.length < 2) { console.log('need at least two runs with a steady scenario'); return }
  const slope = key => {
    const xs = rows.map(r => Math.log(r.n)), ys = rows.map(r => Math.log(r[key]))
    const mx = mean(xs), my = mean(ys)
    const b = xs.reduce((s, x, i) => s + (x - mx) * (ys[i] - my), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0)
    return { exponent: round(b, 2), a: Math.exp(my - b * mx) }
  }
  console.log('N      per-node B/min   network B/min   wire-in B/min   hello B/request   network B/round   rounds in window   round takes (s)')
  for (const r of rows) console.log(String(r.n).padEnd(6), String(Math.round(r.perNode)).padEnd(16), String(Math.round(r.network)).padEnd(16), String(Math.round(r.wire)).padEnd(16), String(r.hello).padEnd(18), String(r.perRound).padEnd(18), String(r.rounds).padEnd(19), r.roundS)
  const net = slope('perRound'), hello = slope('hello')
  console.log(`\nfit: per-node bytes/min ~ N^${slope('perNode').exponent}; network bytes/min ~ N^${slope('network').exponent}; hello request size ~ N^${hello.exponent} (prediction: 2, 3, 1)`)
  console.log(`network bytes per round ~ ${net.a.toFixed(0)} * N^${net.exponent}; hello ~ ${hello.a.toFixed(0)} * N^${hello.exponent} bytes`)
  // where that puts the limits, from the per-round fit and the 120 s period
  const atN = n => net.a * n ** net.exponent
  for (const n of [250, 500, 1000]) console.log(`  N=${n}: ${(atN(n) / 2 ** 20 / 2).toFixed(0)} MB/min across the network, ${(hello.a * n ** hello.exponent / 1024).toFixed(0)} KB per hello exchange (request and reply each carry the roster; its limit is ${MAX_ROSTER_BYTES / 1024} KB), ${(atN(n) / n / 2 ** 20 / 2).toFixed(1)} MB/min per node`)
}

// ---------------- the run ----------------
class Node {
  constructor(i, host, port, dir, id) {
    Object.assign(this, { i, host, port, dir, id, proc: null, pid: 0, starts: 0 })
    this.local = new Local({ identity: id, port, dir })
  }
  get running() { return !!this.proc && this.proc.exitCode === null && this.proc.signalCode === null }
  status(timeout = 15_000) { return this.local.req('GET', '/local/status', undefined, '', timeout) }
}

/** A session connected the way a Claude Code channel is: a live stream, acknowledging each message as it arrives. */
class FakeSession {
  constructor(node, name) {
    Object.assign(this, { node, name, token: crypto.randomUUID(), address: '', connected: false, stopped: false, received: 0, acks: 0, ackErrors: 0 })
    this.ac = new AbortController()
    /** @type {Set<(m: any, s: FakeSession) => void>} */
    this.handlers = new Set()
    this.loop = this.run()
  }
  async run() {
    let delay = 200
    while (!this.stopped) {
      try {
        await this.node.local.stream(this.name, this.token, async (ev, d) => {
          if (ev === 'hello') { this.name = d.name; this.address = d.address; this.connected = true; delay = 200 }
          else if (ev === 'message') await this.onMessage(d)
        }, { signal: this.ac.signal })
      } catch {}
      this.connected = false
      if (this.stopped) break
      await sleep(delay)
      delay = Math.min(delay * 2, 5000)
    }
  }
  async onMessage(d) {
    const at = now()
    this.received++
    let payload = null
    try { payload = JSON.parse(d.body) } catch {}
    try { await this.node.local.req('POST', '/local/ack', { name: this.name, ids: [d.id], state: 'delivered' }); this.acks++ } catch { this.ackErrors++ }
    for (const h of this.handlers) h({ ...d, at, payload }, this)
    if (payload?.reply) this.send(d.from, JSON.stringify({ kind: 'reply', t: now(), re: payload.seq })).catch(() => {})
  }
  send(to, body, timeout = 15_000) { return this.node.local.req('POST', '/local/send', { from: this.name, to, body }, '', timeout) }
  lease(d) { return this.node.local.req('POST', '/local/lease', { ...d, name: this.name }) }
  close() { this.stopped = true; this.ac.abort() }
}

async function main(opts) {
  if (opts.portBase <= E2E_PORTS[1] && opts.portBase + opts.n + 8 >= E2E_PORTS[0]) throw new Error(`ports ${opts.portBase}+ would overlap the end-to-end tests' ${E2E_PORTS.join('–')}`)
  if (opts.portBase <= 7777 && opts.portBase + opts.n + 8 >= 7777) throw new Error('ports would include 7777, the real node\'s')
  if (readPidfile()) throw new Error(`${PIDFILE} exists: a run may still be going, or left nodes behind (node scripts/scale.mjs stop)`)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nattermatic-scale-'))
  const result = {
    tool: 'scripts/scale.mjs', version: VERSION, at: new Date().toISOString(),
    config: { ...opts, words: undefined, root, helloEveryMs: HELLO_EVERY_MS, maxRosterBytes: MAX_ROSTER_BYTES },
    system: { platform: process.platform, arch: process.arch, node: process.version, cpus: os.cpus().length, memMB: Math.round(os.totalmem() / 2 ** 20), freeMB: Math.round(os.freemem() / 2 ** 20) },
    startup: null, scenarios: {}, thresholds: [], errors: [],
  }
  const thresholds = result.thresholds
  const hit = (scenario, metric, value, limit, note) => { thresholds.push({ scenario, metric, value, limit, note }); log(`THRESHOLD ${scenario}.${metric}: ${value} (limit ${limit}) ${note || ''}`) }

  // ---- the network, in code (like test/e2e/harness.js): one founder adds everyone ----
  const EXTRA = 4                                         // hosts that may join during the run: everyone has a route for them already
  const hostOf = i => `n${String(i).padStart(3, '0')}.scale`
  const portOf = i => opts.portBase + i
  const routes = Object.fromEntries(Array.from({ length: opts.n + EXTRA }, (_, i) => [hostOf(i), `127.0.0.1:${portOf(i)}`]))
  log(`making ${opts.n} identities and the member list`)
  const ids = Array.from({ length: opts.n }, () => newIdentity())
  const net = Roster.genesis(ids[0], hostOf(0))
  const adds = [net.records[0]]
  for (let i = 1; i < opts.n; i++) adds.push(net.add(ids[0], hostOf(i), ids[i].cert))
  const seedsOf = i => {
    if (!opts.seeds || opts.seeds >= opts.n - 1) return null
    const others = Array.from({ length: opts.n }, (_, j) => j).filter(j => j !== i)
    // deterministic per node, so a run can be repeated: the founder is always one seed (a new machine knows who added it)
    const rnd = (() => { let s = i * 2654435761 + 1; return () => { s = (s * 1103515245 + 12345) % 2 ** 31; return s / 2 ** 31 } })()
    return [...new Set([0, ...pick(others, opts.seeds, rnd)].filter(j => j !== i))].slice(0, Math.max(opts.seeds, 1))
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NATTERMATIC_')))
  // leases on test time, so contention resolves within a scenario (as test/e2e/harness.js does)
  Object.assign(env, { NATTERMATIC_STATS: '1', NATTERMATIC_LEASE_MIN_MS: '2000', NATTERMATIC_LEASE_GRACE_MS: '5000', NATTERMATIC_LEASE_SWEEP_MS: '1000', NATTERMATIC_LEASE_RESERVE_MS: '5000' })

  const nodes = []
  const pids = new Set()
  // --legacy: every k-th node (never the founder) runs another checkout, an older version, to test a mixed network
  const legacyNode = i => !!opts.legacy && i > 0 && i % opts.legacyEvery === 0
  // --dht: nodes publish and look up records on a HyperDHT testnet in this process (local), or on the
  // public DHT (public): only ever for this run's network, made just now and thrown away after
  let testnet = null, dhtBootstrap = []
  if (opts.dht === 'local') {
    const { default: createTestnet } = await import('hyperdht/testnet.js')
    testnet = await createTestnet(8)
    dhtBootstrap = testnet.bootstrap.map(b => `${b.host}:${b.port}`)
    log(`DHT testnet of 8 nodes at ${dhtBootstrap[0]}`)
  }
  function home(i, id, records, peers) {
    const dir = path.join(root, hostOf(i))
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    // --no-routes: a node on the DHT has no route to another node on the DHT and must find it there.
    // Routes to --legacy nodes stay, and a legacy node keeps all of its own: they stand in for the ways
    // a 0.4.x machine is found today (its .local or Tailscale name), which no DHT node replaces
    // --dht-only: each publishes an address nothing answers at, so machines reach each other only through
    // DHT connections (as behind routers); --dht-relay: the founder runs a blind relay for the others
    const dht = opts.dht ? { dht: true, dhtBootstrap, dhtAddrs: [opts.dhtOnly ? '127.0.0.1:1' : `127.0.0.1:${portOf(i)}`], ...(opts.dhtRelay && i === 0 ? { dhtRelayServe: true } : {}) } : {}
    const routesOf = opts.noRoutes && !legacyNode(i) ? Object.fromEntries(Object.entries(routes).filter(([h]) => { const j = Number(h.slice(1, 4)); return j < opts.n && legacyNode(j) })) : routes
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ host: hostOf(i), port: portOf(i), discovery: false, routes: routesOf, autoAliases: false, peers, ...dht }))
    fs.writeFileSync(path.join(dir, 'node.key'), id.key, { mode: 0o600 })
    fs.writeFileSync(path.join(dir, 'node.crt'), id.cert)
    fs.writeFileSync(path.join(dir, 'roster.json'), JSON.stringify({ net: net.net, records }))
    return dir
  }
  for (let i = 0; i < opts.n; i++) {
    const seeds = seedsOf(i)
    const records = seeds ? [adds[0], adds[i], ...seeds.map(j => adds[j])].filter((r, k, a) => a.indexOf(r) === k) : net.records
    nodes.push(new Node(i, hostOf(i), portOf(i), home(i, ids[i], records, seeds ? seeds.map(hostOf) : []), ids[i]))
  }
  writePidfile(root, pids)

  const binOf = i => legacyNode(i) ? path.join(opts.legacy, 'bin', 'natter.js') : BIN
  if (opts.legacy) log(`${nodes.filter(n => legacyNode(n.i)).length} of ${opts.n} nodes run ${opts.legacy}`)
  async function startNode(node) {
    const out = fs.openSync(path.join(node.dir, 'node.log'), 'a')
    node.proc = spawn(process.execPath, ['--no-warnings', binOf(node.i), 'node'], { env: { ...env, NATTERMATIC_HOME: node.dir }, stdio: ['ignore', out, out] })
    fs.closeSync(out)
    node.pid = node.proc.pid
    node.starts++
    pids.add(node.pid)
    writePidfile(root, pids)
    node.proc.on('exit', () => { pids.delete(node.pid) })
    const t = now()
    while (now() - t < opts.healthSec * 1000) {
      const h = await node.local.health()
      if (h && !('foreign' in h)) return now() - t
      if (!node.running) break
      await sleep(100)
    }
    throw new Error(`${node.host} did not become healthy in ${opts.healthSec} s (see ${path.join(node.dir, 'node.log')})`)
  }
  async function stopNode(node) {
    if (!node.running) return
    const done = new Promise(r => node.proc.once('exit', r))
    node.proc.kill('SIGKILL')      // a crash or a machine dropping off
    await done
  }

  /** The harness's own DHT node, for looking up records as a member (or a removed machine) would. */
  let dhtLooker = null
  async function looker() {
    if (!dhtLooker) {
      const { default: DHT } = await import('hyperdht')
      dhtLooker = new DHT(dhtBootstrap.length ? { bootstrap: dhtBootstrap } : {})
      await dhtLooker.fullyBootstrapped()
    }
    return dhtLooker
  }
  /**
   * The member records found under discovery key `dk` now, read as a machine holding the member list
   * `roster` would: host -> addresses.
   */
  async function dhtLook(dk, roster = net) {
    const d = await looker()
    const found = new Map()
    for (const epoch of epochsAt(now())) {
      const keys = new Set()
      for await (const r of d.lookup(topicFor(dk, epoch))) for (const p of r.peers || []) keys.add(p.publicKey.toString('hex'))
      await pmap([...keys], 8, async pub => {
        let got
        try { got = await d.mutableGet(Buffer.from(pub, 'hex'), { latest: true }) } catch { return }
        const rec = got?.value && openRecord({ dk, epoch, net: net.net, pub, buf: got.value, member: fp => roster.members.get(fp), self: '', now: now() })
        if (rec) found.set(rec.host, rec.addrs)
      })
    }
    return found
  }

  let cleaned = false
  async function cleanup(signal) {
    if (cleaned) return
    cleaned = true
    log(`stopping ${pids.size} node(s)${signal ? ` (${signal})` : ''}`)
    for (const s of sessions) s.close()
    await killPids([...pids], root)
    if (dhtLooker) try { await dhtLooker.destroy() } catch {}
    if (testnet) try { await testnet.destroy() } catch {}
    fs.rmSync(PIDFILE, { force: true })
    if (!opts.keep) fs.rmSync(root, { recursive: true, force: true })
    else log(`kept ${root}`)
  }
  process.on('exit', () => { for (const p of pids) try { process.kill(p, 'SIGKILL') } catch {} })   // whatever happens: no node outlives the run
  let interrupted = false
  process.on('SIGINT', async () => {
    if (interrupted) process.exit(130)
    interrupted = true
    result.errors.push('interrupted')
    await cleanup('SIGINT')
    writeResult()
    process.exit(130)
  })
  function writeResult() {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true })
    fs.writeFileSync(opts.out, JSON.stringify(result, null, 1) + '\n')
    log(`wrote ${opts.out}`)
  }

  /** @type {FakeSession[]} */
  const sessions = []
  const sessionsOn = node => sessions.filter(s => s.node === node)
  const randomOther = (s, from = sessions) => { for (;;) { const t = from[Math.floor(Math.random() * from.length)]; if (t !== s) return t } }
  /** The status of every running node, a few at a time. */
  const statuses = (list = nodes.filter(n => n.running), limit = 24) => pmap(list, limit, async n => { try { return await n.status() } catch (e) { return { error: String(e.message || e) } } })
  /** Poll all of `list` until `test(status)` holds for each (each is asked again only until it does). Returns ms, per host, and the ms until all did or null. */
  async function propagate(list, test, maxMs, every = 1000) {
    const t0 = now()
    const seen = new Map()
    const sweepMs = []
    let left = [...list]
    while (left.length && now() - t0 < maxMs) {
      const ts = now()
      // each node's time is when its own answer came, not the sweep's end: a sweep over a busy network is slow
      await pmap(left, 24, async n => { try { if (test(await n.status())) seen.set(n.host, now() - t0) } catch {} })
      sweepMs.push(now() - ts)
      left = left.filter(n => !seen.has(n.host))
      if (left.length) await sleep(every)
    }
    const times = [...seen.values()]
    return { allMs: left.length ? null : Math.max(0, ...times), ...stats(times), sweeps: sweepMs.length, sweepMs: stats(sweepMs), missing: left.map(n => n.host) }
  }
  /** Wait until no node is in a hello round (counts unchanged over 3 s), or `maxMs`: each scenario measures itself, not the last one's wake. Returns ms waited. */
  async function quiesce(maxMs = 90_000) {
    const count = async () => (await statuses()).reduce((a, s) => a + (s.stats?.out?.['/v1/hello']?.requests ?? 0), 0)
    const t = now()
    let last = await count()
    // quiet: hellos down to the steady rate. With rounds at random intervals, N nodes start one every
    // 120/N s on average, so with many nodes some hello is nearly always under way; none at all is
    // only how it looked when rounds were synchronised
    const steady3s = opts.n * (opts.n - 1) / (HELLO_EVERY_MS / 1000) * 3
    while (now() - t < maxMs) { await sleep(3000); const c = await count(); if (c - last <= 2 * steady3s) break; last = c }
    return now() - t
  }
  const psNodes = () => psOf(nodes.filter(n => n.running).map(n => n.pid))
  const rssStats = () => { const ps = psNodes(); const kb = [...ps.values()].map(x => x.rssKB); return { ...stats(kb.map(k => k / 1024)), unit: 'MB', totalMB: round(kb.reduce((a, b) => a + b, 0) / 1024) } }

  try {
    // ---- startup: in batches, waiting for health ----
    log(`starting ${opts.n} nodes in batches of ${opts.batch} (ports ${portOf(0)}–${portOf(opts.n - 1)}, homes under ${root})`)
    const t0 = now()
    const startMs = []
    for (let i = 0; i < nodes.length; i += opts.batch) {
      const batch = nodes.slice(i, i + opts.batch)
      const ms = await Promise.all(batch.map(n => startNode(n)))
      startMs.push(...ms)
      log(`  ${Math.min(i + opts.batch, nodes.length)}/${nodes.length} healthy`)
    }
    const allHealthyMs = now() - t0
    await sleep(2000)        // their first hello rounds begin at once: let the burst settle before the sessions connect
    for (const n of nodes) for (let k = 0; k < opts.sessions; k++) sessions.push(new FakeSession(n, `s${k}`))
    const tc = now()
    while (sessions.some(s => !s.connected) && now() - tc < 30_000) await sleep(100)
    const notConnected = sessions.filter(s => !s.connected).length
    if (notConnected) hit('startup', 'sessionsNotConnected', notConnected, 0, 'sessions whose stream was not open after 30 s')
    const rss = rssStats()
    result.startup = { allHealthyMs, perNodeStartMs: stats(startMs), rss, sessions: sessions.length, sessionsConnected: sessions.length - notConnected }
    log(`all ${opts.n} healthy in ${allHealthyMs} ms; rss per node mean ${rss.mean} MB, max ${rss.max} MB, total ${rss.totalMB} MB; ${sessions.length} sessions`)
    if (rss.max > 150) hit('startup', 'rssMaxMB', rss.max, 150)
    // --no-routes: how long until every node has a verified address for every other member, found on the
    // DHT (or, for a --legacy node, by its own hellos to the others)
    if (opts.noRoutes) {
      log(`finding each other on the DHT: waiting up to ${opts.convergeMaxMin} min for every node to reach all ${opts.n - 1} others`)
      // a node on the DHT: a verified address (found there) for every other node on the DHT; every node:
      // heard from every member (its version comes only from that member's own hello, key proved)
      const dhtHosts = new Set(nodes.filter(n => !legacyNode(n.i)).map(n => n.host))
      // (--dht-only: no address is ever verified, so hearing from every member is the test)
      const reachedAll = st => (st.members || []).every(m => m.version) &&
        (opts.dhtOnly || !dhtHosts.has(st.host) || (st.peers || []).filter(p => p.addr && dhtHosts.has(p.host) && p.host !== st.host).length >= dhtHosts.size - 1)
      const reached = await propagate(nodes, reachedAll, opts.convergeMaxMin * 60_000, 2000)
      result.startup.dhtReachAll = { sinceHealthyMs: reached.allMs, ...reached }
      log(`every node reaches every other: ${reached.allMs === null ? `not within the time (${reached.missing.length} short)` : `${reached.allMs} ms after the sessions connected (p50 ${reached.p50})`}`)
      if (reached.allMs === null) hit('startup', 'dhtReachAllMs', null, opts.convergeMaxMin * 60_000, `${reached.missing.length} nodes did not reach every other`)
      else if (reached.allMs > 60_000) hit('startup', 'dhtReachAllMs', reached.allMs, 60_000)
    }
    // with partial knowledge (--seeds), how long until every node has heard of every member?
    if (seedsOf(0)) {
      log(`converging: each node started knowing ${opts.seeds} member(s); waiting up to ${opts.convergeMaxMin} min for all to list all ${opts.n}`)
      const samples = []
      const t1 = now()
      let conv = null
      while (now() - t1 < opts.convergeMaxMin * 60_000) {
        const st = await statuses()
        const known = st.map(s => s.members?.length ?? 0)
        samples.push({ atS: round((now() - t0) / 1000, 0), knownMean: round(mean(known)), knownMin: Math.min(...known), full: known.filter(k => k === opts.n).length })
        log(`  known members: mean ${samples.at(-1).knownMean}, min ${samples.at(-1).knownMin}, ${samples.at(-1).full}/${opts.n} nodes complete`)
        if (known.every(k => k === opts.n)) { conv = now() - t1; break }
        await sleep(10_000)
      }
      result.startup.converge = { ms: conv, samples }
      if (conv === null) hit('startup', 'convergeMs', null, opts.convergeMaxMin * 60_000, 'not every node learned every member in time')
    }

    const scenarios = ALL.filter(s => opts.scenarios.includes(s))
    for (const name of scenarios) {
      const quietMs = await quiesce()
      log(`--- ${name} --- (network quiet after ${quietMs} ms)`)
      const t = now()
      try {
        result.scenarios[name] = await SCENARIOS[name]({ opts, nodes, sessions, sessionsOn, randomOther, statuses, propagate, psNodes, rssStats, startNode, stopNode, hit, ids, net, routes, hostOf, portOf, home, env, root, pids, log, dhtLook, legacyNode })
        result.scenarios[name].tookMs = now() - t
        result.scenarios[name].quietAfterMs = quietMs
      } catch (e) {
        log(`${name} failed: ${e.stack || e}`)
        result.scenarios[name] = { failed: String(e.message || e), tookMs: now() - t }
        hit(name, 'failed', 1, 0, String(e.message || e))
      }
      writeResult()
    }
    result.endRss = rssStats()
    const still = nodes.filter(n => n.running).length
    result.nodesRunningAtEnd = still
    const crashed = nodes.filter(n => !n.running && !n.expectedDown).map(n => n.host)
    if (crashed.length) { hit('run', 'nodesCrashed', crashed.length, 0, crashed.slice(0, 10).join(', ')); result.crashed = crashed }
  } catch (e) {
    log(`run failed: ${e.stack || e}`)
    result.errors.push(String(e.message || e))
  } finally {
    // the tail of a few logs: what the nodes complained about
    result.logSample = Object.fromEntries(nodes.slice(0, 3).map(n => { try { return [n.host, fs.readFileSync(path.join(n.dir, 'node.log'), 'utf8').split('\n').filter(l => /error|cannot|could not|THRESH/i.test(l)).slice(-10)] } catch { return [n.host, []] } }))
    await cleanup()
    writeResult()
    summary(result)
  }
}

// ---------------- scenarios ----------------
/** What the nodes' DHT counters (dht/* in their stats) add up to. */
function dhtCounters(st) {
  const out = {}
  for (const s of st) for (const [r, c] of Object.entries(s.stats?.out || {})) if (r.startsWith('dht/')) {
    const k = r.slice(4)
    out[k] ??= { count: 0, bytesOut: 0, bytesIn: 0 }
    out[k].count += c.requests; out[k].bytesOut += c.bytes_in; out[k].bytesIn += c.bytes_out
  }
  return out
}

/** How DHT connections were made (stage 1b), across the nodes: dials and how long they took, HyperDHT's hole punches by kind, relaying, and what a relay served. */
function dhtTransport(st) {
  const sum = (f) => st.reduce((a, s) => a + (f(s) || 0), 0)
  const dialed = sum(s => s.stats?.out?.['dht/dialed']?.requests), dialMs = sum(s => s.stats?.out?.['dht/dialed']?.bytes_out)
  return {
    dialed, dialFailed: sum(s => s.stats?.out?.['dht/dialFailed']?.requests), dialMeanMs: dialed ? round(dialMs / dialed) : null,
    dialedWithRelay: sum(s => s.stats?.out?.['dht/dialedWithRelay']?.requests),
    reused: sum(s => s.stats?.out?.['dht/reused']?.requests),
    accepted: sum(s => s.stats?.out?.['dht/accepted']?.requests),
    punches: { consistent: sum(s => s.dht?.punches?.consistent), random: sum(s => s.dht?.punches?.random), open: sum(s => s.dht?.punches?.open) },
    relaying: { attempts: sum(s => s.dht?.relaying?.attempts), successes: sum(s => s.dht?.relaying?.successes), aborts: sum(s => s.dht?.relaying?.aborts) },
    relayServed: st.filter(s => s.dht?.relay).map(s => ({ host: s.host, ...s.dht.relay, key: undefined })),
  }
}

const SCENARIOS = {
  /**
   * DHT discovery (--dht): every node's record can be found; how long a machine's record lingers once
   * it stops (crashed, and stopped cleanly, which unannounces); how soon a restarted machine's record
   * is back; what the nodes' lookups and puts cost.
   */
  async dht({ opts, nodes, statuses, startNode, hit, net, log, dhtLook, legacyNode }) {
    const onDht = nodes.filter(n => n.running && !legacyNode(n.i))
    const t0 = now()
    const beforeSt = await statuses()
    let found = await dhtLook(net.dk)
    const lookupMs = now() - t0
    const missing = onDht.filter(n => !found.has(n.host)).map(n => n.host)
    log(`a lookup found ${found.size} of ${onDht.length} records in ${lookupMs} ms`)
    if (missing.length) hit('dht', 'recordsMissing', missing.length, 0, missing.slice(0, 10).join(', '))
    const wrongAddr = onDht.filter(n => found.has(n.host) && !found.get(n.host).includes(opts.dhtOnly ? '127.0.0.1:1' : `127.0.0.1:${n.port}`)).length
    if (wrongAddr) hit('dht', 'recordsWithWrongAddress', wrongAddr, 0)
    // one machine crashes (its announcement stays until the DHT forgets it, 20 min) and one stops cleanly (it unannounces)
    const [crashed, stopped] = onDht.filter(n => n !== nodes[0]).slice(-2)
    const linger = {}
    if (crashed && stopped) {
      const tk = now()
      await new Promise(r => { crashed.proc.once('exit', r); crashed.proc.kill('SIGKILL') })
      await new Promise(r => { stopped.proc.once('exit', r); stopped.proc.kill('SIGTERM') })
      const gone = { [crashed.host]: null, [stopped.host]: null }
      while (now() - tk < opts.dhtLingerMin * 60_000 && Object.values(gone).some(v => v === null)) {
        const f = await dhtLook(net.dk)
        for (const h of Object.keys(gone)) if (gone[h] === null && !f.has(h)) gone[h] = now() - tk
        await sleep(10_000)
      }
      linger.crashedMs = gone[crashed.host]; linger.stoppedMs = gone[stopped.host]; linger.windowMin = opts.dhtLingerMin
      log(`after stopping: a crashed machine's record ${linger.crashedMs === null ? `still found after ${opts.dhtLingerMin} min` : `gone in ${linger.crashedMs} ms`}; a cleanly stopped one's ${linger.stoppedMs === null ? `still found after ${opts.dhtLingerMin} min` : `gone in ${linger.stoppedMs} ms`}`)
      if (linger.stoppedMs === null) hit('dht', 'stoppedRecordLingers', null, opts.dhtLingerMin * 60_000, 'a machine that stopped cleanly is still announced')
      // back again: how soon its record can be found
      const tr = now()
      await Promise.all([startNode(crashed), startNode(stopped)])
      let back = null
      while (now() - tr < 120_000) {
        const f = await dhtLook(net.dk)
        if (f.has(crashed.host) && f.has(stopped.host)) { back = now() - tr; break }
        await sleep(2000)
      }
      linger.backMs = back
      log(`restarted: both records found again ${back === null ? 'not within 2 min' : `in ${back} ms`}`)
      if (back === null) hit('dht', 'restartedRecordBackMs', null, 120_000)
    }
    // rates over the machines that ran throughout (a restarted node's counters start again from nothing)
    const steadyOnes = onDht.filter(n => n !== crashed && n !== stopped)
    const pick = st => st.filter(s => steadyOnes.some(n => n.host === s.host))
    const after = dhtCounters(await statuses())
    const minutes = (now() - t0) / 60_000
    const b = dhtCounters(pick(beforeSt)), a = dhtCounters(pick(await statuses()))
    const perNodePerMin = Object.fromEntries(Object.entries(a).map(([k, c]) => [k, round((c.count - (b[k]?.count ?? 0)) / steadyOnes.length / minutes, 2)]))
    return { records: onDht.length, found: found.size, lookupMs, missing, wrongAddr, linger, counters: after, perNodePerMin, transport: dhtTransport(await statuses()) }
  },

  /** Idle: what gossip costs per node per minute, and what the nodes use while nothing happens. */
  async steady({ opts, nodes, statuses, psNodes, hit, log }) {
    const minutes = opts.steadyMin
    const snap = async () => {
      const st = await statuses()
      const ps = psNodes()
      return { at: now(), st, ps }
    }
    // machine-to-machine routes only: the harness's own status polls (/local/*) are not the network's cost
    const sum = (c, k) => Object.entries(c || {}).filter(([r]) => r.startsWith('/v1/')).reduce((a, [, x]) => a + (x[k] || 0), 0)
    const helloCount = st => st.reduce((a, s) => a + (s.stats?.out?.['/v1/hello']?.requests ?? 0), 0)
    const a = await snap()   // (the run waits for the startup hello burst to end before any scenario: see quiesce)
    const timeline = []
    if (minutes * 60_000 < HELLO_EVERY_MS) log(`note: ${minutes} min is shorter than the ${HELLO_EVERY_MS / 1000} s hello period, so the window may hold no round`)
    log(`idling ${minutes} min (${Math.round(minutes * 60_000 / HELLO_EVERY_MS * 10) / 10} hello rounds of ${HELLO_EVERY_MS / 1000} s): sampling every 5 s`)
    const t0 = now()
    // per node, the hellos sent at each sample: a round is a node going from k(N-1) to (k+1)(N-1)
    const perNodeSamples = nodes.map(() => [])
    const helloOutOf = (s, i) => (s.stats?.out?.['/v1/hello']?.requests ?? 0) - (a.st[i].stats?.out?.['/v1/hello']?.requests ?? 0)
    while (now() - t0 < minutes * 60_000) {
      await sleep(Math.min(5000, minutes * 60_000 - (now() - t0)))
      const st = await statuses()
      const at = now() - a.at
      st.forEach((s, i) => { if (!s.error) perNodeSamples[i].push([at, helloOutOf(s, i)]) })
      const helloOut = st.filter(s => !s.error).map((s, i) => helloOutOf(s, i))
      timeline.push({ atS: round(at / 1000, 0), helloOutMean: round(mean(helloOut)), rssMeanMB: round(mean([...psNodes().values()].map(x => x.rssKB / 1024))) })
      if (timeline.length % 12 === 0) log(`  +${timeline.at(-1).atS}s: hellos out per node so far ${timeline.at(-1).helloOutMean}, rss mean ${timeline.at(-1).rssMeanMB} MB`)
    }
    const b = await snap()
    // how long a round takes: from the first sample past the start of a round to the first at or past its end (5 s resolution)
    const roundS = []
    for (const samples of perNodeSamples) {
      for (let k = 0; ; k++) {
        const from = k * (opts.n - 1), to = (k + 1) * (opts.n - 1)
        const begin = samples.find(([, c]) => c > from), end = samples.find(([, c]) => c >= to)
        if (!begin || !end) break
        roundS.push(Math.max(5, (end[0] - begin[0]) / 1000 + 5))   // the round began some time before `begin` was seen
      }
    }
    const elapsedMin = (b.at - a.at) / 60_000
    const per = nodes.filter(n => n.running).map((n, i) => {
      const sa = a.st[i], sb = b.st[i]
      if (sa.error || sb.error) return null
      const d = (dir, k) => sum(sb.stats?.[dir], k) - sum(sa.stats?.[dir], k)
      const hello = sb.stats?.out?.['/v1/hello'], hello0 = sa.stats?.out?.['/v1/hello']
      const helloReq = (hello?.requests ?? 0) - (hello0?.requests ?? 0)
      const helloBytes = (hello?.bytes_in ?? 0) + (hello?.bytes_out ?? 0) - (hello0?.bytes_in ?? 0) - (hello0?.bytes_out ?? 0)
      const pa = a.ps.get(n.pid), pb = b.ps.get(n.pid)
      return {
        appBytesPerMin: (d('out', 'bytes_in') + d('out', 'bytes_out') + d('in', 'bytes_in') + d('in', 'bytes_out')) / elapsedMin,
        outReqPerMin: d('out', 'requests') / elapsedMin, inReqPerMin: d('in', 'requests') / elapsedMin,
        helloOutPerMin: helloReq / elapsedMin, helloBytesPerRequest: helloReq ? helloBytes / helloReq : null,
        wireInBytesPerMin: (sum(sb.stats?.wire, 'bytes_in') + sum(sb.stats?.wire, 'bytes_out') - sum(sa.stats?.wire, 'bytes_in') - sum(sa.stats?.wire, 'bytes_out')) / elapsedMin,
        cpuPct: pa && pb ? (pb.cpuS - pa.cpuS) / (elapsedMin * 60) * 100 : null,
        rssMB: pb ? pb.rssKB / 1024 : null, rosterBytes: sb.roster?.bytes ?? null, members: sb.members?.length ?? null,
      }
    }).filter(Boolean)
    const col = k => per.map(p => p[k]).filter(x => x !== null)
    const perNode = Object.fromEntries(['appBytesPerMin', 'outReqPerMin', 'inReqPerMin', 'helloOutPerMin', 'helloBytesPerRequest', 'wireInBytesPerMin', 'cpuPct', 'rssMB', 'rosterBytes', 'members'].map(k => [k, stats(col(k))]))
    // each node greets every other once a round: (N-1) hellos every HELLO_EVERY. (The window holds a whole
    // number of rounds, so hellos per minute alias against the period: the round length is the measure.)
    const expectedHelloPerMin = (opts.n - 1) / (HELLO_EVERY_MS / 60_000)
    const roundDuration = { ...stats(roundS), unit: 's (upper bound, 5 s resolution)', roundsSeen: roundS.length }
    const network = {
      appBytesPerMin: round(col('appBytesPerMin').reduce((x, y) => x + y, 0) / 2, 0),   // each exchange is counted by both ends
      wireBytesPerMin: round(col('wireInBytesPerMin').reduce((x, y) => x + y, 0), 0),  // accepted connections only: every exchange is accepted by one end
      helloPerMin: round(col('helloOutPerMin').reduce((x, y) => x + y, 0), 0),
    }
    // what a round costs, from the size of one hello: both directions carry a roster, and every node greets every other
    // A window holds a whole number of rounds (one, in 3 min), so the measured per-minute figures alias against
    // the 120 s period: `atPeriod` is the same per-round cost spread over the period, the steady rate for a long run
    const perRound = perNode.helloBytesPerRequest.mean ? {
      perNodeBytes: Math.round(perNode.helloBytesPerRequest.mean * (opts.n - 1) * 2), networkBytes: Math.round(perNode.helloBytesPerRequest.mean * (opts.n - 1) * opts.n),
      atPeriod: { perNodeBytesPerMin: Math.round(perNode.helloBytesPerRequest.mean * (opts.n - 1) * 2 / (HELLO_EVERY_MS / 60_000)), networkBytesPerMin: Math.round(perNode.helloBytesPerRequest.mean * (opts.n - 1) * opts.n / (HELLO_EVERY_MS / 60_000)) },
      roundsInWindow: round(perNode.helloOutPerMin.mean * elapsedMin / (opts.n - 1), 2),
      note: 'derived from the mean hello size: per node, N-1 hellos sent and N-1 received; network, N(N-1) hellos',
    } : null
    const out = { minutes: round(elapsedMin, 2), samples: nodes.length, perNode, network, perRound, expectedHelloPerMinPerNode: round(expectedHelloPerMin, 2), roundDuration, timeline, errors: b.st.filter(s => s.error).length }
    log(`gossip per node: ${MB(perNode.appBytesPerMin.mean)} MB/min app, ${MB(perNode.wireInBytesPerMin.mean)} MB/min wire-in; hello ${perNode.helloOutPerMin.mean}/min (expected ${round(expectedHelloPerMin, 2)}), ${Math.round(perNode.helloBytesPerRequest.mean)} B/request; a round takes up to ${roundDuration.mean} s (max ${roundDuration.max}); cpu ${perNode.cpuPct.mean}%, rss ${perNode.rssMB.mean} MB; network ${MB(network.appBytesPerMin)} MB/min`)
    if (roundDuration.max > HELLO_EVERY_MS / 1000 / 2) hit('steady', 'roundDurationMaxS', roundDuration.max, HELLO_EVERY_MS / 2000, 'a hello round takes more than half the period: gossip is close to saturation')
    if (perNode.rosterBytes.max > MAX_ROSTER_BYTES * 0.75) hit('steady', 'rosterBytes', perNode.rosterBytes.max, MAX_ROSTER_BYTES * 0.75, 'the member list is nearly full')
    if (perNode.cpuPct.mean > 25) hit('steady', 'cpuPctMean', perNode.cpuPct.mean, 25, 'an idle node should not use a quarter of a core')
    if (perNode.appBytesPerMin.mean > 10 * 2 ** 20) hit('steady', 'appBytesPerMinMean', perNode.appBytesPerMin.mean, 10 * 2 ** 20)
    if (perNode.members.min !== null && perNode.members.min < opts.n) hit('steady', 'membersMin', perNode.members.min, opts.n, 'a node does not list every member')
    if (out.errors) hit('steady', 'statusErrors', out.errors, 0, 'nodes whose status could not be read')
    return out
  },

  /** One machine joins through the founder's invite: how long until every node lists it. */
  async join({ opts, nodes, sessions, propagate, startNode, hit, hostOf, portOf, home, log }) {
    const founder = nodes[0]
    const i = nodes.length
    if (i >= opts.n + 4) throw new Error('no route left for another machine')
    const id = newIdentity()
    const t0 = now()
    const inv = await founder.local.req('POST', '/local/invite')
    const addr = `127.0.0.1:${portOf(0)}`
    const presented = await peerCertificate(addr)
    if (presented.fp !== inv.fp) throw new Error('the founder is not presenting the invite key')
    const r = await pinnedRequest({ addr, method: 'POST', path: '/join', body: JSON.stringify({ token: inv.token, host: hostOf(i), cert: certDer(id.cert) }), trust: [presented], timeout: 20_000 })
    if (r.status !== 200) throw new Error(`join: HTTP ${r.status} ${r.text}`)
    const data = JSON.parse(r.text)
    const acceptedMs = now() - t0
    const node = new Node(i, hostOf(i), portOf(i), home(i, id, data.records, [hostOf(0)]), id)
    nodes.push(node)
    const startMs = await startNode(node)
    const others = nodes.filter(n => n !== node && n.running)
    log(`${node.host} joined (accepted in ${acceptedMs} ms, up in ${startMs} ms); waiting for ${others.length} nodes to list it`)
    const prop = await propagate(others, s => s.members?.some(m => m.host === node.host), 300_000)
    // and the newcomer can be messaged, from a session on it and to one
    const s = new FakeSession(node, 's0')
    sessions.push(s)
    const tc = now()
    while (!s.connected && now() - tc < 10_000) await sleep(100)
    const got = []
    s.handlers.add(m => got.push(m))
    const peer = sessions.find(x => x.node === nodes[1])
    const sendStatus = peer ? (await peer.send(`${s.name}@${node.host}`, JSON.stringify({ kind: 'join', t: now() }))).status : 'no session on n001'
    const td = now()
    while (!got.length && now() - td < 15_000) await sleep(100)
    const out = { acceptedMs, startMs, listedByAll: prop, firstMessageMs: got.length ? got[0].at - got[0].payload.t : null, sendStatus, members: nodes.length }
    log(`listed by all in ${prop.allMs} ms (p50 ${prop.p50}); first message to it took ${out.firstMessageMs} ms (${sendStatus})`)
    if (prop.allMs === null) hit('join', 'listedByAllMs', null, 300_000, `not listed by ${prop.missing.length} nodes`)
    else if (prop.allMs > 180_000) hit('join', 'listedByAllMs', prop.allMs, 180_000)
    if (out.firstMessageMs === null) hit('join', 'firstMessageMs', null, 15_000, 'a message to the new machine did not arrive')
    return out
  },

  /** One session messages a session on every other node. */
  async fanout({ nodes, sessions, hit, log }) {
    const from = sessions.find(s => s.node === nodes[0])
    const targets = sessions.filter(s => s.node !== nodes[0] && s.node.running && s.connected).filter((s, i, a) => a.findIndex(x => x.node === s.node) === i)
    const got = new Map()
    const handlers = targets.map(t => { const h = m => { if (m.payload?.kind === 'fanout') got.set(t.address, m.at - m.payload.t) }; t.handlers.add(h); return [t, h] })
    const t0 = now()
    const callMs = [], statuses = {}, errors = []
    await pmap(targets, 8, async t => {
      const ts = now()
      try {
        const r = await from.send(t.address, JSON.stringify({ kind: 'fanout', t: ts }))
        const k = /pushed/.test(r.status) ? 'pushed' : /stored on/.test(r.status) ? 'stored' : /no room/.test(r.status) ? 'no room' : /unreachable/.test(r.status) ? 'unreachable' : /queued/.test(r.status) ? 'queued' : /FAILED/.test(r.status) ? 'failed' : 'other'
        statuses[k] = (statuses[k] || 0) + 1
      } catch (e) { errors.push(String(e.message || e)) }
      callMs.push(now() - ts)
    })
    const sentMs = now() - t0
    while (got.size < targets.length - errors.length && now() - t0 < 60_000) await sleep(50)
    const allMs = now() - t0
    for (const [t, h] of handlers) t.handlers.delete(h)
    const lat = [...got.values()]
    const retries = Object.entries(statuses).filter(([k]) => /queued|unreachable|no room/.test(k)).reduce((a, [, v]) => a + v, 0)
    const out = { targets: targets.length, delivered: got.size, lost: targets.length - got.size, sentAllMs: sentMs, deliveredAllMs: got.size === targets.length ? allMs : null, sendCallMs: stats(callMs), deliveryMs: stats(lat), statuses, retries, errors: errors.slice(0, 5), errorCount: errors.length }
    log(`${got.size}/${targets.length} delivered in ${out.deliveredAllMs} ms (sends took ${sentMs} ms); delivery p50 ${out.deliveryMs.p50} p99 ${out.deliveryMs.p99} ms; send call p50 ${out.sendCallMs.p50} p99 ${out.sendCallMs.p99} ms; retries ${retries}, errors ${errors.length}`)
    if (out.lost) hit('fanout', 'lost', out.lost, 0)
    if (out.deliveredAllMs === null || out.deliveredAllMs > 30_000) hit('fanout', 'deliveredAllMs', out.deliveredAllMs, 30_000)
    if (out.deliveryMs.p99 > 5000) hit('fanout', 'deliveryP99Ms', out.deliveryMs.p99, 5000)
    if (retries) hit('fanout', 'retries', retries, 0, 'sends that were queued rather than handed over directly')
    if (errors.length) hit('fanout', 'errors', errors.length, 0, errors[0])
    return out
  },

  /** Every session sends to random others at a rate. */
  async mesh({ opts, nodes, sessions, randomOther, statuses, hit, log }) {
    const live = sessions.filter(s => s.connected && s.node.running)
    const sent = new Map()        // id -> send time
    const lat = [], callMs = [], statusKinds = {}, errors = []
    let seq = 0
    const h = m => { if (m.payload?.kind === 'mesh' && sent.has(m.id)) { lat.push(m.at - m.payload.t); sent.delete(m.id) } }
    for (const s of live) s.handlers.add(h)
    const t0 = now()
    const every = 1000 / opts.meshRate
    log(`${live.length} sessions, each ${opts.meshRate}/s to random others, for ${opts.meshSec} s (${Math.round(live.length * opts.meshRate)} msg/s in all)`)
    let inFlight = 0, maxInFlight = 0
    // by second: the slowest send and delivery, and whether a hello round was under way (one node's count, sampled)
    const bySecond = []
    const sec = () => { const i = Math.floor((now() - t0) / 1000); return bySecond[i] ??= { s: i, sends: 0, maxSendMs: 0, maxDeliveryMs: 0, hellosOut: 0 } }
    const hDelivery = m => { if (m.payload?.kind === 'mesh') { const b = sec(); b.maxDeliveryMs = Math.max(b.maxDeliveryMs, m.at - m.payload.t) } }
    for (const s of live) s.handlers.add(hDelivery)
    const sampler = (async () => {
      const watch = nodes[1]
      let last = (await watch.status()).stats?.out?.['/v1/hello']?.requests ?? 0
      while (now() - t0 < (opts.meshSec + 30) * 1000 && sent.size + lat.length < 1e9) {
        await sleep(1000)
        try { const c = (await watch.status()).stats?.out?.['/v1/hello']?.requests ?? 0; sec().hellosOut = c - last; last = c } catch {}
        if (now() - t0 >= opts.meshSec * 1000 && !sent.size) break
      }
    })()
    await Promise.all(live.map(async s => {
      await sleep(Math.random() * every)
      while (now() - t0 < opts.meshSec * 1000) {
        const to = randomOther(s, live)
        const ts = now()
        inFlight++; maxInFlight = Math.max(maxInFlight, inFlight)
        try {
          const r = await s.send(to.address, JSON.stringify({ kind: 'mesh', t: ts, seq: seq++ }))
          sent.set(r.id, ts)
          const k = /pushed/.test(r.status) ? 'pushed' : /stored on/.test(r.status) ? 'stored' : /queued/.test(r.status) ? 'queued' : /FAILED/.test(r.status) ? 'failed' : 'other'
          statusKinds[k] = (statusKinds[k] || 0) + 1
        } catch (e) { errors.push(String(e.message || e)) }
        inFlight--
        callMs.push(now() - ts)
        const b = bySecond[Math.floor((ts - t0) / 1000)] ??= { s: Math.floor((ts - t0) / 1000), sends: 0, maxSendMs: 0, maxDeliveryMs: 0, hellosOut: 0 }
        b.sends++; b.maxSendMs = Math.max(b.maxSendMs, now() - ts)
        await sleep(Math.max(0, every - (now() - ts)) * (0.5 + Math.random()))
      }
    }))
    const total = lat.length + sent.size
    const td = now()
    while (sent.size && now() - td < 30_000) await sleep(100)
    for (const s of live) { s.handlers.delete(h); s.handlers.delete(hDelivery) }
    await sampler
    const timeline = bySecond.filter(Boolean)
    // seconds in which a hello round was under way on the watched node, against the rest
    const inRound = timeline.filter(b => b.hellosOut > 0), quiet = timeline.filter(b => b.hellosOut === 0 && b.sends)
    const duringRounds = { seconds: inRound.length, maxSendMs: stats(inRound.map(b => b.maxSendMs)), maxDeliveryMs: stats(inRound.map(b => b.maxDeliveryMs)), quietSeconds: quiet.length, quietMaxSendMs: stats(quiet.map(b => b.maxSendMs)), quietMaxDeliveryMs: stats(quiet.map(b => b.maxDeliveryMs)) }
    const st = await statuses()
    const dbBytes = nodes.filter(n => n.running).map(n => ['nattermatic.db', 'nattermatic.db-wal'].reduce((a, f) => { try { return a + fs.statSync(path.join(n.dir, f)).size } catch { return a } }, 0))
    const counts = {}
    for (const s of st) for (const c of s.counts || []) counts[`${c.role}:${c.state}`] = (counts[`${c.role}:${c.state}`] || 0) + c.n
    const out = { sessions: live.length, seconds: opts.meshSec, ratePerSession: opts.meshRate, sent: total, delivered: lat.length, lost: sent.size, deliveryMs: stats(lat), sendCallMs: stats(callMs), maxInFlightSends: maxInFlight, statuses: statusKinds, errorCount: errors.length, errors: [...new Set(errors)].slice(0, 5), storeBytesPerNode: stats(dbBytes), storeRows: counts, duringRounds, timeline }
    log(`${lat.length}/${total} delivered, ${sent.size} lost; delivery p50 ${out.deliveryMs.p50} p99 ${out.deliveryMs.p99} max ${out.deliveryMs.max} ms; send call p50 ${out.sendCallMs.p50} p99 ${out.sendCallMs.p99} ms; store per node mean ${MB(out.storeBytesPerNode.mean)} MB; errors ${errors.length}`)
    log(`  during hello rounds (${inRound.length} s): worst send ${duringRounds.maxSendMs.max} ms, worst delivery ${duringRounds.maxDeliveryMs.max} ms; quiet (${quiet.length} s): worst send ${duringRounds.quietMaxSendMs.max} ms, worst delivery ${duringRounds.quietMaxDeliveryMs.max} ms`)
    if (sent.size) hit('mesh', 'lost', sent.size, 0, 'messages not delivered within 30 s of the end')
    if (out.deliveryMs.p99 > 5000) hit('mesh', 'deliveryP99Ms', out.deliveryMs.p99, 5000)
    if (out.sendCallMs.p99 > 5000) hit('mesh', 'sendCallP99Ms', out.sendCallMs.p99, 5000)
    if (errors.length) hit('mesh', 'errors', errors.length, 0, errors[0])
    if ((statusKinds.queued || 0) + (statusKinds.failed || 0)) hit('mesh', 'notDirect', (statusKinds.queued || 0) + (statusKinds.failed || 0), 0, 'sends that could not be handed over directly')
    return out
  },

  /** Many sessions contend for a few names. */
  async leases({ opts, nodes, sessions, hit, log }) {
    const live = sessions.filter(s => s.connected && s.node.running)
    const names = Array.from({ length: Math.min(opts.leaseNames, nodes.length) }, (_, i) => `lock${i}@${nodes[i % nodes.length].host}`)
    const grants = new Map(live.map(s => [s, 0]))
    const grantMs = [], claimCallMs = [], errors = [], notices = { free: 0, ended: 0, other: 0 }
    let waitersMax = 0, waitingNow = 0, notifyTrue = 0, claims = 0, refusals = 0
    const waiters = new Map()     // session -> resolve
    const h = (m, s) => {
      if (!m.from.startsWith('leases@')) return
      if (/is free now/.test(m.body)) notices.free++; else if (/has ended/.test(m.body)) notices.ended++; else notices.other++
      waiters.get(s)?.()
    }
    for (const s of live) s.handlers.add(h)
    const t0 = now()
    log(`${live.length} sessions contend for ${names.length} names for ${opts.leaseSec} s`)
    await Promise.all(live.map(async s => {
      await sleep(Math.random() * 500)
      while (now() - t0 < opts.leaseSec * 1000) {
        const resource = names[Math.floor(Math.random() * names.length)]
        const ta = now()
        let held = false, tries = 0
        while (!held && now() - t0 < opts.leaseSec * 1000 && tries < 50) {
          tries++
          const tc = now()
          let r
          try { claims++; r = await s.lease({ op: 'claim', resource, ttl_ms: 4000, notify: true, note: 'scale' }) } catch (e) { errors.push(String(e.message || e)); await sleep(500); continue } finally { claimCallMs.push(now() - tc) }
          if (r.ok) {
            held = true
            grantMs.push(now() - ta)
            grants.set(s, grants.get(s) + 1)
            await sleep(100 + Math.random() * 200)
            try { await s.lease({ op: 'release', resource }) } catch (e) { errors.push(`release: ${e.message || e}`) }
          } else {
            refusals++
            if (r.notify) notifyTrue++
            waitingNow++; waitersMax = Math.max(waitersMax, waitingNow)
            await new Promise(res => { const t = setTimeout(res, 3000); waiters.set(s, () => { clearTimeout(t); res() }) })
            waiters.delete(s)
            waitingNow--
          }
        }
      }
    }))
    for (const s of live) s.handlers.delete(h)
    const left = []
    let heldForNext = 0     // held for a waiter whose session has stopped asking: lapses by itself (RESERVE_MS)
    for (const n of names) { try { const r = await nodes[0].local.req('POST', '/local/lease', { op: 'check', resource: n }); if (r.lease?.kind === 'reserved') heldForNext++; else if (r.lease) left.push(r.lease) } catch {} }
    const g = [...grants.values()]
    const gm = mean(g), sd = Math.sqrt(mean(g.map(x => (x - gm) ** 2)))
    const out = { sessions: live.length, names: names.length, seconds: opts.leaseSec, claims, grants: g.reduce((a, b) => a + b, 0), refusals, notifyRegistered: notifyTrue, notices, waitersMaxAtOnce: waitersMax, grantMs: stats(grantMs), claimCallMs: stats(claimCallMs), fairness: { grantsPerSession: stats(g), min: Math.min(...g), cv: round(gm ? sd / gm : 0, 2), starved: g.filter(x => x === 0).length }, leftHeldAtEnd: left.length, heldForNextAtEnd: heldForNext, errorCount: errors.length, errors: [...new Set(errors)].slice(0, 5) }
    log(`${out.grants} grants from ${claims} claims (${refusals} refused, ${notifyTrue} waits registered, ${notices.free} free notices); grant p50 ${out.grantMs.p50} p99 ${out.grantMs.p99} ms; claim call p50 ${out.claimCallMs.p50} p99 ${out.claimCallMs.p99} ms; grants/session min ${out.fairness.min} max ${out.fairness.grantsPerSession.max} cv ${out.fairness.cv}; errors ${errors.length}`)
    if (errors.length) hit('leases', 'errors', errors.length, 0, errors[0])
    if (out.grantMs.p99 > 10_000) hit('leases', 'grantP99Ms', out.grantMs.p99, 10_000)
    if (out.fairness.starved) hit('leases', 'starved', out.fairness.starved, 0, 'sessions that never got a lease')
    if (out.fairness.cv > 1) hit('leases', 'fairnessCV', out.fairness.cv, 1)
    if (left.length) hit('leases', 'leftHeldAtEnd', left.length, 0, 'leases still held after every session released')
    return out
  },

  /** A fifth of the machines go down and come back: what was sent to them meanwhile must all arrive. */
  async churn({ opts, nodes, sessions, sessionsOn, statuses, startNode, stopNode, hit, log }) {
    const down = pick(nodes.slice(1).filter(n => n.running), Math.max(1, Math.round(nodes.length * 0.2)))
    const up = nodes.filter(n => n.running && !down.includes(n))
    log(`stopping ${down.length} nodes for ${opts.churnSec} s: ${down.slice(0, 5).map(n => n.host).join(', ')}${down.length > 5 ? ', ...' : ''}`)
    for (const n of down) n.expectedDown = true
    const t0 = now()
    await Promise.all(down.map(stopNode))
    await sleep(2000)
    // mail for the machines that are off, from sessions on the others
    const targets = down.flatMap(n => sessionsOn(n))
    const expected = new Set(), got = new Map()
    const h = m => { if (m.payload?.kind === 'churn' && expected.has(m.id)) got.set(m.id, m.at) }
    for (const s of targets) s.handlers.add(h)
    const sendStatuses = {}, errors = []
    const ts = now()
    await pmap(up.flatMap(n => sessionsOn(n)), 16, async s => {
      for (let k = 0; k < opts.churnMsgs; k++) {
        const to = targets[Math.floor(Math.random() * targets.length)]
        try {
          const r = await s.send(to.address, JSON.stringify({ kind: 'churn', t: now() }))
          expected.add(r.id)
          const kind = /copies/.test(r.status) ? 'queued+copies' : /queued/.test(r.status) ? 'queued' : /FAILED/.test(r.status) ? 'failed' : 'other'
          sendStatuses[kind] = (sendStatuses[kind] || 0) + 1
        } catch (e) { errors.push(String(e.message || e)) }
      }
    })
    const sendMs = now() - ts
    // what the others hold for them now
    const st = await statuses(up)
    let heldCopies = 0, outboxPending = 0
    for (const s of st) for (const c of s.counts || []) { if (c.role === 'held' && c.state === 'pending') heldCopies += c.n; if (c.role === 'outbox' && c.state === 'pending') outboxPending += c.n }
    log(`${expected.size} messages sent to the machines that are off in ${sendMs} ms (${JSON.stringify(sendStatuses)}); the others hold ${outboxPending} in outboxes and ${heldCopies} copies`)
    await sleep(Math.max(0, opts.churnSec * 1000 - (now() - t0)))
    const tr = now()
    await Promise.all(down.map(startNode))
    for (const n of down) n.expectedDown = false
    const upMs = now() - tr
    const tc = now()
    while (got.size < expected.size && now() - tc < 240_000) await sleep(200)
    for (const s of targets) s.handlers.delete(h)
    const arrivals = [...got.values()].map(t => t - tr)
    const reconnected = targets.filter(s => s.connected).length
    const out = { stopped: down.length, downSec: opts.churnSec, sent: expected.size, sendStatuses, heldCopiesOnOthers: heldCopies, outboxPendingOnOthers: outboxPending, restartMs: upMs, sessionsReconnected: `${reconnected}/${targets.length}`, delivered: got.size, lost: expected.size - got.size, catchUpMs: got.size === expected.size ? Math.max(0, ...arrivals) : null, arrivalAfterRestartMs: stats(arrivals), errorCount: errors.length, errors: [...new Set(errors)].slice(0, 5) }
    log(`back up in ${upMs} ms; ${got.size}/${expected.size} delivered, caught up in ${out.catchUpMs} ms (p50 ${out.arrivalAfterRestartMs.p50}); lost ${out.lost}`)
    if (out.lost) hit('churn', 'lost', out.lost, 0, 'messages sent while machines were off that never arrived')
    if (out.catchUpMs === null || out.catchUpMs > 120_000) hit('churn', 'catchUpMs', out.catchUpMs, 120_000)
    if (errors.length) hit('churn', 'errors', errors.length, 0, errors[0])
    return out
  },

  /** The founder removes some machines: how long until every node refuses them. */
  async removal({ opts, nodes, sessions, sessionsOn, propagate, hit, log, net, dhtLook: look }) {
    const founder = nodes[0]
    const dhtLook = opts.dht ? look : null
    const oldDk = net.dk             // the harness's copy of the member list hears of no removal: it's the removed machines' view
    const k = opts.removeN || Math.max(1, Math.round(nodes.length * 0.05))
    const gone = pick(nodes.slice(1).filter(n => n.running), k)
    const rest = nodes.filter(n => n.running && !gone.includes(n) && n !== founder)
    // tags up to 0.4.6 covered only its newest four keys, so a burst of removals is its own case (see docs/scale.md)
    const t0 = now()
    await founder.local.req('POST', '/local/remove', { host: gone[0].host })
    log(`founder removed ${gone[0].host}; waiting for ${rest.length} nodes to drop it`)
    const single = await propagate(rest, s => !s.members?.some(m => m.host === gone[0].host), 300_000)
    log(`dropped by all in ${single.allMs} ms (p50 ${single.p50})`)
    if (single.allMs === null) hit('removal', 'singleDroppedByAllMs', null, 300_000, `${single.missing.length} nodes still list the removed machine`)
    else if (single.allMs > 60_000) hit('removal', 'singleDroppedByAllMs', single.allMs, 60_000)
    let burst = null, removeMs = now() - t0
    if (gone.length > 1) {
      const t1 = now()
      for (const n of gone.slice(1)) await founder.local.req('POST', '/local/remove', { host: n.host })
      removeMs = now() - t1
      log(`founder removed ${gone.slice(1).map(n => n.host).join(', ')} in ${removeMs} ms; waiting for ${rest.length} nodes to drop them`)
      burst = await propagate(rest, s => gone.every(g => !s.members?.some(m => m.host === g.host)), 300_000)
      log(`burst of ${gone.length - 1}: dropped by all in ${burst.allMs} ms (p50 ${burst.p50})`)
    }
    const prop = burst ?? single
    // a removed machine's message must not get through, and a member's still must
    const target = sessionsOn(nodes.find(n => n.running && !gone.includes(n) && n !== founder))[0]
    const got = []
    const h = m => got.push(m)
    target.handlers.add(h)
    const probes = []
    for (const g of gone.slice(0, 3)) { const s = sessionsOn(g)[0]; if (s) { try { probes.push((await s.send(target.address, JSON.stringify({ kind: 'removed-probe', t: now() }))).status) } catch (e) { probes.push(`error: ${e.message}`) } } }
    const control = await sessionsOn(founder)[0].send(target.address, JSON.stringify({ kind: 'control', t: now() }))
    const tp = now()
    while (!got.some(m => m.payload?.kind === 'control') && now() - tp < 15_000) await sleep(100)
    await sleep(3000)
    target.handlers.delete(h)
    const leaked = got.filter(m => m.payload?.kind === 'removed-probe').length
    const controlArrived = got.some(m => m.payload?.kind === 'control')
    // --dht: what the removed machines can still find. They hold the old discovery key (the newest they
    // know of) and the old member list; the members announce under the new key only
    let dhtAfterRemoval = null
    if (dhtLook) {
      await sleep(5000)            // the members re-announce as soon as they hear of the removal
      const f = await dhtLook(oldDk)
      const leakedHosts = [...f.keys()].filter(h => !gone.some(g => g.host === h))
      dhtAfterRemoval = { membersFoundWithOldKey: leakedHosts.length, hosts: leakedHosts.slice(0, 10) }
      log(`with the old discovery key, a removed machine finds ${leakedHosts.length} member record(s) on the DHT`)
      if (leakedHosts.length) hit('removal', 'dhtMembersFoundWithOldKey', leakedHosts.length, 0, 'a removed machine can still locate members on the DHT')
    }
    const out = { removed: gone.map(n => n.host), single, burst: burst ? { removed: gone.length - 1, removeCallMs: removeMs, ...burst } : null, droppedByAll: prop, removedProbeStatuses: probes, removedMessagesDelivered: leaked, controlDelivered: controlArrived, controlStatus: control.status, dhtAfterRemoval }
    log(`removed machines' messages delivered: ${leaked}; a member's: ${controlArrived}`)
    if (burst && burst.allMs === null) hit('removal', 'burstDroppedByAllMs', null, 300_000, `${burst.missing.length} nodes still list a removed machine`)
    else if (burst && burst.allMs > 60_000) hit('removal', 'burstDroppedByAllMs', burst.allMs, 60_000, `${gone.length - 1} removals in ${removeMs} ms: several key rotations at once (see docs/scale.md on removal)`)
    if (leaked) hit('removal', 'removedMessagesDelivered', leaked, 0, 'a removed machine\'s message was accepted')
    if (!controlArrived) hit('removal', 'controlDelivered', 0, 1, 'a member\'s message did not arrive after the removal')
    return out
  },
}

// ---------------- summary ----------------
function summary(r) {
  const lines = [`\nnattermatic ${r.version} scale run: N=${r.config.n}${r.config.seeds ? ` (seeds ${r.config.seeds})` : ''}, ${r.system.cpus} cpus, node ${r.system.node}`]
  if (r.startup) lines.push(`startup: all healthy in ${(r.startup.allHealthyMs / 1000).toFixed(1)} s; rss per node mean ${r.startup.rss.mean} MB, max ${r.startup.rss.max} MB (total ${r.startup.rss.totalMB} MB)${r.startup.converge ? `; converged in ${r.startup.converge.ms === null ? 'never' : `${(r.startup.converge.ms / 1000).toFixed(0)} s`}` : ''}`)
  const s = r.scenarios
  if (s.steady?.perNode) lines.push(`steady (${s.steady.minutes} min): gossip ${MB(s.steady.perNode.appBytesPerMin.mean)} MB/min per node (network ${MB(s.steady.network.appBytesPerMin)} MB/min); hello ${s.steady.perNode.helloOutPerMin.mean}/min per node (expected ${s.steady.expectedHelloPerMinPerNode}), ${Math.round(s.steady.perNode.helloBytesPerRequest.mean / 1024)} KB each, a round takes up to ${s.steady.roundDuration.mean} s; cpu ${s.steady.perNode.cpuPct.mean}% rss ${s.steady.perNode.rssMB.mean} MB; roster ${Math.round(s.steady.perNode.rosterBytes.max / 1024)} KB of ${MAX_ROSTER_BYTES / 1024}`)
  if (s.join && !s.join.failed) lines.push(`join: listed by all in ${s.join.listedByAll.allMs} ms (p50 ${s.join.listedByAll.p50}); first message ${s.join.firstMessageMs} ms`)
  if (s.fanout && !s.fanout.failed) lines.push(`fanout: ${s.fanout.delivered}/${s.fanout.targets} in ${s.fanout.deliveredAllMs} ms; delivery p50 ${s.fanout.deliveryMs.p50} p99 ${s.fanout.deliveryMs.p99} ms; send call p50 ${s.fanout.sendCallMs.p50} p99 ${s.fanout.sendCallMs.p99} ms; retries ${s.fanout.retries}`)
  if (s.mesh && !s.mesh.failed) lines.push(`mesh: ${s.mesh.delivered}/${s.mesh.sent} (lost ${s.mesh.lost}); delivery p50 ${s.mesh.deliveryMs.p50} p99 ${s.mesh.deliveryMs.p99} ms; send call p50 ${s.mesh.sendCallMs.p50} p99 ${s.mesh.sendCallMs.p99} ms; store ${MB(s.mesh.storeBytesPerNode.mean)} MB/node`)
  if (s.leases && !s.leases.failed) lines.push(`leases: ${s.leases.grants} grants/${s.leases.claims} claims; grant p50 ${s.leases.grantMs.p50} p99 ${s.leases.grantMs.p99} ms; fairness cv ${s.leases.fairness.cv}, starved ${s.leases.fairness.starved}; waiters max ${s.leases.waitersMaxAtOnce}; errors ${s.leases.errorCount}`)
  if (s.churn && !s.churn.failed) lines.push(`churn: ${s.churn.stopped} down ${s.churn.downSec} s; ${s.churn.delivered}/${s.churn.sent} delivered, lost ${s.churn.lost}; copies held ${s.churn.heldCopiesOnOthers}; caught up ${s.churn.catchUpMs} ms after restart`)
  if (r.startup?.dhtReachAll) lines.push(`dht: every node reached every other in ${r.startup.dhtReachAll.allMs === null ? 'never' : `${(r.startup.dhtReachAll.allMs / 1000).toFixed(1)} s`} (p50 ${r.startup.dhtReachAll.p50} ms)`)
  if (s.dht?.transport) lines.push(`dht connections: ${s.dht.transport.dialed} dialled direct, ${s.dht.transport.dialedWithRelay} through a relay (${s.dht.transport.dialFailed} failed), mean ${s.dht.transport.dialMeanMs} ms; ${s.dht.transport.reused} requests on kept connections; ${s.dht.transport.accepted} accepted; punches ${JSON.stringify(s.dht.transport.punches)}; relaying ${JSON.stringify(s.dht.transport.relaying)}`)
  if (s.dht && !s.dht.failed) lines.push(`dht: ${s.dht.found}/${s.dht.records} records found in ${s.dht.lookupMs} ms; record gone after a crash ${s.dht.linger.crashedMs ?? `>${s.dht.linger.windowMin} min`}, after a clean stop ${s.dht.linger.stoppedMs ?? `>${s.dht.linger.windowMin} min`} ms; back after restart ${s.dht.linger.backMs} ms; per node per min ${JSON.stringify(s.dht.perNodePerMin)}`)
  if (s.removal?.dhtAfterRemoval) lines.push(`removal: member records a removed machine finds on the DHT with its old key: ${s.removal.dhtAfterRemoval.membersFoundWithOldKey}`)
  if (s.removal && !s.removal.failed) lines.push(`removal: one machine dropped by all in ${s.removal.single.allMs} ms (p50 ${s.removal.single.p50})${s.removal.burst ? `; a burst of ${s.removal.burst.removed} more in ${s.removal.burst.allMs} ms (p50 ${s.removal.burst.p50})` : ''}; removed machines' messages delivered ${s.removal.removedMessagesDelivered}`)
  for (const [k, v] of Object.entries(s)) if (v.failed) lines.push(`${k}: FAILED ${v.failed}`)
  lines.push(r.thresholds.length ? `thresholds hit (${r.thresholds.length}):` : 'no thresholds hit')
  for (const t of r.thresholds) lines.push(`  ${t.scenario}.${t.metric} = ${t.value} (limit ${t.limit})${t.note ? `: ${t.note}` : ''}`)
  if (r.errors.length) lines.push(`errors: ${r.errors.join('; ')}`)
  lines.push(`results: ${r.config.out}`)
  console.log(lines.join('\n'))
}

// ---------------- entry ----------------
const argv = process.argv.slice(2)
if (argv[0] === 'stop') await stop()
else if (argv[0] === 'fit') fit(argv.slice(1))
else {
  const opts = parseArgs(argv)
  if (opts.words.length) throw new Error(`unexpected: ${opts.words.join(' ')}`)
  await main(opts)
  process.exit(process.exitCode || 0)
}
