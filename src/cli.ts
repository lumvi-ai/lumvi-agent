// lumvi-agent: your Lumvi tasks, written by your own Claude Code, on your
// computer. `lumvi-agent` signs in if needed and runs until Ctrl+C;
// `lumvi-agent login` signs in again (and makes this computer the paired
// one); `lumvi-agent logout` forgets the sign-in; `install` / `uninstall`
// run it in the background, started at login (service.ts).
import { hostname } from 'node:os'
import { parseArgs } from 'node:util'
import { deleteCreds, loadCreds, login, markPaired, session } from './auth.ts'
import { detectClaude, NOT_INSTALLED } from './claude.ts'
import { startRunner } from './runner.ts'
import { loadRepos, saveRepo } from './settings.ts'
import { installService, uninstallService, which } from './service.ts'

const HELP = `Uso: npx @lumviai/agent [install | uninstall | login | logout | repo <pasta>] [--server <url>]

  npx @lumviai/agent install    entra na Lumvi (se preciso) e roda em segundo plano, desde o login
  npx @lumviai/agent uninstall  para e remove o modo em segundo plano
  npx @lumviai/agent            entra na Lumvi (se preciso) e espera tarefas neste terminal
  npx @lumviai/agent login      entra de novo e faz deste computador o do seu agente
  npx @lumviai/agent logout     esquece o login neste computador
  npx @lumviai/agent repo <pasta>  a pasta do repositório do site: o Claude lê ali como as páginas são feitas, para criar páginas novas

Roda no seu computador, com o seu Claude Code.`

const COMMANDS = ['install', 'uninstall', 'login', 'logout', 'repo']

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
      which,
      installService,
      uninstallService,
      loadRepos,
      saveRepo,
    },
    // Set in the background service's environment (service.ts): nobody
    // is there to sign in, and a restart can't fix a lost sign-in.
    service = process.env.LUMVI_AGENT_SERVICE === '1',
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
  // `repo` takes one folder (or none, to show it); the others take nothing.
  if (command === 'repo' && extra.length <= 1 && !args.values.help) {
    const [path] = extra
    if (path) {
      const saved = await deps.saveRepo(path)
      if ('error' in saved) {
        log(
          saved.error === 'not_found'
            ? `Pasta não encontrada: ${path}`
            : `${path} não tem um repositório do GitHub como origin.`,
        )
        return 1
      }
      log(
        `Pronto: páginas de ${saved.repo} são lidas em ${saved.folder}. Reinicie o agente (\`npx @lumviai/agent install\` ou Ctrl+C e rode de novo) para valer.`,
      )
      return 0
    }
    const repos = Object.entries(await deps.loadRepos())
    log(
      repos.length
        ? repos.map(([repo, folder]) => `${repo}: ${folder}`).join('\n')
        : 'Nenhuma pasta definida. Use `npx @lumviai/agent repo <pasta do repositório do site>`.',
    )
    return 0
  }
  if (
    args.values.help ||
    extra.length ||
    (command && !COMMANDS.includes(command))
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
  if (command === 'uninstall') {
    await deps.uninstallService()
    log('Pronto: o Lumvi Agent não roda mais em segundo plano.')
    return 0
  }
  const claude = await deps.detectClaude()
  if (!claude) {
    log(NOT_INSTALLED)
    return 1
  }
  // The key lives in this shell only, and we don't copy a secret into a
  // plist or unit file: with a key, the terminal mode is the way.
  if (command === 'install' && process.env.ANTHROPIC_API_KEY) {
    log(
      'Com ANTHROPIC_API_KEY, o Lumvi Agent não roda em segundo plano: a chave fica só neste terminal. Use `npx @lumviai/agent` e deixe o terminal aberto, ou remova a chave para usar a sua assinatura do Claude.',
    )
    return 1
  }
  // install always signs in afresh: it is what the service's "signed out"
  // and "paired elsewhere" exits tell you to run, and a saved but expired
  // sign-in would just stop the service again.
  const saved =
    command === 'login' || command === 'install'
      ? null
      : await deps.loadCreds(server)
  // A service exit of 0 tells launchd/systemd not to restart it.
  if (!saved && service) {
    log('Sem login na Lumvi. Rode `npx @lumviai/agent install`.')
    return 0
  }
  const creds = saved ?? (await deps.login(server, { log }))
  if (command === 'install') {
    const path = process.env.LUMVI_AGENT_CLAUDE ?? (await deps.which('claude'))
    if (!path) {
      log(NOT_INSTALLED)
      return 1
    }
    const logs = await deps.installService({
      claude: path,
      server: server === DEFAULT_SERVER ? undefined : server,
    })
    log(
      `Pronto: o Lumvi Agent roda em segundo plano e abre sozinho quando você entra no computador. Registro: ${logs}`,
    )
    return 0
  }
  log(
    `Claude Code ${claude.version}, ${process.env.ANTHROPIC_API_KEY ? 'com a sua chave de API (ANTHROPIC_API_KEY)' : 'com a sua assinatura do Claude'}.`,
  )
  const repos = await deps.loadRepos()
  log(
    Object.keys(repos).length
      ? `Páginas novas de ${Object.keys(repos).join(', ')}.`
      : 'Para criar páginas novas, defina a pasta do site: `npx @lumviai/agent repo <pasta>`.',
  )
  log('Conectado à Lumvi. Aguardando tarefas; Ctrl+C para parar.')
  const stop = await deps.startRunner({
    post: deps.session(creds),
    name: hostname(),
    // Still pending after a restart too: a sign-in whose pairing never
    // landed (Renato #199).
    pair: Boolean(creds.pairPending),
    onPaired: () => deps.markPaired(server),
    repos,
    log,
    signal,
  })
  if (stop === 'not_paired') {
    log(
      `Seu agente agora está pareado com outro computador. Para usar este, rode \`npx @lumviai/agent ${service ? 'install' : 'login'}\`.`,
    )
    return service ? 0 : 1
  }
  if (stop === 'sign_in') {
    log(
      `Sua sessão na Lumvi expirou. Rode \`npx @lumviai/agent ${service ? 'install' : 'login'}\`.`,
    )
    return service ? 0 : 1
  }
  return 0
}
