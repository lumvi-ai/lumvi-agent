import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadRepo, saveRepo } from './settings.ts'

test('the repository folder is saved whole, read back, and only a folder', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'lumvi-cfg-'))
  process.env.XDG_CONFIG_HOME = home
  t.after(() => rmSync(home, { recursive: true }))
  assert.equal(await loadRepo(), null)
  assert.equal(await saveRepo(join(home, 'missing')), null)
  const file = join(home, 'a-file')
  writeFileSync(file, '')
  assert.equal(await saveRepo(file), null)
  assert.equal(await saveRepo(home), home)
  assert.equal(await loadRepo(), home)
  writeFileSync(join(home, 'lumvi-agent', 'settings.json'), '{"repo": 1}')
  assert.equal(await loadRepo(), null)
})
