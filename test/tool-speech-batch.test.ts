import { describe, expect, it } from "vitest";
import { coalesceToolSpeech } from "../src/domain/speech/tool-speech-batch.js";

const archived = (taskId: string) => ({
  name: "archive_background_task",
  response: { spoken_response: "Done — that task is archived and out of your inbox.", ok: true, task_id: taskId, disposition: "archived" },
});

describe("coalesceToolSpeech", () => {
  it("keeps a single receipt verbatim", () => {
    expect(coalesceToolSpeech([archived("a")])).toEqual({
      text: "Done — that task is archived and out of your inbox.",
      uncovered: 0,
    });
  });

  it("counts a fan-out of archive calls, including failures and deletions", () => {
    expect(coalesceToolSpeech(Array.from({ length: 26 }, (_, i) => archived(String(i)))).text)
      .toBe("Done — all 26 tasks archived and out of your inbox.");
    const mixed = coalesceToolSpeech([
      archived("a"),
      archived("b"),
      { name: "archive_background_task", response: { spoken_response: "Done — that task is permanently deleted.", ok: true, task_id: "c", disposition: "deleted" } },
      { name: "archive_background_task", response: { ok: false, error: "Task is still running." } },
    ]);
    expect(mixed).toEqual({
      text: "Done — 2 tasks archived and out of your inbox, and one task permanently deleted. One task couldn't be cleaned up.",
      uncovered: 0,
    });
  });

  it("de-duplicates and caps receipts of tools without a counted sentence", () => {
    const receipts = ["One.", "Two.", "Two.", "Three.", "Four.", "Five."].map((spoken) => ({
      name: "remember",
      response: { spoken_response: spoken, ok: true },
    }));
    expect(coalesceToolSpeech(receipts).text).toBe("One. Two. Three. And 2 more like that.");
  });

  it("reports receipt-less results so the brain can answer them", () => {
    expect(coalesceToolSpeech([
      archived("a"),
      { name: "list_background_tasks", response: { ok: true, tasks: [] } },
    ])).toEqual({ text: "Done — that task is archived and out of your inbox.", uncovered: 1 });
  });
});
