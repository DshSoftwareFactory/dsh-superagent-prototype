/**
 * How the GitHub Source tells its repositories apart: the only place that builds and reads Thread ids, KV names and references
 * that name one. Also imported by the web panel, so it must not import Node-only modules.
 */
import { sameName } from '../infra/text.ts'
import type { SetupProblem } from '../setup.ts'

/**
 * A repository on the Source's list. `key` names it in stored records: empty for the first one an installation resolved,
 * whose Issues and pull requests keep bare numbers (`github:12`), and `owner/name` in lower case for the others
 * (`github:owner/name#12`). It follows GitHub's numeric id, so a rename or another default repository moves no record.
 */
export interface Repository { name: string; key: string; problem?: SetupProblem }
/** What is known about the repositories resolved before, by GitHub's numeric id. */
export type KnownRepositories = Record<string, { key: string; name: string }>
/** An Issue or pull request of a repository on the list; `id` is its Thread's. */
export interface Located { repository: Repository; number: number; id: string }

/** Stands for the first repository where a record names none. */
export const FIRST: Repository = { name: '', key: '' }
export const threadId = (repository: Pick<Repository, 'key'>, number: number): string => repository.key ? `${repository.key}#${number}` : String(number)
/** A branch name holds no colon, so the repository's key cannot be mistaken for a part of it. */
export const ciThreadId = (repository: Pick<Repository, 'key'>, branch: string): string => `ci:${repository.key ? `${repository.key}:` : ''}${branch}`
/** What to record beside a number, the key; the first repository's goes without, as it did when it was the only one. */
export const recorded = (repository: Repository): { repository?: string } => repository.key ? { repository: repository.key } : {}
/** An Issue or pull request as people read it, such as `#12` or `always-on#12`. */
export const shortName = (repository: Repository, number: number): string => `${repository.key ? repository.name.split('/').at(-1) : ''}#${number}`

/** Reads a Thread id of an Issue or pull request: `12` or `owner/name#12`. */
export function parseThreadId(id: string): { key: string; number: number } | undefined {
  const match = /^(?:([^\s/#]+\/[^\s/#]+)#)?([1-9]\d*)$/.exec(id)
  return match ? { key: match[1] ?? '', number: Number(match[2]) } : undefined
}
/** The repository a record is of (see `recorded`), the first one when it names none; undefined once it left the list. */
export const repositoryOf = (repositories: readonly Repository[], key?: unknown): Repository | undefined =>
  repositories.find(item => item.key === (typeof key === 'string' ? key : ''))
/** The repository GitHub calls `name` now. A key is no name: after a rename another repository may have taken the old one. */
export const repositoryNamed = (repositories: readonly Repository[], name: string): Repository | undefined =>
  repositories.find(item => sameName(item.name, name))
/** The repository a model or a person means, by its name or, as Thread keys and cards give it, its key. */
export const repositoryMeant = (repositories: readonly Repository[], text: string): Repository | undefined => text
  ? repositoryNamed(repositories, text) ?? repositoryOf(repositories, text.toLowerCase()) : undefined
export const notListed = (what = 'The repository'): string => `${what} is not on the GitHub Source's list`
/** The Issue or pull request of a Thread; undefined when its repository is not on the list. */
export function locate(repositories: readonly Repository[], id: string): Located | undefined {
  const parsed = parseThreadId(id)
  const repository = parsed && repositories.find(item => item.key === parsed.key)
  return repository && { repository, number: parsed.number, id }
}
/**
 * Resolves a reference a model wrote, `12` or `owner/name#12`. A bare number means the first repository, so it is refused
 * where the work is in another one, `home`.
 * @throws when the reference is no number, is ambiguous, or names a repository that is not on the list.
 */
export function referenced(repositories: readonly Repository[], reference: string, home?: Repository): Located {
  const parsed = parseThreadId(reference)
  if (!parsed) throw new Error('Name an Issue or pull request by its number, or as <owner>/<name>#<number>')
  // A Thread key holds the repository's key, which goes before a name another one may have taken since.
  const repository = repositoryOf(repositories, parsed.key.toLowerCase()) ?? repositoryNamed(repositories, parsed.key)
  if (!parsed.key && home?.key) {
    throw new Error(`#${parsed.number} is ambiguous here: write ${home.name}#${parsed.number}${repository ? ` or ${repository.name}#${parsed.number}` : ''}`)
  }
  if (!repository) throw new Error(`${notListed(parsed.key || 'The first repository')}: ${repositories.map(item => item.name).join(', ')}`)
  return { repository, number: parsed.number, id: threadId(repository, parsed.number) }
}
/**
 * Gives each resolved repository its key: the one it had before, by its numeric id, none for the first repository ever
 * resolved, else its name. A name that another repository had before, such as after a rename, gets its id added.
 */
export function withKeys(found: readonly { id: number; name: string }[], known: KnownRepositories): KnownRepositories {
  const next = { ...known }
  for (const { id, name } of found) {
    const named = name.toLowerCase()
    const taken = Object.entries(next).some(([other, item]) => other !== String(id) && item.key === named)
    const key = next[id]?.key ?? (!Object.keys(next).length ? '' : taken ? `${named}~${id}` : named)
    next[id] = { key, name }
  }
  return next
}
