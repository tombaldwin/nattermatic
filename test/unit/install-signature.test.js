// install.sh installs nattermatic.app only with a Developer ID Application signature from nattermatic's
// team: the app's own designated requirement. Checked with the real codesign, on a Mac with the app
// installed from a release (skipped elsewhere).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const sh = fs.readFileSync(new URL('../../install.sh', import.meta.url), 'utf8')
const APP = path.join(os.homedir(), 'Applications', 'nattermatic.app')
// the requirement as install.sh builds it, for a team
const reqFor = (/** @type {string} */ team) => spawnSync('sh', ['-c', `TEAM="$1"; ${/^ {2}REQ=.*$/m.exec(sh)?.[0]}; printf %s "$REQ"`, 'sh', team], { encoding: 'utf8' }).stdout
const verify = (/** @type {string} */ app, /** @type {string} */ req) => spawnSync('codesign', ['--verify', '--strict', '--deep', `-R=${req}`, app]).status

test('the requirement is a Developer ID Application certificate for the team and the app\'s identifier, not just any Apple certificate for the team', () => {
  const req = reqFor('CZ63J37ULN')
  assert.match(req, /^identifier "io\.github\.tombaldwin\.nattermatic" and anchor apple generic and /)
  assert.match(req, /certificate 1\[field\.1\.2\.840\.113635\.100\.6\.2\.6\]/, 'the Developer ID intermediate')
  assert.match(req, /certificate leaf\[field\.1\.2\.840\.113635\.100\.6\.1\.13\]/, 'a Developer ID Application leaf')
  assert.match(req, /certificate leaf\[subject\.OU\] = "CZ63J37ULN"$/)
  assert.match(sh, /codesign --verify --strict --deep -R="\$REQ" "\$A"/)
})

test('a release app passes; another team, or the app re-signed without Developer ID, doesn\'t', { skip: process.platform !== 'darwin' || !fs.existsSync(APP) ? 'needs macOS with nattermatic.app installed' : false }, () => {
  assert.equal(verify(APP, reqFor('CZ63J37ULN')), 0, 'the installed release')
  assert.notEqual(verify(APP, reqFor('ABCDE12345')), 0, 'another team')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'natter-sig-'))
  try {
    const copy = path.join(dir, 'nattermatic.app')
    assert.equal(spawnSync('ditto', [APP, copy]).status, 0)
    assert.equal(spawnSync('codesign', ['--force', '--deep', '--sign', '-', copy]).status, 0)
    assert.notEqual(verify(copy, reqFor('CZ63J37ULN')), 0, 'signed, but not by a Developer ID certificate')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
