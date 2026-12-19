import assert from 'node:assert/strict'
import test from 'node:test'
import type { Post } from './auth.ts'
import { ClaudeError, type Msg } from './claude.ts'
import { rewriteOf, startRunner } from './runner.ts'

type Call = { path: string; body: Record<string, unknown> }
/** `cut`: a 200 whose body breaks off after the headers. */
type Reply = { status: number; body?: unknown; cut?: true }

const RUN = {
  runId: 'run-0001-aaaa',
  attemptId: 'att-1',
  model: 'sonnet',
  effort: 'low',
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'ctx' },
  ],
}
const REVIEW: Msg[] = [{ role: 'user', content: 'reescreva' }]

/**
 * Lumvi's runner routes as a script: each path answers from its queue, the
 * last answer repeating (heartbeat 200 and claim 204 unless given). Stops the
 * runner once `until` says so. `lines` is what the runner logged.
 */
function lumvi(
  given: Record<string, Reply[]>,
  until: (calls: Call[]) => boolean,
) {
  const routes: Record<string, Reply[]> = {
    '/api/agent/heartbeat': [{ status: 200, body: {} }],
    '/api/agent/claim': [{ status: 204 }],
    ...given,
  }
  const calls: Call[] = []
  const lines: string[] = []
  const stop = new AbortController()
  const post: Post = async (path, body = {}) => {
    calls.push({ path, body: body as Record<string, unknown> })
    const key = path.replace(/runs\/[^/]+\//, 'runs/:id/')
    const queue = routes[key] ?? [{ status: 404 }]
    const r = (queue.length > 1 ? queue.shift() : queue[0]) as Reply
    if (until(calls)) queueMicrotask(() => stop.abort())
    // Status 0: the connection drops.
    if (r.status === 0) throw new TypeError('fetch failed')
    if (r.cut) return new Response('{"rev', { status: r.status })
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
      status: r.status,
    })
  }
  const log = (line: string) => {
    lines.push(line)
  }
  return { calls, lines, log, post, signal: stop.signal, stop }
}

const fast = { heartbeatMs: 5, pollMs: 5, retryMs: 1, name: 'MacBook' }
const paths = (calls: Call[]) => calls.map((c) => c.path)
/** How many calls so far went to a path ending in `end`. */
const hits = (calls: Call[], end: string) =>
  calls.filter((c) => c.path.endsWith(end)).length

test('the first heartbeat pairs, later ones do not', async () => {
  const l = lumvi({}, (c) => hits(c, '/heartbeat') >= 2)
  assert.equal(await startRunner({ ...fast, ...l, pair: true }), 'stopped')
  const beats = l.calls.filter((c) => c.path === '/api/agent/heartbeat')
  assert.equal(beats[0]?.body.pair, true)
  assert.equal(beats[1]?.body.pair, undefined)
  assert.equal(
    l.calls[0]?.path,
    '/api/agent/heartbeat',
    'pairs before any claim',
  )
})

test('a run is written, revised once, then completed', async () => {
  const seen: Msg[][] = []
  const claude = async (m: Msg[]) => {
    seen.push(m)
    return seen.length === 1
      ? 'primeiro'
      : '<reply>ok</reply><text>segundo</text>'
  }
  const l = lumvi(
    {
      '/api/agent/claim': [{ status: 200, body: RUN }, { status: 204 }],
      '/api/agent/runs/:id/check': [
        { status: 200, body: { review: REVIEW } },
        { status: 200, body: { review: null } },
      ],
      '/api/agent/runs/:id/complete': [
        { status: 200, body: { status: 'draft_ready' } },
      ],
    },
    (c) => hits(c, '/complete') > 0,
  )
  await startRunner({ ...fast, ...l, pair: false, claude })
  assert.deepEqual(seen, [RUN.messages, REVIEW])
  const sent = l.calls.filter((c) => c.path.startsWith('/api/agent/runs/'))
  assert.deepEqual(
    sent.map((c) => [c.path, c.body.text, c.body.attemptId]),
    [
      ['/api/agent/runs/run-0001-aaaa/check', 'primeiro', 'att-1'],
      ['/api/agent/runs/run-0001-aaaa/check', 'segundo', 'att-1'],
      ['/api/agent/runs/run-0001-aaaa/complete', 'segundo', 'att-1'],
    ],
  )
})

test('a review answer with no rewrite completes the draft as it was', async () => {
  let n = 0
  const claude = async () => (n++ === 0 ? 'primeiro' : '<reply>não dá</reply>')
  const l = lumvi(
    {
      '/api/agent/claim': [{ status: 200, body: RUN }, { status: 204 }],
      '/api/agent/runs/:id/check': [{ status: 200, body: { review: REVIEW } }],
      '/api/agent/runs/:id/complete': [
        { status: 200, body: { status: 'needs_you' } },
      ],
    },
    (c) => hits(c, '/complete') > 0,
  )
  await startRunner({
    ...fast,
    ...l,
    pair: false,
    claude,
  })
  assert.equal(l.calls.at(-1)?.body.text, 'primeiro')
  assert.ok(l.lines.some((s) => s.includes('precisa de você')))
})

test('the heartbeat lists the run in hand', async () => {
  let release = () => {}
  const claude = () =>
    new Promise<string>((r) => {
      release = () => r('texto')
    })
  const l = lumvi(
    {
      '/api/agent/claim': [{ status: 200, body: RUN }, { status: 204 }],
      '/api/agent/runs/:id/check': [{ status: 200, body: { review: null } }],
      '/api/agent/runs/:id/complete': [
        { status: 200, body: { status: 'draft_ready' } },
      ],
    },
    (c) => hits(c, '/complete') > 0,
  )
  const done = startRunner({ ...fast, ...l, pair: false, claude })
  while (
    !l.calls.some(
      (c) =>
        c.path === '/api/agent/heartbeat' &&
        (c.body.active as unknown[]).length === 1,
    )
  )
    await new Promise((r) => setTimeout(r, 5))
  release()
  await done
  assert.deepEqual(
    l.calls.find(
      (c) =>
        c.path === '/api/agent/heartbeat' &&
        (c.body.active as unknown[]).length === 1,
    )?.body.active,
    [{ runId: RUN.runId, attemptId: 'att-1' }],
  )
})

test('409 on complete drops the run and polling goes on', async () => {
  const l = lumvi(
    {
      '/api/agent/claim': [{ status: 200, body: RUN }, { status: 204 }],
      '/api/agent/runs/:id/check': [{ status: 200, body: { review: null } }],
      '/api/agent/runs/:id/complete': [{ status: 409 }],
    },
    (c) => hits(c, '/claim') >= 3,
  )
  assert.equal(
    await startRunner({
      ...fast,
      ...l,
      pair: false,
      claude: async () => 'texto',
    }),
    'stopped',
  )
  assert.ok(l.lines.some((s) => s.includes('descartado')))
})

test('409 on check drops the run without completing', async () => {
  const l = lumvi(
    {
      '/api/agent/claim': [{ status: 200, body: RUN }, { status: 204 }],
      '/api/agent/runs/:id/check': [{ status: 409 }],
    },
    (c) => hits(c, '/claim') >= 2,
  )
  await startRunner({ ...fast, ...l, pair: false, claude: async () => 't' })
  assert.equal(
    l.calls.some((c) => c.path.endsWith('/complete')),
    false,
  )
})

test('not_paired stops the runner', async () => {
  const l = lumvi(
    {
      '/api/agent/heartbeat': [{ status: 401, body: { code: 'not_paired' } }],
    },
    () => false,
  )
  assert.equal(await startRunner({ ...fast, ...l, pair: false }), 'not_paired')
  assert.deepEqual(paths(l.calls), ['/api/agent/heartbeat'])
})

test('any other 401 asks to sign in again', async () => {
  const l = lumvi(
    {
      '/api/agent/claim': [{ status: 401 }],
    },
    () => false,
  )
  assert.equal(await startRunner({ ...fast, ...l, pair: false }), 'sign_in')
})

test('a Claude failure leaves the run and keeps polling', async () => {
  const l = lumvi(
    {
      '/api/agent/claim': [{ status: 200, body: RUN }, { status: 204 }],
    },
    (c) => hits(c, '/claim') >= 3,
  )
  await startRunner({
    ...fast,
    ...l,
    pair: false,
    claude: async () => {
      throw new ClaudeError('not_signed_in', 'Rode `claude` e /login.')
    },
  })
  assert.ok(l.lines.includes('Rode `claude` e /login.'))
  assert.equal(
    l.calls.some((c) => c.path.startsWith('/api/agent/runs/')),
    false,
  )
})

test('a server error or a dropped connection is logged and survived', async () => {
  let n = 0
  const lines: string[] = []
  const stop = new AbortController()
  const post: Post = async (path) => {
    if (path === '/api/agent/heartbeat') return new Response('{}')
    n++
    if (n === 1) throw new TypeError('fetch failed')
    if (n === 2) return new Response(null, { status: 500 })
    if (n === 3) return new Response(JSON.stringify(RUN), { status: 200 })
    stop.abort()
    return new Response(null, { status: 204 })
  }
  await startRunner({
    ...fast,
    post: async (path, body) => {
      if (path.endsWith('/check'))
        return new Response(JSON.stringify({ review: null }))
      if (path.endsWith('/complete')) return new Response(null, { status: 500 })
      return post(path, body)
    },
    signal: stop.signal,
    pair: false,
    claude: async () => 't',
    log: (line) => lines.push(line),
  })
  assert.ok(lines.includes('Sem conexão com a Lumvi; tentando de novo.'))
  assert.ok(lines.includes('Lumvi respondeu 500 ao buscar tarefas.'))
  assert.ok(lines.some((s) => s.includes('(complete 500)')))
})

test('stopping mid-run ends the loops at once', async () => {
  const l = lumvi(
    {
      '/api/agent/claim': [{ status: 200, body: RUN }],
    },
    () => false,
  )
  const claude = (_m: Msg[], { signal }: { signal?: AbortSignal }) =>
    new Promise<string>((_r, reject) =>
      signal?.addEventListener('abort', () =>
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
      ),
    )
  const run = startRunner({ ...fast, ...l, pair: false, claude })
  setTimeout(() => l.stop.abort(), 30)
  const started = Date.now()
  assert.equal(await run, 'stopped')
  assert.ok(Date.now() - started < 1000)
})

test('rewriteOf takes the <text> block, or null', () => {
  assert.equal(rewriteOf('<reply>a</reply><text> b </text>'), 'b')
  assert.equal(rewriteOf('<reply>a</reply><text>cortado'), 'cortado')
  assert.equal(rewriteOf('<reply>a</reply>'), null)
  assert.equal(rewriteOf('<text></text>'), null)
})

test('a failed pairing heartbeat is retried with pair, and nothing is claimed before', async () => {
  const l = lumvi(
    {
      '/api/agent/heartbeat': [{ status: 503 }, { status: 200, body: {} }],
    },
    (c) => hits(c, '/claim') >= 1,
  )
  await startRunner({ ...fast, ...l, pair: true })
  const beats = l.calls.filter((c) => c.path === '/api/agent/heartbeat')
  assert.equal(beats[0]?.body.pair, true)
  assert.equal(beats[1]?.body.pair, true)
  // No claim until a heartbeat has paired this machine.
  assert.deepEqual(paths(l.calls).slice(0, 3), [
    '/api/agent/heartbeat',
    '/api/agent/heartbeat',
    '/api/agent/claim',
  ])
})

for (const [lost, reply] of [
  ['a 5xx', { status: 503 }],
  ['a dropped connection', { status: 0 }],
  ['a body cut after its headers', { status: 200, cut: true }],
] as const)
  test(`${lost} on check is not replayed: the draft goes to the finish`, async () => {
    let wrote = 0
    const l = lumvi(
      {
        '/api/agent/claim': [{ status: 200, body: RUN }, { status: 204 }],
        '/api/agent/runs/:id/check': [reply],
        '/api/agent/runs/:id/complete': [
          { status: 200, body: { status: 'needs_you' } },
        ],
      },
      (c) => hits(c, '/complete') >= 1,
    )
    await startRunner({
      ...fast,
      ...l,
      pair: false,
      claude: async () => {
        wrote++
        return 'texto'
      },
    })
    assert.equal(wrote, 1, 'Claude wrote once')
    // Each check the server takes spends a round: one that may have landed
    // is never sent again (Renato #199).
    assert.equal(hits(l.calls, '/check'), 1)
    assert.equal(l.calls.at(-1)?.body.text, 'texto')
  })

test('the finish is retried through a 5xx, a dropped line and a cut body', async () => {
  const l = lumvi(
    {
      '/api/agent/claim': [{ status: 200, body: RUN }, { status: 204 }],
      '/api/agent/runs/:id/check': [{ status: 200, body: { review: null } }],
      '/api/agent/runs/:id/complete': [
        { status: 502 },
        { status: 0 },
        { status: 200, cut: true },
        { status: 200, body: { status: 'draft_ready' } },
      ],
    },
    (c) => hits(c, '/complete') >= 4,
  )
  await startRunner({ ...fast, ...l, pair: false, claude: async () => 'texto' })
  assert.equal(hits(l.calls, '/complete'), 4)
  assert.ok(l.lines.some((line) => line.startsWith('Rascunho pronto')))
})

test('a stop cancels a request still in flight', {
  timeout: 2000,
}, async () => {
  let beats = 0
  const post: Post = (path, _body, signal) => {
    if (path === '/api/agent/heartbeat')
      return Promise.resolve(
        ++beats === 1
          ? new Response('{}')
          : new Response(JSON.stringify({ code: 'not_paired' }), {
              status: 401,
            }),
      )
    // The claim hangs until its request is cancelled.
    return new Promise((_r, reject) =>
      signal?.addEventListener('abort', () =>
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
      ),
    )
  }
  const res = await startRunner({
    ...fast,
    post,
    pair: false,
    signal: new AbortController().signal,
    log: () => {},
  })
  assert.equal(res, 'not_paired')
})

test('a pairing heartbeat that lands is reported once', async () => {
  let paired = 0
  const l = lumvi(
    {
      '/api/agent/heartbeat': [{ status: 503 }, { status: 200, body: {} }],
    },
    (c) => hits(c, '/heartbeat') >= 3,
  )
  await startRunner({
    ...fast,
    ...l,
    pair: true,
    onPaired: async () => {
      paired++
    },
  })
  assert.equal(paired, 1)
})

test('a finish refused (4xx) or out of tries leaves the run to its lease', async () => {
  for (const [replies, line] of [
    [[{ status: 400 }], '(complete 400)'],
    [[{ status: 0 }], '(complete sem conexão)'],
  ] as const) {
    const l = lumvi(
      {
        '/api/agent/claim': [{ status: 200, body: RUN }, { status: 204 }],
        '/api/agent/runs/:id/check': [{ status: 200, body: { review: null } }],
        '/api/agent/runs/:id/complete': [...replies],
      },
      (c) => hits(c, '/claim') >= 2,
    )
    await startRunner({ ...fast, ...l, pair: false, claude: async () => 't' })
    assert.ok(
      l.lines.some((s) => s.includes(line)),
      line,
    )
    assert.equal(hits(l.calls, '/complete'), replies[0].status === 400 ? 1 : 6)
  }
})

test('not_paired during the finish stops at once, without retrying', async () => {
  const l = lumvi(
    {
      '/api/agent/claim': [{ status: 200, body: RUN }],
      '/api/agent/runs/:id/check': [{ status: 200, body: { review: null } }],
      '/api/agent/runs/:id/complete': [
        { status: 401, body: { code: 'not_paired' } },
      ],
    },
    () => false,
  )
  assert.equal(
    await startRunner({ ...fast, ...l, pair: false, claude: async () => 't' }),
    'not_paired',
  )
  assert.equal(hits(l.calls, '/complete'), 1)
})

test('a page run reads the repository and sends the files straight to complete', async () => {
  const seen: { repo?: string }[] = []
  const claude = async (_m: Msg[], o: { repo?: string }) => {
    seen.push(o)
    return '{"files":[]}'
  }
  const page = { ...RUN, kind: 'page', repo: 'Acme/Site' }
  const l = lumvi(
    {
      '/api/agent/claim': [{ status: 200, body: page }, { status: 204 }],
      '/api/agent/runs/:id/complete': [
        { status: 200, body: { status: 'needs_you', reason: 'bad_files' } },
      ],
    },
    (c) => hits(c, '/complete') > 0,
  )
  await startRunner({
    ...fast,
    ...l,
    pair: false,
    claude,
    repos: { 'acme/site': '/site' },
  })
  assert.equal(seen[0]?.repo, '/site')
  assert.equal(hits(l.calls, '/check'), 0)
  const done = l.calls.find((c) => c.path.endsWith('/complete'))
  assert.equal(done?.body.text, '{"files":[]}')
  assert.match(l.lines.join('\n'), /recusou os arquivos \(bad_files\)/)
  // The heartbeat says it takes pages, with a folder only.
  const beat = l.calls.find((c) => c.path === '/api/agent/heartbeat')
  assert.equal(
    (beat?.body.capabilities as { pages?: boolean } | undefined)?.pages,
    true,
  )
})

test('a page run opens its PR; without a folder it is left to its lease', async () => {
  const page = { ...RUN, kind: 'page', repo: 'Acme/Site' }
  const ok = lumvi(
    {
      '/api/agent/claim': [{ status: 200, body: page }, { status: 204 }],
      '/api/agent/runs/:id/complete': [
        { status: 200, body: { status: 'draft_ready', reason: null } },
      ],
    },
    (c) => hits(c, '/complete') > 0,
  )
  await startRunner({
    ...fast,
    ...ok,
    pair: false,
    claude: async () => '{"files":[]}',
    repos: { 'acme/site': '/site' },
  })
  assert.match(ok.lines.join('\n'), /a Lumvi abre o PR/)

  const bare = lumvi(
    { '/api/agent/claim': [{ status: 200, body: page }, { status: 204 }] },
    (c) => hits(c, '/claim') > 1,
  )
  await startRunner({
    ...fast,
    ...bare,
    pair: false,
    claude: async () => 'x',
  })
  assert.equal(hits(bare.calls, '/complete'), 0)
  assert.match(bare.lines.join('\n'), /sem pasta para Acme\/Site/)
  const beat = bare.calls.find((c) => c.path === '/api/agent/heartbeat')
  assert.equal(
    (beat?.body.capabilities as { pages?: boolean } | undefined)?.pages,
    false,
  )
})

test("a page run for another site's repository never reads this folder", async () => {
  let ran = 0
  const other = { ...RUN, kind: 'page', repo: 'beta/www' }
  const l = lumvi(
    { '/api/agent/claim': [{ status: 200, body: other }, { status: 204 }] },
    (c) => hits(c, '/claim') > 1,
  )
  await startRunner({
    ...fast,
    ...l,
    pair: false,
    claude: async () => {
      ran++
      return 'x'
    },
    repos: { 'acme/site': '/site' },
  })
  assert.equal(ran, 0)
  assert.equal(hits(l.calls, '/complete'), 0)
  assert.match(l.lines.join('\n'), /sem pasta para beta\/www/)
})
