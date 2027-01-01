/** Normalizes GitHub issues, pull requests, comments, reviews, PR state transitions, and CI transitions into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'

export const SOURCE = 'github'

/** Splits a canonical `owner/name` repository string into `[owner, name]`. */
export function splitRepository(repository: string): [owner: string, repo: string] {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository.trim())
  if (!match) throw new Error(`Invalid GitHub repository: ${repository}`)
  return [match[1]!, match[2]!]
}
/** Thread ID for an Issue or PR: `<owner>:<repo>:<number>` (colon-separated to keep URL path segments free of `%2F`). */
export const githubThreadId = (repository: string, number: number): string => {
  const [owner, repo] = splitRepository(repository)
  return `${owner}:${repo}:${number}`
}
export const githubThreadKey = (repository: string, number: number): string => `${SOURCE}:${githubThreadId(repository, number)}`
/** Thread ID for a repository's default-branch CI stream: `<owner>:<repo>:ci:<branch>`. */
export const githubCiThreadId = (repository: string, branch: string): string => {
  const [owner, repo] = splitRepository(repository)
  return `${owner}:${repo}:ci:${branch}`
}
export const githubCiThreadKey = (repository: string, branch: string): string => `${SOURCE}:${githubCiThreadId(repository, branch)}`

/** Parses a GitHub thread key (`github:<owner>:<repo>:<n|ci:branch>`) or thread ID (`<owner>:<repo>:<n|ci:branch>`). */
export function parseGithubThread(value: string): { repository: string; number: number } | { repository: string; branch: string } | undefined {
  const id = value.startsWith(`${SOURCE}:`) ? value.slice(SOURCE.length + 1) : value
  const ci = /^([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+):ci:(.+)$/.exec(id)
  if (ci) return { repository: `${ci[1]!}/${ci[2]!}`, branch: ci[3]! }
  const item = /^([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+):([1-9]\d*)$/.exec(id)
  if (item) return { repository: `${item[1]!}/${item[2]!}`, number: Number(item[3]) }
  return undefined
}

/** GitHub reply address: issue/PR conversation, or a review thread when `url` points at a discussion comment. */
export const githubChannel = (repository: string, number: number, url?: string): ChannelRef =>
  ({ source: SOURCE, thread: githubThreadKey(repository, number), address: { repository, number: String(number), ...(url ? { url } : {}) } })
export const githubPage = (repository: string, number: number, pr = false): string =>
  `https://github.com/${repository}/${pr ? 'pull' : 'issues'}/${number}`
/**
 * Parses a web or API URL for an Issue, PR, or review comment.
 * When `repositories` is given, returns undefined unless the URL's repository matches one of them (returning its canonical casing).
 */
export function githubAddress(url: string, repositories?: string | readonly string[]): { repository: string; number: number; pr: boolean; discussion?: number } | undefined {
  const address = /^https:\/\/(?:api\.github\.com\/repos|github\.com)\/([^/]+\/[^/]+)\/(issues|pulls?)\/(\d+)\/?(?:#discussion_r(\d+)|#[\w-]*)?$/i
  const match = address.exec(url)
  if (!match) return undefined
  const allowed = repositories === undefined ? undefined : typeof repositories === 'string' ? [repositories] : repositories
  const canonical = allowed ? allowed.find(repo => sameName(repo, match[1]!)) : match[1]!
  if (!canonical) return undefined
  return { repository: canonical, number: Number(match[3]), pr: match[2]!.toLowerCase() !== 'issues', ...match[4] ? { discussion: Number(match[4]) } : {} }
}
/** GitHub returns a deleted account as `null` and displays it as `ghost`. */
export const UserSchema = z.looseObject({ login: z.string(), id: z.number().int().positive().optional(), type: z.string().optional() }).nullable()
  .transform(user => user ?? { login: 'ghost', type: 'User' })
/**
 * A GitHub comment or review; a review carries `state` and `commit_id`, and an inline review comment carries its file,
 * line, diff hunk, and `in_reply_to_id` (the root comment ID of its review thread).
 */
export const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: UserSchema, html_url: z.string().nullish(),
  created_at: z.string().nullish(), updated_at: z.string().nullish(), submitted_at: z.string().nullish(),
  state: z.string().nullish(), commit_id: z.string().nullish(),
  path: z.string().nullish(), line: z.number().nullish(), original_line: z.number().nullish(), diff_hunk: z.string().nullish(),
  in_reply_to_id: z.number().nullish(),
})
export type GithubComment = z.infer<typeof CommentSchema>
/** An Issue as `issues/<number>` returns it; GitHub sets `pull_request` when the number is a pull request. */
export const IssueSchema = CommentSchema.extend({
  number: z.number(), title: z.string(), state: z.string(), created_at: z.string(), html_url: z.string(),
  pull_request: z.looseObject({ url: z.string() }).nullish(),
})
export type GithubIssue = z.infer<typeof IssueSchema>
type Opened = Pick<GithubIssue, 'number' | 'title' | 'body' | 'user' | 'created_at' | 'html_url'>
export interface PullRef { repository: string; number: number; isPr: boolean; url?: string; prAuthor?: string }
/**
 * True when GitHub reports the account as a regular user rather than a bot or GitHub App.
 * Review bots running under ordinary user accounts count as human here; the prompts identify which accounts are automated.
 */
export const isHumanLogin = (user: { login: string; type?: string }): boolean =>
  !/\[bot\]$/.test(user.login) && (!user.type || user.type === 'User')
/** Formats an inline review comment's file:line and the trailing lines of its diff hunk, which GitHub ends at the commented line. */
export function reviewPlace(comment: GithubComment): string {
  const line = comment.line ?? comment.original_line
  const hunk = (comment.diff_hunk ?? '').split('\n').slice(-3).join('\n')
  return [`${comment.path}${line != null ? `:${line}` : ''}`, hunk].filter(Boolean).join('\n')
}
function commentText(comment: GithubComment, kind: 'conversation' | 'inline' | 'review'): string {
  const decided = kind === 'review' && comment.state && comment.state !== 'COMMENTED'
  const decision = decided ? `${comment.state} review of commit ${comment.commit_id ?? 'unknown'}` : ''
  const place = kind === 'inline' && comment.path ? reviewPlace(comment) : ''
  return [decision, place, comment.body ?? ''].filter(Boolean).join('\n\n')
}
export const mentions = (text: string, login: string): boolean =>
  new RegExp(`(?:^|[^a-zA-Z0-9_@])@${escapeRegExp(login)}(?![a-zA-Z0-9_-])`, 'i').test(text)
const author = (user: { login: string; id?: number; type?: string }, agent: string) =>
  ({ actor: { source: SOURCE, id: user.login, ...user.id !== undefined ? { uid: String(user.id) } : {} }, human: isHumanLogin(user) && !sameName(user.login, agent) })
/** Builds a trigger for a comment or review; text is empty for a bodyless comment or a `COMMENTED` review without a body. */
export function commentTrigger(comment: GithubComment, ref: PullRef, kind: 'conversation' | 'inline' | 'review', agent: string): Trigger {
  const at = comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? new Date().toISOString()
  const version = comment.updated_at ?? comment.submitted_at ?? ''
  const id = key('github-comment', comment.html_url ?? `github:${ref.repository.toLowerCase()}:${ref.number}`, String(comment.id), version)
  return { id, source: SOURCE, threads: [{ source: SOURCE, id: githubThreadId(ref.repository, ref.number) }], ...author(comment.user, agent), at,
    text: commentText(comment, kind),
    ...(mentions(comment.body ?? '', agent) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(ref.repository, ref.number, comment.html_url ?? undefined),
    ...(comment.html_url ?? ref.url ? { url: comment.html_url ?? ref.url } : {}),
    meta: { repository: ref.repository, number: ref.number, isPr: ref.isPr, ...(ref.prAuthor ? { prAuthor: ref.prAuthor } : {}), commentId: comment.id, kind,
      ...comment.path ? { path: comment.path, line: comment.line ?? comment.original_line ?? null } : {},
      ...comment.in_reply_to_id ? { inReplyTo: comment.in_reply_to_id } : {} } }
}
/** Builds the trigger for a newly opened Issue's title and body. */
export function issueTrigger(repository: string, issue: Opened, agent: string): Trigger {
  const body = issue.body ?? ''
  return { id: key('github-issue', repository.toLowerCase(), String(issue.number)), source: SOURCE,
    threads: [{ source: SOURCE, id: githubThreadId(repository, issue.number) }], ...author(issue.user, agent), at: issue.created_at,
    text: `${issue.title}\n\n${body}`,
    ...(mentions(body, agent) ? { addressed: 'mention' as const } : {}),
    channel: githubChannel(repository, issue.number, issue.html_url), url: issue.html_url,
    meta: { repository, number: issue.number, isPr: false, kind: 'issue' } }
}
/**
 * Builds the trigger for a newly opened PR's title and description.
 * PR and Issue numbers share one sequence per repository and never collide, so this reuses `issueTrigger`'s `github-issue` ID format.
 */
export function pullTrigger(repository: string, pull: Opened, agent: string): Trigger {
  return { ...issueTrigger(repository, pull, agent), meta: { repository, number: pull.number, isPr: true, prAuthor: pull.user.login, kind: 'pull' } }
}
/** Builds a trigger for a default-branch CI transition; default-branch CI has no person to reply to, so it has no `channel`. */
export function branchCiTrigger(repository: string, branch: string, sha: string, revision: number, summary: string, url: string): Trigger {
  return { id: key('github-ci', repository.toLowerCase(), `branch:${branch}`, String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: githubCiThreadId(repository, branch) }], actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, url, meta: { repository, ci: true, branch, sha, revision } }
}
export function ciTrigger(pr: { repository: string; number: number; html_url: string; user: { login: string } }, revision: number, summary: string): Trigger {
  return { id: key('github-ci', pr.repository.toLowerCase(), String(pr.number), String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: githubThreadId(pr.repository, pr.number) }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, channel: githubChannel(pr.repository, pr.number), url: pr.html_url,
    meta: { repository: pr.repository, number: pr.number, isPr: true, prAuthor: pr.user.login, ci: true, revision } }
}
/**
 * Builds a non-human trigger announcing that a followed PR merged or closed, so live tickets that remain open (for example
 * when a prerequisite dependency PR merges) wake up via subscription fan-out without triggering an Eval or resuming ended tickets.
 */
export function prStateTrigger(
  pr: { repository: string; number: number; html_url: string; user: { login: string }; head: { sha: string } },
  outcome: 'merged' | 'closed', at: string,
): Trigger {
  const text = outcome === 'merged'
    ? `PR ${pr.repository}#${pr.number} was merged (head ${pr.head.sha.slice(0, 7)}).`
    : `PR ${pr.repository}#${pr.number} was closed without merging.`
  return {
    id: key('github-pr-state', pr.repository.toLowerCase(), String(pr.number), outcome, at),
    source: SOURCE,
    threads: [{ source: SOURCE, id: githubThreadId(pr.repository, pr.number) }],
    actor: { source: SOURCE, id: '' },
    human: false,
    at,
    text,
    channel: githubChannel(pr.repository, pr.number),
    url: pr.html_url,
    meta: { repository: pr.repository, number: pr.number, isPr: true, prAuthor: pr.user.login, prState: outcome },
  }
}
