import type { HermesRunEvent } from "../../domain/protocol/server-protocol.js";

/**
 * In-memory inspection trace of each task's Hermes run (the task inspector's
 * "Hermes" column). The run SSE stream is consumptive — the supervisor is its
 * only reader — so the events the supervisor deliberately keeps out of durable
 * task state (deltas, reasoning, commentary, tool result previews) are
 * captured here instead, bounded per task and across tasks.
 *
 * Presentation only, never authoritative: nothing here is persisted, a gateway
 * restart forgets it, and task state never reads it back.
 */

export type RunTraceKind = "run" | "tool" | "text" | "commentary" | "reasoning" | "subagent";

export interface RunTraceEntry {
  seq: number;
  at: number;
  kind: RunTraceKind;
  /** Tool name, subagent goal, or run phase. */
  title?: string;
  /** Tool call preview, assistant text, reasoning, or phase detail. */
  text: string;
  /** Tool result preview (tool.completed). */
  result?: string;
  state?: "running" | "ok" | "error";
  durationMs?: number;
}

const MAX_TRACED_TASKS = 48;
const MAX_ENTRIES_PER_TASK = 400;
const MAX_ENTRY_CHARS = 16_000;
const MAX_FIELD_CHARS = 2_000;

// C0/C1 controls except tab and newline, plus bidi overrides: the page renders
// this text verbatim (pre-wrap), so layout-breaking characters are dropped.
const UNSAFE_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

interface TaskTrace {
  entries: RunTraceEntry[];
  nextSeq: number;
}

export class RunTraceLog {
  private readonly traces = new Map<string, TaskTrace>();

  constructor(private readonly now: () => number = Date.now) {}

  record(taskId: string, event: HermesRunEvent): void {
    const name = typeof event.event === "string" ? event.event : "";
    switch (name) {
      case "message.delta":
        if (typeof event.delta === "string") this.appendText(taskId, "text", event.delta);
        return;
      case "message.interim":
        if (typeof event.text === "string" && event.text.trim() && event.already_streamed !== true) {
          this.push(taskId, { kind: "commentary", text: clean(event.text, MAX_ENTRY_CHARS) });
        }
        return;
      case "reasoning.available":
        if (typeof event.text === "string" && event.text.trim()) this.appendText(taskId, "reasoning", event.text);
        return;
      case "tool.started":
        this.push(taskId, {
          kind: "tool",
          title: stringField(event.tool) || "tool",
          text: stringField(event.preview),
          state: "running",
        });
        return;
      case "tool.completed":
        this.completeTool(taskId, event);
        return;
      case "subagent.start":
      case "subagent.complete":
        this.push(taskId, {
          kind: "subagent",
          title: stringField(event.goal) || (name === "subagent.start" ? "subagent started" : "subagent finished"),
          text: stringField(event.summary) || stringField(event.output_tail) || stringField(event.preview),
          state: name === "subagent.start" ? "running" : "ok",
        });
        return;
      default:
        if (name.startsWith("run.")) {
          this.push(taskId, {
            kind: "run",
            title: name.slice(4),
            text: typeof event.error === "string" ? clean(event.error, MAX_FIELD_CHARS) : "",
          });
        }
    }
  }

  /**
   * Oldest-first copy, redacted here rather than per event: a secret can
   * straddle two streamed deltas and only the joined text shows it whole.
   */
  snapshot(taskId: string): RunTraceEntry[] {
    const trace = this.traces.get(taskId);
    if (!trace) return [];
    return trace.entries.map((entry) => ({
      ...entry,
      text: redactSecrets(entry.text),
      ...(entry.title !== undefined ? { title: redactSecrets(entry.title) } : {}),
      ...(entry.result !== undefined ? { result: redactSecrets(entry.result) } : {}),
    }));
  }

  forget(taskId: string): void {
    this.traces.delete(taskId);
  }

  private trace(taskId: string): TaskTrace {
    let trace = this.traces.get(taskId);
    if (trace) {
      // Re-insert: Map order doubles as least-recently-written eviction.
      this.traces.delete(taskId);
    } else {
      trace = { entries: [], nextSeq: 1 };
    }
    this.traces.set(taskId, trace);
    while (this.traces.size > MAX_TRACED_TASKS) {
      this.traces.delete(this.traces.keys().next().value!);
    }
    return trace;
  }

  private push(taskId: string, entry: Omit<RunTraceEntry, "seq" | "at">): void {
    const trace = this.trace(taskId);
    trace.entries.push({ ...entry, seq: trace.nextSeq++, at: this.now() });
    if (trace.entries.length > MAX_ENTRIES_PER_TASK) trace.entries.splice(0, trace.entries.length - MAX_ENTRIES_PER_TASK);
  }

  /** Streamed text coalesces into the trailing entry of the same kind. */
  private appendText(taskId: string, kind: "text" | "reasoning", chunk: string): void {
    const trace = this.trace(taskId);
    const last = trace.entries.at(-1);
    const text = clean(chunk, MAX_ENTRY_CHARS);
    if (!text) return;
    if (last?.kind === kind && last.text.length + text.length <= MAX_ENTRY_CHARS) {
      last.text += text;
      return;
    }
    this.push(taskId, { kind, text });
  }

  private completeTool(taskId: string, event: HermesRunEvent): void {
    const trace = this.trace(taskId);
    const tool = stringField(event.tool) || "tool";
    const running = [...trace.entries].reverse()
      .find((entry) => entry.kind === "tool" && entry.state === "running" && entry.title === tool);
    const state = event.error === true ? "error" : "ok";
    const result = stringField(event.preview);
    const durationMs = typeof event.duration === "number" && Number.isFinite(event.duration) && event.duration >= 0
      ? Math.round(event.duration * 1000)
      : undefined;
    if (!running) {
      this.push(taskId, { kind: "tool", title: tool, text: "", state, ...(result ? { result } : {}), ...(durationMs !== undefined ? { durationMs } : {}) });
      return;
    }
    running.state = state;
    if (result) running.result = result;
    if (durationMs !== undefined) running.durationMs = durationMs;
  }
}

function stringField(value: unknown): string {
  return typeof value === "string" ? clean(value, MAX_FIELD_CHARS) : "";
}

function clean(value: string, max: number): string {
  return value.replace(/\r\n?/gu, "\n").replace(UNSAFE_TEXT, "").slice(0, max);
}

/** Same shapes the supervisor redacts from activity previews. */
function redactSecrets(value: string): string {
  return value
    .replace(/\b(?:sk|ghp|github_pat|npm)[_-][A-Za-z0-9_-]{12,}\b/gu, "[redacted]")
    .replace(/\b(Bearer\s+)[^\s]+/giu, "$1[redacted]")
    .replace(/\b(api[_-]?key|token|password|secret)(\s*[:=]\s*)[^\s,;]+/giu, "$1$2[redacted]")
    .replace(/:\/\/[^\s/@:]+:[^\s/@]+@/gu, "://[redacted]@");
}
