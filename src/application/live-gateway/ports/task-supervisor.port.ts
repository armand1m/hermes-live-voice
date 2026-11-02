import type { RunTraceEntry } from "../../task-supervisor/run-trace.js";
import type { TaskDelegation, TaskExecutionMode, TaskRecord, TaskWorkMode } from "../../../domain/tasks/index.js";

export interface SubmitBackgroundTaskInput {
  ownerIdentity: string;
  sessionKey: string;
  input: string;
  title?: string;
  executionMode?: TaskExecutionMode;
  resourceKeys?: readonly string[];
  delegation?: TaskDelegation;
  originConversationId?: string;
  /** orchestrate: Hermes briefs a herdr agent; quick: a read-only check Hermes answers. */
  workMode?: TaskWorkMode;
}

export interface FollowUpBackgroundTaskInput {
  ownerIdentity: string;
  ownerId: string;
  sessionKey: string;
  parentTaskId: string;
  input: string;
  title?: string;
  originConversationId?: string;
}

export type TaskRecordListener = (record: TaskRecord) => void;
export type TaskRemovalListener = (taskId: string, disposition: "archived" | "deleted") => void;

export interface TaskNotificationAnnouncementClaim {
  /** True only for the caller holding the gateway-local announcement lease. */
  claimed: boolean;
  task: TaskRecord;
}

export interface ArchivedTasksSummary {
  archived: number;
  taskIds: string[];
  /** Finished tasks kept because their terminal notification is still unread. */
  skippedUnread: number;
}

/** Voice-facing surface of the server-owned runtime. */
export interface TaskSupervisorPort {
  registerOwner(ownerIdentity: string, sessionKey: string): string;
  submit(input: SubmitBackgroundTaskInput): Promise<TaskRecord>;
  followUp?(input: FollowUpBackgroundTaskInput): Promise<TaskRecord>;
  /** Recent owner history. Callers may request one extra record to compute truthful truncation. */
  list(ownerId: string, limit?: number): Promise<TaskRecord[]>;
  /** Every retained non-terminal owner task, independent of the recent-history limit. */
  listActive(ownerId: string): Promise<TaskRecord[]>;
  /** Every retained unread owner notification, independent of the recent-history limit. */
  listUnreadNotifications(ownerId: string): Promise<TaskRecord[]>;
  get(ownerId: string, taskId: string): Promise<TaskRecord | undefined>;
  /** Inspection-only trace of the task's Hermes run (bounded, in-memory, redacted). */
  runTrace?(ownerId: string, taskId: string): Promise<RunTraceEntry[] | undefined>;
  stop(ownerId: string, taskId: string, reason?: string): Promise<TaskRecord>;
  /** Enter the delegated phase after a verified external handoff (plan §C). */
  markDelegated(ownerId: string, taskId: string, summary?: string): Promise<TaskRecord>;
  /** Record the owner-confirmed outcome of a delegated task (explicit disposition). */
  resolveDelegated?(ownerId: string, taskId: string, outcome: "completed" | "failed", summary: string): Promise<TaskRecord>;
  /** Close delegated work after an independent, read-only completion review. */
  resolveVerifiedDelegated?(ownerId: string, taskId: string, summary: string): Promise<TaskRecord>;
  /** Append a verified external-work observation to a task's progress log. */
  noteExternalObservation(ownerId: string, taskId: string, summary: string): Promise<TaskRecord>;
  /** Move one finished or verified missing owner task into the durable archive. */
  archiveTask?(ownerId: string, taskId: string, options?: { verifiedMissingExternal?: boolean }): Promise<TaskRecord>;
  /** Archive every finished owner task whose terminal notice is not unread. */
  archiveTerminalTasks?(ownerId: string, includeUnread?: boolean): Promise<ArchivedTasksSummary>;
  /** Permanently remove one finished owner task without keeping an archived copy. */
  deleteTask?(ownerId: string, taskId: string): Promise<TaskRecord>;
  acknowledgeNotification(ownerId: string, taskId: string): Promise<TaskRecord>;
  markNotificationAnnounced(ownerId: string, taskId: string): Promise<TaskRecord>;
  claimNotificationAnnouncement(
    ownerId: string,
    taskId: string,
    claimantId: string,
  ): Promise<TaskNotificationAnnouncementClaim>;
  /** Persist announcement only after the realtime provider accepts the handoff. */
  completeNotificationAnnouncement(ownerId: string, taskId: string, claimantId: string): Promise<TaskRecord>;
  /** Release an uncompleted gateway-local claim so another live session can retry it. */
  releaseNotificationAnnouncement(ownerId: string, taskId: string, claimantId: string): void;
  subscribe(ownerId: string, listener: TaskRecordListener, onRemoved?: TaskRemovalListener): () => void;
}
