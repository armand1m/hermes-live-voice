# Background Tasks

Hermes Live protocol v6 separates the real-time conversation from Hermes work. A voice turn can delegate a task, receive a stable receipt immediately, and continue while the gateway supervises the Hermes run independently.

The task receipt, state, inbox, notifications, and retained result are durable. The underlying Hermes run is not restart-durable. If Hermes Agent restarts during a run, the gateway reports an `unknown` outcome instead of guessing.

```txt
voice or text turn
  -> realtime provider calls start_background_task
  -> gateway persists task_<id> before publishing it
  -> provider receives the receipt
  -> Hermes work continues under the server-owned supervisor
  -> clients receive lifecycle updates and a durable completion notice
```

The gateway is the task owner. A browser tab, terminal, realtime-provider connection, or WebSocket is only a subscriber and controller. Closing one detaches it; it never implies cancellation.

## Task Contract

The realtime provider has five narrow task tools:

- `start_background_task`: submit work and return a stable `task_id` quickly;
- `list_background_tasks`: inspect the current owner's active and recent inbox;
- `get_background_task`: fetch one exact state or retained result;
- `follow_up_background_task`: start a new worker from one terminal task's retained result;
- `stop_background_task`: request cooperative cancellation of one exact task.

Clients do not send a `task.start` protocol message. They send speech or `text.input`; the realtime model decides when to delegate through `start_background_task`. Direct client controls are `task.list`, `task.get`, `task.follow_up`, `task.stop`, and `task.notification.ack`.

The public states are:

| State | Meaning |
| --- | --- |
| `accepted` | The task is being dispatched. |
| `queued` | The task is durably waiting for safe admission. |
| `running` | Hermes accepted the upstream run. |
| `stopping` | An exact stop or fail-closed containment is in progress. |
| `completed` | Hermes confirmed completion and a bounded result is retained. |
| `failed` | Hermes confirmed failure. |
| `cancelled` | Hermes confirmed cancellation, or a queued task was cancelled before dispatch. |
| `unknown` | The gateway cannot prove the outcome. It must not be described as success or failure. |

Every task has a monotonically increasing, per-task `sequence`, but clients retain two independent revisions: lifecycle state by `taskId` and notification state by `taskId`, `notificationId`, and acknowledgement. Lifecycle and notification messages can share one sequence and arrive in either order; both must be applied. Exact repeats within one channel are idempotent, while conflicting content at the same channel sequence must fail closed. The upstream Hermes run id is private and is never part of protocol v6.

Hermes `tool.started` and `tool.completed` events can advance `task.progress` with a sanitized tool name and bounded preview. Raw arguments, output, reasoning, credentials, and upstream event envelopes remain private. This is enough to answer “what is that task doing?” without turning the public protocol into a trace viewer.

## Follow-ups And Worker Lineage

`task.follow_up` and `follow_up_background_task` accept only a terminal task in the same owner scope. The supervisor creates a new exclusive Hermes worker, includes the parent's bounded retained result as untrusted context, and publishes `parentTaskId` plus `rootTaskId`.

This is durable continuation at the work-product boundary, not process resumption. The original worker may no longer exist, and its full tool-call stack is never copied. Several independent background tasks can run when the configured scheduling policy permits it, but Hermes Live does not automatically create a team of subagents for every request.

## Ownership And Subscriptions

Tasks are scoped to a hashed owner identity derived from the server-owned Hermes session key. A reconnect using the same configured profile/user scope receives one or more bounded `task.snapshot` frames and subscribes to subsequent changes. Those frames always include every retained active task and unread notification; only older read terminal history may be omitted from the recent view.

By default, `session.start.profileId` and `userLabel` are ignored. All clients using the same gateway defaults therefore share one owner inbox. `HERMES_LIVE_TRUST_CLIENT_IDENTITY=true` lets trusted clients select a scope; it is not authentication or multi-tenant isolation. See [Security](security.md#identity-and-authorization).

## Orchestration: Hermes Briefs Coding Agents

Voice tasks carry a work mode.

**`orchestrate` (the default).** The Hermes run is a planner, not the worker. Its instructions tell it to:

- resolve the machine (exodia or the Mac mini) and the repository from the user's words and its memory and skills;
- choose the coding agent;
- write a self-contained brief with acceptance criteria;
- call `hermes_delegate_work` with the task id as both `task_id` and idempotency key.

The gateway then launches the agent through herdr (labeled workspace, agent start, brief), verifies it, registers a watch linked to the task, and moves the task into the delegated phase. The Hermes run ends within seconds. From then on the gateway monitors the agent and speaks meaningful state changes. It does not speak routine quiet-period check-ins. When the agent reports done, a separate Hermes run attempts independent read-only checks against the original request and acceptance criteria. If it records a verified result, the gateway closes the delegated task and announces the outcome. Otherwise the task stays open with a specific review note. The user can still confirm an outcome with `resolve_delegated_task`.

An `archive all` request uses one bulk call and one spoken count. The first sweep keeps finished tasks with unread results in the inbox. If the owner repeats the request after hearing that those results were skipped, `include_unread` clears them too; the records remain in the private archive. Named archive requests can also clear an `unknown` task whose Hermes run is confirmed missing, or a `delegated` task whose linked agent is freshly verified absent. The gateway stops that watch before archiving. Active or unverified work stays in the inbox. LAYA logs an `archive_request` shadow signal for measuring archive intent; it never overrides these state checks.

Protocol v12 broadcasts `task.removed` after a durable archive or deletion. Every connected tab for that owner drops the task and its unread notice immediately, which updates the canvas and task log without a page refresh. Older protocol clients retain their existing behavior until they reconnect.

**`quick`.** A short read-only lookup that Hermes answers itself, without starting agents.

**Agents.** Each profile runs with its kind's unattended flag:

| Profile | Runs as | Unattended flag | Notes |
| --- | --- | --- | --- |
| `claude-glm` | `claude` | `--dangerously-skip-permissions` | Local only. The z.ai provider environment is sourced from `~/.local/bin/claude-glm` inside the pane. |
| `claude` | `claude` | `--dangerously-skip-permissions` | |
| `codex` | `codex` | `--dangerously-bypass-approvals-and-sandbox` | |

Defaults are set per host with `HERMES_LIVE_DELEGATION_AGENTS` (default `exodia=claude-glm,mac-mini=claude`). An agent the user asks for by name overrides the default.

Claude Code still shows its folder-trust dialog in repositories it has not trusted, so pre-trust delegation repositories.

## Admission And Parallelism

Orchestration and quick tasks are short Hermes runs that change nothing themselves, so they are admitted side by side up to `maxConcurrent`. Only explicitly declared resource keys conflict. Tasks created before work modes keep the exclusive behavior described below.

The scheduler is bounded by `HERMES_LIVE_MAX_CONCURRENT_TASKS` and `HERMES_LIVE_MAX_QUEUED_TASKS`.

- `exclusive` is the default and is required for writes, Git operations, deployments, database changes, external messages, or uncertain side effects. It runs only when no other task is active.
- With `HERMES_LIVE_TRUST_DECLARED_READ_ONLY=false` (the default), every provider request is clamped to `exclusive` and its resource keys are ignored.
- `HERMES_LIVE_TRUST_DECLARED_READ_ONLY=true` lets model-declared `parallel_read_only` work overlap only when the declared `resource_keys` are disjoint.
- Tasks sharing any resource key never overlap.
- Among eligible tasks, queue admission is oldest-first. An exclusive task is a FIFO barrier. With the read-only opt-in enabled, a task blocked on one resource does not block a later read-only task whose resource keys are disjoint. Tasks awaiting owner reconnection or a safe retry window are temporarily ineligible.

Resource keys should identify the actual contention boundary, such as an absolute repository path, database, deployment target, or account. The opt-in trusts policy metadata supplied by the model; it is not a sandbox. Keep it off unless Hermes permissions and isolation can absorb a wrong classification.

## Persistence And Recovery

The default state file is:

```txt
~/.hermes/hermes-live/tasks-v1.json
```

The store writes a complete bounded document through a private temporary file, `fsync`, atomic rename, and directory `fsync`. Its directory is forced to mode `0700` and the file to `0600` on supported Unix systems. A lifetime lock allows one writer. Invalid JSON, schema corruption, symlinks, wrong directory ownership, oversized state, or an unconfirmed post-rename commit stop the gateway instead of silently resetting history.

Current releases read state created by the v0.5 beta. A beta file that already filled the old byte ceiling can use bounded migration headroom while its accepted work drains; with the default limit, the absolute read/write ceiling is 96 MiB plus 64 KiB. New tasks still have to fit the normal 64 MiB budget, and migration never deletes queued or active work. The store returns to the normal ceiling as soon as the document and its reserves fit.

The upgrade is forward-only once a current release writes a confirmed-missing, operator-containment, conversation-lineage, or follow-up field: older strict parsers can reject the newer record. Back up the private state file while the gateway is stopped before upgrading; do not roll back the binary against state already written by a newer release.

Recovery depends on what restarted:

| Event | Result |
| --- | --- |
| Client, tab, terminal, or realtime-provider disconnect | Tasks continue. Reconnect with the same owner scope to receive a snapshot and unread notifications. |
| Gateway restart while the same Hermes Agent process remains alive | Tasks with a persisted upstream run id are reconciled through Hermes status and event APIs. Queued tasks wait until their owner reconnects and re-registers its server-side session key. |
| Hermes Agent restart | In-progress upstream run state is not durable in current Hermes releases. A later confirmed `404` becomes public `unknown` and releases scheduler capacity. |
| Gateway restart during an unconfirmed run-creation request | The task becomes `dispatch_unknown`. It is not retried automatically because Hermes does not provide an idempotency key for `POST /v1/runs`. |

Gateway persistence does not undo side effects already performed by Hermes. A task that becomes `unknown` may have completed some or all of its work.

## Ambiguous Dispatch Fence

`dispatch_unknown` is the safe response to an ambiguous run-creation outcome: Hermes may have accepted the request, but the gateway did not receive a trustworthy run id. Retrying could duplicate a mutation, so the task stays public `unknown` and fences conflicting admission.

Recovery is explicit and offline:

1. Stop Hermes Live. If needed, stop or restart Hermes Agent in a maintenance window so no in-memory run can still be active. This does not reverse effects that already happened.
2. Inspect fenced records with `hermes-live tasks unresolved` and audit the target systems.
3. After you have stopped or otherwise contained any possible upstream work, run `hermes-live tasks contain <taskId> --confirm-contained`.
4. Restart the gateway. The record remains `unknown` with an audit event, but it no longer blocks admission.

Never change an unknown task back to queued or retry it without checking external effects.

An unclean process exit (a crash, a SIGKILL, a reboot) can leave the store lock behind. On startup the gateway takes over such a lock by itself only when its owner provably cannot write any more: the lock was taken on this host, and either in an earlier boot (the lock records the kernel boot id) or by a process that no longer exists. It logs `reclaimed task-state lock from a gateway that is gone` when it does. It never takes a lock whose owner PID is alive, however long it has stalled, and never one from another host or with unreadable metadata. Two writers are worse than a manual recovery step, so those cases still need an operator: confirm that no gateway process is using the state file, then run `hermes-live tasks unlock --confirm-no-gateway`.

`serve` gives up on a shutdown that has not finished within 20 seconds, well inside systemd's default 90-second stop timeout. It logs `hermes-live shutdown stalled; exiting` with the handles still open, and every shutdown logs a `shutdown phase` line per step, so a slow stop shows where it waited.

## Completion Notifications

Terminal outcomes create a durable notification. Connected clients receive `task.notification`; disconnected clients receive it after reconnect. The notification has a stable id, terminal kind, safe summary, and acknowledgement state. `task.notification.ack` must name the exact task and notification id.

Spoken delivery happens only while the user and provider response are idle:

- OpenAI Realtime uses a response-scoped, audio-only request with `conversation: "none"`, no tools, and no conversation input. This is a true out-of-band announcement.
- Hugging Face local voice uses the same isolated response scope through its realtime-compatible server.
- Gemini Live has no equivalent response-scoped channel. The gateway sends an authenticated marker through realtime text input, so speech is best-effort and not a durable or deterministically ordered provider turn.

The durable source of truth is the task inbox, not whether a provider spoke. Announcements are intentionally generic; the provider fetches an exact retained result only when the user asks.

## Approval Boundary

Protocol v6 has no interactive approval messages, buttons, or terminal commands. If Hermes enters `waiting_for_approval`, the supervisor attempts `deny` with `resolve_all`, then stops that exact upstream run. Clients see a non-actionable stopping/progress state.

This is fail-closed. Do not advertise that approvals can be completed in another Hermes Live surface. A future approval workflow requires a proven upstream identity contract that targets exactly one request.

## Retention

Terminal tasks become eligible for age pruning after `HERMES_LIVE_TASK_RETENTION_HOURS` (default seven days). Terminal, confirmed-missing, or operator-contained history may be removed sooner when the record limit or normal 64 MiB store budget needs room for a current write; acknowledged history is evicted before unread items.

Admission reserves the largest valid terminal write for every task that can run concurrently, plus bounded lifecycle/control headroom. A terminal result consumes its reserved slot. A queued task can reclaim that slot only through a durable pre-dispatch write, which may prune closed history or hold admission before Hermes receives a request. Operationally active tasks are never pruned to make room.

`HERMES_LIVE_TASK_HISTORY_LIMIT` (default 200) is the advertised retained-history target; the store also reserves bounded capacity for configured queued and active work. Each wire list/snapshot frame is capped at 100 tasks. Reconnect hydration can use multiple frames so active work and unread notifications never compete with recent terminal history for that cap. Completed output is bounded; list snapshots include a summary, while `task.get` can return the retained output.

For wire details, see [Client Protocol](client-protocol.md). For storage and deployment controls, see [Security](security.md) and [Setup](setup.md).
