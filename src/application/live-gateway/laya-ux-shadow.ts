import { createHash, randomUUID } from "node:crypto";

/** Uncalibrated UX experiments. Predictions never drive speech, animation or task handling. */
export const LAYA_UX_QUESTIONS = {
  repair: {
    correction: { type: "noul", instructions: "Does `utterance` correct a mistake or an incorrect assumption made by the assistant?" },
    unmet_request: { type: "noul", instructions: "Does `utterance` indicate that an earlier request is still unmet, using `previous_user` and `previous_assistant` only as context?" },
    confusion: { type: "noul", instructions: "Does `utterance` indicate that the user needs clarification because the assistant's explanation or behavior was confusing?" },
  },
  expression: {
    expression: {
      type: "choice", instructions: "Which facial expression best conveys the communicative tone of `assistant_reply`? Classify the reply's tone, not a claim about an internal feeling.",
      criteria: {
        neutral: "Matter-of-fact explanation or acknowledgement.",
        curious: "Interested question or exploration of possibilities.",
        excited: "Celebrating a success or expressing delight.",
        concerned: "Empathy for a problem, frustration or difficulty.",
        motivated: "Encouragement or determination to take action.",
        uncertain: "Expressing doubt or uncertainty about an answer.",
      },
    },
  },
  task_triage: {
    needs_attention: { type: "noul", instructions: "Does `task_update` require the user's decision, clarification or intervention to proceed?" },
    meaningful_update: { type: "noul", instructions: "Does `task_update` report a meaningful result, blocker or change of plan that is useful to tell the user, beyond routine progress?" },
    time_sensitive: { type: "noul", instructions: "Does `task_update` explicitly describe a deadline or urgent situation requiring prompt attention?" },
  },
} as const;
export type LayaUxKind = keyof typeof LAYA_UX_QUESTIONS;
export interface LayaUxRow {
  schema: 1;
  id: string;
  ts: number;
  sessionId: string;
  kind: LayaUxKind;
  state: string;
  questions: Record<string, unknown>;
  answers: Record<string, unknown> | null;
  status: "answered" | "error" | "skipped_busy" | "skipped_stale";
  latencyMs: number | null;
  queueMs: number;
}

function boundedText(value: unknown, budget: number): string {
  let text = String(value ?? "").slice(0, budget);
  while (JSON.stringify(text).length > budget + 2) text = text.slice(0, Math.max(0, Math.floor(text.length * 0.8)));
  return text;
}

/** Budgets apply before serialization, keeping the sidecar's 2000-character limit. */
export function buildLayaUxState(kind: LayaUxKind, input: Record<string, unknown>): string {
  if (kind === "repair") return JSON.stringify({
    utterance: boundedText(input.utterance, 900),
    previous_user: boundedText(input.previous_user, 350),
    previous_assistant: boundedText(input.previous_assistant, 350),
  });
  if (kind === "expression") return JSON.stringify({ assistant_reply: boundedText(input.assistant_reply, 1500) });
  return JSON.stringify({ task_update: {
    taskId: boundedText(input.taskId, 100),
    state: boundedText(input.state, 40),
    title: boundedText(input.title, 200),
    summary: boundedText(input.summary, 1000),
    attention: boundedText(input.attention, 100),
  } });
}

/** Reject partial, malformed and non-finite predictions; no confidence threshold is assumed. */
export function validLayaUxAnswers(kind: LayaUxKind, answers: Record<string, unknown>): boolean {
  return Object.entries(LAYA_UX_QUESTIONS[kind]).every(([key, question]) => {
    const value = answers[key] as Record<string, unknown> | undefined;
    if (!value || typeof value !== "object") return false;
    if (question.type === "choice") return typeof value.choice === "string"
      && Object.hasOwn(LAYA_UX_QUESTIONS.expression.expression.criteria, value.choice);
    return typeof value.noul === "number" && Number.isFinite(value.noul) && value.noul >= 0 && value.noul <= 1;
  });
}

export class LayaUxShadowRecorder {
  private readonly queue: Array<{ row: LayaUxRow; ready: Promise<unknown> }> = [];
  private running = false;
  private readonly seen = new Map<string, string>();
  constructor(private readonly options: {
    ask: (state: string, questions: Record<string, unknown>) => Promise<Record<string, unknown>>;
    log: { append: (line: string) => Promise<void> };
    now?: () => number;
  }) {}

  note(sessionId: string, kind: LayaUxKind, input: Record<string, unknown>, ready: Promise<unknown> = Promise.resolve()): void {
    const now = this.options.now ?? Date.now;
    const state = buildLayaUxState(kind, input);
    // Escaped text can exceed the budget even when the source characters fit.
    if (state.length > 2000) return;
    const hash = createHash("sha256").update(state).digest("hex");
    const key = `${sessionId}:${kind}:${kind === "task_triage" ? String(input.taskId) : ""}`;
    if (kind === "task_triage" && this.seen.get(key) === hash) return;
    this.seen.delete(key);
    this.seen.set(key, hash);
    if (this.seen.size > 256) this.seen.delete(this.seen.keys().next().value!);
    const row: LayaUxRow = {
      schema: 1, id: randomUUID(),
      ts: now(), sessionId, kind, state, questions: LAYA_UX_QUESTIONS[kind],
      answers: null, status: "skipped_busy", latencyMs: null, queueMs: 0,
    };
    if (this.queue.length >= 8) { this.write(row); return; }
    this.queue.push({ row, ready });
    void this.drain();
  }

  private write(row: LayaUxRow): void {
    void this.options.log.append(JSON.stringify(row)).catch(() => undefined);
  }
  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const now = this.options.now ?? Date.now;
    try {
      while (this.queue.length) {
        const { row, ready } = this.queue.shift()!;
        await ready.catch(() => undefined);
        row.queueMs = Math.max(0, now() - row.ts);
        if (row.queueMs > 30_000) { row.status = "skipped_stale"; this.write(row); continue; }
        const started = now();
        try {
          const answers = await this.options.ask(row.state, row.questions);
          if (!validLayaUxAnswers(row.kind, answers)) throw new Error("Malformed UX prediction");
          row.answers = answers;
          row.status = "answered";
        } catch { row.status = "error"; }
        row.latencyMs = Math.max(0, now() - started);
        this.write(row);
      }
    } finally { this.running = false; }
  }
}
