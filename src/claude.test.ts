import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ClaudeError,
  detectClaude,
  type Msg,
  promptOf,
  runClaude,
} from './claude.ts'

const fake = fileURLToPath(
  new URL('../fixtures/fake-claude.mjs', import.meta.url),
)
chmodSync(fake, 0o755)
process.env.LUMVI_AGENT_CLAUDE = fake

const as = (mode: string) => {
  process.env.FAKE_CLAUDE = mode
}
const opts = { model: 'sonnet', effort: 'low' }
const draft: Msg[] = [
  { role: 'system', content: 'Escreva um parágrafo.' },
  { role: 'user', content: 'Contexto da tarefa' },
]

test('passes the spike flags, the system prompt, and the turn on stdin', async () => {
  as('echo')
  const seen = JSON.parse(await runClaude(draft, opts))
  assert.deepEqual(seen.argv, [
    '-p',
    '--model',
    'sonnet',
    '--effort',
    'low',
    '--tools',
    '',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--output-format',
    'json',
    '--system-prompt',
    'Escreva um parágrafo.',
  ])
  assert.equal(seen.stdin, 'Contexto da tarefa')
  assert.match(seen.cwd, /lumvi-agent-/)
  assert.equal(existsSync(seen.cwd), false, 'the temp folder is removed')
})

test('a model or effort this runner does not offer is refused, never passed on', async () => {
  as('echo')
  for (const bad of [
    { model: '--dangerously-skip-permissions', effort: 'low' },
    { model: 'sonnet', effort: '--add-dir=/' },
  ])
    await assert.rejects(runClaude(draft, bad), (e: ClaudeError) => {
      assert.equal(e.code, 'failed')
      return true
    })
})

test('without a system message there is no --system-prompt', async () => {
  as('echo')
  const seen = JSON.parse(
    await runClaude([{ role: 'user', content: 'oi' }], opts),
  )
  assert.equal(seen.argv.includes('--system-prompt'), false)
})

test('a conversation is flattened in order', () => {
  assert.equal(
    promptOf([
      { role: 'user', content: 'contexto' },
      { role: 'assistant', content: 'rascunho' },
      { role: 'user', content: 'reescreva' },
    ]),
    '<user>\ncontexto\n</user>\n\n<assistant>\nrascunho\n</assistant>\n\n<user>\nreescreva\n</user>',
  )
})

test('a signed-out Claude is not_signed_in', async () => {
  as('signed_out')
  await assert.rejects(
    runClaude(draft, opts),
    (e) => e instanceof ClaudeError && e.code === 'not_signed_in',
  )
})

test('any other failure is failed, and says no more than its code', async () => {
  as('error')
  await assert.rejects(runClaude(draft, opts), (e) => {
    assert.ok(e instanceof ClaudeError)
    assert.equal(e.code, 'failed')
    assert.equal(e.message, 'O Claude Code falhou (código 1).')
    return true
  })
})

test('a missing binary is not_installed', async (t) => {
  process.env.LUMVI_AGENT_CLAUDE = '/nonexistent/claude'
  t.after(() => {
    process.env.LUMVI_AGENT_CLAUDE = fake
  })
  await assert.rejects(
    runClaude(draft, opts),
    (e) => e instanceof ClaudeError && e.code === 'not_installed',
  )
  assert.equal(await detectClaude(), null)
})

test('detectClaude reads the version, or null when it fails', async () => {
  as('echo')
  assert.deepEqual(await detectClaude(), { version: '9.9.9 (Claude Code)' })
  as('broken')
  assert.equal(await detectClaude(), null)
})

test('abort kills the child at once', async () => {
  as('slow')
  const stop = new AbortController()
  const started = Date.now()
  const run = runClaude(draft, { ...opts, signal: stop.signal })
  setTimeout(() => stop.abort(), 100)
  await assert.rejects(run, { name: 'AbortError' })
  assert.ok(Date.now() - started < 2000)
})

test('a call that never finishes is stopped at its deadline', async () => {
  as('slow')
  const started = Date.now()
  await assert.rejects(
    runClaude(draft, { ...opts, timeoutMs: 100 }),
    (e) => e instanceof ClaudeError && e.code === 'timeout',
  )
  assert.ok(Date.now() - started < 2000)
})

test('a page run reads its repository with read-only tools, and keeps the folder', async () => {
  as('echo')
  const repo = mkdtempSync(join(tmpdir(), 'site-'))
  const seen = JSON.parse(await runClaude(draft, { ...opts, repo }))
  assert.equal(seen.argv[seen.argv.indexOf('--tools') + 1], 'Read,Glob,Grep')
  assert.equal(realpathSync(seen.cwd), realpathSync(repo))
  assert.equal(existsSync(repo), true, 'the repository is never removed')
  rmSync(repo, { recursive: true })
})
