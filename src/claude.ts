// The editor's own Claude Code, driven headless: one `claude -p` per model
// step, tools off, in an empty folder that is removed after. Lumvi's server
// builds every prompt; this only carries them to Claude and the text back.
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A message as the server sends it. */
export type Msg = { role: 'system' | 'user' | 'assistant'; content: string }

/** What the heartbeat says this machine can run. */
export const CAPABILITIES = {
  provider: 'claude' as const,
  models: ['sonnet', 'opus', 'haiku'],
  efforts: ['low', 'medium', 'high'],
}

export type ClaudeErrorCode =
  | 'not_installed'
  | 'not_signed_in'
  | 'timeout'
  | 'failed'

export class ClaudeError extends Error {
  code: ClaudeErrorCode
  constructor(code: ClaudeErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

export const NOT_INSTALLED =
  'O Claude Code não foi encontrado. Instale em https://claude.com/claude-code, entre com `claude` e rode de novo.'

const claudeBin = () => process.env.LUMVI_AGENT_CLAUDE ?? 'claude'

type Ran = { code: number | null; stdout: string; stderr: string }

function exec(
  args: string[],
  {
    input = '',
    cwd,
    signal,
  }: { input?: string; cwd?: string; signal?: AbortSignal },
): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const child = spawn(claudeBin(), args, { cwd, signal })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      stdout += d
    })
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      stderr += d
    })
    child.on('error', (err: NodeJS.ErrnoException) =>
      reject(
        err.code === 'ENOENT'
          ? new ClaudeError('not_installed', NOT_INSTALLED)
          : err,
      ),
    )
    child.on('close', (code) => resolve({ code, stdout, stderr }))
    // A child that exits before reading stdin closes the pipe: not our error.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

/** Claude Code's version, or null when it is not installed or won't start. */
export async function detectClaude(): Promise<{ version: string } | null> {
  try {
    const { code, stdout } = await exec(['--version'], {})
    return code === 0 ? { version: stdout.trim() } : null
  } catch {
    return null
  }
}

/**
 * The prompt Claude reads on stdin: one user turn as it is; a conversation
 * (a review: context, earlier draft, the ask) as tagged turns in order.
 */
export function promptOf(turns: Msg[]): string {
  const [only] = turns
  if (turns.length === 1 && only) return only.content
  return turns
    .map((t) => `<${t.role}>\n${t.content}\n</${t.role}>`)
    .join('\n\n')
}

/** One model call's limit; a draft takes seconds, a slow model a minute or two. */
const CALL_MS = 5 * 60_000
/** A page run reads the repository first: more time. */
const PAGE_MS = 15 * 60_000

/** What a page run may do in the repository: read, list, search. */
export const READ_ONLY = 'Read,Glob,Grep'

const SIGN_IN = /\/login|log ?in|not logged|authenticat|api key/i

/** One model step: the messages in, Claude's text out. */
export async function runClaude(
  messages: Msg[],
  {
    model,
    effort,
    signal,
    repo,
    timeoutMs = repo ? PAGE_MS : CALL_MS,
  }: {
    model: string
    effort: string
    signal?: AbortSignal
    /**
     * A page run: Claude reads this folder (the site's repository) with
     * read-only tools; it can't change, run or fetch anything.
     */
    repo?: string
    timeoutMs?: number
  },
): Promise<string> {
  // Only the values this runner offers: the server's choice goes on Claude's
  // command line, so anything else (say, a value starting with `--`) is
  // refused rather than passed on.
  if (
    !CAPABILITIES.models.includes(model) ||
    !CAPABILITIES.efforts.includes(effort)
  )
    throw new ClaudeError('failed', 'Modelo ou esforço desconhecido.')
  // A call that never returns would hold the run in Escrevendo for good: the
  // heartbeat keeps renewing its lease while the call is in hand (Renato #199).
  const deadline = AbortSignal.timeout(timeoutMs)
  const [first, ...rest] = messages
  const system = first?.role === 'system' ? first.content : null
  const turns = system === null ? messages : rest
  const cwd = repo ?? (await mkdtemp(join(tmpdir(), 'lumvi-agent-')))
  try {
    // The spike's flags (2026-12-07): no tools, no settings, no MCP, no saved
    // session. Never --bare: it skips the keychain, so no subscription login.
    // A page run gets the read-only tools only, in its repository.
    const ran = await exec(
      [
        '-p',
        '--model',
        model,
        '--effort',
        effort,
        '--tools',
        repo ? READ_ONLY : '',
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--no-session-persistence',
        '--output-format',
        'json',
        ...(system === null ? [] : ['--system-prompt', system]),
      ],
      {
        input: promptOf(turns),
        cwd,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      },
    ).catch((e: unknown) => {
      if (deadline.aborted && !signal?.aborted)
        throw new ClaudeError(
          'timeout',
          `O Claude Code passou de ${Math.round(timeoutMs / 60_000)} min sem responder e foi parado.`,
        )
      throw e
    })
    const { code, stdout, stderr } = ran
    let out: { is_error?: boolean; result?: unknown } | null = null
    try {
      out = JSON.parse(stdout)
    } catch {}
    if (code === 0 && out && !out.is_error && typeof out.result === 'string')
      return out.result.trim()
    // The output may hold the draft: only its shape decides the message.
    if (
      SIGN_IN.test(
        `${typeof out?.result === 'string' ? out.result : stdout}\n${stderr}`,
      )
    )
      throw new ClaudeError(
        'not_signed_in',
        'O Claude Code não está conectado. Rode `claude`, entre com /login e tente de novo.',
      )
    throw new ClaudeError('failed', `O Claude Code falhou (código ${code}).`)
  } finally {
    // Only our temporary folder: never the repository.
    if (!repo) await rm(cwd, { recursive: true, force: true })
  }
}
