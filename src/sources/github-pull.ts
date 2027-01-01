/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, liveTicket, UserError, waitsOnly, type Follow, type OutboundMessage, type ThreadFact, type Ticket, type Trigger } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { locate, parseThreadId, repositoryOf, shortName, threadId, writable, type Located, type Repository } from './github-repository.ts'
import { githubPage, SOURCE, UserSchema } from './github-trigger.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(), updated_at: z.string().nullish(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
})
export type Pull = z.infer<typeof PullSchema> & { number: number; repository: Repository }
export const readPull = async (ctx: SourceContext, { repository, number }: Pick<Located, 'repository' | 'number'>, signal?: AbortSignal): Promise<Pull> =>
  ({ ...await ctx.commands.for(repository.name).withSignal(signal).api(PullSchema, `pulls/${number}`), number, repository })
/** The id of a PR's Thread, which names the PR among those of every repository. */
export const pullId = (pr: Pick<Pull, 'number' | 'repository'>): string => threadId(pr.repository, pr.number)
const pullOfThread = (thread: string) => thread.startsWith(`${SOURCE}:`) ? parseThreadId(thread.slice(SOURCE.length + 1)) : undefined
/** The Thread ids of the PRs a ticket follows, or of those still open. */
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): string[] =>
  (ticket.follows ?? []).filter(item => (!open || !item.closed) && pullOfThread(item.thread)).map(item => item.thread.slice(SOURCE.length + 1))
/** What a PR is to its ticket: its result, whose merge ends the ticket, or a prerequisite, whose merge lets the ticket go on. */
export type PullRole = 'deliverable' | 'prerequisite'
const deliverables = (ticket: Pick<Ticket, 'follows'>): Pick<Ticket, 'follows'> =>
  ({ follows: (ticket.follows ?? []).filter(item => !item.prerequisite) })
/** The PR a ticket is shown by: the latest open one, else the latest, of its deliverables before its prerequisites. */
export const pullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => {
  const id = [deliverables(ticket), ticket].flatMap(item => pullsOf(item, true).at(-1) ?? pullsOf(item).at(-1) ?? [])[0]
  return id === undefined ? undefined : parseThreadId(id)?.number
}
/** Every PR a ticket follows, with its repository's key, its role and its state. */
export const pullRequests = (ticket: Pick<Ticket, 'follows'>):
  { repository: string; number: number; role: PullRole; state: 'open' | 'merged' | 'closed' }[] => (ticket.follows ?? []).flatMap(item => {
  const pull = pullOfThread(item.thread)
  return pull ? [{ repository: pull.key, number: pull.number, role: item.prerequisite ? 'prerequisite' as const : 'deliverable' as const,
    state: item.closed?.outcome ?? 'open' as const }] : []
})
/** The tickets with a part in an open PR, rather than only waiting for it. */
const workingOn = (ctx: SourceContext, id: string): Ticket[] =>
  ctx.tickets.open().filter(ticket => pullsOf({ follows: ticket.follows?.filter(item => !waitsOnly(item)) ?? [] }, true).includes(id))
/** True when no open ticket has a part in the PR, so only its end matters. */
export const onlyAwaited = (ctx: SourceContext, id: string): boolean => !workingOn(ctx, id).length
/** True when the PR was opened by the agent account from a branch in the PR's own repository (not a fork). */
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null; repository: Repository },
  deployment: Pick<Deployment, 'github'>): boolean => sameName(pr.user.login, deployment.github.login)
  && sameName(pr.head?.repo?.full_name ?? '', pr.repository.name)
/** The repository of a GitHub Trigger; undefined for another Source's Trigger and for a repository that left the list. */
export const triggerRepository = (repositories: readonly Repository[], trigger?: Pick<Trigger, 'source' | 'meta'>): Repository | undefined =>
  trigger?.source === SOURCE ? repositoryOf(repositories, trigger.meta.repository) : undefined
/**
 * The repository a Trigger is about: a GitHub Trigger's own, and the default one for another Source's.
 * @throws UserError when a GitHub Trigger's repository left the list: nothing may be read or done for it somewhere else.
 */
export function requestRepository(repositories: readonly Repository[], trigger?: Pick<Trigger, 'source' | 'meta'>): Repository {
  const repository = trigger?.source === SOURCE ? triggerRepository(repositories, trigger) : repositories[0]
  if (!repository) throw new UserError('repositoryNotListed')
  return repository
}
/**
 * The repository, which a ticket is to change.
 * @throws UserError when the agent cannot push there.
 */
export function pushable(repository: Repository): Repository {
  if (!writable(repository)) throw new UserError('repositoryNotWritable', { repository: repository.name })
  return repository
}
/**
 * The repository work on a Trigger belongs in: the one the main Session named, by its key, else the request's (see `requestRepository`).
 * @throws UserError also when the agent cannot push there.
 */
export const workRepository = (repositories: readonly Repository[], trigger?: Pick<Trigger, 'source' | 'meta'>, named?: string): Repository =>
  pushable(repositoryOf(repositories, named) ?? requestRepository(repositories, trigger))
/**
 * The repository a ticket works in, which its accept recorded; undefined once it left the list, when the ticket may change
 * nothing any more.
 */
export const ticketRepository = ({ deployment }: Pick<SourceContext, 'deployment'>, ticket: Pick<Ticket, 'execution'>): Repository | undefined =>
  repositoryOf(deployment.repositories, ticket.execution?.repository)
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `superagent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

const elsewhere = (ticket: Ticket, pr: Pull): boolean => ticket.execution?.repository !== pr.repository.key
/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on the ticket's branch, enforcing that one PR binds to at most one open ticket.
 * As a prerequisite, any other PR may be bound too, by several tickets: they only wait for it (see `Follow.prerequisite`).
 * @param role - what the PR is to the ticket, also once it closed; omitted, it keeps its role, and a new one is a deliverable in the ticket's
 * repository and a prerequisite in any other, where its merge rarely completes the request.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull, role?: PullRole): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const id = pullId(pr), thread = { source: SOURCE, id }
  const started = source?.source === SOURCE && source.meta.isPr === true && source.threads[0]?.id === id
  const opened = agentPull(pr, ctx.deployment) && ticketBranch(ticket, pr.head.ref)
  const follow = ticket.follows?.find(item => item.thread === `${SOURCE}:${id}`)
  const prerequisite = role ? role === 'prerequisite' : follow ? !!follow.prerequisite : opened && !started && elsewhere(ticket, pr)
  if (!started && !opened && !prerequisite) {
    const { login } = ctx.deployment.github
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME, or pr_role prerequisite to wait for someone else's PR; omit pr_number when no PR exists`
  }
  if (opened || !prerequisite) {
    const owner = workingOn(ctx, id)[0]
    if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  }
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pr, opened, prerequisite)
  else if (follow) ctx.tickets.setPrerequisite(ticketId, thread, prerequisite)
  return undefined
}
/**
 * What a worker should know about the open PR it just reported (see `claimPull`), which the report does not refuse: that only
 * the end of a prerequisite by its own account reaches it, as its branch is not the ticket's, or that a deliverable which was
 * a prerequisite before (`was`) still leaves the Issue the ticket started on open.
 */
export function claimNote(ctx: SourceContext, ticketId: string, pr: Pull, was?: PullRole): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  const follow = ticket?.follows?.find(item => item.thread === `${SOURCE}:${pullId(pr)}`)
  if (!ticket || !follow || pr.state !== 'open') return undefined
  if (waitsOnly(follow)) {
    return agentPull(pr, ctx.deployment) && !ticketBranch(ticket, pr.head.ref) ? 'Only the end of this PR reaches you, not its reviews or CI, since its branch is not this ticket\'s. '
      + `If you opened it for this ticket, open it again from a branch whose last path segment is ${ticket.execution?.name}, such as prep/${ticket.execution?.name}, and report that one` : undefined
  }
  const issue = originIssue(ctx, ticket)
  return was === 'prerequisite' && !follow.prerequisite && issue && leavesOpen(pr, issue)
    ? `Its description refers to ${issueName(issue, pr.repository)} without closing it: if its merge completes that Issue, write Closes ${issueName(issue, pr.repository)} there instead` : undefined
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already has another open PR as its
 * deliverable (which only the Executor's report changes); one in another repository than the ticket's is a prerequisite beside it.
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull): Promise<boolean> {
  const ended = pr.state === 'closed' || !!pr.merged
  if (ended) closePull(ctx, pr)
  else {
    const candidates = agentPull(pr, ctx.deployment) ? ctx.tickets.open().filter(ticket => ticketBranch(ticket, pr.head.ref)) : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    const id = pullId(pr)
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => item.thread === `${SOURCE}:${id}` && item.closed)
    if (ticket && (reopened || elsewhere(ticket, pr)
      || pullsOf(deliverables(ticket), true).every(open => open === id))) claimPull(ctx, ticket.id, pr)
  }
  ctx.threads.describe(`github:${pullId(pr)}`, { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  return ended
}
/** The Issue an open ticket started on: its origin Trigger came from a GitHub Issue or one of its comments, not from a PR. */
export function originIssue(ctx: Pick<SourceContext, 'triggers' | 'deployment'>, ticket: Pick<Ticket, 'origin'>): Located | undefined {
  const trigger = ctx.triggers.get(ticket.origin.triggerId)
  return trigger?.source === SOURCE && trigger.meta.isPr === false ? locate(ctx.deployment.repositories, trigger.threads[0]?.id ?? '') : undefined
}
type IssueRef = Pick<Located, 'repository' | 'number'>
/** The Issue as written in a PR of `repository`: `#n` in the Issue's own one, `owner/name#n` in any other. */
const issueName = ({ repository: { key, name }, number }: IssueRef, repository: Repository): string => `${key === repository.key ? '' : name}#${number}`
/** Matches the Issue as a PR's body in `repository` may name it: as `issueName` does, by `owner/name#n`, or by its URL. Another repository's Issue with the same number is another Issue. */
function issueReference({ repository: { key, name }, number }: IssueRef, repository: Repository): string {
  const named = escapeRegExp(name)
  return `(?:(?:${named})${key === repository.key ? '?' : ''}#${number}(?!\\d)|https://github\\.com/${named}/issues/${number}(?!\\d))`
}
const CLOSING = '\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\b\\s*:?\\s*'
const closes = (body: string, issue: IssueRef, repository: Repository): boolean => new RegExp(CLOSING + issueReference(issue, repository), 'i').test(body)
/** Whether a PR's body says with `Refs #n` or `Part of #n`, and no closing keyword, that it resolves the Issue only in part. */
const leavesOpen = ({ body, repository }: Pick<Pull, 'body' | 'repository'>, issue: IssueRef): boolean => !closes(body ?? '', issue, repository)
  && new RegExp(`\\b(?:refs?|part of)\\b\\s*:?\\s*${issueReference(issue, repository)}`, 'i').test(body ?? '')
/**
 * The PR's body with a line appended that closes the Issue, so merging the PR into the default branch does; undefined
 * when the body already names the Issue with a GitHub closing keyword (see `issueReference`), or opts out (see `leavesOpen`).
 */
export function closingBody(pr: Pick<Pull, 'body' | 'repository'>, issue: IssueRef): string | undefined {
  const text = pr.body ?? ''
  if (closes(text, issue, pr.repository) || leavesOpen(pr, issue)) return undefined
  return `${text.trimEnd()}${text.trim() ? '\n\n' : ''}Closes ${issueName(issue, pr.repository)}`
}
/** A prerequisite's body whose closing references to the Issue, anywhere in it, became `Part of`; undefined without one. */
function partialBody({ body, repository }: Pull, issue: IssueRef): string | undefined {
  const text = body ?? '', partial = text.replace(new RegExp(`${CLOSING}(${issueReference(issue, repository)})`, 'gi'), 'Part of $1')
  return partial === text ? undefined : partial
}
/**
 * Links an open PR the agent opened for a ticket to the Issue the ticket started on, by appending `Closes #<issue>` to its
 * description when it lacks a closing reference (see `closingBody`). The merge of a prerequisite must not close the Issue, so
 * closing references become `Part of #<issue>` there. Idempotent: polled with the ticket's PRs every round.
 * @returns whether the PR description was changed.
 */
export async function linkOriginIssue(ctx: SourceContext, pr: Pull, signal?: AbortSignal): Promise<boolean> {
  if (pr.state !== 'open' || pr.merged || !agentPull(pr, ctx.deployment)) return false
  const thread = `${SOURCE}:${pullId(pr)}`
  const own = (item: Ticket) => item.follows?.find(follow => follow.thread === thread && follow.own && !follow.closed)
  const ticket = ctx.tickets.open().find(own)
  const issue = ticket && originIssue(ctx, ticket)
  if (!issue) return false
  const { repository } = pr
  const body = (own(ticket)!.prerequisite ? partialBody : closingBody)(pr, issue)
  if (body === undefined) return false
  await ctx.commands.for(repository.name).withSignal(signal).api(z.unknown(), `pulls/${pr.number}`, '--method', 'PATCH', '-f', `body=${body}`)
  return true
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean, prerequisite: boolean): void {
  const at = { repository: pr.repository, number: pr.number, id: pullId(pr) }
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: at.id }, own, prerequisite)
    ctx.threads.patch(`github:${at.id}`, { number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login })
    // A PR the ticket only waits for is not polled as a Thread, which names the others.
    if (prerequisite && !own && pr.title) nameThread(ctx, at, pr.title)
  })
}
export function nameThread(ctx: SourceContext, { repository, number, id }: Located, title: string): void {
  const name = shortName(repository, number)
  ctx.threads.patch(`github:${id}`, { title })
  ctx.threads.describe(`github:${id}`, { label: `${name} ${title}`, facts: { number: { value: name } } })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, whose end or next step the core decides.
 * Their subscription to the PR stays so a later human comment there resumes the ticket.
 */
function closePull(ctx: SourceContext, pr: Pull): void {
  if (!ctx.tickets.open().some(ticket => pullsOf(ticket, true).includes(pullId(pr)))) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  ctx.tickets.threadClosed({ source: SOURCE, id: pullId(pr) }, pr.merged ? 'merged' : 'closed', at)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed, prerequisites aside). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string, repositories: readonly Repository[]): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => !item.prerequisite && item.closed && pullOfThread(item.thread))
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const { key: repositoryKey, number } = pullOfThread(follow.thread)!
  const repository = repositoryOf(repositories, repositoryKey) ?? { name: repositoryKey, key: repositoryKey }
  const url = githubPage(repository.name, number, true), name = shortName(repository, number)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR ${name}](${url}) 已合并。` : `[PR ${name}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR ${name}](${url}) has merged.` : `[PR ${name}](${url}) was closed without merging.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal', threadId(repository, number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
