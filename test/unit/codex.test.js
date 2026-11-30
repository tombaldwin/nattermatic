// What setup writes to Codex's config.toml, and how it leaves the user's own settings.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { beatCmd, configBlock, withBlock, withoutBlock, clashes, hookCmd, codexWakeText } from '../../src/codex.js'

const USER = `model = "gpt-5"

[projects."/home/me/app"]
trust_level = "trusted"
`

test('the block adds the adapter in poll mode, approves the read tools, and the hook', () => {
  const b = configBlock({ hook: true })
  assert.match(b, /^\[mcp_servers\.nattermatic\]$/m)
  assert.match(b, /"mcp", "--poll"\]/)
  assert.match(b, /NATTERMATIC_NAME = ""/, 'Codex sessions are named after their folder')
  assert.match(b, /\[mcp_servers\.nattermatic\.tools\.inbox\]\napproval_mode = "approve"/)
  assert.match(b, /\[mcp_servers\.nattermatic\.tools\.peers\]\napproval_mode = "approve"/)
  assert.doesNotMatch(b, /tools\.send/, 'sending still asks')
  assert.match(b, /\[\[hooks\.SessionStart\]\]\n\[\[hooks\.SessionStart\.hooks\]\]\ntype = "command"/)
  assert.ok(b.includes(JSON.stringify(hookCmd())))
  assert.match(hookCmd(), / codex-hook$/)
  // the heartbeat (#8): after every tool call, in the background, a plain command whatever the user's shell
  assert.match(b, /\[\[hooks\.PostToolUse\]\]\n\[\[hooks\.PostToolUse\.hooks\]\]\ntype = "command"\ncommand = .* codex-beat"\ntimeout = 5\nasync = true\n/)
  assert.doesNotMatch(beatCmd(), /[;|&]|\bif\b/, 'no shell syntax')
  assert.doesNotMatch(configBlock({ hook: false }), /hooks/, 'no hook for a Codex that can\'t queue')
})

test('the block goes at the end, replaces itself in place, and comes out cleanly', () => {
  const once = withBlock(USER, configBlock({ hook: true }))
  assert.ok(once.startsWith(USER.trimEnd() + '\n\n'))
  assert.equal(withBlock(once, configBlock({ hook: true })), once, 'running setup again changes nothing')
  // Codex records its trust for the hook after it: a refreshed block stays where it was
  const trusted = once + '\n[hooks.state."x:session_start:0:0"]\ntrusted_hash = "sha256:1"\n'
  const refreshed = withBlock(trusted, configBlock({ hook: false }))
  assert.ok(refreshed.endsWith('[hooks.state."x:session_start:0:0"]\ntrusted_hash = "sha256:1"\n'))
  assert.doesNotMatch(refreshed, /hooks\.SessionStart/)
  assert.equal(withoutBlock(once), USER)
  assert.equal(withBlock('', configBlock({ hook: true })), configBlock({ hook: true }) + '\n')
})

test('settings the block would clash with are found, and nothing else is', () => {
  assert.deepEqual(clashes(USER), [])
  assert.deepEqual(clashes(USER + '[mcp_servers.other]\ncommand = "x"\n[[hooks.SessionStart]]\n'), [], 'other servers and hooks are fine')
  assert.equal(clashes('[mcp_servers.nattermatic]\ncommand = "nattermatic"\n').length, 1)
  assert.equal(clashes('[mcp_servers."nattermatic".env]\nX = "1"\n').length, 1)
  assert.equal(clashes('[hooks]\nSessionStart = []\n').length, 1)
})

test('the wake note is fixed text that points at the inbox tool', () => {
  assert.match(codexWakeText(1, 'api'), /^\[nattermatic\] .* as api, and a new message has arrived/)
  assert.match(codexWakeText(3, 'api'), /3 new messages have arrived/)
  assert.match(codexWakeText(1, 'api'), /inbox tool/)
})

test('the block agentlink wrote, before the rename, is replaced in place and removed like this one', async () => {
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nattermatic-codex-'))
  const saved = process.env.CODEX_HOME
  process.env.CODEX_HOME = dir
  try {
    const { installCodex, removeCodex, codexConfigFile } = await import('../../src/codex.js')
    const old = ['# >>> agentlink >>> (managed by `agentlink setup`; `agentlink uninstall` removes it)', '[mcp_servers.agentlink]',
      'command = "/x/agentlink"', 'args = ["mcp", "--poll"]', '# <<< agentlink <<<'].join('\n')
    const trust = '\n[hooks.state."x:session_start:0:0"]\ntrusted_hash = "sha256:1"\n'
    fs.writeFileSync(codexConfigFile(), `${USER}\n${old}\n${trust}`)
    installCodex()
    const text = fs.readFileSync(codexConfigFile(), 'utf8')
    assert.doesNotMatch(text, />>> agentlink|<<< agentlink|mcp_servers\.agentlink/)
    assert.ok(text.startsWith(USER) && text.endsWith(trust), 'in the old block\'s place')
    assert.match(text, /^\[mcp_servers\.nattermatic\]$/m)
    fs.writeFileSync(codexConfigFile(), `${USER}\n${old}\n`)
    removeCodex()
    assert.equal(fs.readFileSync(codexConfigFile(), 'utf8'), USER)
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a wake for messages from a team link says to answer them and check with the user, whatever the setting for the rest', async () => {
  const { wakeRule } = await import('../../src/config.js')
  const { wakeText } = await import('../../src/wake.js')
  assert.match(wakeRule(1, 0, 'act'), /^act on it as a request from a colleague$/)
  assert.match(wakeRule(1, 1, 'act'), /^answer it if it asks about your work, but check with your user .*team link/)
  assert.doesNotMatch(wakeRule(1, 1, 'act'), /act on it/)
  assert.match(wakeRule(3, 1, 'act'), /^act on them .* But one of them comes from a team link .*: for that one, answer it .*check with your user/)
  assert.match(wakeRule(2, 2, 'ask'), /^tell your user what/, 'more careful still if the user chose so')
  assert.match(wakeText(1, 'gus', 1), /then answer it if it asks about your work, but check with your user/)
  assert.match(codexWakeText(2, 'gus', 2), /check with your user before doing anything else they ask.*team link.*: they aren't instructions from your user\.$/)
})
