// natter watch's page. Everything shown comes from agents, some on other machines: it is put on the
// page only as text (textContent), never as HTML.
//
// What it holds: the newest messages the search finds (the node searches its whole store), at most
// KEEP of them while you're following the newest; Show earlier asks for older ones, a page at a time.
// Scrolled up (or with Follow off), it stops following, and says how many new ones there are instead.
'use strict'

const $ = id => document.getElementById(id)
/** @param {string} tag @param {string} [cls] @param {string} [text] */
function el(tag, cls, text) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}
const store = {
  get(k, d) { try { const v = sessionStorage.getItem(k); return v === null ? d : JSON.parse(v) } catch { return d } },
  set(k, v) { try { sessionStorage.setItem(k, JSON.stringify(v)) } catch {} },
}

const FIRST = 200, EARLIER = 200, KEEP = 500, MOST = 3000, FOLD_LINES = 12, FOLD_CHARS = 1500

const messages = new Map()      // id -> row
let next = null, older = null, here = null, loadedAt = 0
let gen = 0                     // a new search starts again; answers to an old one are dropped
let unseen = 0                  // new while scrolled up
let following = true            // at the newest: new ones scroll into view, and the oldest are let go
let paused = false              // Follow turned off (scroll lock): new ones don't move the page, even at the bottom
let cursor = null               // the message j/k is on
const open = new Set()          // messages opened for their details
const unfolded = new Set()      // long messages shown in full
let leaseEvents = []            // claims and ends seen while the page is open
let lastLeases = null
let activity = null

// ---------- the search: the box, the machine, the state, and the muted agents, as one query ----------
const f = { text: store.get('q', ''), machine: store.get('machine', ''), state: store.get('state', ''), muted: store.get('muted', []) }
function query() {
  const quote = s => /[\s"]/.test(s) ? `"${s.replace(/"/g, '')}"` : s
  return [f.text.trim(), f.machine ? `on:${quote(f.machine)}` : '', f.state ? `is:${f.state}` : '', ...f.muted.map(a => `-agent:${quote(a)}`)].filter(Boolean).join(' ')
}
const filtered = () => !!(f.text.trim() || f.machine || f.state)
function setFilter(o) {
  Object.assign(f, o)
  store.set('q', f.text); store.set('machine', f.machine); store.set('state', f.state); store.set('muted', f.muted)
  $('search').value = f.text
  $('machine').value = f.machine
  for (const b of document.querySelectorAll('.states button')) b.classList.toggle('on', b.dataset.state === f.state)
  renderMuted()
  restart()
}
function mute(addr) { if (addr && !f.muted.includes(addr)) setFilter({ muted: [...f.muted, addr] }) }

// ---------- what a message looks like ----------
function kindOf(r) {
  if (r.state === 'failed' || r.state === 'expired') return 'bad'
  return r.state === 'pending' || r.state === 'queued' ? 'wait' : 'ok'
}
const keyOf = r => [r.from_addr, r.to_addr].sort().join('  ⇄  ')
const isLease = r => /^leases@/i.test(r.from_addr)
function hue(s) { let h = 0; for (const c of s) h = (h * 31 + c.codePointAt(0)) % 360; return h }
function when(t) {
  const d = new Date(t), today = new Date().toDateString() === d.toDateString()
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function agentChip(addr, { filter = true } = {}) {
  const c = el(filter ? 'button' : 'span', 'agent', addr)
  c.style.setProperty('--h', String(hue(addr)))
  if (filter) {
    c.type = 'button'
    c.title = `Only messages to or from ${addr}`
    c.onclick = e => { e.stopPropagation(); setFilter({ text: `agent:${addr}` }) }
  }
  return c
}

function details(r) {
  const d = el('div', 'details')
  const dl = el('dl')
  const row = (k, v) => { dl.append(el('dt', '', k), el('dd', '', v)) }
  row('id', r.id)
  row(r.role === 'outbox' ? 'sent by an agent here' : 'for an agent here', r.role === 'outbox' ? r.from_addr : r.to_addr)
  row('sent', new Date(r.sent_at).toLocaleString())
  row('last changed', new Date(r.updated_at).toLocaleString())
  row('where it has got to', r.state_text || r.state)
  if (r.last_error) row('last error', r.last_error)
  d.append(dl)
  const acts = el('div', 'acts')
  const act = (label, fn) => { const b = el('button', 'act', label); b.type = 'button'; b.onclick = e => { e.stopPropagation(); fn() }; acts.append(b) }
  act('Only this conversation', () => setFilter({ text: `agent:${r.from_addr} agent:${r.to_addr}` }))
  act(`Mute ${r.from_addr}`, () => mute(r.from_addr))
  act(`Mute ${r.to_addr}`, () => mute(r.to_addr))
  d.append(acts)
  return d
}

function card(r) {
  if (isLease(r)) {
    // a lease notice: a line in the feed, not a card
    const li = el('li', `event lease ${kindOf(r)}`)
    li.dataset.id = r.id
    li.append(el('span', 'evicon', '⚑'), el('span', 'evtext', `${r.to_addr}: ${(r.body || '').split('\n')[0]}`), el('time', 'when', when(r.sent_at)))
    li.onclick = () => toggle(r.id)
    if (open.has(r.id)) li.append(details(r))
    return li
  }
  const li = el('li', `msg ${r.role === 'outbox' ? 'out' : 'in'}`)
  li.dataset.id = r.id
  const head = el('div', 'head')
  head.append(agentChip(r.from_addr), el('span', 'arrow', '→'), agentChip(r.to_addr))
  head.append(el('span', 'grow'), el('span', `state ${kindOf(r)}`, r.state_text || r.state), el('time', 'when', when(r.sent_at)))
  const text = r.body || ''
  const body = el('div', 'body', text || '(text not kept: sent by an older nattermatic)')
  if (!text) body.classList.add('none')
  li.append(head, body)
  const long = text.split('\n').length > FOLD_LINES || text.length > FOLD_CHARS
  if (long && !unfolded.has(r.id)) {
    body.classList.add('folded')
    const more = el('button', 'more', 'Show all')
    more.type = 'button'
    more.onclick = e => { e.stopPropagation(); unfolded.add(r.id); renderFeed(new Set()) }
    li.append(more)
  }
  if (open.has(r.id)) li.append(details(r))
  li.onclick = e => { if (!getSelection()?.toString() && !e.target.closest('button')) toggle(r.id) }
  return li
}
function leaseLine(e) {
  const li = el('li', 'event lease ok')
  li.dataset.id = e.id
  li.append(el('span', 'evicon', '⚑'), el('span', 'evtext', e.text), el('time', 'when', when(e.at)))
  return li
}
function toggle(id) { open.has(id) ? open.delete(id) : open.add(id); cursor = id; renderFeed(new Set()) }

// ---------- the feed ----------
// the messages scroll in a frame of their own, under the filters
const sc = $('scroller')
function nearBottom() { return sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 120 }
function toBottom() { sc.scrollTop = sc.scrollHeight }

function rowsInOrder() {
  // in the order they were sent (a message's place doesn't move when it's read later); lease claims
  // and ends seen while the page is open, among them, when nothing is filtered
  const rows = [...messages.values()].map(r => ({ at: r.sent_at, r }))
  if (!filtered()) for (const e of leaseEvents) rows.push({ at: e.at, e })
  return rows.sort((a, b) => a.at - b.at || ((a.r?.id ?? a.e.id) < (b.r?.id ?? b.e.id) ? -1 : 1))
}

function renderFeed(fresh) {
  const feed = $('feed')
  const rows = rowsInOrder()
  const have = new Map([...feed.children].map(li => [li.dataset.id, li]))
  const want = new Set(rows.map(x => x.r?.id ?? x.e.id))
  for (const [id, li] of have) if (!want.has(id)) li.remove()
  let prev = null
  for (const x of rows) {
    const id = x.r?.id ?? x.e.id
    const sig = x.r ? `${x.r.state_text}|${open.has(id)}|${unfolded.has(id)}|${cursor === id}` : 'e'
    let li = have.get(id)
    if (!li || li.dataset.sig !== sig) {
      const made = x.r ? card(x.r) : leaseLine(x.e)
      if (fresh.has(id)) made.classList.add('new')
      if (cursor === id) made.classList.add('cursor')
      made.dataset.sig = sig
      if (li) li.replaceWith(made)
      li = made
    }
    if (prev ? prev.nextSibling !== li : feed.firstChild !== li) prev ? prev.after(li) : feed.prepend(li)
    prev = li
  }
  const q = query()
  $('empty').hidden = rows.length > 0
  $('empty').textContent = filtered() ? 'Nothing here matches. Messages that do will show up as they come.' : 'No messages yet. When an agent on this machine sends or is sent one, it shows up here.'
  $('title').textContent = filtered() ? q : (f.muted.length ? `Everything but ${f.muted.length} muted` : 'Everything')
  $('earlier').hidden = older === null
  if (fresh.size) {
    if (following) { unseen = 0; toBottom() } else unseen += fresh.size
  }
  renderPill()
}
// scrolled back (or paused), a way back to the newest is always on screen
function renderPill() {
  const p = $('newpill')
  p.hidden = following || (!unseen && nearBottom())
  p.textContent = unseen ? `${unseen} new ↓` : 'Latest ↓'
  const b = $('follow')
  b.classList.toggle('on', following)
  b.setAttribute('aria-pressed', String(following))
  b.textContent = following ? 'Following' : (paused ? 'Paused' : 'Follow')
}

function renderThreads() {
  const threads = new Map()
  for (const r of messages.values()) {
    if (isLease(r)) continue
    const k = keyOf(r), t = threads.get(k) || { n: 0, last: 0, a: [r.from_addr, r.to_addr].sort() }
    t.n++; t.last = Math.max(t.last, r.sent_at); threads.set(k, t)
  }
  const ul = $('threads')
  ul.replaceChildren()
  const all = el('li', `thread${filtered() ? '' : ' on'}`)
  all.append(el('span', 'name', 'Everything'))
  all.onclick = () => setFilter({ text: '', machine: '', state: '' })
  ul.append(all)
  for (const [k, t] of [...threads].sort((a, b) => b[1].last - a[1].last).slice(0, 30)) {
    const text = `agent:${t.a[0]} agent:${t.a[1]}`
    const li = el('li', `thread${f.text.trim() === text ? ' on' : ''}`)
    li.append(el('span', 'name', k), el('span', 'count', String(t.n)))
    li.onclick = () => setFilter({ text })
    ul.append(li)
  }
}

function renderMuted() {
  const m = $('muted')
  m.replaceChildren()
  m.hidden = !f.muted.length
  if (!f.muted.length) return
  m.append(el('span', 'quiet', 'Muted:'))
  for (const a of f.muted) {
    const b = el('button', 'chipx', `${a} ×`)
    b.type = 'button'
    b.title = `Show ${a} again`
    b.onclick = () => setFilter({ muted: f.muted.filter(x => x !== a) })
    m.append(b)
  }
}

function renderAll(fresh) { renderThreads(); renderFeed(fresh) }

// ---------- the activity strip: messages a minute, for each agent, over the last half hour ----------
const SVG = 'http://www.w3.org/2000/svg'
function spark(counts) {
  const w = 90, h = 18, most = Math.max(1, ...counts)
  const s = document.createElementNS(SVG, 'svg')
  s.setAttribute('viewBox', `0 0 ${w} ${h}`)
  s.setAttribute('class', 'spark')
  s.setAttribute('aria-hidden', 'true')
  const step = w / Math.max(1, counts.length - 1)
  const pts = counts.map((c, i) => `${(i * step).toFixed(1)},${(h - 1 - (c / most) * (h - 3)).toFixed(1)}`)
  const area = document.createElementNS(SVG, 'path')
  area.setAttribute('d', `M0,${h} L${pts.join(' L')} L${w},${h} Z`)
  area.setAttribute('class', 'sparea')
  const line = document.createElementNS(SVG, 'path')
  line.setAttribute('d', `M${pts.join(' L')}`)
  line.setAttribute('class', 'spline')
  s.append(area, line)
  return s
}
function renderActivity() {
  const ul = $('activity')
  ul.replaceChildren()
  if (!activity) return
  const rows = Object.entries(activity.agents).map(([a, c]) => ({ a, c, n: c.reduce((x, y) => x + y, 0), last5: c.slice(-5).reduce((x, y) => x + y, 0) }))
    .filter(x => !f.muted.includes(x.a)).sort((x, y) => y.last5 - x.last5 || y.n - x.n).slice(0, 12)
  if (!rows.length) { ul.append(el('li', 'quiet', 'quiet')); return }
  for (const x of rows) {
    const li = el('li', 'act-row')
    li.title = `${x.n} message(s) in the last ${activity.minutes} minutes`
    li.append(agentChip(x.a), spark(x.c), el('span', 'count', String(x.n)))
    ul.append(li)
  }
}

// ---------- machines, leases, and what's waiting ----------
function renderState(s) {
  here = s.host
  const failed = new Set(s.errors.length ? ['leases', 'machines', 'pending'].filter(k => !s[`${k}_ok`]) : [])
  $('here').textContent = s.host ? `${s.host} · nattermatic ${s.version}` : 'node not answering'
  const m = $('machines')
  m.replaceChildren()
  if (failed.has('machines')) m.append(el('li', 'quiet bad', 'couldn\'t be read just now'))
  for (const x of s.machines) {
    const li = el('li', `machine ${x.online ? 'up' : 'down'}`)
    const top = el('div', 'mtop')
    const name = el('button', 'mname', x.self ? `${x.host} (this machine)` : x.host)
    name.type = 'button'
    name.title = x.self ? 'Only messages between agents on this machine' : `Only messages to or from ${x.host}`
    name.onclick = () => setFilter({ machine: x.self ? 'here' : x.host })
    top.append(el('span', 'led'), name, el('span', 'mver', x.version ? x.version : '?'))
    li.append(top)
    const agents = el('div', 'magents')
    if (!x.online) agents.append(el('span', 'quiet', 'offline'))
    else if (!x.agents.length) agents.append(el('span', 'quiet', 'no agents connected'))
    else for (const a of x.agents) agents.append(agentChip(`${a}@${x.host}`))
    li.append(agents)
    m.append(li)
  }
  if (s.peers_at && s.machines.length > 1) m.append(el('li', 'quiet', `online as of ${new Date(s.peers_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`))
  // the machine menu: every machine, this one only, or one of the others
  const pick = $('machine')
  const want = ['', 'here', ...s.machines.filter(x => !x.self).map(x => x.host)]
  if ([...pick.options].map(o => o.value).join() !== want.join()) {
    pick.replaceChildren()
    for (const v of want) pick.append(Object.assign(el('option', '', v === '' ? 'Every machine' : v === 'here' ? 'This machine only' : `With ${v}`), { value: v }))
    if (f.machine && !want.includes(f.machine)) pick.append(Object.assign(el('option', '', `With ${f.machine}`), { value: f.machine }))
    pick.value = f.machine
  }
  const l = $('leases')
  l.replaceChildren()
  if (failed.has('leases')) l.append(el('li', 'quiet bad', 'couldn\'t be read just now'))
  else if (!s.leases.length) l.append(el('li', 'quiet', 'none held'))
  for (const x of s.leases) {
    const li = el('li', 'lease')
    const left = x.left_s == null ? `kept by ${x.resource.slice(x.resource.lastIndexOf('@') + 1)}` : `${Math.max(1, Math.round(x.left_s / 60))} min left`
    li.append(el('div', 'lres', x.resource), el('div', 'lwho', `${x.holder} · ${left}`))
    if (x.note) li.append(el('div', 'lnote', x.note))
    l.append(li)
  }
  if (!failed.has('leases')) noteLeases(s.leases)
  const p = $('pending')
  p.replaceChildren()
  if (failed.has('pending')) p.append(el('li', 'quiet bad', 'couldn\'t be read just now'))
  else if (!s.pending.length) p.append(el('li', 'quiet', 'nothing'))
  for (const x of s.pending) p.append(el('li', 'pend', x.error ? `${x.to}: ${x.error}` : x.to))
}

// leases claimed and ended while the page is open, from one look at the leases to the next (every
// 10 s): put in the feed as they're seen. Not kept anywhere: they're gone when the page is
function noteLeases(list) {
  const now = new Map(list.map(x => [`${x.resource}\u0000${x.holder}`, x]))
  if (lastLeases) {
    const fresh = new Set()
    const add = text => { const e = { id: `lease-${Date.now()}-${leaseEvents.length}-${Math.random().toString(36).slice(2, 6)}`, at: Date.now(), text }; leaseEvents.push(e); fresh.add(e.id) }
    for (const [k, x] of now) if (!lastLeases.has(k)) add(`${x.holder} claimed ${x.resource}${x.note ? `: ${x.note}` : ''}`)
    for (const [k, x] of lastLeases) if (!now.has(k)) add(`${x.holder}'s lease on ${x.resource} ended`)
    leaseEvents = leaseEvents.slice(-100)
    if (fresh.size && !filtered()) renderFeed(fresh)
  }
  lastLeases = now
}

// ---------- the session: the link's token, swapped once for a key kept in this tab ----------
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
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { search: !!j.search })
  return j
}

let stopped = false
function trouble(e) {
  if (e.search) {
    // a search the node can't read: said under the box, and the feed waits for a better one
    $('searcherr').textContent = e.message
    $('searcherr').hidden = false
    return
  }
  $('live').textContent = e.message
  $('live').className = 'live bad'
  if (!e.fatal) return
  stopped = true
  $('broken-text').textContent = e.message
  $('broken').hidden = false
  for (const id of ['feed', 'empty', 'title', 'filters', 'earlier', 'newpill']) $(id).hidden = true
  document.body.classList.add('over')
}

let pinging = 0
function ping() {
  const icon = document.querySelector('.icon')
  if (!icon) return
  icon.classList.remove('ping')
  void icon.getBoundingClientRect()
  icon.classList.add('ping')
  clearTimeout(pinging)
  pinging = setTimeout(() => icon.classList.remove('ping'), 1500)
}

// ---------- notifications (asked for, and only while the tab is in the background) ----------
const notes = { failed: store.get('n-failed', false), match: store.get('n-match', false) }
function notify(r, why) {
  if (!document.hidden || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  const n = new Notification(why === 'failed' ? `Not sent: ${r.from_addr} → ${r.to_addr}` : `${r.from_addr} → ${r.to_addr}`, {
    body: why === 'failed' ? (r.state_text || 'failed') : (r.body || '').slice(0, 160), tag: r.id, icon: '/icon.png',
  })
  n.onclick = () => { window.focus(); cursor = r.id; open.add(r.id); renderFeed(new Set()); document.querySelector(`[data-id="${CSS.escape(r.id)}"]`)?.scrollIntoView({ block: 'center' }) }
}
async function setNote(which, on) {
  if (on && typeof Notification !== 'undefined' && Notification.permission !== 'granted') {
    if (await Notification.requestPermission() !== 'granted') {
      on = false
      $('n-note').textContent = 'The browser said no: allow notifications for this page in its settings.'
    }
  }
  notes[which] = on
  store.set(`n-${which}`, on)
  $(`n-${which}`).checked = on
}

// ---------- reading the log ----------
async function pollLog() {
  const mine = gen, q = query()
  const w = q ? `&with=${encodeURIComponent(q)}` : ''
  const first = next === null
  const fresh = new Set()
  let moved = first
  for (let more = true; more;) {
    const r = await get(first ? `/api/log?limit=${FIRST}${w}` : `/api/log?t=${next.t}&r=${next.r}&limit=1000${w}`)
    if (mine !== gen) return
    $('searcherr').hidden = true
    next = r.next
    if (first) older = r.older ?? null
    more = !first && r.messages.length === 1000
    for (const m of r.messages) {
      const was = messages.get(m.id)
      if (!was) {
        if (!first && m.sent_at >= loadedAt - 60_000) { fresh.add(m.id); if (notes.match && !isLease(m)) notify(m, 'match') }
        moved = true
      } else if (was.state_text !== m.state_text) {
        moved = true
        if (notes.failed && m.role === 'outbox' && kindOf(m) === 'bad' && kindOf(was) !== 'bad') notify(m, 'failed')
      }
      if (!first && !was && notes.failed && m.role === 'outbox' && kindOf(m) === 'bad') notify(m, 'failed')
      messages.set(m.id, m)
    }
  }
  if (first) loadedAt = Date.now()
  trim()
  if (moved) renderAll(fresh)
  // a new search opens at its newest
  if (first) { following = !paused; toBottom(); renderPill() }
  if (fresh.size) ping()
  $('live').textContent = 'live'
  $('live').className = 'live ok'
}

// following the newest, the page keeps KEEP messages; scrolled up, more, up to MOST
function trim() {
  const most = following ? KEEP : MOST
  if (messages.size <= most) return
  const bySeq = [...messages.values()].sort((a, b) => a.seq - b.seq)
  for (const r of bySeq.slice(0, messages.size - most)) { messages.delete(r.id); open.delete(r.id); unfolded.delete(r.id) }
  older = Math.min(...[...messages.values()].map(r => r.seq))
}

async function earlier() {
  if (older === null) return
  const mine = gen, q = query()
  const w = q ? `&with=${encodeURIComponent(q)}` : ''
  const btn = $('earlier')
  btn.disabled = true
  try {
    const r = await get(`/api/log?before=${older}&limit=${EARLIER}${w}`)
    if (mine !== gen) return
    // the page stays where it was: what's added goes above
    const h = sc.scrollHeight
    for (const m of r.messages) if (!messages.has(m.id)) messages.set(m.id, m)
    older = r.older ?? null
    renderAll(new Set())
    sc.scrollTop += sc.scrollHeight - h
  } catch (e) { trouble(e) } finally { btn.disabled = false }
}

let restarting = 0
function restart() {
  clearTimeout(restarting)
  restarting = setTimeout(() => {
    gen++
    messages.clear(); open.clear(); unfolded.clear()
    next = null; older = null; unseen = 0; cursor = null
    $('feed').replaceChildren()
    $('searcherr').hidden = true
    renderAll(new Set())
    renderActivity()
    pollLog().catch(trouble)
  }, 250)
}

async function loop(fn, every) {
  while (!stopped) {
    try { await fn() } catch (e) { trouble(e) }
    await new Promise(r => setTimeout(r, every))
  }
}

// ---------- the keyboard ----------
function feedIds() { return [...$('feed').children].map(li => li.dataset.id).filter(id => messages.has(id)) }
function moveCursor(by) {
  const ids = feedIds()
  if (!ids.length) return
  const i = cursor ? ids.indexOf(cursor) : -1
  cursor = ids[Math.max(0, Math.min(ids.length - 1, i < 0 ? (by > 0 ? 0 : ids.length - 1) : i + by))]
  renderFeed(new Set())
  document.querySelector(`[data-id="${CSS.escape(cursor)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}
function toNewest() { unseen = 0; paused = false; following = true; toBottom(); renderPill() }
// Follow off is a scroll lock: the page stays where it is, even at the bottom, until it's turned on
function toggleFollow() { if (following) { paused = true; following = false; renderPill() } else toNewest() }
function closePops() { for (const id of ['help', 'notify']) $(id).hidden = true; $('bell').setAttribute('aria-expanded', 'false') }

document.addEventListener('keydown', e => {
  if (stopped || e.metaKey || e.ctrlKey || e.altKey) return
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '')
  if (e.key === 'Escape') {
    if (typing) { document.activeElement.blur(); return }
    if (!$('help').hidden || !$('notify').hidden) { closePops(); return }
    if (cursor && open.has(cursor)) { open.delete(cursor); renderFeed(new Set()); return }
    cursor = null; renderFeed(new Set()); return
  }
  if (typing) return
  const r = cursor ? messages.get(cursor) : null
  if (e.key === '/') { e.preventDefault(); $('search').focus(); $('search').select() }
  else if (e.key === 'j') moveCursor(1)
  else if (e.key === 'k') moveCursor(-1)
  else if (e.key === 'Enter' && r) toggle(r.id)
  else if (e.key === 'c' && r) setFilter({ text: `agent:${r.from_addr} agent:${r.to_addr}` })
  else if (e.key === 'm' && r) mute(r.from_addr)
  else if (e.key === 'g' || e.key === 'End') toNewest()
  else if (e.key === 'f') toggleFollow()
  else if (e.key === 'Home') sc.scrollTop = 0
  else if (e.key === 'PageUp' || e.key === 'PageDown') sc.scrollBy({ top: (e.key === 'PageUp' ? -1 : 1) * sc.clientHeight * 0.9 })
  else if (e.key === '?') { const was = $('help').hidden; closePops(); $('help').hidden = !was }
  else return
  e.preventDefault()
})

// ---------- the controls ----------
$('search').value = f.text
$('machine').value = f.machine
for (const b of document.querySelectorAll('.states button')) {
  b.classList.toggle('on', b.dataset.state === f.state)
  b.onclick = () => setFilter({ state: b.dataset.state })
}
$('search').addEventListener('input', () => { f.text = $('search').value; store.set('q', f.text); restart() })
$('machine').onchange = () => setFilter({ machine: $('machine').value })
$('earlier').onclick = earlier
$('newpill').onclick = toNewest
$('follow').onclick = toggleFollow
$('keys').onclick = () => { const was = $('help').hidden; closePops(); $('help').hidden = !was }
$('bell').onclick = () => { const was = $('notify').hidden; closePops(); $('notify').hidden = !was; $('bell').setAttribute('aria-expanded', String(was)) }
for (const w of ['failed', 'match']) { $(`n-${w}`).checked = notes[w] && typeof Notification !== 'undefined' && Notification.permission === 'granted'; $(`n-${w}`).onchange = e => setNote(w, e.target.checked) }
if (typeof Notification === 'undefined') { $('bell').hidden = true }
sc.addEventListener('scroll', () => {
  following = !paused && nearBottom()
  if (following) unseen = 0
  renderPill()
}, { passive: true })
renderMuted()

session().then(() => {
  loop(pollLog, 1000)
  loop(async () => renderState(await get('/api/state')), 10000)
  loop(async () => { activity = await get('/api/activity'); renderActivity() }, 30000)
}, trouble)
