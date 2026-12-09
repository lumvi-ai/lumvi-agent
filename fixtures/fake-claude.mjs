#!/usr/bin/env node
// Stands in for `claude` in the tests (here, not in test/: node --test runs
// every file under a test/ folder). FAKE_CLAUDE picks the behaviour; the
// default echoes what it was given as the result, as JSON.
import { readFileSync } from 'node:fs'

const mode = process.env.FAKE_CLAUDE ?? 'echo'
if (process.argv[2] === '--version') {
  if (mode === 'broken') process.exit(1)
  console.log('9.9.9 (Claude Code)')
  process.exit(0)
}
const stdin = readFileSync(0, 'utf8')
if (mode === 'signed_out') {
  console.log(
    JSON.stringify({
      is_error: true,
      result: 'Invalid API key · Please run /login',
    }),
  )
  process.exit(1)
}
if (mode === 'error') {
  console.log(JSON.stringify({ is_error: true, result: 'Overloaded' }))
  process.exit(1)
}
if (mode === 'slow') setTimeout(() => {}, 60_000)
else
  console.log(
    JSON.stringify({
      type: 'result',
      is_error: false,
      result: JSON.stringify({
        argv: process.argv.slice(2),
        stdin,
        cwd: process.cwd(),
      }),
    }),
  )
