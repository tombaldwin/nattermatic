// `natter log`: what this machine's agents sent and were sent, as the node's store has it (GET /local/log).
// Message text and addresses come from other machines' agents, so nothing in them reaches the terminal
// as a control character: an escape sequence in a message must not be able to rewrite the screen.

/** @typedef {{ seq: number, id: string, role: string, from_addr: string, to_addr: string, body: string, sent_at: number, updated_at: number, state: string, last_error?: string | null }} LogRow */

const BODY_LINES = 40

/** Text from elsewhere, safe to print: control characters (but newlines and tabs) shown as `?`. @param {unknown} s */
export function clean(s) {
  // eslint-disable-next-line no-control-regex
  return String(s ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, '?')
}

/**
 * A message as one JSON line, with every character a terminal could act on escaped (JSON.stringify
 * leaves C1 controls and bidi overrides raw): the same data, read back by any JSON parser.
 * @param {object} v
 */
export function jsonLine(v) {
  // eslint-disable-next-line no-control-regex
  return JSON.stringify(v).replace(/[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * Where a message has got to, in words. A message shown in a channel session has no read receipt
 * (Claude Code gives none), so it says "shown"; only one an inbox read took says "read". A sent
 * message says "sent" once it has left this machine, for its machine or for one holding a copy: the
 * other machine tells us no more.
 * @param {LogRow} r
 */
export function stateText(r) {
  const err = r.last_error ? clean(r.last_error) : ''
  if (r.role === 'outbox') {
    if (r.state === 'pending') return err ? `waiting to send (${err})` : 'waiting to send'
    if (r.state === 'forwarded') return 'sent'
    if (r.state === 'failed') return `failed${err ? `: ${err}` : ''}`
    if (r.state === 'expired') return 'expired before it could be sent'
  } else {
    if (r.state === 'queued') return 'waiting for its session'
    if (r.state === 'pushed') return 'shown'
    if (r.state === 'delivered') return 'read'
    if (r.state === 'expired') return 'expired unread'
  }
  return clean(r.state)
}

/** @param {number} t */
function when(t) {
  const d = new Date(t), p = (/** @type {number} */ n) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** One message: a heading line, then its text indented. @param {LogRow} r */
export function formatMessage(r) {
  const head = `${when(r.sent_at)}  ${clean(r.from_addr)} → ${clean(r.to_addr)}  [${stateText(r)}]`
  if (!r.body) return `${head}\n    (text not kept: sent by an older nattermatic)`
  const lines = clean(r.body).split('\n')
  const shown = lines.slice(0, BODY_LINES).map(l => `    ${l}`)
  if (lines.length > BODY_LINES) shown.push(`    … (${lines.length - BODY_LINES} more lines)`)
  return [head, ...shown].join('\n')
}

/** A message seen before that has moved on. @param {LogRow} r */
export function formatChange(r) {
  return `${when(r.updated_at)}  ↳ ${r.role === 'outbox' ? `to ${clean(r.to_addr)}` : `from ${clean(r.from_addr)}`}: ${stateText(r)}`
}

/** @typedef {{ next: { t: number, r: number }, messages: LogRow[] }} LogPage */

/**
 * Follows the log: prints what's there, then each new message in full and each change to one already
 * shown (its state, or why it's still waiting), polling the node from where the last answer left off.
 * A message not shown before is shown in full, even an older one that has only now changed.
 * @param {(query: string) => Promise<LogPage>} fetchLog
 * @param {{ match?: string, limit?: number, follow?: boolean, print?: (s: string) => void, onRow?: (r: LogRow) => void, every?: number, signal?: AbortSignal }} o
 * (onRow: each message, and each one again as it moves on, instead of printing them)
 */
export async function runLog(fetchLog, { match = '', limit = 50, follow = false, print = console.log, onRow, every = 1000, signal } = {}) {
  const show = onRow || (r => print(formatMessage(r)))
  const moved = onRow || (r => print(formatChange(r)))
  const w = match ? `&with=${encodeURIComponent(match)}` : ''
  let { next, messages } = await fetchLog(`?limit=${limit}${w}`)
  /** what was last shown of each message: its state in words @type {Map<string, string>} */
  const seen = new Map()
  if (!messages.length) print(match ? `No messages to or from "${match}" here.` : 'No messages here yet.')
  for (const r of messages) { show(r); seen.set(r.id, stateText(r)) }
  let down = false
  while (follow && !signal?.aborted) {
    await new Promise(res => setTimeout(res, every))
    for (let more = true; more && !signal?.aborted;) {
      let got
      // the node stopped, or is restarting: say so once, and carry on from the same point when it's back
      try { got = await fetchLog(`?t=${next.t}&r=${next.r}&limit=1000${w}`) } catch (e) {
        if (!down) print(`(this machine's node isn't answering: ${e instanceof Error ? e.message : e}. Still trying.)`)
        down = true
        break
      }
      if (down) print('(the node is answering again)')
      down = false
      next = got.next
      more = got.messages.length === 1000   // there may be more right behind: ask again now
      for (const r of got.messages) {
        const was = seen.get(r.id), now = stateText(r)
        if (was === undefined) show(r)
        else if (was !== now) moved(r)
        seen.set(r.id, now)
      }
    }
  }
}
