// natter watch's page. Everything shown comes from agents, some on other machines: it is put on the
// page only as text (textContent), never as HTML.
'use strict'

const $ = id => document.getElementById(id)
/** @param {string} tag @param {string} [cls] @param {string} [text] */
function el(tag, cls, text) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

const messages = new Map()      // id -> row
let next = null, here = null, loadedAt = 0
let selected = null             // a conversation's key, or null for everything

// the words come from the server (as natter log puts them); only the colour is chosen here
function kindOf(r) {
  if (r.state === 'failed' || r.state === 'expired') return 'bad'
  return r.state === 'pending' || r.state === 'queued' ? 'wait' : 'ok'
}
const keyOf = r => [r.from_addr, r.to_addr].sort().join('  ⇄  ')
function hue(s) { let h = 0; for (const c of s) h = (h * 31 + c.codePointAt(0)) % 360; return h }
function when(t) {
  const d = new Date(t), today = new Date().toDateString() === d.toDateString()
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function agentChip(addr) {
  const c = el('span', 'agent', addr)
  c.style.setProperty('--h', String(hue(addr)))
  return c
}

function card(r) {
  const li = el('li', `msg ${r.role === 'outbox' ? 'out' : 'in'}`)
  li.dataset.id = r.id
  const head = el('div', 'head')
  head.append(agentChip(r.from_addr), el('span', 'arrow', '→'), agentChip(r.to_addr))
  const st = el('span', `state ${kindOf(r)}`, r.state_text || r.state)
  head.append(el('span', 'grow'), st, el('time', 'when', when(r.sent_at)))
  const body = el('div', 'body', r.body || '(text not kept: sent by an older nattermatic)')
  if (!r.body) body.classList.add('none')
  li.append(head, body)
  return li
}

function nearBottom() { return window.innerHeight + window.scrollY >= document.body.scrollHeight - 120 }

function renderFeed(fresh) {
  const feed = $('feed'), stick = nearBottom()
  // in the order they were sent (a message's place doesn't move when it's read later)
  const rows = [...messages.values()].filter(r => !selected || keyOf(r) === selected).sort((a, b) => a.sent_at - b.sent_at || (a.id < b.id ? -1 : 1))
  const have = new Map([...feed.children].map(li => [li.dataset.id, li]))
  const want = new Set(rows.map(r => r.id))
  for (const [id, li] of have) if (!want.has(id)) li.remove()
  let prev = null
  for (const r of rows) {
    let li = have.get(r.id)
    const next = card(r)
    if (fresh.has(r.id)) next.classList.add('new')
    if (li) { if (li.dataset.state !== r.state_text) { li.replaceWith(next); li = next } }
    else li = next
    li.dataset.state = r.state_text
    if (prev ? prev.nextSibling !== li : feed.firstChild !== li) prev ? prev.after(li) : feed.prepend(li)
    prev = li
  }
  $('empty').hidden = rows.length > 0
  $('title').textContent = selected || 'Everything'
  if (stick && fresh.size) window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' })
}

function renderThreads() {
  const threads = new Map()
  for (const r of messages.values()) {
    const k = keyOf(r), t = threads.get(k) || { n: 0, last: 0 }
    t.n++; t.last = Math.max(t.last, r.sent_at); threads.set(k, t)
  }
  const ul = $('threads')
  ul.replaceChildren()
  const all = el('li', `thread${selected ? '' : ' on'}`)
  all.append(el('span', 'name', 'Everything'), el('span', 'count', String(messages.size)))
  all.onclick = () => { selected = null; renderAll(new Set()) }
  ul.append(all)
  for (const [k, t] of [...threads].sort((a, b) => b[1].last - a[1].last)) {
    const li = el('li', `thread${selected === k ? ' on' : ''}`)
    li.append(el('span', 'name', k), el('span', 'count', String(t.n)))
    li.onclick = () => { selected = k; renderAll(new Set()) }
    ul.append(li)
  }
}

function renderAll(fresh) { renderThreads(); renderFeed(fresh) }

function renderState(s) {
  here = s.host
  // a part that couldn't be read says so, rather than looking empty
  const failed = new Set(s.errors.length ? ['leases', 'machines', 'pending'].filter(k => !s[`${k}_ok`]) : [])
  $('here').textContent = s.host ? `${s.host} · nattermatic ${s.version}` : 'node not answering'
  const m = $('machines')
  m.replaceChildren()
  if (failed.has('machines')) m.append(el('li', 'quiet bad', 'couldn\'t be read just now'))
  for (const x of s.machines) {
    const li = el('li', `machine ${x.online ? 'up' : 'down'}`)
    const top = el('div', 'mtop')
    top.append(el('span', 'led'), el('span', 'mname', x.self ? `${x.host} (this machine)` : x.host), el('span', 'mver', x.version ? x.version : '?'))
    li.append(top)
    const agents = el('div', 'magents')
    if (!x.online) agents.append(el('span', 'quiet', 'offline'))
    else if (!x.agents.length) agents.append(el('span', 'quiet', 'no agents connected'))
    else for (const a of x.agents) agents.append(agentChip(`${a}@${x.host}`))
    li.append(agents)
    m.append(li)
  }
  // who's online elsewhere is asked for once a minute (it reaches every machine)
  if (s.peers_at && s.machines.length > 1) m.append(el('li', 'quiet', `online as of ${new Date(s.peers_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`))
  const l = $('leases')
  l.replaceChildren()
  if (failed.has('leases')) l.append(el('li', 'quiet bad', 'couldn\'t be read just now'))
  else if (!s.leases.length) l.append(el('li', 'quiet', 'none held'))
  for (const x of s.leases) {
    const li = el('li', 'lease')
    // one an agent here holds on another machine: that machine keeps the time left
    const left = x.left_s == null ? `kept by ${x.resource.slice(x.resource.lastIndexOf('@') + 1)}` : `${Math.max(1, Math.round(x.left_s / 60))} min left`
    li.append(el('div', 'lres', x.resource), el('div', 'lwho', `${x.holder} · ${left}`))
    if (x.note) li.append(el('div', 'lnote', x.note))
    l.append(li)
  }
  const p = $('pending')
  p.replaceChildren()
  if (failed.has('pending')) p.append(el('li', 'quiet bad', 'couldn\'t be read just now'))
  else if (!s.pending.length) p.append(el('li', 'quiet', 'nothing'))
  for (const x of s.pending) p.append(el('li', 'pend', x.error ? `${x.to}: ${x.error}` : x.to))
}

// The link's token (in its fragment, never sent to a server) is swapped once for a session key, kept
// for this tab in sessionStorage, which is this origin's alone, port included (a cookie would also go
// to every other server on 127.0.0.1)
let key = null
try { key = sessionStorage.getItem('natter-watch') } catch {}
async function session() {
  const t = /^#t=([\w-]+)$/.exec(location.hash)?.[1]
  history.replaceState(null, '', location.pathname)
  if (!t) { if (key) return; throw Object.assign(new Error('Open the link natter watch printed (it works once).'), { fatal: true }) }
  const r = await fetch('/api/session', { method: 'POST', headers: { 'x-natter-link': t }, cache: 'no-store' })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) { if (key) return; throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { fatal: true }) }
  key = j.key
  try { sessionStorage.setItem('natter-watch', key) } catch {}
}

async function get(url) {
  const r = await fetch(url, { headers: { authorization: `Bearer ${key}` }, cache: 'no-store' })
  if (r.status === 403) throw Object.assign(new Error('This page has expired: run natter watch again.'), { fatal: true })
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`)
  return r.json()
}

let stopped = false
function trouble(e) {
  $('live').textContent = e.message
  $('live').className = 'live bad'
  if (!e.fatal) return
  stopped = true
  // the page can't go on (the link was used, or this run of natter watch is over): the broken robot
  $('broken-text').textContent = e.message
  $('broken').hidden = false
  for (const id of ['feed', 'empty', 'title']) $(id).hidden = true
  document.body.classList.add('over')
}

// The robots react to a message coming in: the letter between them hops and opens, and the robot on
// the sending side flashes its antenna and waves (red: sent from here; mint: arrived)
let cheering = 0
function cheer(rows) {
  const svg = $('robots')
  if (!svg || !rows.length || matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const bot = svg.querySelector(rows[rows.length - 1].role === 'outbox' ? '.nm-bot-a' : '.nm-bot-b')
  for (const x of [svg, ...svg.querySelectorAll('.nm-bot')]) x.classList.remove('nm-go-letter', 'nm-go-antenna')
  void svg.getBoundingClientRect()          // so the same animation starts again
  svg.classList.add('nm-go-letter')
  bot?.classList.add('nm-go-antenna')
  clearTimeout(cheering)
  cheering = setTimeout(() => { svg.classList.remove('nm-go-letter'); bot?.classList.remove('nm-go-antenna') }, 2000)
}

async function pollLog() {
  const first = next === null
  const fresh = new Set()
  let moved = first
  // from where the last answer left off; again at once while a full page says there may be more
  for (let more = true; more;) {
    const r = await get(first ? '/api/log?limit=500' : `/api/log?t=${next.t}&r=${next.r}&limit=1000`)
    next = r.next
    more = !first && r.messages.length === 1000
    for (const m of r.messages) {
      const was = messages.get(m.id)
      // only a message sent since the page opened arrives with a flourish: an older one that has just
      // changed takes its place quietly
      if (!was) { if (!first && m.sent_at >= loadedAt - 60_000) fresh.add(m.id); moved = true }
      else if (was.state_text !== m.state_text) moved = true
      messages.set(m.id, m)
    }
  }
  if (first) loadedAt = Date.now()
  if (moved) renderAll(fresh)
  if (fresh.size) cheer([...fresh].map(id => messages.get(id)).sort((a, b) => a.sent_at - b.sent_at))
  $('live').textContent = 'live'
  $('live').className = 'live ok'
}

async function loop(fn, every) {
  while (!stopped) {
    try { await fn() } catch (e) { trouble(e) }
    await new Promise(r => setTimeout(r, every))
  }
}

// machines are asked who's online on each read of the state: not too often
session().then(() => {
  loop(pollLog, 1000)
  loop(async () => renderState(await get('/api/state')), 10000)
}, trouble)
