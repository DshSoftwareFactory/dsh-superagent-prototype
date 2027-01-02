/**
 * How the GitHub Source tells its repositories apart: the only place that builds and reads Thread ids, KV names and references
 * that name one. Also imported by the web panel, so it must not import Node-only modules.
 */
import { sameName } from '../infra/text.ts'
import type { SetupProblem } from '../setup.ts'

/**
 * A repository on the Source's list. `key` names it in every stored record, such as the Thread `github:owner/name#12`: the
 * name it had when first resolved, in lower case. It follows GitHub's numeric id, so a rename moves no record.
 */
export interface Repository { name: string; key: string; problem?: SetupProblem }
/** What is known about the repositories resolved before, by GitHub's numeric id. */
export type KnownRepositories = Record<string, { key: string; name: string }>
/** An Issue or pull request of a repository on the list; `id` is its Thread's. */
export interface Located { repository: Repository; number: number; id: string }

export const threadId = (repository: Pick<Repository, 'key'>, number: number): string => `${repository.key}#${number}`
/** A branch name holds no colon, so the repository's key cannot be mistaken for a part of it. */
export const ciThreadId = (repository: Pick<Repository, 'key'>, branch: string): string => `ci:${repository.key}:${branch}`
/** An Issue or pull request as people read it, such as `always-on#12`. */
export const shortName = (repository: Pick<Repository, 'name'>, number: number): string => `${repository.name.split('/').at(-1)}#${number}`

/** Reads a Thread id of an Issue or pull request, `owner/name#12`. */
export function parseThreadId(id: string): { key: string; number: number } | undefined {
  const match = /^([^\s/#]+\/[^\s/#]+)#([1-9]\d*)$/.exec(id)
  return match ? { key: match[1]!, number: Number(match[2]) } : undefined
}
/** The repository a record names by its key; undefined once it left the list. */
export const repositoryOf = (repositories: readonly Repository[], key: unknown): Repository | undefined =>
  repositories.find(item => item.key === key)
/** The repository GitHub calls `name` now. A key is no name: after a rename another repository may have taken the old one. */
export const repositoryNamed = (repositories: readonly Repository[], name: string): Repository | undefined =>
  repositories.find(item => sameName(item.name, name))
/** The repository a model or a person means, by its name or, as Thread keys and cards give it, its key. */
export const repositoryMeant = (repositories: readonly Repository[], text: string): Repository | undefined => text
  ? repositoryNamed(repositories, text) ?? repositoryOf(repositories, text.toLowerCase()) : undefined
/** Whether the agent can push to the repository, as the last start found it; one GitHub did not answer for may work by now. */
export const writable = ({ problem }: Repository): boolean => problem?.code !== 'repositoryReadOnly' && problem?.code !== 'repositoryArchived'
/** The repository a bare number means: the one the reader works in, else the only one on the list. */
export const homeOf = (repositories: readonly Repository[], home?: Repository): Repository | undefined =>
  home ?? (repositories.length === 1 ? repositories[0] : undefined)
export const notListed = (what = 'The repository'): string => `${what} is not on the GitHub Source's list`
/** The Issue or pull request of a Thread; undefined when its repository is not on the list. */
export function locate(repositories: readonly Repository[], id: string): Located | undefined {
  const parsed = parseThreadId(id)
  const repository = parsed && repositoryOf(repositories, parsed.key)
  return repository && { repository, number: parsed.number, id }
}
/**
 * Resolves a reference a worker wrote: `owner/name#12`, or `12` in the repository its ticket works in, `home`.
 * @throws when the reference is neither, or names a repository that is not on the list.
 */
export function referenced(repositories: readonly Repository[], reference: string, home: Repository): Located {
  const parsed = /^[1-9]\d*$/.test(reference) ? { key: home.key, number: Number(reference) } : parseThreadId(reference)
  if (!parsed) throw new Error('Name an Issue or pull request by its number, or as <owner>/<name>#<number>')
  // A Thread key holds the repository's key, which goes before a name another one may have taken since.
  const repository = repositoryOf(repositories, parsed.key.toLowerCase()) ?? repositoryNamed(repositories, parsed.key)
  if (!repository) throw new Error(`${notListed(parsed.key)}: ${repositories.map(item => item.name).join(', ')}`)
  return { repository, number: parsed.number, id: threadId(repository, parsed.number) }
}
/**
 * Gives each resolved repository its key: the one it had before, by its numeric id, else its name. A name that another
 * repository had before, such as after a rename, gets its id added.
 */
export function withKeys(found: readonly { id: number; name: string }[], known: KnownRepositories): KnownRepositories {
  const next = { ...known }
  for (const { id, name } of found) {
    const named = name.toLowerCase()
    const taken = Object.entries(next).some(([other, item]) => other !== String(id) && item.key === named)
    const key = next[id]?.key ?? (taken ? `${named}~${id}` : named)
    next[id] = { key, name }
  }
  return next
}
