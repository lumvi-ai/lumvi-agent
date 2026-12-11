import assert from 'node:assert/strict'
import test from 'node:test'
import type { Creds } from './auth.ts'
import { DEFAULT_SERVER, main } from './cli.ts'
import type { Stop } from './runner.ts'

const CREDS: Creds = {
  server: DEFAULT_SERVER,
  clientId: 'c1',
  accessToken: 'a',
  refreshToken: 'r',
  expiresAt: Date.now() + 3_600_000,
}

/** The CLI's outside world, recorded; `saved` is what loadCreds finds. */
function world({
  saved = CREDS as Creds | null,
  claude = { version: '9.9.9' } as { version: string } | null,
  stop = 'stopped' as Stop,
} = {}) {
  const did: string[] = []
  const lines: string[] = []
  let runner: { pair: boolean; onPaired: () => Promise<void> } | null = null
  const deps = {
    loadCreds: async (server: string) => {
      did.push(`load ${server}`)
      return saved
    },
    login: async (server: string) => {
      did.push(`login ${server}`)
      return { ...CREDS, server, pairPending: true }
    },
    deleteCreds: async (server: string) => {
      did.push(`logout ${server}`)
    },
    detectClaude: async () => claude,
    session: () => async () => new Response(),
    markPaired: async (server: string) => {
      did.push(`paired ${server}`)
    },
    startRunner: async (o: {
      pair: boolean
      onPaired: () => Promise<void>
    }) => {
      runner = o
      return stop
    },
  }
  return {
    did,
    lines,
    runner: () => runner,
    opts: { log: (s: string) => lines.push(s), deps } as Parameters<
      typeof main
    >[1],
  }
}

test('signed in already: runs without taking the pairing over', async () => {
  const w = world()
  assert.equal(await main([], w.opts), 0)
  assert.deepEqual(w.did, [`load ${DEFAULT_SERVER}`])
  assert.equal(w.runner()?.pair, false)
  assert.ok(w.lines.some((s) => s.includes('assinatura do Claude')))
})

test('no sign-in yet: signs in, then pairs this computer', async () => {
  const w = world({ saved: null })
  assert.equal(await main(['--server', 'http://localhost:5177/'], w.opts), 0)
  assert.deepEqual(w.did, [
    'load http://localhost:5177',
    'login http://localhost:5177',
  ])
  assert.equal(w.runner()?.pair, true)
})

test('login signs in again even with a saved sign-in', async () => {
  const w = world()
  await main(['login'], w.opts)
  assert.deepEqual(w.did, [`login ${DEFAULT_SERVER}`])
  assert.equal(w.runner()?.pair, true)
})

test('logout forgets the sign-in', async () => {
  const w = world()
  assert.equal(await main(['logout'], w.opts), 0)
  assert.deepEqual(w.did, [`logout ${DEFAULT_SERVER}`])
})

test('without Claude Code it says how to install it', async () => {
  const w = world({ claude: null })
  assert.equal(await main([], w.opts), 1)
  assert.match(w.lines.join('\n'), /claude\.com\/claude-code/)
  assert.equal(w.runner(), null)
})

test('paired elsewhere, or signed out: says what to run, exits 1', async () => {
  for (const [stop, text] of [
    ['not_paired', /outro computador/],
    ['sign_in', /expirou/],
  ] as const) {
    const w = world({ stop })
    assert.equal(await main([], w.opts), 1)
    assert.match(w.lines.at(-1) ?? '', text)
  }
})

test('a plain-HTTP server is refused, but for this machine', async () => {
  const w = world()
  assert.equal(await main(['--server', 'http://lumvi.example'], w.opts), 1)
  assert.match(w.lines.at(-1) ?? '', /Use https:/)
  for (const local of ['http://localhost:3000', 'http://127.0.0.1:3000']) {
    const ok = world()
    await main(['logout', '--server', local], ok.opts)
    assert.match(ok.lines.at(-1) ?? '', /saiu da Lumvi/)
  }
})

test('an unknown command or flag prints the help', async () => {
  for (const argv of [['run'], ['--nope'], ['login', 'extra']]) {
    const w = world()
    assert.equal(await main(argv, w.opts), 1)
    assert.match(w.lines[0] ?? '', /^Uso: npx @lumviai\/agent/)
  }
  const w = world()
  assert.equal(await main(['--help'], w.opts), 0)
})

test('an API key in the environment is named as the way Claude pays', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'x'
  t.after(() => {
    delete process.env.ANTHROPIC_API_KEY
  })
  const w = world()
  await main([], w.opts)
  assert.ok(w.lines.some((s) => s.includes('ANTHROPIC_API_KEY')))
})

test('a restart before the pairing landed pairs again, and the pairing is recorded once it does', async () => {
  const w = world({ saved: { ...CREDS, pairPending: true } })
  await main([], w.opts)
  assert.equal(w.runner()?.pair, true)
  await w.runner()?.onPaired()
  assert.deepEqual(w.did, [
    `load ${DEFAULT_SERVER}`,
    `paired ${DEFAULT_SERVER}`,
  ])
})
