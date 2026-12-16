// `lumvi-agent install`: runs the agent in the background, started at
// login and restarted if it crashes, so no terminal has to stay open.
// macOS: a LaunchAgent. Linux: a systemd user service. The package is
// copied to ~/.lumvi-agent first, since the npx cache can be cleared.
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export const LABEL = 'ai.lumvi.agent'

/** Where the service runs from, and what it needs at run time. */
export type Service = {
  node: string
  bin: string
  /** LUMVI_AGENT_CLAUDE, PATH, LUMVI_SERVER: a service gets no shell PATH. */
  env: Record<string, string>
  log: string
}

const appDir = () => join(homedir(), '.lumvi-agent')
const plistFile = () => join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
const unitFile = () =>
  join(
    process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
    'systemd',
    'user',
    'lumvi-agent.service',
  )

const xml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function plist(s: Service): string {
  const env = Object.entries(s.env)
    .map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(s.node)}</string><string>${xml(s.bin)}</string></array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xml(s.log)}</string>
  <key>StandardErrorPath</key><string>${xml(s.log)}</string>
</dict>
</plist>
`
}

// systemd splits ExecStart on spaces and reads `\` and `"`: quote each part.
const q = (s: string) => `"${s.replace(/["\\]/g, '\\$&')}"`

export function unit(s: Service): string {
  const env = Object.entries(s.env)
    .map(([k, v]) => `Environment=${q(`${k}=${v}`)}`)
    .join('\n')
  return `[Unit]
Description=Lumvi Agent
After=network-online.target

[Service]
ExecStart=${q(s.node)} ${q(s.bin)}
${env}
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`
}

/** The first executable `name` on PATH, as an absolute path. */
export async function which(
  name: string,
  path = process.env.PATH ?? '',
): Promise<string | null> {
  for (const dir of path.split(delimiter).filter(Boolean)) {
    const file = join(dir, name)
    try {
      await access(file, constants.X_OK)
      return file
    } catch {}
  }
  return null
}

const run = promisify(execFile)
const uid = () => String(process.getuid?.() ?? '')

// bootout returns before the service is gone, and a bootstrap meanwhile
// fails (I/O error 5): wait until launchd no longer knows it, up to 10 s.
// Still there after that: say so, before any file is removed.
async function bootout() {
  const target = `gui/${uid()}/${LABEL}`
  await run('launchctl', ['bootout', target]).catch(() => {})
  for (let i = 0; i < 50; i++) {
    if (await run('launchctl', ['print', target]).then(() => false, () => true))
      return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`Não consegui parar o Lumvi Agent (launchctl bootout ${target}).`)
}

/** Copies this package to ~/.lumvi-agent and (re)starts the service. */
export async function installService({
  claude,
  server,
  platform = process.platform,
}: {
  claude: string
  server?: string
  platform?: NodeJS.Platform
}): Promise<string> {
  if (platform !== 'darwin' && platform !== 'linux')
    throw new Error('Por enquanto o modo em segundo plano é só para macOS e Linux.')
  // dist/service.js → the package root (dist + package.json).
  const pkg = dirname(dirname(fileURLToPath(import.meta.url)))
  const app = appDir()
  // Run from ~/.lumvi-agent itself: it is already in place.
  if (pkg !== app) {
    await rm(app, { recursive: true, force: true })
    await mkdir(app, { recursive: true })
    await cp(join(pkg, 'dist'), join(app, 'dist'), { recursive: true })
    await cp(join(pkg, 'package.json'), join(app, 'package.json'))
  }
  const env: Record<string, string> = {
    LUMVI_AGENT_SERVICE: '1',
    LUMVI_AGENT_CLAUDE: claude,
    // claude itself may run node or other tools from its own folder.
    PATH: [dirname(claude), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  }
  if (server) env.LUMVI_SERVER = server
  // The sign-in is read from here (auth.ts): the service must look there too.
  if (process.env.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME
  const s: Service = {
    node: process.execPath,
    bin: join(app, 'dist', 'bin.js'),
    env,
    log: join(homedir(), 'Library', 'Logs', 'lumvi-agent.log'),
  }
  if (platform === 'darwin') {
    await mkdir(dirname(plistFile()), { recursive: true })
    await mkdir(dirname(s.log), { recursive: true })
    await writeFile(plistFile(), plist(s))
    // Running again replaces the old one: unload (may not exist), load.
    await bootout()
    await run('launchctl', ['bootstrap', `gui/${uid()}`, plistFile()])
    return s.log
  }
  await mkdir(dirname(unitFile()), { recursive: true })
  await writeFile(unitFile(), unit(s))
  await run('systemctl', ['--user', 'daemon-reload'])
  await run('systemctl', ['--user', 'enable', 'lumvi-agent.service'])
  await run('systemctl', ['--user', 'restart', 'lumvi-agent.service'])
  return 'journalctl --user -u lumvi-agent'
}

/** Stops the service and removes it and ~/.lumvi-agent. Keeps the sign-in. */
export async function uninstallService(
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform === 'darwin') {
    await bootout()
    await rm(plistFile(), { force: true })
  } else if (platform === 'linux') {
    // No unit: nothing to stop. With one, a failed stop throws before the
    // files go, so it never says "done" while the service still runs.
    const installed = await access(unitFile()).then(() => true, () => false)
    if (installed)
      await run('systemctl', ['--user', 'disable', '--now', 'lumvi-agent.service'])
    await rm(unitFile(), { force: true })
    await run('systemctl', ['--user', 'daemon-reload']).catch(() => {})
  }
  await rm(appDir(), { recursive: true, force: true })
}
