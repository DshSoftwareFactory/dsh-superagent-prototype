/** GitHub source kind definition, multi-repository notification and stream polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { key, type Thread } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import { GithubAccountsSchema } from '../deployment.ts'
import { CliError, validItems, type Tally } from '../infra/commands.ts'
import { ciCounts, ciFact, ciFailures, ciSummary, githubThreadContext, pullChecks } from './github-read.ts'
import { branchCiTrigger, ciTrigger, commentTrigger, CommentSchema, githubAddress, githubCiThreadKey, githubThreadKey, issueTrigger,
  IssueSchema, parseGithubThread, pullTrigger, SOURCE } from './github-trigger.ts'
import { githubChannelAllowed, githubLink, sendGithub } from './github-channel.ts'
import type { GithubComment, PullRef } from './github-trigger.ts'
import { linkOriginIssue, observePull, pullKey, pullsOf, readPull, type Pull, type PullId } from './github-pull.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { cursorAt, pause, POLL_HORIZON_MS, pollThreads as pollEach } from './poll.ts'
import type { Localized, SourceKind } from './kind.ts'
import { z } from 'zod'

export { commentTrigger, type GithubComment } from './github-trigger.ts'
/** A notification of the agent account; `subject.url` is the API address of its Issue or PR, `updated_at` when it last changed. */
const NotificationSchema = z.looseObject({
  repository: z.looseObject({ full_name: z.string() }), subject: z.looseObject({ url: z.string().nullish() }),
  updated_at: z.string().nullish(),
})
/**
 * How long before its notification a change on a notified Issue or PR is still read. GitHub can deliver a notification well
 * after the comment it announces, by which time the notification cursor may have passed the comment; deterministic Trigger IDs
 * make the overlap a no-op.
 */
const NOTIFICATION_LAG_MS = 10 * 60_000

const GithubConfigSchema = GithubAccountsSchema.extend({ pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false), observePulls: z.boolean().default(false), observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false) }).strict()
export type GithubConfig = z.infer<typeof GithubConfigSchema>
const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments', ci: 'observeCi' } as const
type Scope = keyof typeof OBSERVED
function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'pull') return 'pulls'
  return meta.kind === 'conversation' || meta.kind === 'inline' || meta.kind === 'review' ? 'comments' : undefined
}
function canonicalRepo(repository: string, repositories: readonly string[]): string | undefined {
  return repositories.find(item => sameName(item, repository))
}
export const githubKind: SourceKind<GithubConfig> = {
  kind: SOURCE,
  title: { zh: 'GitHub', en: 'GitHub' },
  description: { zh: '智能体的 GitHub 账号；接收所监听仓库发给它的通知、已订阅 Issue 与 PR 的讨论、CI 状态变化和 PR 合并关闭。', en: 'The agent\'s GitHub account; receives notifications to it across the watched repositories, discussion on subscribed Issues and PRs, CI changes, and PR merge or close.' },
  schema: GithubConfigSchema,
  fields: [
    { key: 'repositories', type: 'list', pattern: '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+', placeholder: { zh: 'owner/name', en: 'owner/name' },
      label: { zh: '监听的仓库', en: 'Repositories' },
      hint: { zh: '每行写作 owner/name。这个来源接收这些仓库的通知和讨论；保存时检查智能体账号能否推送到每一个仓库，然后重启 dsh-superagent。', en: 'Written owner/name, one per entry. This Source receives notifications and discussion from these repositories; saving checks that the agent account can push to each of them, then restarts dsh-superagent.' } },
    { key: 'cli', type: 'text', label: { zh: '智能体的 GitHub CLI', en: 'Agent GitHub CLI' },
      hint: { zh: '命令名或绝对路径，通常是用 GH_CONFIG_DIR 登录智能体账号的 gh 包装脚本。智能体以它登录的账号行事，执行器以 gh 调用它。保存时检查它登录的账号能否推送到所有仓库，然后重启 dsh-superagent。', en: 'A command name or absolute path, usually a gh wrapper signed in to the agent account through GH_CONFIG_DIR. The agent acts as the account it is signed in to, and the Executor calls it as gh. Saving checks that this account can push to every configured repository, then restarts dsh-superagent.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 60, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' }, hint: { zh: 'GitHub 要求更长间隔时以 GitHub 为准。', en: 'A longer interval requested by GitHub wins.' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' }, hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in watched repositories' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. Starts when switched on; earlier ones are not read.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in watched repositories' },
      hint: { zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。', en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in watched repositories' },
      hint: { zh: '打开后，Issue 和 PR 上没有 @ 智能体的评论和代码评论也会收到，由策略的接收表决定是否成为候选。', en: 'Comments and review comments on Issues and PRs that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive default branch CI' },
      hint: { zh: '打开后，默认分支的 CI 失败和恢复会收到，由策略的接收表决定是否成为候选。', en: 'Failures of each watched repository\'s default branch CI, and its recovery, are received, and the Policy\'s admission table decides whether they become candidates.' } }],
  // Only configured repositories are listened to; what the Source observes across them it receives in full, elsewhere only mentions.
  scope: ({ meta }, config) => {
    const repo = typeof meta.repository === 'string' ? meta.repository : ''
    if (repo && !canonicalRepo(repo, config.repositories)) return { listened: false, reason: 'repository_unwatched' }
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...row ? { row } : {} }
  },
  health: ['github'],
  channel: { allowed: githubChannelAllowed, send: sendGithub, link: githubLink },
  threadContext: githubThreadContext,
  // Matches a GitHub Issue/PR URL, `owner/repo#12`, or bare `#12`/`12` (expanding across all configured repositories).
  find: (query, config) => {
    const trimmed = query.trim()
    const url = githubAddress(trimmed)
    if (url) {
      const repo = canonicalRepo(url.repository, config.repositories) ?? url.repository
      return { threads: [githubThreadKey(repo, url.number)], terms: [] }
    }
    const qualified = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(trimmed)
    if (qualified) {
      const repo = canonicalRepo(qualified[1]!, config.repositories) ?? qualified[1]!
      return { threads: [githubThreadKey(repo, Number(qualified[2]))], terms: [] }
    }
    const bare = /^#?([1-9]\d*)$/.exec(trimmed)?.[1]
    if (bare) {
      const number = Number(bare)
      return { threads: config.repositories.map(repo => githubThreadKey(repo, number)), terms: [] }
    }
    return { threads: [], terms: [] }
  },
  policy: {
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+(:[1-9]\d*)?$/) }).strict())
        .refine(users => new Set(users.map(user => user.id.split(':')[0]!.toLowerCase())).size === users.length, 'Duplicate GitHub logins')
        .default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+(\[bot\])?$/) }).strict()).optional(),
    }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitHub 账号', en: 'GitHub accounts that may originate work' },
      hint: { zh: '写成 login，或 login:数字ID（例如 alice:123456）把账号固定到 GitHub 的数字 ID：改名或被他人重新注册的登录名不再匹配。', en: 'Write login, or login:id (for example alice:123456) to pin the account to its numeric GitHub id: a renamed or re-registered login then no longer matches.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+(:[1-9][0-9]*)?' }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      hint: { zh: '名单里的机器人账号（例如 dependabot[bot]）的评论在来源收到时成为推断的候选，交给评估：评论 @ 了智能体，或者打开了“接收仓库里的评论”。它们不能发起明确的请求，也不能停止工单；其他机器人的评论不接收。', en: 'A comment of a bot account on this list, such as dependabot[bot], becomes an inferred candidate for an assessment when the Source receives it: when it mentions the agent, or with Receive comments in watched repositories on. Such a comment never makes an explicit request or stops a ticket; other bots\' comments are not admitted.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9\\-]+(\\[bot\\])?' }] }],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue or a comment.' },
    rows(stored) {
      const config = GithubConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: { zh: string; en: string }) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }), row('pulls', { zh: '新 PR', en: 'New pull requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        // CI has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORIES', description: { zh: '这个来源监听的所有仓库，以空格分隔（owner/name）', en: 'All watched repositories, space-separated as owner/name' } },
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '工单来源仓库（owner/name）；非 GitHub 触发且监听多个仓库时为空', en: 'Ticket\'s origin repository (owner/name); empty for non-GitHub triggers when multiple repositories are watched' } },
      { key: 'DSH_SUPERAGENT_GITHUB_ACCOUNT', description: { zh: '智能体的 GitHub 账号；gh 以它登录，除自动合并外都用 gh', en: 'The agent\'s GitHub account; gh is signed in to it; use gh for GitHub operations except auto-merge' } },
      { key: 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱；提示词未指定作者时用智能体账号和该邮箱提交', en: 'Commit email of the agent\'s account; commit as the named author, or as the agent\'s account with this email' } },
      { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', description: { zh: '来源 Issue 或 PR 编号（非 GitHub 为空）；来自 Issue 时同仓库交付 PR 会自动补 `Closes #<编号>`，部分解决时写 `Refs #<编号>`', en: 'Origin Issue or PR number (empty if not GitHub); for an Issue, same-repo deliverable PRs get `Closes #<number>` unless the body has `Refs #<number>`' } },
      { key: 'DSH_SUPERAGENT_GITHUB_PR_HEAD', description: { zh: '来源 PR 的 head 引用 refs/pull/<编号>/head；不是 PR 时为空', en: 'Head ref refs/pull/<number>/head of the origin PR; empty if not a PR' } },
    ],
    values: ({ deployment, trigger }) => {
      const fromGithub = trigger?.threads[0]?.source === SOURCE
      const originRepo = fromGithub && typeof trigger.meta.repository === 'string'
        ? canonicalRepo(trigger.meta.repository, deployment.repositories) ?? trigger.meta.repository
        : ''
      const repository = originRepo || (deployment.repositories.length === 1 ? deployment.repositories[0]! : '')
      const number = fromGithub ? Number(trigger.meta.number) || 0 : 0
      return {
        DSH_SUPERAGENT_GITHUB_REPOSITORIES: deployment.repositories.join(' '),
        DSH_SUPERAGENT_GITHUB_REPOSITORY: repository,
        DSH_SUPERAGENT_GITHUB_ACCOUNT: deployment.github.login,
        DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: deployment.github.noreply,
        DSH_SUPERAGENT_GITHUB_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITHUB_PR_HEAD: number && trigger?.meta.isPr === true ? `refs/pull/${number}/head` : '',
      }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment ? {
    cli: { zh: `当前账号 @${deployment.github.login}`, en: `Current account @${deployment.github.login}` },
  } : {},
}
export const name = 'dsh-superagent-github'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(githubKind), 'github: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, githubKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('github', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
/** Returns an error health once `failures` consecutive polls fail, or undefined so a single network interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let interval = 60
  let failures = 0
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then nothing is polled.
  if (!ctx.configured()) { ctx.report('github', health('paused', 'setupPending')); return }
  while (!signal.aborted) {
    const config = ctx.config<GithubConfig>(SOURCE)
    try {
      if (config) interval = await pollRound(ctx, signal)
      else ctx.report('github', health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('github', failed)
    }
    await pause(Math.max(interval, ctx.config<GithubConfig>(SOURCE)?.pollSeconds ?? 60) * 1000, signal)
  }
}
interface Round {
  started: string; signal?: AbortSignal | undefined
  pulls: Map<string, Promise<Pull>>; read: Set<string>; failures: string[]; dropped: string[]; abandoned: string[]
  tally: Tally
}
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, pulls: new Map(), read: new Set(),
  failures: [], dropped: [], abandoned: [], tally: { skipped: 0 } })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
/** A notified Issue or PR to read: changes since `since`, and comments (or an untouched body) since the earlier `from`. */
export interface Retry { repository: string; number: number; since: string; from?: string; pr: boolean; failedAt?: string; attempts?: number }
const earliest = (...times: string[]): string => new Date(Math.min(...times.map(Date.parse))).toISOString()
const RETRY_WINDOW_MS = 24 * 3600_000
/** True when GitHub returns HTTP 410 (Gone); HTTP 404 is retried because it can indicate revoked access to a private repository. */
const deleted = (error: unknown): boolean => error instanceof CliError && error.code === 410
const labelRef = (repository: string, number: number): string => `${repository}#${number}`
/** Records a failed read on the Thread and in the round; deleted (410) or abandoned (24h+) threads do not fail the round. */
function failed(ctx: SourceContext, round: Round, target: PullId, error: unknown, abandoned = false): void {
  const named = labelRef(target.repository, target.number)
  if (deleted(error)) round.dropped.push(named)
  else if (abandoned) round.abandoned.push(named)
  else round.failures.push(`${named}: ${String(error)}`)
  ctx.threads.patch(githubThreadKey(target.repository, target.number), { pollError: String(error) })
}
function included(raw: string): { headers: string; body: string } {
  const split = raw.search(/\r?\n\r?\n/)
  if (split < 0) throw new Error('GitHub returned no HTTP headers')
  return { headers: raw.slice(0, split), body: raw.slice(split).trim() }
}
const ListedSchema = CommentSchema.extend({ issue_url: z.string().nullish(), pull_request_url: z.string().nullish() })
/** Repository-wide event streams; GitHub's `/issues` endpoint includes PRs, and `/issues/comments` covers issue and PR conversation comments (excluding inline review comments). */
const STREAMS = [
  { id: 'issues', observed: (config: GithubConfig) => config.observeIssues || config.observePulls, path: 'issues?state=all' },
  { id: 'comments', observed: (config: GithubConfig) => config.observeComments, path: 'issues/comments?' },
  { id: 'review-comments', observed: (config: GithubConfig) => config.observeComments, path: 'pulls/comments?' },
] as const
/** Polls repository-wide streams (new Issues/PRs, comments, default-branch CI) for each configured repository; each repo and stream fails independently. */
async function pollRepositories(ctx: SourceContext, round: Round): Promise<void> {
  const config = ctx.config<GithubConfig>(SOURCE)
  if (!config) return
  for (const repository of ctx.deployment.repositories) {
    if (stopped(ctx, round)) return
    for (const stream of STREAMS) {
      if (stopped(ctx, round)) return
      if (!stream.observed(config)) { ctx.state.set(KV.github.stream(repository, stream.id), undefined); continue }
      try { await readStream(ctx, round, repository, stream.id, stream.path, config) }
      catch (error) { if (!stopped(ctx, round)) round.failures.push(`${repository} ${stream.id}: ${String(error)}`) }
    }
    // When CI observation is turned off, clear the failure baseline but preserve the revision counter so future triggers have unique IDs.
    if (!config.observeCi) {
      const seen = ctx.state.get(KV.github.branchCi(repository))
      ctx.state.set(KV.github.branchCi(repository), seen && { revision: seen.revision })
      continue
    }
    try { await pollBranchCi(ctx, round, repository) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`${repository} default branch CI: ${String(error)}`) }
  }
}
/**
 * Polls one repository-wide event stream (oldest first) since its cursor and steps the cursor to five seconds before the
 * newest item (`cursorAt`), relying on Trigger ID deduplication so repeated messages are no-ops. While the cursor stays
 * unchanged (including when clamped to the hourly horizon), sending the last page's ETag makes an unchanged list return
 * HTTP 304 and cost no rate limit. Items from before their kind was switched on or beyond the horizon are ignored.
 */
async function readStream(ctx: SourceContext, round: Round, repository: string, id: string, path: string, config: GithubConfig): Promise<void> {
  const name = KV.github.stream(repository, id)
  const stored = ctx.state.get(name)
  const kinds = id === 'issues' ? [...config.observeIssues ? ['issues'] : [], ...config.observePulls ? ['pulls'] : []] : ['comments']
  const before = typeof stored?.started === 'object' ? stored.started : {}
  const started: Record<string, string> = Object.fromEntries(kinds.map(kind => [kind, before[kind] ?? round.started]))
  const horizon = Math.floor((Date.parse(round.started) - POLL_HORIZON_MS) / 3_600_000) * 3_600_000
  const since = new Date(Math.max(Date.parse(stored?.since ?? round.started), horizon)).toISOString()
  const conditional = stored?.etag && stored.since === since ? ['-H', `If-None-Match: ${stored.etag}`] : []
  let raw: string
  const listed = `${path}&sort=updated&direction=asc&per_page=100&since=${encodeURIComponent(since)}`
  try { raw = await ctx.commands.withSignal(round.signal).forRepository(repository).api(listed, '--include', ...conditional) }
  catch (error) {
    if (error instanceof CliError && error.code === 304) return
    throw error
  }
  const { headers, body } = included(raw)
  const items = validItems(ListedSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const { login } = ctx.deployment.github
  const fresh = (at: string | null | undefined, kind: string) =>
    kind in started && Date.parse(at ?? '') >= Math.max(Date.parse(started[kind]!), horizon)
  for (const item of items) {
    // Stopping mid-stream aborts before advancing the cursor so unread items are retried.
    if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
    if (sameName(item.user.login, login)) continue
    if (id === 'issues') {
      const issue = IssueSchema.safeParse(item)
      const pr = issue.success && !!issue.data.pull_request
      if (!issue.success || !fresh(issue.data.created_at, pr ? 'pulls' : 'issues')) continue
      await ctx.receive(pr ? pullTrigger(repository, issue.data, login) : issueTrigger(repository, issue.data, login))
      nameThread(ctx, repository, issue.data.number, issue.data.title)
      continue
    }
    const number = Number(/\/(?:issues|pulls)\/(\d+)$/.exec((id === 'comments' ? item.issue_url : item.pull_request_url) ?? '')?.[1])
    if (!number || !fresh(item.updated_at ?? item.created_at, 'comments')) continue
    const isPr = id === 'review-comments' || /\/pull\//.test(item.html_url ?? '')
    const ref: PullRef = { repository, number, isPr, ...item.html_url ? { url: item.html_url } : {} }
    const trigger = commentTrigger(item, ref, id === 'comments' ? 'conversation' : 'inline', login)
    if (trigger.text) await ctx.receive(trigger)
  }
  const newest = Math.max(...items.map(item => Date.parse(item.updated_at ?? '')).filter(Number.isFinite))
  const moved = Number.isFinite(newest) ? cursorAt(new Date(newest).toISOString()) : since
  const next = Date.parse(moved) > Date.parse(since) ? moved : since
  const etag = /^etag:\s*(.+)$/im.exec(headers)?.[1]?.trim()
  // The ETag belongs to this request, which the next round repeats only while the cursor stays unchanged.
  ctx.state.set(name, { since: next, started, ...etag && next === since ? { etag } : {} })
}
/** Polls default-branch CI checks for one repository, emitting a trigger only when the set of failing checks changes after the initial baseline. */
async function pollBranchCi(ctx: SourceContext, round: Round, repository: string): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal).forRepository(repository)
  const { default_branch: branch } = await commands.api(z.looseObject({ default_branch: z.string() }), '')
  const head = await commands.api(z.looseObject({ sha: z.string() }), `commits/${encodeURIComponent(branch)}`)
  const snapshot = await pullChecks(commands, head.sha, round.tally)
  const previous = ctx.state.get(KV.github.branchCi(repository))
  // The first observation after switching on or renaming the default branch establishes the baseline.
  const known = previous?.branch === branch ? previous.failures : undefined
  const failures = ciFailures(snapshot)
  const counts = ciCounts(snapshot)
  // Retain previous failures while checks are still running so recovery is reported only once all checks pass.
  const now = failures.length || !counts.running ? failures : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    const summary = ciSummary(snapshot, `${repository} ${branch}`, `github/${repository}/commits/${head.sha}/checks`)
    const url = `https://github.com/${repository}/commit/${head.sha}`
    await ctx.receive(branchCiTrigger(repository, branch, head.sha, revision, summary, url))
    ctx.threads.describe(githubCiThreadKey(repository, branch), {
      label: `CI on ${shortRepo(repository, ctx.deployment.repositories)} (${branch})`,
      facts: { repository: { value: repository }, ci: ciFact(counts) },
    })
  }
  ctx.state.set(KV.github.branchCi(repository), { branch, failures: now, revision })
}
/**
 * One polling round: account-wide notifications filtered to watched repositories, then observed repository streams, then the
 * PRs of open tickets with their CI, then subscribed Threads. Each step and each Issue, PR, or Thread fails independently
 * so all steps run before the round fails. Other read failures (including 404) fail the round toward the error threshold,
 * whereas deleted (410) or abandoned (24h+) threads are recorded only on the thread and in health detail.
 * @returns the polling interval requested by GitHub, in seconds.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<number> {
  const round = newRound(signal)
  const notified = await pollNotifications(ctx, round).then(value => ({ value }), (error: unknown) => ({ error }))
  await pollRepositories(ctx, round)
  await pollTicketPulls(ctx, signal, round)
  await pollThreads(ctx, signal, round)
  if ('error' in notified) throw notified.error
  const { count, interval } = notified.value
  if (signal?.aborted) return interval
  if (round.failures.length) throw new Error(`${round.failures.length} GitHub reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const named = (items: string[]) => [...new Set(items)].sort((a, b) => a.localeCompare(b)).join(', ')
  const dropped = (round.dropped.length ? `; deleted on GitHub: ${named(round.dropped)}` : '')
    + (round.abandoned.length ? `; dropped after their reads kept failing: ${named(round.abandoned)}` : '')
    + (round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : '')
  const repos = ctx.deployment.repositories.length
  const prefix = repos > 1 ? `${repos} repos; ` : ''
  ctx.report('github', { state: 'ready', detail: `${prefix}${count} notifications; next poll ≥ ${interval}s${dropped}`, at: round.started })
  return interval
}
/** Reads account-wide notifications since the cursor, filters to configured repositories, and reads each notified Issue or PR, advancing the cursor atomically with the retry map. */
async function pollNotifications(ctx: SourceContext, round: Round): Promise<{ count: number; interval: number }> {
  const { state } = ctx
  const commands = ctx.commands.withSignal(round.signal)
  const since = state.get(KV.github.since) ?? round.started
  if (state.get(KV.github.since) === undefined) state.set(KV.github.since, since)
  const { repositories } = ctx.deployment
  const query = `all=true&per_page=50&since=${encodeURIComponent(since)}`
  const raw = await commands.notifications(query, '--include')
  const { headers, body } = included(raw)
  const asked = Number(/x-poll-interval:\s*(\d+)/i.exec(headers)?.[1] ?? 60)
  const interval = Math.max(60, Number.isFinite(asked) ? asked : 60)
  const notifications = /rel="next"/.test(headers)
    ? await commands.notificationPages(NotificationSchema, query, round.tally)
    : validItems(NotificationSchema, z.array(z.unknown()).parse(JSON.parse(body)), round.tally)
  const retries = { ...state.get(KV.github.retries) }
  // Failed items from the previous round run first (dropping any for repositories no longer configured), followed by newly notified items in chronological order.
  const items = new Map<string, Retry>()
  for (const [id, retry] of Object.entries(retries)) {
    const repo = canonicalRepo(retry.repository, repositories)
    if (!repo) { delete retries[id]; continue }
    items.set(id, { ...retry, repository: repo })
  }
  for (const notification of notifications.reverse()) {
    const repository = canonicalRepo(notification.repository.full_name, repositories)
    if (!repository) continue
    const address = githubAddress(notification.subject.url ?? '', repository)
    if (!address || address.discussion) continue
    const { number, pr } = address
    const id = pullKey({ repository, number })
    const known = items.get(id)
    const read = known?.since ?? [state.get(KV.github.cursor(repository, number)) ?? since, since].sort().at(-1)!
    // A comment announced late is older than the cursors, so comments are read from well before the notification.
    const notified = Date.parse(notification.updated_at ?? '')
    const lagged = Number.isFinite(notified) ? [new Date(notified - NOTIFICATION_LAG_MS).toISOString()] : []
    const from = earliest(known?.from ?? read, read, ...lagged)
    items.set(id, { ...known ?? { repository, number, pr }, since: read, ...Date.parse(from) < Date.parse(read) ? { from } : {} })
  }
  for (const [id, item] of items) {
    if (stopped(ctx, round)) return { count: notifications.length, interval }
    round.read.add(id)
    try {
      await readNotified(ctx, round, item)
      delete retries[id]
    } catch (error) {
      if (stopped(ctx, round)) return { count: notifications.length, interval }
      const retry = { ...item, failedAt: item.failedAt ?? round.started, attempts: (item.attempts ?? 0) + 1 }
      // Abandon notification retries after 24 hours of failures so a permanently unreadable thread does not hold source health in error; its cursor stays so a later notification or thread poll still reads what was missed.
      const abandoned = Date.parse(round.started) - Date.parse(retry.failedAt) >= RETRY_WINDOW_MS
      failed(ctx, round, item, error, abandoned)
      if (!deleted(error) && !abandoned) { retries[id] = retry; continue }
      delete retries[id]
    }
  }
  ctx.atomic(() => { state.set(KV.github.since, cursorAt(round.started)); state.set(KV.github.retries, retries) })
  return { count: notifications.length, interval }
}
async function readNotified(ctx: SourceContext, round: Round, item: Retry): Promise<void> {
  const { repository, number, since } = item
  const from = item.from ?? since
  const repoCommands = ctx.commands.withSignal(round.signal).forRepository(repository)
  // A body opened before the cursor but within the lag window is read only while nothing changed it since it was opened:
  // a later edit may have been made by someone other than its author, who would be the actor.
  const opened = (created: string | undefined, updated: string | null | undefined) => !!created
    && (Date.parse(created) >= Date.parse(since) || (Date.parse(created) >= Date.parse(from) && updated === created))
  let isPr = item.pr
  if (!isPr) {
    const issue = await repoCommands.api(IssueSchema, `issues/${number}`)
    // `issues/<n>` also returns PRs with `pull_request` set; handle them in the PR branch below.
    isPr = !!issue.pull_request
    if (!isPr) {
      // An Issue opened by someone other than the agent since the cursor brings its body so a mention in it reaches the gate.
      // A mention added by a later edit to the body is not read: only the author can be the actor of the body.
      const { login } = ctx.deployment.github
      if (opened(issue.created_at, issue.updated_at) && !sameName(issue.user.login, login)) await ctx.receive(issueTrigger(repository, issue, login))
      await intakeComments(ctx, { repository, number, isPr: false, url: issue.html_url }, from, round)
      nameThread(ctx, repository, number, issue.title)
    }
  }
  if (isPr) {
    const pr = await pull(ctx, round, repository, number)
    // Emit a PR description trigger for PRs opened since the cursor; its ID is the same as the one produced by the repository PR stream.
    const { login } = ctx.deployment.github
    if (pr.created_at && opened(pr.created_at, pr.updated_at) && !sameName(pr.user.login, login)) {
      const body = { number, title: pr.title ?? '', body: pr.body, user: pr.user, created_at: pr.created_at, html_url: pr.html_url }
      await ctx.receive(pullTrigger(repository, body, login))
    }
    await intakeComments(ctx, { repository, number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, from, round)
    if (pr.title) nameThread(ctx, repository, number, pr.title)
  }
  ctx.state.set(KV.github.cursor(repository, number), cursorAt(round.started))
  ctx.threads.patch(githubThreadKey(repository, number), { pollError: undefined })
}
/** Reads and observes a PR at most once per polling round. */
function pull(ctx: SourceContext, round: Round, repository: string, number: number): Promise<Pull> {
  const id = pullKey({ repository, number })
  let read = round.pulls.get(id)
  if (!read) {
    read = readPull(ctx, repository, number, round.signal).then(async pr => { await observePull(ctx, pr); return pr })
    round.pulls.set(id, read)
  }
  return read
}
async function intakeComments(ctx: SourceContext, ref: PullRef, since: string, round: Round): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal).forRepository(ref.repository)
  const { login } = ctx.deployment.github
  const kinds = ref.isPr ? ['conversation', 'inline', 'review'] as const : ['conversation'] as const
  for (const kind of kinds) {
    const suffix = `&since=${encodeURIComponent(since)}`
    const path = kind === 'conversation' ? `issues/${ref.number}/comments?per_page=100${suffix}` : kind === 'inline' ? `pulls/${ref.number}/comments?per_page=100${suffix}` : `pulls/${ref.number}/reviews?per_page=100`
    const comments = await commands.pages(CommentSchema, path, round.tally)
    for (const comment of comments) {
      // Stopping mid-read throws so the thread's cursor stays where it was.
      if (stopped(ctx, round)) throw new Error('The GitHub Source stopped during the poll')
      const timestamp = Date.parse(comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? '')
      if (!Number.isFinite(timestamp) || timestamp < Date.parse(since)) continue
      if (sameName(comment.user.login, login)) continue
      // A review decision without a body still reaches the ticket: a worker may be waiting for that approval.
      const trigger = commentTrigger(comment, ref, kind, login)
      if (trigger.text) await ctx.receive(trigger)
    }
  }
}
export async function pollTicketPulls(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  const unique = new Map<string, PullId>()
  for (const target of ctx.tickets.open().flatMap(ticket => pullsOf(ticket, true))) {
    const repository = canonicalRepo(target.repository, ctx.deployment.repositories)
    if (!repository) continue
    unique.set(pullKey({ repository, number: target.number }), { repository, number: target.number })
  }
  for (const target of unique.values()) {
    if (stopped(ctx, round)) return
    try {
      const pr = await pull(ctx, round, target.repository, target.number)
      if (pr.state !== 'closed' && !pr.merged) {
        // A PR the agent opened for a ticket that started on an Issue in the same repository closes that Issue when it merges.
        // Its own failure does not hold back the PR's CI poll.
        try { await linkOriginIssue(ctx, pr, round.signal) } catch (error) { if (!stopped(ctx, round)) failed(ctx, round, target, error) }
        await pollChecks(ctx, round, pr)
      }
    } catch (error) { if (!stopped(ctx, round)) failed(ctx, round, target, error) }
  }
}
/** Polls a PR's CI checks; only changes after the first baseline observation become Triggers. */
async function pollChecks(ctx: SourceContext, round: Round, pr: Pull): Promise<void> {
  const repoCommands = ctx.commands.withSignal(round.signal).forRepository(pr.repository)
  const snapshot = await pullChecks(repoCommands, pr.head.sha, round.tally)
  const fingerprint = key(JSON.stringify(snapshot))
  const previous = ctx.state.get(KV.github.ci(pr.repository, pr.number))
  if (previous?.fingerprint === fingerprint) return
  const revision = previous ? previous.revision + 1 : 0
  if (previous) {
    await ctx.receive(ciTrigger(pr, revision, ciSummary(snapshot, `PR ${pr.repository}#${pr.number}`, `github/${pr.repository}/pulls/${pr.number}/checks`)))
  }
  ctx.state.set(KV.github.ci(pr.repository, pr.number), { fingerprint, revision })
  ctx.threads.describe(githubThreadKey(pr.repository, pr.number), { facts: { ci: ciFact(ciCounts(snapshot)) } })
}
/** Short display name for `repository`: just `name` when all watched repos share one owner, else `owner/name`. */
function shortRepo(repository: string, repositories: readonly string[]): string {
  const owners = new Set(repositories.map(item => item.split('/')[0]!.toLowerCase()))
  return owners.size <= 1 ? repository.split('/')[1] ?? repository : repository
}
function nameThread(ctx: SourceContext, repository: string, number: number, title: string): void {
  const thread = githubThreadKey(repository, number)
  const prefix = ctx.deployment.repositories.length > 1 ? `${shortRepo(repository, ctx.deployment.repositories)}#${number}` : `#${number}`
  ctx.threads.patch(thread, { repository, title })
  ctx.threads.describe(thread, {
    label: `${prefix} ${title}`,
    facts: {
      ...(ctx.deployment.repositories.length > 1 ? { repository: { value: shortRepo(repository, ctx.deployment.repositories) } } : {}),
      number: { value: `#${number}` },
    },
  })
}
/** Polls subscribed Issue and PR Threads not already read in this round; a deleted (410) Issue is still polled within the horizon (costing one read) and does not fail the round. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, round = newRound(signal)): Promise<void> {
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async thread => {
    const parsed = parseGithubThread(thread.ref.id)
    try { await pollThread(ctx, round, thread) }
    catch (error) {
      if (stopped(ctx, round)) throw error
      if (deleted(error) && parsed && 'number' in parsed) round.dropped.push(labelRef(parsed.repository, parsed.number))
      else round.failures.push(`${thread.key}: ${String(error)}`)
      throw error
    }
  }, thread => {
    const parsed = parseGithubThread(thread.ref.id)
    return !!parsed && 'number' in parsed && round.read.has(pullKey(parsed))
  })
}
async function pollThread(ctx: SourceContext, round: Round, thread: Thread): Promise<void> {
  const parsed = parseGithubThread(thread.ref.id)
  if (!parsed) throw new Error(`Subscribed thread has no GitHub repository and issue/PR number: ${thread.key}`)
  // The default branch's CI Thread has no Issue or PR to read; its CI arrives as Triggers.
  if ('branch' in parsed) return
  const repository = canonicalRepo(parsed.repository, ctx.deployment.repositories)
  if (!repository) return
  const { number } = parsed
  round.read.add(pullKey({ repository, number }))
  if (typeof thread.meta.isPr !== 'boolean' || typeof thread.meta.title !== 'string') {
    const issue = await ctx.commands.withSignal(round.signal).forRepository(repository).api(IssueSchema, `issues/${number}`)
    ctx.threads.patch(thread.key, { repository, number, isPr: !!issue.pull_request, url: issue.html_url })
    if (issue.title) nameThread(ctx, repository, number, issue.title)
    thread = ctx.threads.get(thread.key) ?? thread
  }
  const checkpoint = KV.github.cursor(repository, number)
  const since = ctx.state.get(checkpoint) ?? thread.createdAt
  if (thread.meta.isPr === true) {
    const pr = await pull(ctx, round, repository, number)
    await intakeComments(ctx, { repository, number, isPr: true, url: pr.html_url, prAuthor: pr.user.login }, since, round)
  } else await intakeComments(ctx, { repository, number, isPr: false }, since, round)
  ctx.state.set(checkpoint, cursorAt(round.started))
}
