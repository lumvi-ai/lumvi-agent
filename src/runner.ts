// While it is open: check in every 30 s, look for work every 5 s, and turn
// each claimed run into a draft — write, check, revise as the server asks,
// finish. One run at a time. Logs ids and states, never text.
import { setTimeout as sleep } from 'node:timers/promises'
import { type Post, SignInNeeded } from './auth.ts'
import { CAPABILITIES, ClaudeError, type Msg, runClaude } from './claude.ts'

type Claimed = {
  runId: string
  attemptId: string
  model: string
  effort: string
  /** `page`: the files for a new page, read from the repository (Lumvi 0.3+). */
  kind?: 'draft' | 'page'
  /** A page run: the GitHub repository (`owner/name`) its PR goes to. */
  repo?: string
  messages: Msg[]
}

/** Why the runner stopped. */
export type Stop = 'stopped' | 'not_paired' | 'sign_in'

/** A 401 from our routes: not paired, or a token refresh could not mend. */
class NotPaired extends Error {}

/** A review's answer is `<reply>…</reply><text>…</text>`; no `<text>`, no rewrite. */
export const rewriteOf = (answer: string) =>
  /<text>([\s\S]*?)(?:<\/text>|$)/.exec(answer)?.[1]?.trim() || null

const short = (id: string) => id.slice(0, 8)

/** Tries of one finish before the run is left to its lease. */
const STEP_TRIES = 6

export async function startRunner({
  post,
  name,
  pair,
  onPaired = async () => {},
  claude = runClaude,
  repos = {},
  log = console.log,
  signal,
  heartbeatMs = 30_000,
  pollMs = 5_000,
  retryMs = 5_000,
}: {
  post: Post
  name: string
  /** Just signed in: this heartbeat takes the pairing over. */
  pair: boolean
  /** The pairing heartbeat landed; called once. */
  onPaired?: () => Promise<void>
  claude?: typeof runClaude
  /** GitHub repository → its folder here: with any, this runner takes page runs. */
  repos?: Record<string, string>
  log?: (line: string) => void
  signal: AbortSignal
  heartbeatMs?: number
  pollMs?: number
  /** Between tries of a check or finish that hit a 5xx or a dropped line. */
  retryMs?: number
}): Promise<Stop> {
  // The halt's reason is why the runner stopped.
  const halt = new AbortController()
  const stop = AbortSignal.any([signal, halt.signal])
  /** Stops both loops on an error no retry mends; true when it did. */
  const fail = (e: unknown) => {
    const why: Stop | null =
      e instanceof NotPaired
        ? 'not_paired'
        : e instanceof SignInNeeded
          ? 'sign_in'
          : null
    if (why) halt.abort(why)
    return why !== null
  }
  let held: { runId: string; attemptId: string } | null = null
  // Asked for in every heartbeat until one is accepted: a pairing lost to a
  // network error would otherwise leave every claim refused as not_paired.
  let pairing = pair

  /** `post`, with every 401 turned into the stop it means. */
  const call: Post = async (path, body) => {
    // Every request carries the runner's stop: a stop in one loop cancels
    // what the other is waiting on (Greptile #199).
    const res = await post(path, body, stop)
    if (res.status !== 401) return res
    const { code } = (await res.json().catch(() => ({}))) as { code?: string }
    throw code === 'not_paired' ? new NotPaired() : new SignInNeeded()
  }

  const heartbeat = async () => {
    const res = await call('/api/agent/heartbeat', {
      name,
      capabilities: { ...CAPABILITIES, pages: Object.keys(repos).length > 0 },
      active: held ? [held] : [],
      ...(pairing && { pair: true }),
    })
    await res.body?.cancel()
    if (res.ok && pairing) {
      pairing = false
      await onPaired()
    } else if (!res.ok) log(`Lumvi respondeu ${res.status} ao sinal de vida.`)
  }

  const work = async (run: Claimed) => {
    const { runId, attemptId } = run
    const opts = { model: run.model, effort: run.effort, signal: stop }
    /**
     * A check or the finish: its answer, `null` when the run is no longer
     * this attempt's (409), or `undefined` for a check whose answer never
     * came.
     * A check is never sent twice: each one the server takes spends a round,
     * and its answer may be what got lost. The finish re-checks the draft
     * and repeats safely, so it is tried again on a 5xx, a dropped line or a
     * cut body while the heartbeat holds the lease (Greptile + Renato #199).
     */
    const step = async <T>(kind: 'check' | 'complete', text: string) => {
      for (let tries = 1; ; tries++) {
        let status = 0
        try {
          const res = await call(`/api/agent/runs/${runId}/${kind}`, {
            attemptId,
            text,
          })
          status = res.status
          if (status === 409) return null
          // The body is read inside the boundary: a line can drop after the
          // headers too.
          if (res.ok) return (await res.json()) as T
        } catch (e) {
          if (
            stop.aborted ||
            e instanceof NotPaired ||
            e instanceof SignInNeeded
          )
            throw e
          status = 0
        }
        if (status > 0 && status < 500) throw new Error(`${kind} ${status}`)
        if (kind === 'check') return undefined
        if (tries >= STEP_TRIES)
          throw new Error(`${kind} ${status || 'sem conexão'}`)
        await wait(retryMs)
      }
    }
    const dropped = () =>
      log(`Tarefa ${short(runId)} mudou na Lumvi; rascunho descartado.`)
    held = { runId, attemptId }
    try {
      // A page: Claude reads the repository and answers with the files;
      // Lumvi checks them and opens the PR. No review rounds.
      if (run.kind === 'page') {
        // Only the folder of the repository the PR goes to: another site's
        // code would build the page wrong (Renato #6).
        const repo = run.repo && repos[run.repo.toLowerCase()]
        if (!repo)
          throw new Error(
            `sem pasta para ${run.repo ?? 'o repositório'}: rode \`npx @lumviai/agent repo <pasta>\``,
          )
        log(`Montando a página no repositório (tarefa ${short(runId)})…`)
        const files = await claude(run.messages, { ...opts, repo })
        const done = await step<{ status: string; reason: string | null }>(
          'complete',
          files,
        )
        if (!done) return dropped()
        log(
          done.status === 'draft_ready'
            ? `Página enviada; a Lumvi abre o PR (tarefa ${short(runId)}).`
            : `A Lumvi recusou os arquivos (${done.reason}); a tarefa ${short(runId)} precisa de você.`,
        )
        return
      }
      log(`Escrevendo rascunho (tarefa ${short(runId)})…`)
      let text = await claude(run.messages, opts)
      for (;;) {
        const checked = await step<{ review: Msg[] | null }>('check', text)
        if (checked === null) return dropped()
        if (!checked?.review) break
        const { review } = checked
        log(`Revisando (tarefa ${short(runId)})…`)
        const next = rewriteOf(await claude(review, opts))
        if (!next) break
        text = next
      }
      const done = await step<{ status: string }>('complete', text)
      if (!done) return dropped()
      log(
        done.status === 'draft_ready'
          ? `Rascunho pronto (tarefa ${short(runId)}).`
          : `Rascunho enviado; a tarefa ${short(runId)} precisa de você.`,
      )
    } catch (e) {
      if (stop.aborted || fail(e)) return
      // The run is left to its lease: the card shows Interrompido and
      // "Tentar de novo" queues it again once this is fixed.
      log(
        e instanceof ClaudeError
          ? e.message
          : `Falha na tarefa ${short(runId)} (${(e as Error).message}).`,
      )
    } finally {
      held = null
    }
  }

  /** Errors a loop survives get one line; the fatal ones stop both loops. */
  const survive = (e: unknown) => {
    if (!stop.aborted && !fail(e))
      log('Sem conexão com a Lumvi; tentando de novo.')
  }
  const wait = (ms: number) =>
    sleep(ms, undefined, { signal: stop }).catch(() => {})

  // The first heartbeat pairs this machine, so it goes before any claim.
  await heartbeat().catch(survive)

  const beats = (async () => {
    while (!stop.aborted) {
      await wait(heartbeatMs)
      if (!stop.aborted) await heartbeat().catch(survive)
    }
  })()

  const polls = (async () => {
    while (!stop.aborted) {
      // Not paired yet: a claim would only be refused.
      if (pairing) {
        await wait(pollMs)
        continue
      }
      try {
        const res = await call('/api/agent/claim')
        if (res.status === 200) {
          await work((await res.json()) as Claimed)
          continue
        }
        if (res.status !== 204)
          log(`Lumvi respondeu ${res.status} ao buscar tarefas.`)
      } catch (e) {
        survive(e)
      }
      await wait(pollMs)
    }
  })()

  await Promise.all([beats, polls])
  return halt.signal.aborted ? (halt.signal.reason as Stop) : 'stopped'
}
