// Sign-in to Lumvi: OAuth 2.1 with PKCE against Lumvi's own provider, the
// way an MCP client connects, but for the runner's resource (/api/agent) and
// scope (agent:run). The tokens live in a 0600 file in the user's config dir.
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

export type Creds = {
  server: string
  clientId: string
  accessToken: string
  refreshToken: string | null
  /** Epoch ms. */
  expiresAt: number
  /** Signed in, not yet paired: every start asks to pair until one lands. */
  pairPending?: boolean
}

/** The session ran out and refreshing it was refused: sign in again (the CLI says so). */
export class SignInNeeded extends Error {}

const agentResource = (server: string) => `${server}/api/agent`
const SCOPE = 'agent:run offline_access'

export const configDir = () =>
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'lumvi-agent')
export const credsFile = () => join(configDir(), 'credentials.json')

async function readAll(): Promise<Record<string, Creds>> {
  try {
    return JSON.parse(await readFile(credsFile(), 'utf8'))
  } catch {
    return {}
  }
}

async function writeAll(all: Record<string, Creds>) {
  await mkdir(configDir(), { recursive: true, mode: 0o700 })
  const tmp = `${credsFile()}.${process.pid}`
  await writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 })
  await rename(tmp, credsFile())
}

export const loadCreds = async (server: string) =>
  (await readAll())[server] ?? null

export async function saveCreds(creds: Creds) {
  await writeAll({ ...(await readAll()), [creds.server]: creds })
}

/** The pairing landed: later starts need not ask for it again. */
export async function markPaired(server: string) {
  const creds = await loadCreds(server)
  if (!creds?.pairPending) return
  const { pairPending: _done, ...rest } = creds
  await saveCreds(rest)
}

export async function deleteCreds(server: string) {
  const { [server]: _gone, ...rest } = await readAll()
  await writeAll(rest)
}

type TokenReply = {
  access_token: string
  refresh_token?: string
  expires_in?: number
}

const toCreds = (
  server: string,
  clientId: string,
  t: TokenReply,
  refreshToken: string | null,
): Creds => ({
  server,
  clientId,
  accessToken: t.access_token,
  refreshToken: t.refresh_token ?? refreshToken,
  expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000,
})

async function token(
  server: string,
  form: Record<string, string>,
  signal?: AbortSignal,
) {
  const res = await fetch(`${server}/api/auth/oauth2/token`, {
    method: 'POST',
    // Every call here carries a secret (code, refresh token, bearer): a
    // 307/308 would replay it, body included, wherever it points (Renato #1).
    redirect: 'error',
    signal,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...form, resource: agentResource(server) }),
  })
  if (!res.ok)
    throw Object.assign(new Error(`token ${res.status}`), {
      status: res.status,
    })
  return (await res.json()) as TokenReply
}

/** Opens a URL in the default browser; the caller also prints it. */
export function openBrowser(url: string) {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? // Not `cmd /c start`: cmd reads the URL's `&` as a command break.
          ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]]
  spawn(cmd, args as string[], { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref()
}

/**
 * Registers this runner, sends the person to Lumvi's sign-in and consent,
 * and catches the code on a one-off loopback server.
 */
export async function login(
  server: string,
  {
    open = openBrowser,
    log = console.log,
    timeoutMs = 5 * 60_000,
  }: {
    open?: (url: string) => void
    log?: (line: string) => void
    timeoutMs?: number
  } = {},
): Promise<Creds> {
  const state = randomBytes(16).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  let settle: (r: { code: string } | { error: string }) => void = () => {}
  const caught = new Promise<{ code: string } | { error: string }>((r) => {
    settle = r
  })
  // The sign-in tab waits for the outcome (token saved or not) before it
  // lands on Lumvi's page, in the language its consent page just used.
  let tab: ServerResponse | null = null
  const land = (res: ServerResponse, ok: boolean) =>
    res
      .writeHead(302, {
        location: `${server}/agent/connected${ok ? '' : '?failed'}`,
      })
      .end()
  const http = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/callback') {
      res.writeHead(404).end()
      return
    }
    const code = url.searchParams.get('code')
    if (url.searchParams.get('state') !== state || !code || tab) {
      land(res, false)
      settle({ error: url.searchParams.get('error') ?? 'state_mismatch' })
      return
    }
    tab = res
    settle({ code })
  })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  const timer = setTimeout(() => settle({ error: 'timeout' }), timeoutMs)
  try {
    const { port } = http.address() as { port: number }
    const redirectUri = `http://127.0.0.1:${port}/callback`
    const registered = await fetch(`${server}/api/auth/oauth2/register`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: `lumvi-agent (${hostname()})`,
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: SCOPE,
        resources: [agentResource(server)],
      }),
    })
    if (!registered.ok)
      throw new Error(`A Lumvi recusou o registro (${registered.status}).`)
    const { client_id: clientId } = (await registered.json()) as {
      client_id: string
    }
    const authorize = `${server}/api/auth/oauth2/authorize?${new URLSearchParams(
      {
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: SCOPE,
        state,
        code_challenge: createHash('sha256')
          .update(verifier)
          .digest('base64url'),
        code_challenge_method: 'S256',
        resource: agentResource(server),
      },
    )}`
    log(`Abrindo o navegador para entrar na Lumvi. Se não abrir:\n${authorize}`)
    open(authorize)
    const got = await caught
    if ('error' in got)
      throw new Error(`Não foi possível entrar (${got.error}).`)
    const t = await token(server, {
      grant_type: 'authorization_code',
      code: got.code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      client_id: clientId,
    })
    const creds = { ...toCreds(server, clientId, t, null), pairPending: true }
    await saveCreds(creds)
    if (tab) land(tab, true)
    return creds
  } catch (e) {
    if (tab) land(tab, false)
    throw e
  } finally {
    clearTimeout(timer)
    http.close()
  }
}

/** A POST to the runner's API, as JSON. */
export type Post = (
  path: string,
  body?: unknown,
  /** Cancels the request, and a token refresh it waits on. */
  signal?: AbortSignal,
) => Promise<Response>

/**
 * Authenticated POSTs that refresh the token before it runs out, or once on
 * a 401 for an invalid token. Callers running at the same time share one
 * refresh: a rotated refresh token is good for one use.
 */
export function session(start: Creds): Post {
  let creds = start
  let refreshing: Promise<void> | null = null
  const refresh = (signal?: AbortSignal) => {
    refreshing ??= (async () => {
      if (!creds.refreshToken) throw new SignInNeeded()
      const t = await token(
        creds.server,
        {
          grant_type: 'refresh_token',
          refresh_token: creds.refreshToken,
          client_id: creds.clientId,
        },
        signal,
      ).catch((e: { status?: number }) => {
        // Refused (4xx): sign in again. A network error or a 5xx is worth
        // another try on the next call.
        throw e.status && e.status < 500 ? new SignInNeeded() : e
      })
      creds = toCreds(creds.server, creds.clientId, t, creds.refreshToken)
      // The pairing as it is on disk now: markPaired may have run since.
      const pending = (await loadCreds(creds.server))?.pairPending
      await saveCreds(pending ? { ...creds, pairPending: true } : creds)
    })().finally(() => {
      refreshing = null
    })
    return refreshing
  }
  return async (path, body = {}, signal) => {
    signal?.throwIfAborted()
    if (Date.now() > creds.expiresAt - 60_000) await refresh(signal)
    const call = () =>
      fetch(`${creds.server}${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${creds.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      })
    const res = await call()
    if (
      res.status !== 401 ||
      !/invalid_token/.test(res.headers.get('www-authenticate') ?? '')
    )
      return res
    await refresh(signal)
    return call()
  }
}
