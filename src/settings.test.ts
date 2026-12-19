import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { githubRepoOf, loadRepos, saveRepo } from './settings.ts'

test('githubRepoOf reads https and ssh GitHub remotes, nothing else', () => {
  for (const url of [
    'https://github.com/Acme/site.git',
    'https://github.com/acme/site',
    'git@github.com:acme/site.git\n',
    'ssh://git@github.com/acme/site.git',
  ])
    assert.equal(githubRepoOf(url), 'acme/site', url)
  for (const url of ['', 'https://gitlab.com/acme/site.git', 'acme/site'])
    assert.equal(githubRepoOf(url), null, url)
})

test('a folder is saved under its GitHub origin; others are refused', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'lumvi-cfg-'))
  process.env.XDG_CONFIG_HOME = home
  t.after(() => rmSync(home, { recursive: true }))
  assert.deepEqual(await loadRepos(), {})
  assert.deepEqual(await saveRepo(join(home, 'missing')), { error: 'not_found' })
  const plain = join(home, 'plain')
  mkdirSync(plain)
  assert.deepEqual(await saveRepo(plain), { error: 'no_github' })
  const site = join(home, 'site')
  mkdirSync(site)
  execFileSync('git', ['init', '-q', site])
  execFileSync('git', ['-C', site, 'remote', 'add', 'origin', 'git@github.com:Acme/site.git'])
  assert.deepEqual(await saveRepo(site), { repo: 'acme/site', folder: site })
  assert.deepEqual(await loadRepos(), { 'acme/site': site })
  writeFileSync(join(home, 'lumvi-agent', 'settings.json'), '{"repos": 1}')
  assert.deepEqual(await loadRepos(), {})
})
