/** Pull request binding, lifecycle observation, and terminal IM notification helpers across watched repositories. */
import { z } from 'zod'
import { key, liveTicket, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { githubPage, githubThreadId, githubThreadKey, parseGithubThread, prStateTrigger, SOURCE, UserSchema } from './github-trigger.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(), updated_at: z.string().nullish(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
})
export interface PullId { repository: string; number: number }
export type Pull = z.infer<typeof PullSchema> & PullId
export const samePull = (a: PullId, b: PullId): boolean => a.number === b.number && sameName(a.repository, b.repository)
export const pullKey = (pull: PullId): string => `${pull.repository.toLowerCase()}#${pull.number}`
export const readPull = async (ctx: SourceContext, repository: string, number: number, signal?: AbortSignal): Promise<Pull> => {
  const repoCommands = ctx.commands.withSignal(signal).forRepository(repository)
  return { ...await repoCommands.api(PullSchema, `pulls/${number}`), repository: repoCommands.repository, number }
}
export function pullFromThread(thread: string): PullId | undefined {
  if (!thread.startsWith(`${SOURCE}:`)) return undefined
  const parsed = parseGithubThread(thread)
  return parsed && 'number' in parsed ? parsed : undefined
}
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): PullId[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => pullFromThread(item.thread) ?? [])
export const pullOf = (ticket: Pick<Ticket, 'follows'>): PullId | undefined => pullsOf(ticket, true).at(-1) ?? pullsOf(ticket).at(-1)
/** True when the PR was opened by the agent account from a branch in one of the configured repositories (not a fork). */
export const agentPull = (pr: { repository: string; user: { login: string }; head?: { repo?: { full_name: string } | null } | null },
  deployment: Pick<Deployment, 'github' | 'repositories'>): boolean =>
  sameName(pr.user.login, deployment.github.login)
  && sameName(pr.head?.repo?.full_name ?? '', pr.repository)
  && deployment.repositories.some(repo => sameName(repo, pr.repository))
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `superagent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on the ticket's branch,
 * enforcing that one PR `(repository, number)` binds to at most one open ticket.
 * Pass `{ prerequisite: true }` for an intermediate dependency PR whose merge should wake the worker instead of ending the ticket.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull, options?: { prerequisite?: boolean }): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const started = source?.source === SOURCE && source.meta.isPr === true
    && typeof source.meta.repository === 'string' && sameName(source.meta.repository, pr.repository)
    && source.meta.number === pr.number
  const opened = agentPull(pr, ctx.deployment) && ticketBranch(ticket, pr.head.ref)
  if (!started && !opened) {
    const { login } = ctx.deployment.github
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no PR exists`
  }
  const owner = ctx.tickets.open().find(item => pullsOf(item, true).some(pull => samePull(pull, pr)))
  if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  const thread = githubThreadKey(pr.repository, pr.number)
  const follow = ticket.follows?.find(item => item.thread === thread)
  const roleChanged = options?.prerequisite !== undefined && !!follow?.prerequisite !== options.prerequisite
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own) || roleChanged)) {
    bind(ctx, ticketId, pr, opened, options)
  }
  return undefined
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open PR
 * (which only the Executor's report changes).
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull): Promise<boolean> {
  const ended = pr.state === 'closed' || !!pr.merged
  if (ended) await closePull(ctx, pr)
  else {
    const candidates = agentPull(pr, ctx.deployment) ? ctx.tickets.open().filter(ticket => ticketBranch(ticket, pr.head.ref)) : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    const thread = githubThreadKey(pr.repository, pr.number)
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const reopened = ticket?.follows?.some(item => item.thread === thread && item.closed)
    if (ticket && (reopened || pullsOf(ticket, true).every(item => samePull(item, pr)))) claimPull(ctx, ticket.id, pr)
  }
  ctx.threads.describe(githubThreadKey(pr.repository, pr.number), { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  return ended
}
/** The Issue an open ticket started on: its origin Trigger came from a GitHub Issue or one of its comments, not from a PR. */
export function originIssue(ctx: Pick<SourceContext, 'triggers'>, ticket: Pick<Ticket, 'origin'>): PullId | undefined {
  const trigger = ctx.triggers.get(ticket.origin.triggerId)
  if (trigger?.source !== SOURCE || trigger.meta.isPr !== false) return undefined
  const repository = trigger.meta.repository
  const number = trigger.meta.number
  if (typeof repository !== 'string' || !repository) return undefined
  return typeof number === 'number' && Number.isInteger(number) && number > 0 ? { repository, number } : undefined
}
/**
 * The PR body with a `Closes #<issue>` line appended, so merging the PR into the default branch closes the Issue; undefined
 * when the body already names the Issue with a GitHub closing keyword (by `#n`, `owner/name#n` or Issue URL), or opts out
 * with `Refs #n` / `Part of #n` because the PR resolves the Issue only in part.
 */
export function closingBody(body: string | null | undefined, issue: number): string | undefined {
  const ref = `(?:[\\w.-]+/[\\w.-]+)?#${issue}(?!\\d)|https://github\\.com/[\\w.-]+/[\\w.-]+/issues/${issue}(?!\\d)`
  const text = body ?? ''
  if (new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\b\\s*:?\\s*(?:${ref})`, 'i').test(text)) return undefined
  if (new RegExp(`\\b(?:refs?|part of)\\b\\s*:?\\s*(?:${ref})`, 'i').test(text)) return undefined
  return `${text.trimEnd()}${text.trim() ? '\n\n' : ''}Closes #${issue}`
}
/**
 * Links an open deliverable PR the agent opened for a ticket to the Issue the ticket started on (in the same repository),
 * by appending `Closes #<issue>` to its description when it lacks a closing reference (see `closingBody`).
 * Never links prerequisite/dependency PRs or PRs in a different repository than the origin Issue.
 * @returns whether the PR description was changed.
 */
export async function linkOriginIssue(ctx: SourceContext, pr: Pull, signal?: AbortSignal): Promise<boolean> {
  if (pr.state !== 'open' || pr.merged || !agentPull(pr, ctx.deployment)) return false
  const thread = githubThreadKey(pr.repository, pr.number)
  const ticket = ctx.tickets.open().find(item => item.follows?.some(follow => follow.thread === thread && follow.own && !follow.prerequisite && !follow.closed))
  const issue = ticket && originIssue(ctx, ticket)
  if (!issue || !sameName(issue.repository, pr.repository)) return false
  const body = closingBody(pr.body, issue.number)
  if (body === undefined) return false
  await ctx.commands.withSignal(signal).forRepository(pr.repository).api(z.unknown(), `pulls/${pr.number}`, '--method', 'PATCH', '-f', `body=${body}`)
  return true
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean, options?: { prerequisite?: boolean }): void {
  const thread = githubThreadKey(pr.repository, pr.number)
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: githubThreadId(pr.repository, pr.number) }, own, options)
    ctx.threads.patch(thread, { repository: pr.repository, number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login })
  })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, whose end the core decides.
 * If any following ticket remains open (such as when a prerequisite dependency PR or one of several parallel PRs merges),
 * emits a non-human PR state trigger so its worker wakes up and can continue downstream work.
 */
async function closePull(ctx: SourceContext, pr: Pull): Promise<void> {
  const following = ctx.tickets.open().filter(ticket => pullsOf(ticket, true).some(item => samePull(item, pr)))
  if (!following.length) return
  const at = pr.merged_at ?? pr.closed_at ?? new Date().toISOString()
  const outcome = pr.merged ? 'merged' : 'closed'
  ctx.tickets.threadClosed({ source: SOURCE, id: githubThreadId(pr.repository, pr.number) }, outcome, at)
  if (following.some(ticket => { const current = ctx.tickets.get(ticket.id); return !!current && liveTicket(current) })) {
    await ctx.receive(prStateTrigger(pr, outcome, at))
  }
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed deliverable PR it
 * opened, else the last deliverable one it followed). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => !item.prerequisite && item.closed && pullFromThread(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const { repository, number } = pullFromThread(follow.thread)!
  const url = githubPage(repository, number, true)
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[${repository}#${number}](${url}) 已合并。` : `[${repository}#${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[${repository}#${number}](${url}) has merged.` : `[${repository}#${number}](${url}) was closed without merging.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal', repository.toLowerCase(), String(number), channel.source, JSON.stringify(channel.address), outcome),
    channel, text, kind: 'notice', ticketId: ticket.id }))
}
