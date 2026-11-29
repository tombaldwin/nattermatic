// Hello rounds run at random intervals around the period, so machines started together don't keep
// greeting everyone at the same moment; the mean period is kept.
import { test, mock } from 'node:test'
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

test('everyAbout draws each wait afresh, runs on, and stops when told', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const draws = [0, 1, 0.5, 0.5, 0.5]
    let i = 0
    const rand = () => draws[i++ % draws.length]
    /** @type {number[]} */
    const ran = []
    const stop = everyAbout(() => ran.push(Date.now()), 20, 0.5, rand)
    // waits: 10 (r=0), 30 (r=1), then 20 each
    for (let t = 0; t < 90; t++) mock.timers.tick(1)
    assert.deepEqual(ran, [10, 40, 60, 80])
    stop()
    mock.timers.tick(200)
    assert.equal(ran.length, 4, 'nothing runs after stop')
  } finally { mock.timers.reset() }
})
