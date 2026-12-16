// natter log --with and natter watch's search box: what each word finds, on a real store.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore, queries } from '../../src/store.js'
import { compile, terms } from '../../src/logquery.js'

function store() {
  const db = openStore(':memory:')
  const q = queries(db)
  let n = 0
  const add = (/** @type {string} */ id, /** @type {string} */ from, /** @type {string} */ to, /** @type {string} */ body, role = 'outbox', state = 'forwarded') => {
    const [name, host] = to.split('@')
    q.insert.run(id, from, to, host, name, body, ++n, 9e12, 'sig', role, state, 0, n)
  }
  add('a', 'lead@buffy.local', 'reviewer@anya.local', 'please review the parser')
  add('b', 'reviewer@anya.local', 'lead@buffy.local', 'Looks good, one nit', 'inbox', 'delivered')
  add('c', 'lead@buffy.local', 'tests@buffy.local', 'run the suite')
  add('d', 'tests@buffy.local', 'lead@buffy.local', 'all green', 'inbox', 'pushed')
  add('e', 'lead@buffy.local', 'builder@cleo.local', 'ship it', 'outbox', 'failed')
  add('f', 'lead@buffy.local', 'reviewer@cleo.local', 'and you?', 'outbox', 'pending')
  add('g', 'leases@buffy.local', 'lead@buffy.local', 'repo is free', 'inbox', 'queued')
  add('h', 'other@buffy.local', 'lead@buffy.local', 'see http://x.test/a:b', 'inbox', 'delivered')
  const find = (/** @type {string} */ s) => q.log({ ...compile(s, ['buffy.local', 'buffy']), limit: 100 }).map((/** @type {any} */ r) => r.id).sort().join('')
  return { find }
}

test('words: text in an address or the message, all of them, any case', () => {
  const { find } = store()
  assert.equal(find(''), 'abcdefgh')
  assert.equal(find('reviewer'), 'abf')
  assert.equal(find('GOOD'), 'b')
  assert.equal(find('review parser'), 'a', 'every word must match')
  assert.equal(find('"one nit"'), 'b', 'a quoted phrase')
  assert.equal(find('http://x.test/a:b'), 'h', 'a colon that isn\'t a filter is text')
})

test('from:, to:, agent: an address, its start, or a name on any machine; two agents: their conversation', () => {
  const { find } = store()
  assert.equal(find('from:reviewer'), 'b')
  assert.equal(find('to:reviewer'), 'af')
  assert.equal(find('to:reviewer@anya'), 'a', 'the start of an address')
  assert.equal(find('to:reviewer@anya.local'), 'a')
  assert.equal(find('agent:reviewer'), 'abf')
  assert.equal(find('agent:reviewer agent:lead'), 'abf')
  assert.equal(find('agent:tests agent:lead'), 'cd', 'the conversation between two')
  assert.equal(find('to:rev'), '', 'a name is all of it, not its start')
})

test('on: a machine, by name or its start; on:here: both ends on this machine', () => {
  const { find } = store()
  assert.equal(find('on:cleo'), 'ef')
  assert.equal(find('on:anya.local'), 'ab')
  assert.equal(find('on:an'), '', 'a machine\'s name, not any start of it')
  assert.equal(find('on:here'), 'cdgh')
})

test('is: the state, any of several; - in front leaves out', () => {
  const { find } = store()
  assert.equal(find('is:failed'), 'e')
  assert.equal(find('is:waiting'), 'fg')
  assert.equal(find('is:failed is:waiting'), 'efg', 'any of them')
  assert.equal(find('is:read'), 'bh')
  assert.equal(find('is:shown'), 'd')
  assert.equal(find('is:sent'), 'ac')
  assert.equal(find('is:in'), 'bdgh')
  assert.equal(find('is:lease'), 'g')
  assert.equal(find('-is:lease is:in'), 'bdh')
  assert.equal(find('-agent:reviewer -agent:tests'), 'egh', 'muted')
  assert.equal(find('-on:here'), 'abef')
  assert.throws(() => compile('is:lost', []), /is:failed, is:waiting/)
})

test('values are parameters, never SQL; a search has limits', () => {
  const { find } = store()
  assert.equal(find(`from:x' OR 1=1 --`), '')
  assert.equal(find(`"') OR 1=1 --"`), '')
  assert.throws(() => compile('x'.repeat(501), []), /at most 500 characters/)
  assert.throws(() => compile(Array(21).fill('w').join(' '), []), /at most 20 words/)
  assert.deepEqual(terms('-From:A "b c" d:e'), [[true, 'from', 'a'], [false, '', 'b c'], [false, '', 'd:e']])
})
