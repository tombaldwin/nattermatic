// Traffic counters for measuring a network's cost (scripts/scale.mjs): requests and bytes, in and
// out, by route. Opt-in by NATTERMATIC_STATS=1; off, every call is a no-op and nothing is kept, so a
// running node pays nothing for them. Read through `natter status` (its `stats` field, only when on).
//
// Bytes are the JSON bodies a request and its reply carry: what the roster and the messages cost,
// which is what grows with the network. Connections' own bytes (TLS handshakes, the identity
// exchange, headers) are counted for the connections this node accepts, under `wire` by the route
// each served (a connection carries one request after the identity exchange).

/** @typedef {{ requests: number, bytes_in: number, bytes_out: number }} Counter */

/**
 * @param {boolean} on
 * @returns {{
 *   on: boolean,
 *   add: (dir: 'in' | 'out', route: string, bytesIn: number, bytesOut: number, requests?: number) => void,
 *   wire: (route: string, bytesIn: number, bytesOut: number) => void,
 *   snapshot: () => { since: number, in: Record<string, Counter>, out: Record<string, Counter>, wire: Record<string, Counter> } | null,
 * }}
 */
export function createStats(on) {
  if (!on) return { on: false, add: () => {}, wire: () => {}, snapshot: () => null }
  const since = Date.now()
  /** @type {{ in: Map<string, Counter>, out: Map<string, Counter>, wire: Map<string, Counter> }} */
  const routes = { in: new Map(), out: new Map(), wire: new Map() }
  /** @param {'in' | 'out' | 'wire'} dir @param {string} route @param {number} bytesIn @param {number} bytesOut @param {number} requests */
  function add(dir, route, bytesIn, bytesOut, requests) {
    const m = routes[dir]
    let c = m.get(route)
    if (!c) m.set(route, c = { requests: 0, bytes_in: 0, bytes_out: 0 })
    c.requests += requests
    c.bytes_in += bytesIn
    c.bytes_out += bytesOut
  }
  return {
    on: true,
    add: (dir, route, bytesIn, bytesOut, requests = 1) => add(dir, route, bytesIn, bytesOut, requests),
    wire: (route, bytesIn, bytesOut) => add('wire', route, bytesIn, bytesOut, 1),   // requests: connections
    snapshot: () => {
      const copy = (/** @type {Map<string, Counter>} */ m) => Object.fromEntries([...m].map(([k, c]) => [k, { ...c }]))
      return { since, in: copy(routes.in), out: copy(routes.out), wire: copy(routes.wire) }
    },
  }
}
