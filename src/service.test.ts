import assert from 'node:assert/strict'
import { chmod, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { plist, type Service, unit, which } from './service.ts'

const S: Service = {
  node: '/Users/a b/.nvm/node',
  bin: '/Users/a b/.lumvi-agent/dist/bin.js',
  env: { LUMVI_AGENT_CLAUDE: '/x/claude', LUMVI_SERVER: 'https://l?a=1&b=<2>' },
  log: '/Users/a b/Library/Logs/lumvi-agent.log',
}

test('the LaunchAgent escapes XML and restarts only after a failure', () => {
  const p = plist(S)
  assert.match(p, /<string>\/Users\/a b\/\.nvm\/node<\/string>/)
  assert.match(p, /https:\/\/l\?a=1&amp;b=&lt;2&gt;/)
  assert.doesNotMatch(p, /&b=</)
  assert.match(p, /<key>SuccessfulExit<\/key><false\/>/)
  assert.match(p, /<key>RunAtLoad<\/key><true\/>/)
})

test('the systemd unit quotes paths with spaces and quotes', () => {
  const u = unit({ ...S, bin: '/a "b"\\c.js' })
  assert.match(u, /^ExecStart="\/Users\/a b\/\.nvm\/node" "\/a \\"b\\"\\\\c\.js"$/m)
  assert.match(u, /^Environment="LUMVI_AGENT_CLAUDE=\/x\/claude"$/m)
  assert.match(u, /^Restart=on-failure$/m)
})

test('which finds the first executable on PATH, as an absolute path', async () => {
  const a = await mkdtemp(join(tmpdir(), 'which-a-'))
  const b = await mkdtemp(join(tmpdir(), 'which-b-'))
  await writeFile(join(a, 'claude'), '') // not executable: skipped
  await writeFile(join(b, 'claude'), '')
  await chmod(join(b, 'claude'), 0o755)
  assert.equal(await which('claude', `${a}:${b}`), join(b, 'claude'))
  assert.equal(await which('nope', `${a}:${b}`), null)
})
