# 003 Execution

This document follows an accepted Ticket through execution, delivery and recovery. It builds on [001 Domain model](001-domain.md) and [002 Authorization](002-authorization.md).

## Ticket stages

Each open Ticket has one stage, determined by what it is waiting for. Read the table from top to bottom; the first matching row wins.

| Stage | Condition | Panel label |
| --- | --- | --- |
| person / delivery | Delivering an Input to the Executor Session failed; it is retried after 2 seconds, then after a delay that doubles up to a minute, and a success, a new Assignment or the Ticket's end clears it | Input undelivered |
| person / answer | It has an Attention | Awaiting answer |
| person / review | The latest Report is `ready` | Awaiting review |
| person / blocked, failed | The latest Report is `blocked` or `failed`, and no person's message reached the Ticket since | Blocked · Failed |
| working / queued | No Assignment, or a pending one | Queued |
| idle | The latest Report is `waiting`, or the Assignment ended | Waiting for a Trigger |
| working | Everything else | Working |

A `person` stage means the Ticket cannot continue without human input. A new human message releases a `blocked` or `failed` Ticket to its Executor, so it moves to the next matching stage, usually `working`.

An `idle` Ticket has finished its turn without an outstanding question. A Trigger on a subscribed Thread can continue it.

## The Executor

Each Ticket gets an Executor Session named `worker-<ticket id>` and a directory named after the Ticket's short name. Directories are created under the configured execution root, which defaults to `<stateDir>/work`. In this fork, a database created by declarative seeding (`src/seed.ts`) sets that root to `/workspace/.superagent-tickets` instead, beside the repository checkout, so that a Docker daemon which mounts only the workspace sees the Ticket directories at the same path; `DSH_SUPERAGENT_TICKET_ROOT` (an absolute path) or the seed file's `executor.directory` chooses another root, and an empty `executor.directory` keeps `<stateDir>/work`. The root applies to Tickets accepted after it is set: a Ticket keeps the directory it was given.

Executor Sessions run commands without approval as the operator's OS user. Their `dsh-superagent-worker` preset contains the tools needed for work and moves foreground shell commands to background jobs after 5 seconds. This lets a worker receive new messages at the next step instead of waiting for a long command to finish.

The main Session uses `dsh-superagent-router`, which omits shell, job, and filesystem tools and exposes only `skill` alongside the application's `orchestrator_*` routing and read-only assessment tools. Sessions retain the preset selected at creation. Worker subagents use DeepSeek Harness's `standard` preset.

### Background work and worker slots

When a turn ends with shell jobs or subagents still running, the Ticket keeps its worker slot and stays working. It is not reported as waiting, and the main Session receives no waiting report. A completed job or subagent wakes the Executor with its result in the same slot. Once a turn ends with no background work, the Executor reports waiting normally.

After each turn, background work has at most 30 minutes to finish. At that limit, shell jobs are killed and the Ticket is reported waiting. The report includes the Executor's last words and which jobs were killed or subagents remain active. Subagents are allowed to continue. The Executor reads killed-job results on its next turn.

A handoff to a person frees the slot immediately and leaves the Report in effect. This applies after a `ready` Report or a question, unless another Input arrived since, and after any `blocked` or `failed` Report.

At handoff, subagents stop. Shell jobs, such as a server offered for review, may continue until the Assignment ends. They hold no slot and are exempt from the 30-minute limit, including after later turns. Their completion does not wake the Executor; it reads the results on its next turn.

A person can also start a turn by writing directly in the Executor Session. Its background work follows the same rules.

When an Assignment ends, its shell jobs are killed without waking the Session. Its subagents are released, and any completion turns they wake are dropped. The replacement Assignment and its waiting Inputs start after that shutdown finishes.

Stopping or restarting the plugin inside the DeepSeek Harness process uses the same shutdown path. Inputs not yet taken into Session history are retained. Shutdown waits up to 10 seconds for each worker's background work; a process restart ends that work outright. An Assignment interrupted while busy restarts with a recovery note.

Worker subagents, including nested ones, use DeepSeek Harness's `standard` preset with the worker's permissions. They retain only the worker's allowed work tools, and lose those tools when the Ticket ends. Under `standard`, a shell command moves to the background after 60 seconds. A subagent's jobs are killed when it ends.

### Preparing a Ticket directory

Before the first Assignment, if the Ticket directory does not exist, the prepare command runs once with `sh` in the execution root. It has ten minutes to finish. Without a prepare command, the worker starts in an empty directory.

Each launch checks that the directory's `origin` is the Ticket's repository, unless that is the default one. A prepare command that uses one fixed clone would otherwise let an Executor push to the wrong repository. Such a Ticket fails and says which repository was checked out.

An Executor whose work needs another repository on the list asks for a directory with `orchestrator_checkout`. The same command runs again with that repository and directory in its variables, and the same checks apply. The directory is `<Ticket directory>.repos/<owner>/<name>`, and a repeated request returns it as it is. If the command fails, the Executor gets its output and the Ticket goes on. What the command left behind is never returned as ready: a repeated request says so until the Executor has removed the directory.

A failed command fails the Ticket and records its output. A retry or a person's message on one of the Ticket's Threads tries preparation again. A typical command uses `git worktree` to create a checkout. A pull request belongs to the Ticket when its branch's last path segment matches the Ticket's short name.

### Concurrency

A Ticket holds a worker slot from the start of a launch, including preparation, or from the delivery that wakes its idle Executor. It also holds the slot throughout an active turn.

The configured concurrency limit applies to these slots, with one extra slot for a person's message or a status request. Such a wake can use the extra slot when normal slots are full, and takes the next free slot before a new launch. New work therefore cannot prevent a person from continuing an existing Ticket.

Other Inputs, such as CI results, wait for a normal slot. A launch waits in `working / queued` until a slot is free. Launches run concurrently, so a slow prepare command delays only its own Ticket, or, with several repositories, also others waiting to prepare the same repository.

### Execution variables

The prepare command and Executor instructions receive the same execution variables. The command reads environment variables; the Executor reads their values and descriptions in its prompt. None contains credentials.

| Variable | Registered by | Value |
| --- | --- | --- |
| `DSH_SUPERAGENT_DIR`, `DSH_SUPERAGENT_NAME`, `DSH_SUPERAGENT_TICKET` | Executor | The Ticket's directory, short name and id |
| `DSH_SUPERAGENT_SELF_REVIEW_ROUNDS` | Executor | The most self-review rounds per pull request; 0 turns them off |
| `DSH_SUPERAGENT_SELF_REVIEW_MODE` | Executor | How self-reviews run: `native` or `delegate` |
| `DSH_SUPERAGENT_BLOCKED_COMMANDS` | Executor | Commands the Executor may not run |
| `DSH_SUPERAGENT_GITHUB_REPOSITORY` | GitHub | The repository the Ticket works in, `owner/name`: the one the main Session named on accept, else the one it started in, else the default one |
| `DSH_SUPERAGENT_GITHUB_REPOSITORIES` | GitHub | Every repository on the Source's list, separated by spaces |
| `DSH_SUPERAGENT_GITHUB_ACCOUNT`, `DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL` | GitHub | The agent account and its commit email |
| `DSH_SUPERAGENT_GITHUB_NUMBER`, `DSH_SUPERAGENT_GITHUB_PR_HEAD` | GitHub | The Issue or pull request that started the Ticket, and its head ref when it is a pull request; empty when that is in another repository |
| `DSH_SUPERAGENT_FEISHU_BOT`, `DSH_SUPERAGENT_FEISHU_CHAT` | Feishu | The bot, and the chat that started the Ticket |
| `DSH_SUPERAGENT_SLACK_BOT`, `DSH_SUPERAGENT_SLACK_CHANNEL` | Slack | The bot, and the channel that started the Ticket |

Ticket-specific values come from its directory and originating Trigger. Other values come from the current deployment settings. Only the panel can change execution environment settings; text sent to the main Session cannot change the configured shell command.

Workers reach GitHub through the agent account's `gh` and Feishu through the bot's `lark-cli`. They read Slack, and download its files, through `slack-bot`, which posts nothing. Blocked commands fail when invoked by name.

These wrappers and directories establish defaults, not a security boundary. A worker can still execute a program by absolute path.

## Self-review

Before it reports `ready`, an Executor that changed code has the change reviewed by a reviewer that does not share its context. `selfReviewRounds` in the Execution settings limits the rounds per pull request, from 0 to 5; the default is 3, and 0 turns the review off. `selfReviewMode` says who reviews:

- `native`, the default: [OpenCodeReview](https://github.com/alibaba/open-code-review) (`ocr review`), with the model configured for it. New subagents on the Executor's model review what it leaves out or does not finish.
- `delegate`: new subagents on the Executor's model review everything. `ocr delegate` only lists the files and their review rules, so `ocr` needs no model. This is usually faster on large files, and each step is visible in the subagents' Sessions.

1. The Executor opens its pull request as a draft, or normally where the repository refuses drafts.
2. Each round is a new review of the change between the base and head commits. In `native` mode it is a new run of `ocr review`, given the original request, shortened when it is longer than `ocr` accepts. The Executor's subagents review the code files `ocr` leaves out, such as tests, unsupported types and very large diffs, and those a run that was cut off did not finish. Where `ocr` is missing, has no model or keeps failing, they review the whole change, as they always do in `delegate` mode.
3. Subagents get the original request, the pull request's description as claims to check, the files and their rules, but not the Executor's reasoning. Up to three share a large change, and each accounts for every file it was given. The posted review ends by saying who reviewed what, and what nobody reviewed.
4. The Executor posts each round as one GitHub review with event `COMMENT`, naming the round and the reviewed commit, with one inline comment per finding. A round without findings is posted too.
5. It checks each finding, then fixes it and resolves the thread, or declines it with a reason there.
6. Another round starts only when code changed in response. Then the Executor marks the pull request ready for review, follows CI and reports `ready`.

The posted reviews are the record of the rounds, so a restarted or follow-up Executor continues the count, after handling the threads an earlier round left unresolved. The GitHub Source ignores what the agent account posts, so these reviews start no Ticket and wake no Executor; people's replies in their threads arrive as usual.

`ocr review` runs as a background job. A job killed at the 30-minute limit above does not wake the Executor, so each run has to end before it. That limit counts from the end of the turn, which comes after the start of the run, so the prompt can come close to it: `ocr` stops each group of files after 27 minutes (`--timeout 27`), and GNU `timeout` ends the run after 29, for one with more groups than it reviews at a time. Asked to stop, `ocr` still waits for model requests that place its comments, which can take minutes, so `timeout` kills it 30 seconds later (`--kill-after=30s`). A killed run writes no result, and subagents review the whole change. Without GNU `timeout`, such a run can still reach the host's limit, and its kill leaves the Ticket waiting.

The run makes one pass (`--effort low`), since each round is a new review anyway. `ocr` multiplies `--timeout` by its number of passes, so the two options go together: one pass without `--timeout` would stop after 15 minutes, and two with 27 would take up to 54. A run that was cut off is not resumed: `ocr` counts a group as done after its first pass, so it can report a resumed run as complete without a single model call.

Turning the review off while a Ticket is under way still lets the Executor mark its draft ready for review.

The review is not an approval: it does not count towards required approvals or auto-merge, and external review bots keep their own limit of three rounds. It is an instruction in the prompt. The host does not check that it ran and accepts a `ready` Report without it.

## Merging

Auto-merge is governed by the **Delivery requirements** prompt. The host has no merge-specific decision logic.

By default, the Executor never enables auto-merge as the agent account: GitHub attributes the merge to whoever enabled it. Delivery requirements must name another account's CLI for merging. Without one, people merge the pull request.

The default instructions allow auto-merge only for a pull request opened for the Ticket, when it is ready, the required approvals cover the head commit, and additions plus deletions total fewer than 200 lines. Before pushing another revision, the Executor withdraws auto-merge.

Reviews without a body, such as approvals, also arrive as Triggers and can wake an Executor waiting for review. These instructions govern the agent, not GitHub's merge rules. To enforce approvals, require them in branch protection and dismiss stale approvals. Omit the merge CLI or remove the auto-merge paragraph to require manual merging.

## How a Ticket ends

- **Ready without a pull request:** a `ready` Report ends the Ticket as completed.
- **Nothing to do:** an Executor that finds no work for a person to act on, such as a request that does not reproduce or is superseded, reports `dropped`. The Ticket ends without a message, unless a matched rule asks for one, and a person's later message on its Threads resumes it.
### Pull requests

A Ticket follows the pull request it started from once its Executor reports it. It also follows each pull request opened from its branch once reported by the Executor or found by the GitHub Source. Reopened pull requests are followed again.

When the Ticket started on an Issue, the GitHub Source appends `Closes #<number>` to the description of each open pull request the Ticket opened, so merging it into the default branch closes the Issue. It leaves the description alone when it already names the Issue with a closing keyword, or with `Refs #<number>` or `Part of #<number>` because the pull request resolves the Issue only in part.

The Ticket is done when none of the pull requests it opened remain open. If it opened none, all pull requests it follows must be closed. It then ends with the outcome of the last relevant close and keeps its Subscriptions, allowing a later human comment to resume it.

#### Several repositories

A Thread, a resource and a reference name their repository: `github:owner/name#12`, `github/owner/name/pulls/12` and `owner/name#12`. Records keep the first name a repository had here, also after GitHub renames it. An Executor may leave the repository out, as in `github:12` or `github/pulls/12`, and then means the one its Ticket works in. The main Session may do so only while one repository is listed.

No work starts in a repository the agent account cannot push to, or that is archived, as the last start found it, and a Ticket already there waits. The Deployment page names such a repository; **Check again** there looks once more.

A pull request in the Ticket's own repository is a deliverable unless the Executor says otherwise, and one in any other repository is a prerequisite. This holds too for a pull request the Source finds on the Ticket's branch before the Executor reports it. A deliverable in another repository than the Issue's closes it with `Closes owner/name#<number>`.

When a repository leaves the list, its Threads are no longer read and replies there are dropped. A Ticket that waits for a pull request there stays open, and the Thread's error says why.

#### Prerequisites

Work sometimes has to wait for another pull request to merge first. The Executor reports that one with `pr_role: prerequisite`; every other followed pull request is a deliverable, and only deliverables decide when the Ticket is done.

When a prerequisite merges, or closes without merging, the Ticket gets an Input and its Executor goes on in the same Session. That Input counts as what the Ticket waited for, so it also reaches an Executor that reported `blocked` or `failed`. A restart or a retry delivers it again if the Executor had not read it.

A `ready` Report on a Ticket with an open prerequisite asks people to review it. It does not end the Ticket while one is open or its close is unread, even if a deliverable from earlier work has merged. Once none is, it ends a Ticket that has only prerequisites as completed. A `ready` Report that names a prerequisite which ended before the Ticket followed it as one is refused: nothing would wake the Executor, so it is told to go on at once.

The Ticket's own prerequisites are subscribed to like its other pull requests. Merging one must not close the Issue the Ticket started on, so on the next poll every closing reference to that Issue in its description, such as `Fixes #<number>`, becomes `Part of #<number>`. Closing keywords in commit messages cannot be changed this way; the Executor is told not to write them. If the pull request becomes the deliverable after all, the answer to that Report asks the Executor to write the closing reference again.

As for any pull request of the Ticket, the last path segment of its branch must be the Ticket's name, such as `prep/<name>` beside `superagent/<name>`. The agent's pull request from any other branch is only waited for, which the answer to the Report says.

A pull request the agent did not open, such as a release bot's, can be a prerequisite of any number of Tickets. They only wait for its end: its comments and CI reach none of them, and its messages grant nothing. `orchestrator_thread_unrelated` ends the wait.

A close does not end the Ticket while resumed, retried or recovered work is unfinished. It also waits if the Executor acknowledged or answered a follow-up it owns but has not since made a non-progress Report or ended a turn after reading that message. A later `ready` Report ends the Ticket once the same pull-request completion rule is satisfied.

Chat Channels receive one final notice about the pull-request outcome. GitHub already displays the outcome on the pull request itself. Removing a Ticket's Subscription to a pull request also stops it following that pull request.

"Awaiting review" therefore means a `ready` Report with a pull request.

### Follow-ups and context Threads

The Executor decides human follow-ups on its Ticket's own Threads. It handles in-scope requests and hands back requests beyond its scope or for another Ticket. Once no Executor owns the message, it becomes a candidate for the main Session. The main Session may otherwise act on the follow-up only to stop work at the person's request.

An Input counts as read after the Session takes it into a step and subsequently reports or ends a turn. When a Ticket ends, unread messages that were not acknowledged, answered or handed back return to Eval, as described in [002 Authorization](002-authorization.md). Read messages left without action, such as thanks, do not.

Threads followed only for context still deliver messages, but do not give the Ticket ownership of human follow-ups or resume ended Tickets. Those messages can be assessed independently.

Sources poll subscribed Threads while a live Ticket subscribes, and for two weeks after the later of the last Trigger and the subscribing Tickets' end. Afterwards, messages arrive only through ordinary intake: GitHub notifications or Feishu and Slack live events.

GitHub can deliver a notification well after the comment it announces, when a poll has already moved past that comment. So the comments of a notified Issue or pull request are read from ten minutes before its notification; stable Trigger IDs make the overlap harmless. An Issue or pull request body opened in that window is read only while nothing has changed it since it was opened, because a later edit could come from someone other than its author.

## Failure and recovery

### Executor blocked or failed

When an Executor Session reports `blocked` or `failed`, or fails to start or errors, which records `failed`, the Ticket takes no automatic Input.

A passing failure of the model provider or the network, an HTTP 408, 429 or 5xx or a refused, reset or timed-out connection, is tried again first, three times with a growing backoff: a launch runs again, and a worker whose turn failed is told to go on; a failed prepare command is not tried again.

Once failed, CI and bot messages are recorded on it, but they are not delivered and do not wake the Session.

Its tools stay available, so a person can continue in the Session directly.

A launch that failed is not tried again on its own.

A person's message, a later Report that is neither `blocked` nor `failed`, or a retry ends the hold.

It is worked out from the stored Reports and Inputs, so a restart keeps it.
### Retry

Available while an open Ticket is in `person / delivery`, `person / blocked` or `person / failed`: a new Assignment, which starts its worker again and takes the Inputs that wait, is the remedy for each.

Once a person's message reached a blocked or failed Ticket, the Executor has the message, so the Ticket shows as working, or as queued when a failed launch starts again, and offers no retry, unless delivering that message failed.

A retry ends the current Assignment and starts a new one in the same Executor Session, directory, branch and pull request.

The Executor model applies only when a Session is created; an existing Session keeps its model.
### Restart

Running Assignments end with "host restarted" and new ones start with a recovery note that tells the Executor to check its directory, git history and GitHub before repeating any outside action, oldest Ticket first.

Assignments that are waiting, ready, blocked or failed stay as they are, unless an Input reached them after that Report, in which case they start again too.

Sessions, directories, Subscriptions, pending messages and the stored work below survive a restart, and so does the record of which messages each Executor Session took into its history, which a step does once it claimed them and before its model call: a message taken by a turn the restart cut off counts as read once a Report or the end of a turn follows, while one a step claimed but a cancel or error cut off before the history counts as unread.

A retry or a restart gives the new Assignment again the messages delivered to the Assignment it replaces that its Executor Session did not take, which a cancel or a cut-off step may have dropped; a copy still waiting in the Session, kept by a restart or persisted across a crash, is taken out before the new Assignment's first message, so the new delivery is the only copy.
### Stored work

What dsh-superagent does after a decision, such as relaying a candidate, a follow-up or a report to the main Session, launching an Assignment or delivering an Input, is stored first and done afterwards.

A relay or a delivery that fails, such as when its Session cannot be reached, is retried after 2 seconds, then after a delay that doubles up to a minute; a launch that fails fails its Ticket, unless the failure was a passing one, as above.

Each kind of work reports an error among the overview's system problems only after one item failed three times in a row; a failed Input delivery shows on its Ticket instead.

Relays to the main Session keep their order, and so do notices; a failed one holds back the later ones of its kind.
### Source failure

The GitHub Source reads each Issue, pull request and Thread on its own: a failed read keeps its error on its Thread, is read again on the next poll, and counts towards an error of the Source, which it reports after three failed polls in a row by default; any successful poll resets the count.

Repositories are read independently, at most four at once, and an error names the repository it is about. While a repository's default branch has passing CI on a commit older than ten minutes, its CI costs one conditional read a round, which does not count towards GitHub's rate limit; the checks are read again every ten minutes.

GitHub answers 404 also when the agent lost access to a private repository, so a 404 is retried.

A notified Issue or pull request whose reads keep failing is dropped a day after its first failed read, and at once when GitHub reports it as deleted; it then no longer fails the poll, its Thread keeps the error, and the Source's state names it.

Its read position stays where it was, so a later notification or a poll of its Thread reads what the failed reads missed.

The Feishu event consumer and the Slack connection report every failure, and polling of subscribed topics and threads keeps each failure on its Thread.

A malformed item in a GitHub list or a Feishu or Slack page is skipped, and the Source's state counts it.
### Channel failure

Outgoing messages are stored and sent as stored work, retried with backoff from 5 seconds, doubling up to 300.

A Ticket's messages to one conversation go out in the order they were queued, so its acknowledgement comes before its later answer or result: a message waits while an earlier one of the same Ticket to the same conversation has not gone out, until that one has failed three times in a row and shows as a problem.

Messages of other Tickets, and messages of no Ticket, do not wait for it.

A message with failed attempts is a system problem until it goes out or is withdrawn.

A message is dropped only when its Source no longer listens to the conversation, or when the Source answers that the conversation can never receive it; while its Source is off, it waits.

The Sources answer that for a deleted Issue or a locked conversation on GitHub, and for a recalled message or one Feishu no longer finds on Feishu, and for a deleted message, an archived channel or a locked thread on Slack. A Slack bot removed from a channel is retried, because inviting it again fixes that.

A reply to a review comment that no longer exists goes to the pull request's conversation instead.

A dropped message keeps its record, with when and why it was dropped and the Ticket it was for, so it is never queued again; a dropped acknowledgement reads as dropped, not sent.
### Pause processing

Stops dispatch, new Evals, Eval timeouts, Input delivery and replies; a launch already under way waits until processing resumes.

Sources keep recording Triggers, and a running Executor turn is not interrupted.

A person's message to an ended Ticket waits: the first pass after the pause resumes the Ticket, if its Mandate holds under the Policy then.

An Eval in progress does not expire during a pause; its deadline moves later by the pause's length.
### Invalid configuration

A stored Source configuration that its kind rejects disables that Source instance.
