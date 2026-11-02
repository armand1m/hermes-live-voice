import { describe, expect, it, vi } from "vitest";
import { buildLayaUxState, LayaUxShadowRecorder, validLayaUxAnswers, type LayaUxRow } from "../src/application/live-gateway/laya-ux-shadow.js";

const repairAnswers = { correction: { noul: 0.9 }, unmet_request: { noul: 0.8 }, confusion: { noul: 0.1 } };
function harness(ask = vi.fn(async () => repairAnswers as Record<string, unknown>), now?: () => number) {
  const rows: LayaUxRow[] = [];
  const recorder = new LayaUxShadowRecorder({ ask, now, log: { append: async (line) => { rows.push(JSON.parse(line)); } } });
  return { recorder, rows, ask };
}

describe("LAYA UX shadow experiments", () => {
  it("keeps escaped and unicode input within the sidecar budget and excludes raw task output", () => {
    const noisy = '\\"\n🙂'.repeat(2000);
    for (const kind of ["repair", "expression", "task_triage"] as const) {
      const state = buildLayaUxState(kind, { utterance: noisy, previous_user: noisy, previous_assistant: noisy, assistant_reply: noisy, summary: noisy, output: "private raw trace" });
      expect(state.length).toBeLessThanOrEqual(2000);
      expect(JSON.parse(state)).toBeTruthy();
      expect(state).not.toContain("private raw trace");
    }
  });
  it("waits for existing mood work and records validated answers without invoking a consumer", async () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const { recorder, rows, ask } = harness();
    recorder.note("session", "repair", { utterance: "I already asked you to fix it" }, ready);
    expect(ask).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(rows).toHaveLength(1));
    expect(rows[0]).toMatchObject({ kind: "repair", status: "answered", answers: repairAnswers, sessionId: "session" });
  });
  it("serializes and bounds queued work, with explicit dropped coverage", async () => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const { recorder, rows, ask } = harness();
    for (let i = 0; i < 12; i++) recorder.note("session", "repair", { utterance: `correction ${i}` }, ready);
    expect(rows.filter((row) => row.status === "skipped_busy")).toHaveLength(3);
    expect(ask).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(rows).toHaveLength(12));
    expect(ask).toHaveBeenCalledTimes(9);
  });
  it("deduplicates task summaries across sessions independently and preserves new summaries", async () => {
    const ask = vi.fn(async () => ({ needs_attention: { noul: 1 }, meaningful_update: { noul: 1 }, time_sensitive: { noul: 0 } }));
    const { recorder, rows } = harness(ask);
    const input = { taskId: "task", state: "running", summary: "Waiting for approval" };
    recorder.note("one", "task_triage", input);
    recorder.note("one", "task_triage", input);
    recorder.note("two", "task_triage", input);
    recorder.note("one", "task_triage", { ...input, summary: "Completed" });
    await vi.waitFor(() => expect(rows).toHaveLength(3));
  });
  it("logs failures and stale work without stopping the queue", async () => {
    let clock = 100;
    const { recorder, rows } = harness(vi.fn(async () => { throw new Error("offline"); }), () => clock);
    recorder.note("session", "repair", { utterance: "fix this" });
    await vi.waitFor(() => expect(rows[0]?.status).toBe("error"));
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    recorder.note("session", "repair", { utterance: "fix another" }, ready);
    clock += 31_000;
    release();
    await vi.waitFor(() => expect(rows[1]?.status).toBe("skipped_stale"));
  });
  it("rejects incomplete, out-of-range and unknown-choice predictions", () => {
    expect(validLayaUxAnswers("repair", repairAnswers)).toBe(true);
    expect(validLayaUxAnswers("repair", { ...repairAnswers, correction: { noul: NaN } })).toBe(false);
    expect(validLayaUxAnswers("repair", { ...repairAnswers, correction: { noul: 1.1 } })).toBe(false);
    expect(validLayaUxAnswers("repair", {})).toBe(false);
    expect(validLayaUxAnswers("expression", { expression: { choice: "motivated" } })).toBe(true);
    expect(validLayaUxAnswers("expression", { expression: { choice: "angry" } })).toBe(false);
  });
});
