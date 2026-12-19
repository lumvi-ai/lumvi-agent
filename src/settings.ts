// What this computer keeps besides the sign-in: the folder of the site's
// repository, where Claude reads how pages are built for a page run.
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { configDir } from './auth.ts'

const file = () => join(configDir(), 'settings.json')

/** The repository folder set with `lumvi-agent repo`, or null. */
export async function loadRepo(): Promise<string | null> {
  try {
    const { repo } = JSON.parse(await readFile(file(), 'utf8'))
    return typeof repo === 'string' ? repo : null
  } catch {
    return null
  }
}

/** Saves `path` as the repository folder; null when it is not a folder. */
export async function saveRepo(path: string): Promise<string | null> {
  const repo = resolve(path)
  const found = await stat(repo).catch(() => null)
  if (!found?.isDirectory()) return null
  await mkdir(configDir(), { recursive: true, mode: 0o700 })
  await writeFile(file(), JSON.stringify({ repo }, null, 2), { mode: 0o600 })
  return repo
}
