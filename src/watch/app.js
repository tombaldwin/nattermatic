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
let after = 0, changed = null, here = null
let selected = null             // a conversation's key, or null for everything

function stateOf(r) {
  if (r.role === 'outbox') return { pending: ['waiting to send', 'wait'], forwarded: ['sent', 'ok'], failed: ['failed', 'bad'], expired: ['expired', 'bad'] }[r.state] || [r.state, '']
  return { queued: ['waiting for its session', 'wait'], pushed: ['shown', 'ok'], delivered: ['read', 'ok'], expired: ['expired unread', 'bad'] }[r.state] || [r.state, '']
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
  const [text, kind] = stateOf(r)
  const st = el('span', `state ${kind}`, text)
  st.title = r.last_error || ''
  head.append(el('span', 'grow'), st, el('time', 'when', when(r.sent_at)))
  const body = el('div', 'body', r.body || '(text not kept: sent by an older nattermatic)')
  if (!r.body) body.classList.add('none')
  li.append(head, body)
  return li
}

function nearBottom() { return window.innerHeight + window.scrollY >= document.body.scrollHeight - 120 }

function renderFeed(fresh) {
  const feed = $('feed'), stick = nearBottom()
  const rows = [...messages.values()].filter(r => !selected || keyOf(r) === selected).sort((a, b) => a.seq - b.seq)
  const have = new Map([...feed.children].map(li => [li.dataset.id, li]))
  const want = new Set(rows.map(r => r.id))
  for (const [id, li] of have) if (!want.has(id)) li.remove()
  let prev = null
  for (const r of rows) {
    let li = have.get(r.id)
    const next = card(r)
    if (fresh.has(r.id)) next.classList.add('new')
    if (li) { if (li.dataset.state !== r.state) { li.replaceWith(next); li = next } }
    else li = next
    li.dataset.state = r.state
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
  $('here').textContent = s.host ? `${s.host} · nattermatic ${s.version}` : 'node not answering'
  const m = $('machines')
  m.replaceChildren()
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
  const l = $('leases')
  l.replaceChildren()
  if (!s.leases.length) l.append(el('li', 'quiet', 'none held'))
  for (const x of s.leases) {
    const li = el('li', 'lease')
    li.append(el('div', 'lres', x.resource), el('div', 'lwho', `${x.holder} · ${Math.max(1, Math.round(x.left_s / 60))} min left`))
    if (x.note) li.append(el('div', 'lnote', x.note))
    l.append(li)
  }
  const p = $('pending')
  p.replaceChildren()
  if (!s.pending.length) p.append(el('li', 'quiet', 'nothing'))
  for (const x of s.pending) p.append(el('li', 'pend', x.error ? `${x.to}: ${x.error}` : x.to))
}

async function get(url) {
  const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
  if (r.status === 403) throw Object.assign(new Error('This page has expired: run natter watch again.'), { fatal: true })
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`)
  return r.json()
}

let stopped = false
function trouble(e) {
  $('live').textContent = e.message
  $('live').className = 'live bad'
  if (e.fatal) stopped = true
}

async function pollLog() {
  const q = changed === null ? '?limit=500' : `?after=${after}&changed=${changed}&limit=1000`
  const r = await get(`/api/log${q}`)
  changed = r.now
  const fresh = new Set()
  let moved = false
  for (const m of r.messages) {
    const was = messages.get(m.id)
    if (!was) { if (q !== '?limit=500') fresh.add(m.id); moved = true }
    else if (was.state !== m.state) moved = true
    messages.set(m.id, m)
    after = Math.max(after, m.seq)
  }
  if (moved || q === '?limit=500') renderAll(fresh)
  $('live').textContent = 'live'
  $('live').className = 'live ok'
}

async function loop(fn, every) {
  while (!stopped) {
    try { await fn() } catch (e) { trouble(e) }
    await new Promise(r => setTimeout(r, every))
  }
}

loop(pollLog, 1000)
loop(async () => renderState(await get('/api/state')), 3000)
