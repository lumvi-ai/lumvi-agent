#!/usr/bin/env node
// The `lumvi-agent` command: main() with the real process around it.
import { main } from './cli.ts'

const stop = new AbortController()
// First Ctrl+C stops the runner (and kills a running `claude`); anything
// still busy after 2 s, or a second Ctrl+C, ends the process.
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => {
    if (stop.signal.aborted) process.exit(130)
    stop.abort()
    setTimeout(() => process.exit(130), 2000).unref()
  })
main(process.argv.slice(2), { signal: stop.signal }).then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  },
)
