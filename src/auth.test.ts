import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
  type Creds,
  credsFile,
  deleteCreds,
  loadCreds,
  login,
  markPaired,
  SignInNeeded,
  session,
} from './auth.ts'

process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'lumvi-agent-cfg-'))

const body = async (req: IncomingMessage) => {
  let s = ''
  for await (const c of req) s += c
  return s
}

/** Lumvi's OAuth endpoints and one runner route, as far as the runner sees them. */
async function provider(t: TestContext) {
  const seen = {
    registered: null as Record<string, unknown> | null,
    tokens: [] as URLSearchParams[],
    calls: [] as string[],
    /** Requests that reached the redirect's target. */
    followed: [] as string[],
    /** Where the sign-in tab was sent once done. */
    landed: null as string | null,
  }
  let redirect = false
  let challenge = ''
  let refreshOk = true
  let codeOk = true
  let refreshStatus = 400
  let issued = 0
  const http = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname === '/elsewhere') {
      seen.followed.push(await body(req))
      return res.writeHead(200).end('{}')
    }
    if (redirect)
      return res.writeHead(307, { location: '/elsewhere' }).end()
    if (url.pathname === '/api/auth/oauth2/register') {
      seen.registered = JSON.parse(await body(req))
      res.writeHead(201, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ client_id: 'c1' }))
    }
    if (url.pathname === '/api/auth/oauth2/token') {
      const form = new URLSearchParams(await body(req))
      seen.tokens.push(form)
      const ok =
        form.get('grant_type') === 'authorization_code'
          ? createHash('sha256')
              .update(form.get('code_verifier') ?? '')
              .digest('base64url') === challenge && codeOk
          : refreshOk
      if (!ok) return res.writeHead(refreshStatus).end()
      issued++
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(
        JSON.stringify({
          access_token: `a${issued}`,
          refresh_token: `r${issued}`,
          expires_in: 3600,
        }),
      )
    }
    if (url.pathname === '/api/agent/heartbeat') {
      const auth = req.headers.authorization ?? ''
      seen.calls.push(auth)
      if (auth === 'Bearer stale')
        return res
          .writeHead(401, {
            'www-authenticate': 'Bearer error="invalid_token"',
          })
          .end()
      return res.writeHead(200).end('{}')
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  t.after(() => http.close())
  const server = `http://127.0.0.1:${(http.address() as { port: number }).port}`
  /** The browser: follows the authorize URL straight to the callback. */
  const browser = (state?: string) => (authorize: string) => {
    const q = new URL(authorize).searchParams
    challenge = q.get('code_challenge') ?? ''
    const back = new URL(q.get('redirect_uri') ?? '')
    back.searchParams.set('code', 'code-1')
    back.searchParams.set('state', state ?? q.get('state') ?? '')
    void fetch(back, { redirect: 'manual' }).then((r) => {
      seen.landed = r.headers.get('location')
    })
  }
  return {
    server,
    seen,
    browser,
    redirectAll: () => {
      redirect = true
    },
    refuseCode: () => {
      codeOk = false
    },
    refuseRefresh: () => {
      refreshOk = false
    },
    failRefresh: () => {
      refreshOk = false
      refreshStatus = 503
    },
  }
}

const quiet = () => {}

test('login registers for /api/agent with PKCE and saves the creds 0600', async (t) => {
  const p = await provider(t)
  const creds = await login(p.server, { open: p.browser(), log: quiet })
  assert.equal(creds.clientId, 'c1')
  // The tab lands on Lumvi's page, which knows the person's language.
  while (!p.seen.landed) await new Promise((r) => setTimeout(r, 5))
  assert.equal(p.seen.landed, `${p.server}/agent/connected`)
  assert.equal(creds.accessToken, 'a1')
  assert.deepEqual(p.seen.registered?.resources, [`${p.server}/api/agent`])
  assert.equal(p.seen.registered?.scope, 'agent:run offline_access')
  const [code] = p.seen.tokens
  assert.equal(code?.get('resource'), `${p.server}/api/agent`)
  assert.deepEqual(await loadCreds(p.server), creds)
  assert.equal(statSync(credsFile()).mode & 0o777, 0o600)
  await deleteCreds(p.server)
  assert.equal(await loadCreds(p.server), null)
})

test('a callback with the wrong state is refused', async (t) => {
  const p = await provider(t)
  await assert.rejects(
    login(p.server, { open: p.browser('forged'), log: quiet }),
    /state_mismatch/,
  )
  assert.equal(p.seen.tokens.length, 0)
  while (!p.seen.landed) await new Promise((r) => setTimeout(r, 5))
  assert.equal(p.seen.landed, `${p.server}/agent/connected?failed`)
})

test('a good callback whose token exchange fails lands on the failed page', async (t) => {
  const p = await provider(t)
  p.refuseCode()
  await assert.rejects(login(p.server, { open: p.browser(), log: quiet }))
  while (!p.seen.landed) await new Promise((r) => setTimeout(r, 5))
  assert.equal(p.seen.landed, `${p.server}/agent/connected?failed`)
  assert.equal(await loadCreds(p.server), null)
})

test('nobody coming back times out', async (t) => {
  const p = await provider(t)
  await assert.rejects(
    login(p.server, { open: () => {}, log: quiet, timeoutMs: 50 }),
    /timeout/,
  )
})

const creds = (server: string, over: Partial<Creds> = {}): Creds => ({
  server,
  clientId: 'c1',
  accessToken: 'stale',
  refreshToken: 'r0',
  expiresAt: Date.now() + 3_600_000,
  ...over,
})

test('an invalid token is refreshed once and the call retried', async (t) => {
  const p = await provider(t)
  const post = session(creds(p.server))
  const res = await post('/api/agent/heartbeat')
  assert.equal(res.status, 200)
  assert.deepEqual(p.seen.calls, ['Bearer stale', 'Bearer a1'])
  assert.equal(p.seen.tokens[0]?.get('refresh_token'), 'r0')
  assert.equal(p.seen.tokens[0]?.get('resource'), `${p.server}/api/agent`)
  assert.equal((await loadCreds(p.server))?.accessToken, 'a1')
})

test('a redirect is never followed with a secret: refresh, calls, sign-in', async (t) => {
  const p = await provider(t)
  p.redirectAll()
  // The refresh (body: the refresh token) and the call (header: the bearer).
  await assert.rejects(
    session(creds(p.server, { expiresAt: Date.now() }))('/api/agent/heartbeat'),
  )
  await assert.rejects(session(creds(p.server))('/api/agent/heartbeat'))
  await assert.rejects(
    login(p.server, { open: p.browser(), log: quiet, timeoutMs: 1000 }),
  )
  assert.deepEqual(p.seen.followed, [])
})

test('a token about to run out is refreshed first, once for parallel calls', async (t) => {
  const p = await provider(t)
  const post = session(creds(p.server, { expiresAt: Date.now() }))
  await Promise.all([
    post('/api/agent/heartbeat'),
    post('/api/agent/heartbeat'),
  ])
  assert.equal(p.seen.tokens.length, 1)
  assert.deepEqual(p.seen.calls, ['Bearer a1', 'Bearer a1'])
})

test('a refused refresh, or none to use, asks to sign in again', async (t) => {
  const p = await provider(t)
  p.refuseRefresh()
  await assert.rejects(
    session(creds(p.server))('/api/agent/heartbeat'),
    SignInNeeded,
  )
  await assert.rejects(
    session(creds(p.server, { refreshToken: null }))('/api/agent/heartbeat'),
    SignInNeeded,
  )
})

test('a refresh that fails on the server side is retried later, not a sign-in', async (t) => {
  const p = await provider(t)
  p.failRefresh()
  await assert.rejects(
    session(creds(p.server))('/api/agent/heartbeat'),
    (e) => !(e instanceof SignInNeeded),
  )
})

test('a cancelled call does not refresh or send', async (t) => {
  const p = await provider(t)
  const post = session(creds(p.server, { expiresAt: Date.now() }))
  await assert.rejects(post('/api/agent/heartbeat', {}, AbortSignal.abort()), {
    name: 'AbortError',
  })
  assert.equal(p.seen.tokens.length, 0)
  assert.equal(p.seen.calls.length, 0)
})

test('login leaves the pairing pending; markPaired clears it, and a refresh keeps it cleared', async (t) => {
  const p = await provider(t)
  const c = await login(p.server, { open: p.browser(), log: quiet })
  assert.equal((await loadCreds(p.server))?.pairPending, true)
  const post = session({ ...c, accessToken: 'stale' })
  await markPaired(p.server)
  await post('/api/agent/heartbeat')
  assert.equal((await loadCreds(p.server))?.pairPending, undefined)
  await deleteCreds(p.server)
})
