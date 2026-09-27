import type { ExternalAgentMonitor } from "../external-work/external-agent-monitor.js";
import type { RunTraceEntry } from "../task-supervisor/run-trace.js";
import type { TaskSupervisorPort } from "./ports/task-supervisor.port.js";
import { projectTaskSnapshot } from "./task-public-projection.js";
import type { PublicTaskSnapshot } from "../../domain/protocol/server-protocol.js";

/**
 * Task inspector read model (GET /v1/task-trace): one task's public snapshot
 * with full retained output, the in-memory Hermes run trace, and the live
 * terminal of every herdr agent the task delegated to. Observe-only.
 *
 * The page polls this every couple of seconds while the inspector is open,
 * and a remote agent read costs an ssh round trip, so agent reads are
 * de-duplicated in flight and reused for a short window per task.
 */

const AGENT_OUTPUT_LINES = 200;
const AGENT_READ_REUSE_MS = 1_500;
const MAX_WATCH_EVENTS_SHOWN = 12;

export interface TaskInspectionAgent {
  watchId: string;
  host: string;
  harness: string;
  paneId: string;
  agentSession: string;
  status: string;
  observedState?: string;
  observedAt?: number;
  objective: string;
  events: Array<{ at: number; type: string; summary?: string }>;
  output?: string;
  readError?: string;
}

export interface TaskInspection {
  task: PublicTaskSnapshot;
  hermes: { entries: RunTraceEntry[] };
  agents: TaskInspectionAgent[];
  at: number;
}

export interface TaskInspectionServiceOptions {
  tasks: Pick<TaskSupervisorPort, "get" | "runTrace">;
  ownerId: string;
  ownerIdentity: string;
  monitor?: Pick<ExternalAgentMonitor, "inspectLinkedTask">;
  now?: () => number;
}

export interface TaskInspectionService {
  inspect(taskId: string): Promise<TaskInspection | undefined>;
}

export function createTaskInspectionService(options: TaskInspectionServiceOptions): TaskInspectionService {
  const now = options.now ?? Date.now;
  const agentReads = new Map<string, { at: number; value: Promise<TaskInspectionAgent[]> }>();

  function readAgents(taskId: string): Promise<TaskInspectionAgent[]> {
    const monitor = options.monitor;
    if (!monitor) return Promise.resolve([]);
    const cached = agentReads.get(taskId);
    if (cached && now() - cached.at < AGENT_READ_REUSE_MS) return cached.value;
    const value = monitor.inspectLinkedTask(options.ownerIdentity, taskId, AGENT_OUTPUT_LINES)
      .then((inspected) => inspected.map(({ watch, output, readError }): TaskInspectionAgent => ({
        watchId: watch.watchId,
        host: watch.host,
        harness: watch.harness,
        paneId: watch.paneId,
        agentSession: watch.agentSessionValue.slice(0, 12),
        status: watch.status,
        ...(watch.lastObserved ? { observedState: watch.lastObserved.state, observedAt: watch.lastObserved.at } : {}),
        objective: watch.objective,
        events: watch.events.slice(-MAX_WATCH_EVENTS_SHOWN).map((event) => ({
          at: event.timestamp,
          type: event.type,
          ...(event.summary ? { summary: event.summary } : {}),
        })),
        ...(output !== undefined ? { output: stripTrailingBlankLines(output) } : {}),
        ...(readError ? { readError } : {}),
      })));
    agentReads.set(taskId, { at: now(), value });
    // A failed read must not be reused; drop old entries so the map stays small.
    value.catch(() => agentReads.delete(taskId));
    for (const [key, entry] of agentReads) {
      if (now() - entry.at > AGENT_READ_REUSE_MS * 20) agentReads.delete(key);
    }
    return value;
  }

  return {
    async inspect(taskId) {
      const record = await options.tasks.get(options.ownerId, taskId);
      if (!record) return undefined;
      const [entries, agents] = await Promise.all([
        options.tasks.runTrace?.(options.ownerId, taskId).then((trace) => trace ?? []) ?? Promise.resolve([]),
        readAgents(taskId),
      ]);
      return {
        task: projectTaskSnapshot(record, { includeOutput: true }),
        hermes: { entries },
        agents,
        at: now(),
      };
    },
  };
}

function stripTrailingBlankLines(value: string): string {
  return value.replace(/\s+$/u, "");
}
