// What `natter log --with` and natter watch's search box mean, turned into a WHERE clause for the
// node's store. Words separated by spaces ("quoted" ones kept together), all of which must match:
//
//   reviewer            text: in either address or the message
//   from:reviewer       sent by it: an address (reviewer@anya.local), its start (reviewer@anya) or a
//   to:reviewer         name (reviewer, on any machine)
//   agent:reviewer      sent by it or to it (two: the conversation between them)
//   on:anya             an end on that machine (anya.local, or a name starting anya.)
//   on:here             both ends on this machine
//   is:failed           failed or expired; is:waiting, is:sent, is:shown, is:read, is:in, is:out,
//                       is:lease (lease notices). Several is: words: any of them
//   -agent:reviewer     a word with - in front: anything but (how the page mutes an agent)
//
// Values are only ever parameters, never SQL. Anything with a colon that isn't one of these is text.

export const MAX_QUERY = 500
const MAX_TERMS = 20

/** @type {Record<string, string>} what each is: means, over (role, state) */
const IS = {
  failed: `state IN ('failed','expired')`,
  waiting: `state IN ('pending','queued')`,
  sent: `(role = 'outbox' AND state = 'forwarded')`,
  shown: `(role = 'inbox' AND state = 'pushed')`,
  read: `(role = 'inbox' AND state = 'delivered')`,
  in: `role = 'inbox'`,
  out: `role = 'outbox'`,
  lease: `substr(lower(from_addr), 1, 7) = 'leases@'`,
}
export const IS_WORDS = Object.keys(IS)
const KEYS = new Set(['from', 'to', 'agent', 'on', 'is'])

/** The words of a query: [negated, key or '', value]. @param {string} s */
export function terms(s) {
  /** @type {[boolean, string, string][]} */
  const out = []
  for (const m of String(s).matchAll(/(-?)(?:([a-z]+):)?(?:"([^"]*)"|(\S+))/gi)) {
    const key = (m[2] || '').toLowerCase()
    let value = (m[3] ?? m[4] ?? '').trim()
    if (m[2] && !KEYS.has(key)) value = `${m[2]}:${value}`       // a colon in text (a URL, a time)
    if (!value) continue
    out.push([m[1] === '-', KEYS.has(key) ? key : '', value.toLowerCase()])
  }
  return out
}

/** As SQLite's lower(): ASCII only. @param {string} s */
const lower = s => s.replace(/[A-Z]/g, c => c.toLowerCase())

/**
 * The WHERE clause (without WHERE) and its parameters. Throws on an is: it doesn't know, or too much.
 * @param {string} q @param {string[]} here this machine's host names
 * @returns {{ where: string, params: (string | number)[] }}
 */
export function compile(q, here) {
  q = String(q || '')
  if (q.length > MAX_QUERY) throw new Error(`a search is at most ${MAX_QUERY} characters`)
  const ts = terms(q)
  if (ts.length > MAX_TERMS) throw new Error(`a search is at most ${MAX_TERMS} words`)
  /** @type {string[]} */ const and = []
  /** @type {string[]} */ const is = []
  /** @type {(string | number)[]} */ const params = []
  const hostOf = (/** @type {string} */ c) => `lower(substr(${c}, instr(${c}, '@') + 1))`
  // an address: all of it, its start (if it has an @), or its name
  const addr = (/** @type {string} */ c, /** @type {string} */ v) => {
    params.push(v, v.length + 1, `${v}@`)
    let s = `lower(${c}) = ? OR substr(lower(${c}), 1, ?) = ?`
    if (v.includes('@')) { s += ` OR substr(lower(${c}), 1, ?) = ?`; params.push(v.length, v) }
    return `(${s})`
  }
  const host = (/** @type {string} */ c, /** @type {string} */ v) => {
    params.push(v, v.length + 1, `${v}.`)
    return `(${hostOf(c)} = ? OR substr(${hostOf(c)}, 1, ?) = ?)`
  }
  for (const [neg, key, raw] of ts) {
    const v = lower(raw)
    let s
    if (key === 'is') {
      if (!IS[v]) throw new Error(`is:${raw} isn't something to search for: is:${IS_WORDS.join(', is:')}`)
      if (!neg) { is.push(IS[v]); continue }
      s = IS[v]
    } else if (key === 'from') s = addr('from_addr', v)
    else if (key === 'to') s = addr('to_addr', v)
    else if (key === 'agent') { const a = addr('from_addr', v), b = addr('to_addr', v); s = `(${a} OR ${b})` }
    else if (key === 'on' && v === 'here') {
      const hs = here.map(lower)
      const list = hs.map(() => '?').join(',') || `''`
      params.push(...hs, ...hs)
      s = `(${hostOf('from_addr')} IN (${list}) AND ${hostOf('to_addr')} IN (${list}))`
    } else if (key === 'on') { const a = host('from_addr', v), b = host('to_addr', v); s = `(${a} OR ${b})` }
    else {
      params.push(v, v, v)
      s = `(instr(lower(from_addr), ?) > 0 OR instr(lower(to_addr), ?) > 0 OR instr(lower(COALESCE(text, body)), ?) > 0)`
    }
    and.push(neg ? `NOT ${s}` : s)
  }
  if (is.length) and.push(`(${is.join(' OR ')})`)
  return { where: and.length ? and.join(' AND ') : '1', params }
}
