// Traffic counters (stats.js): opt-in for measuring; off, they count nothing and keep nothing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStats } from '../../src/stats.js'

test('off: every call is a no-op and there is no snapshot', () => {
  const s = createStats(false)
  assert.equal(s.on, false)
  s.add('in', '/v1/hello', 10, 20)
  s.wire('/v1/hello', 1, 2)
  assert.equal(s.snapshot(), null)
})

test('on: requests and bytes by direction and route, and the connections accepted', () => {
  const s = createStats(true)
  assert.equal(s.on, true)
  s.add('out', '/v1/hello', 100, 2000)
  s.add('out', '/v1/hello', 100, 2000)
  s.add('out', '/v1/deliver', 500, 50)
  s.add('in', '/v1/hello', 120, 0, 0)        // a request's body, counted before its reply
  s.add('in', '/v1/hello', 0, 2100)          // its reply: the request itself
  s.wire('/v1/hello', 3000, 4000)        // the connection that carried it, handshake and all
  const snap = s.snapshot()
  assert.ok(snap && snap.since <= Date.now())
  assert.deepEqual(snap.out, {
    '/v1/hello': { requests: 2, bytes_in: 200, bytes_out: 4000 },
    '/v1/deliver': { requests: 1, bytes_in: 500, bytes_out: 50 },
  })
  assert.deepEqual(snap.in, { '/v1/hello': { requests: 1, bytes_in: 120, bytes_out: 2100 } })
  assert.deepEqual(snap.wire, { '/v1/hello': { requests: 1, bytes_in: 3000, bytes_out: 4000 } })
  // a snapshot is a copy: counting on doesn't change what was read
  s.wire('/v1/hello', 1, 1)
  assert.equal(snap.wire['/v1/hello'].requests, 1)
})
