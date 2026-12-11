// lumvi-agent: your Lumvi tasks, written by your own Claude Code, on your
// computer. `lumvi-agent` signs in if needed and runs until Ctrl+C;
// `lumvi-agent login` signs in again (and makes this computer the paired
// one); `lumvi-agent logout` forgets the sign-in.
import { hostname } from 'node:os'
import { parseArgs } from 'node:util'
import { deleteCreds, loadCreds, login, markPaired, session } from './auth.ts'
import { detectClaude, NOT_INSTALLED } from './claude.ts'
import { startRunner } from './runner.ts'

const HELP = `Uso: npx @lumviai/agent [login | logout] [--server <url>]

  npx @lumviai/agent          entra na Lumvi (se preciso) e fica esperando tarefas
  npx @lumviai/agent login    entra de novo e faz deste computador o do seu agente
  npx @lumviai/agent logout   esquece o login neste computador

Roda no seu computador, com o seu Claude Code. Fechou, parou.`

export const DEFAULT_SERVER = 'https://app.lumvi.ai'

const parse = (args: string[]) =>
  parseArgs({
    args,
    allowPositionals: true,
    options: { server: { type: 'string' }, help: { type: 'boolean' } },
  })

/** The CLI with its outside world passed in; returns the exit code. */
export async function main(
  argv: string[],
  {
    log = console.log,
    signal = new AbortController().signal,
    deps = {
      loadCreds,
      login,
      deleteCreds,
      detectClaude,
      session,
      markPaired,
      startRunner,
    },
  } = {},
): Promise<number> {
  let args: ReturnType<typeof parse>
  try {
    args = parse(argv)
  } catch {
    log(HELP)
    return 1
  }
  const [command, ...extra] = args.positionals
  if (
    args.values.help ||
    extra.length ||
    (command && !['login', 'logout'].includes(command))
  ) {
    log(HELP)
    return args.values.help ? 0 : 1
  }
  const server = (
    args.values.server ??
    process.env.LUMVI_SERVER ??
    DEFAULT_SERVER
  ).replace(/\/+$/, '')
  // The sign-in and every call carry a token: never over plain HTTP, but
  // for a Lumvi running on this machine.
  const { protocol, hostname: host } = new URL(server)
  if (
    protocol !== 'https:' &&
    !(
      protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(host)
    )
  ) {
    log(`Endereço recusado: ${server}. Use https://.`)
    return 1
  }
  if (command === 'logout') {
    await deps.deleteCreds(server)
    log('Pronto: este computador saiu da Lumvi.')
    return 0
  }
  const claude = await deps.detectClaude()
  if (!claude) {
    log(NOT_INSTALLED)
    return 1
  }
  const creds =
    (command === 'login' ? null : await deps.loadCreds(server)) ??
    (await deps.login(server, { log }))
  log(
    `Claude Code ${claude.version}, ${process.env.ANTHROPIC_API_KEY ? 'com a sua chave de API (ANTHROPIC_API_KEY)' : 'com a sua assinatura do Claude'}.`,
  )
  log('Conectado à Lumvi. Aguardando tarefas; Ctrl+C para parar.')
  const stop = await deps.startRunner({
    post: deps.session(creds),
    name: hostname(),
    // Still pending after a restart too: a sign-in whose pairing never
    // landed (Renato #199).
    pair: Boolean(creds.pairPending),
    onPaired: () => deps.markPaired(server),
    log,
    signal,
  })
  if (stop === 'not_paired') {
    log(
      'Seu agente agora está pareado com outro computador. Para usar este, rode `npx @lumviai/agent login`.',
    )
    return 1
  }
  if (stop === 'sign_in') {
    log('Sua sessão na Lumvi expirou. Rode `npx @lumviai/agent login`.')
    return 1
  }
  return 0
}
