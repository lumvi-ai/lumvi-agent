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
  repos = {} as Record<string, string>,
} = {}) {
  const did: string[] = []
  const lines: string[] = []
  let runner: {
    pair: boolean
    onPaired: () => Promise<void>
    repos: Record<string, string>
  } | null = null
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
      repos: Record<string, string>
    }) => {
      runner = o
      return stop
    },
    which: async (name: string) => `/opt/bin/${name}`,
    installService: async (o: { claude: string; server?: string }) => {
      did.push(`install ${o.claude} ${o.server ?? 'default'}`)
      return '/tmp/lumvi-agent.log'
    },
    uninstallService: async () => {
      did.push('uninstall')
    },
    loadRepos: async () => repos,
    saveRepo: async (path: string) => {
      did.push(`repo ${path}`)
      if (path === '/nope') return { error: 'not_found' as const }
      if (path === '/plain') return { error: 'no_github' as const }
      return { repo: 'acme/site', folder: `/abs${path}` }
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

test('install signs in afresh, then installs the background service', async () => {
  const w = world()
  assert.equal(await main(['install'], w.opts), 0)
  assert.deepEqual(w.did, [
    `login ${DEFAULT_SERVER}`,
    'install /opt/bin/claude default',
  ])
  assert.equal(w.runner(), null)
  assert.match(w.lines.at(-1) ?? '', /segundo plano.*\/tmp\/lumvi-agent\.log/)
})

test('install passes a non-default server to the service', async () => {
  const w = world()
  await main(['install', '--server', 'http://localhost:5177'], w.opts)
  assert.deepEqual(w.did, [
    'login http://localhost:5177',
    'install /opt/bin/claude http://localhost:5177',
  ])
})

test('uninstall removes the service without touching the sign-in', async () => {
  const w = world()
  assert.equal(await main(['uninstall'], w.opts), 0)
  assert.deepEqual(w.did, ['uninstall'])
})

test('as the service: never opens a sign-in, and exits 0 so it is not restarted', async () => {
  const signedOut = world({ saved: null })
  assert.equal(await main([], { ...signedOut.opts, service: true }), 0)
  assert.deepEqual(signedOut.did, [`load ${DEFAULT_SERVER}`])
  assert.match(signedOut.lines.at(-1) ?? '', /install/)
  for (const stop of ['not_paired', 'sign_in'] as const) {
    const w = world({ stop })
    assert.equal(await main([], { ...w.opts, service: true }), 0)
    assert.match(w.lines.at(-1) ?? '', /agent install`/)
  }
})

test('install with ANTHROPIC_API_KEY keeps you on the terminal mode', async (t) => {
  process.env.ANTHROPIC_API_KEY = 'x'
  t.after(() => {
    delete process.env.ANTHROPIC_API_KEY
  })
  const w = world()
  assert.equal(await main(['install'], w.opts), 1)
  assert.deepEqual(w.did, [])
  assert.match(w.lines.at(-1) ?? '', /npx @lumviai\/agent` e deixe o terminal aberto/)
})

test('repo saves the site folder under its GitHub repo, or lists them; the runner gets them', async () => {
  const set = world()
  assert.equal(await main(['repo', '/site'], set.opts), 0)
  assert.deepEqual(set.did, ['repo /site'])
  assert.match(set.lines.at(-1) ?? '', /acme\/site são lidas em \/abs\/site/)
  for (const [path, text] of [
    ['/nope', /Pasta não encontrada/],
    ['/plain', /não tem um repositório do GitHub/],
  ] as const) {
    const w = world()
    assert.equal(await main(['repo', path], w.opts), 1)
    assert.match(w.lines.at(-1) ?? '', text)
  }
  const none = world()
  assert.equal(await main(['repo'], none.opts), 0)
  assert.match(none.lines.at(-1) ?? '', /Nenhuma pasta definida/)
  const repos = { 'acme/site': '/abs/site' }
  const shown = world({ repos })
  assert.equal(await main(['repo'], shown.opts), 0)
  assert.equal(shown.lines.at(-1), 'acme/site: /abs/site')
  assert.equal(await main(['repo', 'a', 'b'], world().opts), 1)

  const running = world({ repos })
  await main([], running.opts)
  assert.deepEqual(running.runner()?.repos, repos)
  assert.ok(running.lines.some((l) => l.includes('Páginas novas de acme/site')))
  const without = world()
  await main([], without.opts)
  assert.deepEqual(without.runner()?.repos, {})
  assert.ok(without.lines.some((l) => l.includes('repo <pasta>')))
})
