// What this computer keeps besides the sign-in: the site repositories' folders,
// where Claude reads how pages are built for a page run. Each folder is kept
// under its GitHub repository (`owner/name`, from its `origin`), so a page run
// reads only the folder of the repository its PR goes to (Renato #6).
import { execFile } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { configDir } from './auth.ts'

const run = promisify(execFile)
const file = () => join(configDir(), 'settings.json')

/** GitHub repository → folder on this computer. */
export type Repos = Record<string, string>

/** `owner/name` of a GitHub remote URL (https or ssh), lowercased; null otherwise. */
export const githubRepoOf = (url: string) =>
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/
    .exec(url.trim())?.[1]
    ?.toLowerCase() ?? null

/** The folders set with `lumvi-agent repo`. */
export async function loadRepos(): Promise<Repos> {
  try {
    const { repos } = JSON.parse(await readFile(file(), 'utf8'))
    return repos && typeof repos === 'object' ? repos : {}
  } catch {
    return {}
  }
}

/**
 * Saves `path` under the GitHub repository its `origin` points to. Null and
 * why when it is not a folder, or has no GitHub origin.
 */
export async function saveRepo(
  path: string,
): Promise<{ repo: string; folder: string } | { error: 'not_found' | 'no_github' }> {
  const folder = resolve(path)
  const found = await stat(folder).catch(() => null)
  if (!found?.isDirectory()) return { error: 'not_found' }
  const origin = await run('git', ['-C', folder, 'remote', 'get-url', 'origin'])
    .then((r) => r.stdout)
    .catch(() => '')
  const repo = githubRepoOf(origin)
  if (!repo) return { error: 'no_github' }
  const repos = { ...(await loadRepos()), [repo]: folder }
  await mkdir(configDir(), { recursive: true, mode: 0o700 })
  await writeFile(file(), JSON.stringify({ repos }, null, 2), { mode: 0o600 })
  return { repo, folder }
}
