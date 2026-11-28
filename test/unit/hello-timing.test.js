// Hello rounds run at random intervals around the period, so machines started together don't keep
// greeting everyone at the same moment; the mean period is kept.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { jitteredWait, everyAbout } from '../../src/node.js'

test('a jittered wait spans period × (1 ± jitter) and averages the period', () => {
  assert.equal(jitteredWait(120_000, 0.5, 0), 60_000)
  assert.equal(jitteredWait(120_000, 0.5, 0.5), 120_000)
  assert.ok(jitteredWait(120_000, 0.5, 0.999999) < 180_000)
  const n = 10_000
  let sum = 0
  for (let i = 0; i < n; i++) sum += jitteredWait(120_000, 0.5, i / n)
  assert.ok(Math.abs(sum / n - 120_000) < 100, `mean ${sum / n}`)
  assert.equal(jitteredWait(120_000, 0, 0.1), 120_000, 'no jitter: the period itself')
})

test('everyAbout draws each wait afresh, runs on, and stops when told', async () => {
  const draws = [0, 1, 0.5, 0.5, 0.5]
  let i = 0
  const rand = () => draws[i++ % draws.length]
  /** @type {number[]} */
  const ran = []
  const t0 = Date.now()
  const stop = everyAbout(() => ran.push(Date.now() - t0), 20, 0.5, rand)
  // waits: 10 (r=0), 30 (r=1), 20, 20, ...: three runs by about 60 ms
  await new Promise(r => setTimeout(r, 90))
  assert.ok(ran.length >= 3, `ran ${ran.length} times`)
  assert.ok(ran[0] >= 8 && ran[0] < 28, `first after the short wait (${ran[0]} ms)`)
  assert.ok(ran[1] - ran[0] >= 25, `then the long one (${ran[1] - ran[0]} ms)`)
  stop()
  const n = ran.length
  await new Promise(r => setTimeout(r, 60))
  assert.equal(ran.length, n, 'nothing runs after stop')
})
