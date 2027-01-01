/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimNote, claimPull, pullRequests, readPull, ticketRepository, type Pull } from '../../sources/github-pull.ts'
import { notListed, referenced, repositoryMeant, type Repository } from '../../sources/github-repository.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  sendReplies(): Promise<void>
  /** Prepares a directory of the ticket's for another repository on the GitHub Source's list, once; see `DshExecutor.checkout`. */
  checkout(ticketId: string, repository: Repository): Promise<string>
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  const home = (): Repository => {
    const repository = ticketRepository(host.github, host.store.tickets.get(ticketId) ?? ticket)
    if (!repository) throw new Error(notListed('This ticket\'s repository'))
    return repository
  }
  /** The key of a GitHub Issue's or PR's Thread as the worker wrote it; undefined for any other Thread. */
  const githubThread = (thread: string): string | undefined => thread.startsWith('github:') && !thread.startsWith('github:ci:')
    ? `github:${referenced(host.github.deployment.repositories, thread.slice('github:'.length), home()).id}` : undefined
  return [
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says, or waiting for someone else\'s PR; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root>, slack:<channel>:<root>, github:<number> or github:<owner>/<name>#<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => {
        // A key as a card shows it is taken as it is; one written from a PR's repository and number has GitHub's spelling.
        const known = host.github.threads.get(args.thread) ? args.thread : githubThread(args.thread) ?? args.thread
        host.engine.markUnrelated(ticketId, known, args.reason)
        return { removed: true, thread: known }
      },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number> or github:<owner>/<name>#<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const thread = githubThread(args.thread) ?? args.thread
        const followed = host.engine.followForContext(ticketId, { source: thread.slice(0, at), id: thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, thread, args.reason))
        return { followed, thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_checkout',
      description: 'Get this ticket\'s directory for another watched repository, prepared like its own, on a branch named after the ticket.',
      schema: z.object({ repository: z.string().min(1).describe('One of DSH_SUPERAGENT_GITHUB_REPOSITORIES, as owner/name.') }).strict(),
      execute: async args => {
        const repository = repositoryMeant(host.github.deployment.repositories, args.repository)
        if (!repository) throw new Error(`${notListed(args.repository)}, so this ticket cannot change it`)
        return { repository: repository.name, directory: await host.checkout(ticketId, repository) }
      },
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github.login} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
        pr_repository: z.string().nullish().describe('With pr_number: the PR\'s repository, as owner/name; default the ticket\'s.'),
        pr_role: z.enum(['deliverable', 'prerequisite']).nullish().describe('With pr_number: deliverable when the merge finishes the ticket, the default in its repository; prerequisite, the default in others, when the ticket goes on after the merge, which wakes you. Anyone\'s PR may be a prerequisite.'),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        const own = home()
        const repository = args.pr_repository ? repositoryMeant(host.github.deployment.repositories, args.pr_repository) : own
        if (!repository) throw new Error(`${notListed(args.pr_repository!)}, so its PRs cannot be followed`)
        const pull = args.pr_number != null ? await readPull(host.github, { repository, number: args.pr_number }, signal) : undefined
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          const follow = (pr: Pull) => pullRequests(host.store.tickets.get(ticketId)!).find(item => item.repository === pr.repository.key && item.number === pr.number)
          const before = pull && follow(pull)
          const refused = pull && claimPull(host.github, ticketId, pull, args.pr_role ?? undefined)
          if (refused) throw new Error(refused)
          const followed = pull && follow(pull)
          const role = followed?.role ?? args.pr_role ?? (repository.key === own.key ? 'deliverable' : 'prerequisite')
          // Nothing will wake the ticket for a prerequisite that ended before it was followed as one, and ready would end the ticket with its work undone.
          const unawaited = !before || (before.role === 'deliverable' && before.state !== 'open')
          if (pull && unawaited && role === 'prerequisite' && pull.state !== 'open' && args.state === 'ready') {
            throw new Error(`PR ${repository.name}#${pull.number} ${pull.merged ? 'has merged' : 'was closed without merging'} already, so there is nothing to wait for and this report was not recorded. `
              + 'Go on with the work that follows it, and report ready without this pr_number once that is done')
          }
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          // GitHub's state as just read, so a worker does not wait for a prerequisite that merged before the ticket followed it.
          const note = pull && claimNote(host.github, ticketId, pull, before?.role)
          const pr = pull && { ...repository.key === own.key ? {} : { repository: repository.name }, number: pull.number, role, state: pull.merged ? 'merged' : pull.state,
            ...(note ? { note } : {}) }
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}), ...(pr ? { pull_request: pr } : {}) }
        })
      },
    }),
  ]
}
