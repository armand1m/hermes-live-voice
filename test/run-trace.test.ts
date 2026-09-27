import { describe, expect, it } from "vitest";
import { RunTraceLog } from "../src/application/task-supervisor/run-trace.js";

const TASK = "task_0123456789abcdef0123456789abcdef";

describe("RunTraceLog", () => {
  it("coalesces streamed text and pairs tool completions with their start", () => {
    let now = 1_000;
    const log = new RunTraceLog(() => now);
    log.record(TASK, { event: "run.started" });
    log.record(TASK, { event: "message.delta", delta: "Checking " });
    log.record(TASK, { event: "message.delta", delta: "the repo.\n\n  indented" });
    now = 2_000;
    log.record(TASK, { event: "tool.started", tool: "terminal", preview: "git status" });
    log.record(TASK, { event: "reasoning.available", text: "the tree is clean" });
    log.record(TASK, { event: "tool.completed", tool: "terminal", duration: 1.25, error: false, preview: "nothing to commit" });
    log.record(TASK, { event: "message.delta", delta: "Done." });

    const entries = log.snapshot(TASK);
    expect(entries.map((entry) => entry.kind)).toEqual(["run", "text", "tool", "reasoning", "text"]);
    // Streamed spacing and line breaks survive verbatim.
    expect(entries[1]).toMatchObject({ text: "Checking the repo.\n\n  indented", at: 1_000 });
    expect(entries[2]).toMatchObject({
      title: "terminal",
      text: "git status",
      state: "ok",
      result: "nothing to commit",
      durationMs: 1_250,
      at: 2_000,
    });
    expect(entries[4]).toMatchObject({ text: "Done." });
  });

  it("marks failed tools and records an orphan completion on its own", () => {
    const log = new RunTraceLog(() => 0);
    log.record(TASK, { event: "tool.started", tool: "browser", preview: "open page" });
    log.record(TASK, { event: "tool.completed", tool: "browser", error: true });
    log.record(TASK, { event: "tool.completed", tool: "search", error: false, preview: "3 hits" });
    const [browser, search] = log.snapshot(TASK);
    expect(browser).toMatchObject({ state: "error", text: "open page" });
    expect(search).toMatchObject({ title: "search", state: "ok", result: "3 hits", text: "" });
  });

  it("redacts secrets split across streamed deltas and drops control characters", () => {
    const log = new RunTraceLog(() => 0);
    log.record(TASK, { event: "message.delta", delta: "key sk-abcdef" });
    log.record(TASK, { event: "message.delta", delta: "ghijklmnop and \u001b[31mred\u202e" });
    expect(log.snapshot(TASK)[0]!.text).toBe("key [redacted] and [31mred");
  });

  it("skips commentary that was already streamed and ignores unrelated events", () => {
    const log = new RunTraceLog(() => 0);
    log.record(TASK, { event: "message.interim", text: "Looking at the tests now.", already_streamed: false });
    log.record(TASK, { event: "message.interim", text: "dup", already_streamed: true });
    log.record(TASK, { event: "approval.request" });
    expect(log.snapshot(TASK)).toEqual([
      expect.objectContaining({ kind: "commentary", text: "Looking at the tests now." }),
    ]);
  });

  it("bounds how many tasks it remembers, evicting the least recently written", () => {
    const log = new RunTraceLog(() => 0);
    const ids = Array.from({ length: 50 }, (_, index) => `task_${index.toString(16).padStart(32, "0")}`);
    for (const id of ids) log.record(id, { event: "run.started" });
    expect(log.snapshot(ids[0]!)).toEqual([]);
    expect(log.snapshot(ids[1]!)).toEqual([]);
    expect(log.snapshot(ids[49]!)).toHaveLength(1);
  });
});
