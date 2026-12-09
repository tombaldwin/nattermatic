// The message state machine (#3): every statement that changes a message's state, tried on a
// message in every role and state, moves exactly the ones the table of moves allows. A bystander in
// the same role and state, for another machine and not yet expired, is never moved: a statement
// that lost its row filter would move it too.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore, queries, MOVES } from '../../src/store.js'

const ROLES = ['outbox', 'held', 'inbox', 'notice']
const STATES = ['pending', 'forwarded', 'queued', 'pushed', 'delivered', 'expired', 'failed']

test('each statement makes only the moves in the table', () => {
  const db = openStore(':memory:')
  const q = queries(db)
  const T = 1_000_000
  /** statement -> how to run it on message `id` (to host 'h'), and where a moved message ends up */
  const runs = {
    forwarded: { run: (/** @type {string} */ id) => q.forwarded.run(T, id), to: 'forwarded' },
    failed: { run: (/** @type {string} */ id) => q.failed.run('no', T, id), to: 'failed' },
    expire: { run: () => q.expire.run(T, T + 1), to: 'expired' },
    toInbox: { run: () => q.toInbox.all('me', T, 'h'), to: 'inbox:queued' },
    claim: { run: (/** @type {string} */ id) => q.claim.run('me', 'api', T, id), to: 'inbox:queued', only: ['held:pending'] },
    pushed: { run: (/** @type {string} */ id) => q.pushed.run(T, id), to: 'pushed' },
    delivered: { run: (/** @type {string} */ id) => q.delivered.run(T, id), to: 'delivered' },
    noticed: { run: (/** @type {string} */ id) => q.noticed.run(T, id), to: 'notice:delivered' },
  }
  for (const [name, { run, to, only }] of Object.entries(runs)) {
    const allowed = /** @type {string[]} */ (only ?? MOVES[/** @type {keyof typeof MOVES} */ (to)])
    for (const role of ROLES) for (const state of STATES) {
      db.exec('DELETE FROM messages')
      // expires at T: past for `expire`, which is the only statement that looks at it
      q.insert.run('m', 'a@x', 'b@h', 'h', 'b', 'text', 1, T, 'sig', role, state, 0, 1)
      q.insert.run('other', 'a@x', 'b@g', 'g', 'b', 'text', 1, T + 10, 'sig', role, state, 0, 1)
      run('m')
      const o = /** @type {any} */ (db.prepare('SELECT role, state FROM messages WHERE id=?').get('other'))
      assert.equal(`${o.role}:${o.state}`, `${role}:${state}`, `${name} moved a message it wasn't run on`)
      const r = /** @type {any} */ (db.prepare('SELECT role, state FROM messages WHERE id=?').get('m'))
      const now = to.includes(':') ? `${r.role}:${r.state}` : r.state
      const moved = `${r.role}:${r.state}` !== `${role}:${state}`
      const should = allowed.includes(`${role}:${state}`)
      if (should) assert.equal(now, to, `${name} moves ${role}:${state} to ${to}`)
      else assert.ok(!moved, `${name} must not move ${role}:${state} (it became ${r.role}:${r.state})`)
    }
  }
  db.close()
})

test('a message handed over elsewhere meanwhile is not then marked failed', () => {
  const db = openStore(':memory:')
  const q = queries(db)
  q.insert.run('m', 'a@x', 'b@h', 'h', 'b', 'text', 1, 9e12, 'sig', 'outbox', 'pending', 0, 1)
  q.forwarded.run(2, 'm')
  q.failed.run('rejected by h', 3, 'm')
  assert.equal(/** @type {any} */ (db.prepare('SELECT state FROM messages').get()).state, 'forwarded')
  db.close()
})

test('what is due for a machine: this machine\'s own mail first, then copies held for others as they arrived, not as their senders dated them', () => {
  const db = openStore(':memory:')
  const q = queries(db)
  const T = 1_000_000
  // copies held for h from two senders; the second to arrive dates its mail at the dawn of time
  q.insert.run('held-c', 'x@c', 'b@h', 'h', 'b', 'text', T - 5, T + 9e9, 'sig', 'held', 'pending', 0, T)
  q.insert.run('held-m', 'x@m', 'b@h', 'h', 'b', 'junk', 0, T + 9e9, 'sig', 'held', 'pending', 0, T)
  q.insert.run('own', 'me@a', 'b@h', 'h', 'b', 'text', T, T + 9e9, 'sig', 'outbox', 'pending', 0, T)
  assert.deepEqual(q.dueFor.all(T, T, 'h').map(r => r.id), ['own', 'held-c', 'held-m'])
  db.close()
})

test('a quiet peer is forgotten after a while, unless its name is one two machines claim', () => {
  const db = openStore(':memory:')
  const q = queries(db)
  q.upsertPeer.run('old.ts.net', null, 1, 0)
  q.upsertPeer.run('desk.ts.net', null, 1, 0)
  q.upsertPeer.run('fresh.ts.net', null, 100, 0)
  q.forgetPeers.run(50, JSON.stringify(['desk.ts.net']))
  assert.deepEqual(q.peers.all().map(r => r.host), ['desk.ts.net', 'fresh.ts.net'])
  db.close()
})

test('a sent message keeps its text once handed over, for natter log; a copy held for another machine does not', () => {
  const db = openStore(':memory:')
  const q = queries(db)
  q.insert.run('own', 'me@a', 'b@h', 'h', 'b', 'mine', 1, 9e12, 'sig', 'outbox', 'pending', 0, 1)
  q.insert.run('copy', 'x@c', 'b@h', 'h', 'b', 'theirs', 1, 9e12, 'sig', 'held', 'pending', 0, 1)
  q.forwarded.run(2, 'own')
  q.forwarded.run(2, 'copy')
  const body = (/** @type {string} */ id) => /** @type {any} */ (db.prepare('SELECT body FROM messages WHERE id=?').get(id)).body
  assert.equal(body('own'), 'mine')
  assert.equal(body('copy'), '')
  db.close()
})

test('the log: this machine\'s own messages, sent and received, newest first; not held copies or lease notices', () => {
  const db = openStore(':memory:')
  const q = queries(db)
  q.insert.run('out', 'me@a', 'b@h', 'h', 'b', 'hi', 1, 9e12, 'sig', 'outbox', 'pending', 0, 10)
  q.insert.run('copy', 'x@c', 'b@h', 'h', 'b', 'theirs', 1, 9e12, 'sig', 'held', 'pending', 0, 11)
  q.insert.run('in', 'b@h', 'me@a', 'a', 'me', 'hello', 2, 9e12, 'sig', 'inbox', 'queued', 0, 12)
  q.insert.run('note', 'leases@h', 'me@a', 'a', 'me', 'x', 3, 9e12, 'sig', 'notice', 'delivered', 0, 13)
  const ids = (/** @type {any[]} */ rows) => rows.map(r => r.id)
  const MAX = Number.MAX_SAFE_INTEGER
  assert.deepEqual(ids(q.log.all(0, MAX, '', '', '', 50)), ['in', 'out'])
  assert.deepEqual(ids(q.log.all(0, MAX, 'b@h', 'b@h', 'b@h', 1)), ['in'], 'newest first, as many as asked')
  assert.deepEqual(ids(q.log.all(0, MAX, 'nobody', 'nobody', 'nobody', 50)), [])
  const outSeq = /** @type {any} */ (q.log.all(0, MAX, '', '', '', 50)).find((/** @type {any} */ r) => r.id === 'out').seq
  // after the first message, nothing changed since: only the later one; one changed since: that too
  assert.deepEqual(ids(q.log.all(outSeq, MAX, '', '', '', 50)), ['in'])
  q.forwarded.run(20, 'out')
  assert.deepEqual(ids(q.log.all(99, 20, '', '', '', 50)), ['out'])
  db.close()
})
