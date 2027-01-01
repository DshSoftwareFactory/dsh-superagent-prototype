/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, liveTicket, waitsOnly, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { githubPage, SOURCE, UserSchema } from './github-trigger.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(), updated_at: z.string().nullish(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
})
export type Pull = z.infer<typeof PullSchema> & { number: number }
export const readPull = async (ctx: SourceContext, number: number, signal?: AbortSignal): Promise<Pull> =>
  ({ ...await ctx.commands.withSignal(signal).api(PullSchema, `pulls/${number}`), number })
const pullNumber = (thread: string): number | undefined => thread.startsWith(`${SOURCE}:`) ? Number(thread.slice(SOURCE.length + 1)) : undefined
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => pullNumber(item.thread) ?? [])
/** What a PR is to its ticket: its result, whose merge ends the ticket, or a prerequisite, whose merge lets the ticket go on. */
export type PullRole = 'deliverable' | 'prerequisite'
const deliverables = (ticket: Pick<Ticket, 'follows'>): Pick<Ticket, 'follows'> =>
  ({ follows: (ticket.follows ?? []).filter(item => !item.prerequisite) })
/** The PR a ticket is shown by: the latest open one, else the latest, of its deliverables before its prerequisites. */
export const pullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => [deliverables(ticket), ticket]
  .flatMap(item => pullsOf(item, true).at(-1) ?? pullsOf(item).at(-1) ?? [])[0]
/** Every PR a ticket follows, with its role and state. */
export const pullRequests = (ticket: Pick<Ticket, 'follows'>): { number: number; role: PullRole; state: 'open' | 'merged' | 'closed' }[] =>
  (ticket.follows ?? []).flatMap(item => {
    const number = pullNumber(item.thread)
    return number === undefined ? [] : [{ number, role: item.prerequisite ? 'prerequisite' : 'deliverable', state: item.closed?.outcome ?? 'open' }]
  })
/** The tickets with a part in an open PR, rather than only waiting for it. */
const workingOn = (ctx: SourceContext, number: number): Ticket[] =>
  ctx.tickets.open().filter(ticket => pullsOf({ follows: ticket.follows?.filter(item => !waitsOnly(item)) ?? [] }, true).includes(number))
/** True when no open ticket has a part in the PR, so only its end matters. */
export const onlyAwaited = (ctx: SourceContext, number: number): boolean => !workingOn(ctx, number).length
/** True when the PR was opened by the agent account from a branch in the configured repository (not a fork). */
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null },
  deployment: Pick<Deployment, 'github' | 'repository'>): boolean =>
  sameName(pr.user.login, deployment.github.login) && sameName(pr.head?.repo?.full_name ?? '', deployment.repository)
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `superagent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on the ticket's branch, enforcing that one PR binds to at most one open ticket.
 * As a prerequisite, any other PR may be bound too, by several tickets: they only wait for it (see `Follow.prerequisite`).
 * @param role - what the PR is to the ticket, also once it closed; omitted, it keeps its role, and a new one is a deliverable.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull, role?: PullRole): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const started = source?.source === SOURCE && source.meta.isPr === true && source.meta.number === pr.number
  const opened = agentPull(pr, ctx.deployment) && ticketBranch(ticket, pr.head.ref)
  const follow = ticket.follows?.find(item => item.thread === `${SOURCE}:${pr.number}`)
  const prerequisite = role ? role === 'prerequisite' : !!follow?.prerequisite
  if (!started && !opened && !prerequisite) {
    const { login } = ctx.deployment.github
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME, or pr_role prerequisite to wait for someone else's PR; omit pr_number when no PR exists`
  }
  if (opened || !prerequisite) {
    const owner = workingOn(ctx, pr.number)[0]
    if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  }
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pr, opened, prerequisite)
  else if (follow) ctx.tickets.setPrerequisite(ticketId, { source: SOURCE, id: String(pr.number) }, prerequisite)
  return undefined
}
/**
 * What a worker should know about the open PR it just reported (see `claimPull`), which the report does not refuse: that only
 * the end of a prerequisite by its own account reaches it, as its branch is not the ticket's, or that a deliverable which was
 * a prerequisite before (`was`) still leaves the Issue the ticket started on open.
 */
export function claimNote(ctx: SourceContext, ticketId: string, pr: Pull, was?: PullRole): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  const follow = ticket?.follows?.find(item => item.thread === `${SOURCE}:${pr.number}`)
  if (!ticket || !follow || pr.state !== 'open') return undefined
  if (waitsOnly(follow)) {
    return agentPull(pr, ctx.deployment) && !ticketBranch(ticket, pr.head.ref) ? 'Only the end of this PR reaches you, not its reviews or CI, since its branch is not this ticket\'s. '
      + `If you opened it for this ticket, open it again from a branch whose last path segment is ${ticket.execution?.name}, such as prep/${ticket.execution?.name}, and report that one` : undefined
  }
  const issue = originIssue(ctx, ticket)
  return was === 'prerequisite' && !follow.prerequisite && issue && leavesOpen(pr.body, issue)
    ? `Its description refers to #${issue} without closing it: if its merge completes that Issue, write Closes #${issue} there instead` : undefined
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already has another open PR as its
 * deliverable (which only the Executor's report changes).
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull): Promise<boolean> {
  const ended = pr.state === 'closed' || !!pr.merged
  if (ended) closePull(ctx, pr)
  else {
    const candidates = agentPull(pr, ctx.deployment) ? ctx.tickets.open().filter(ticket => ticketBranch(ticket, pr.head.ref)) : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => item.thread === `${SOURCE}:${pr.number}` && item.closed)
    if (ticket && (reopened || pullsOf(deliverables(ticket), true).every(number => number === pr.number))) claimPull(ctx, ticket.id, pr)
  }
  ctx.threads.describe(`github:${pr.number}`, { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  return ended
}
/** The Issue an open ticket started on: its origin Trigger came from a GitHub Issue or one of its comments, not from a PR. */
export function originIssue(ctx: Pick<SourceContext, 'triggers'>, ticket: Pick<Ticket, 'origin'>): number | undefined {
  const trigger = ctx.triggers.get(ticket.origin.triggerId)
  if (trigger?.source !== SOURCE || trigger.meta.isPr !== false) return undefined
  const number = trigger.meta.number
  return typeof number === 'number' && Number.isInteger(number) && number > 0 ? number : undefined
}
/** How a PR's body names an Issue: `#n`, `owner/name#n` or its URL. */
const issueReference = (issue: number): string =>
  `(?:(?:[\\w.-]+/[\\w.-]+)?#${issue}(?!\\d)|https://github\\.com/[\\w.-]+/[\\w.-]+/issues/${issue}(?!\\d))`
const CLOSING = '\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\b\\s*:?\\s*'
const closes = (body: string, issue: number): boolean => new RegExp(CLOSING + issueReference(issue), 'i').test(body)
/** Whether a PR's body says with `Refs #n` or `Part of #n`, and no closing keyword, that it resolves the Issue only in part. */
const leavesOpen = (body: string | null | undefined, issue: number): boolean => !closes(body ?? '', issue)
  && new RegExp(`\\b(?:refs?|part of)\\b\\s*:?\\s*${issueReference(issue)}`, 'i').test(body ?? '')
/**
 * The PR body with a `Closes #<issue>` line appended, so merging the PR into the default branch closes the Issue; undefined
 * when the body already names the Issue with a GitHub closing keyword (by `#n`, `owner/name#n` or Issue URL), or opts out
 * (see `leavesOpen`).
 */
export function closingBody(body: string | null | undefined, issue: number): string | undefined {
  const text = body ?? ''
  if (closes(text, issue) || leavesOpen(text, issue)) return undefined
  return `${text.trimEnd()}${text.trim() ? '\n\n' : ''}Closes #${issue}`
}
/** A prerequisite's body whose closing references to the Issue, anywhere in it, became `Part of`; undefined without one. */
function partialBody(body: string | null | undefined, issue: number): string | undefined {
  const text = body ?? '', partial = text.replace(new RegExp(`${CLOSING}(${issueReference(issue)})`, 'gi'), 'Part of $1')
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
  const thread = `${SOURCE}:${pr.number}`
  const own = (item: Ticket) => item.follows?.find(follow => follow.thread === thread && follow.own && !follow.closed)
  const ticket = ctx.tickets.open().find(own)
  const issue = ticket && originIssue(ctx, ticket)
  if (!issue) return false
  const body = own(ticket)!.prerequisite ? partialBody(pr.body, issue) : closingBody(pr.body, issue)
  if (body === undefined) return false
  await ctx.commands.withSignal(signal).api(z.unknown(), `pulls/${pr.number}`, '--method', 'PATCH', '-f', `body=${body}`)
  return true
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean, prerequisite: boolean): void {
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: String(pr.number) }, own, prerequisite)
    ctx.threads.patch(`github:${pr.number}`, { number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login })
    // A PR the ticket only waits for is not polled as a Thread, which names the others.
    if (prerequisite && !own && pr.title) nameThread(ctx, pr.number, pr.title)
  })
}
export function nameThread(ctx: SourceContext, number: number, title: string): void {
  ctx.threads.patch(`github:${number}`, { title })
  ctx.threads.describe(`github:${number}`, { label: `#${number} ${title}`, facts: { number: { value: `#${number}` } } })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, whose end or next step the core decides.
 * Their subscription to the PR stays so a later human comment there resumes the ticket.
 */
function closePull(ctx: SourceContext, pr: Pull): void {
  if (!ctx.tickets.open().some(ticket => pullsOf(ticket, true).includes(pr.number))) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  ctx.tickets.threadClosed({ source: SOURCE, id: String(pr.number) }, pr.merged ? 'merged' : 'closed', at)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed, prerequisites aside). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string, repository: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => !item.prerequisite && item.closed && pullNumber(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const number = pullNumber(follow.thread)!
  const url = githubPage(repository, number, true)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal', String(number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
