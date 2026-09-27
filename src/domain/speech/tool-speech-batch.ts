/**
 * One spoken receipt for one batch of tool calls.
 *
 * A brain turn can fan out into many parallel calls of the same tool ("archive
 * those 26 tasks" → 26 archive calls). Each call's result carries its own
 * `spoken_response`, written for the single-call case; speaking them one by
 * one reads the same sentence 26 times. The batch collapses them per tool:
 * known task-control tools get a counted sentence, anything else is
 * de-duplicated and capped.
 */

export interface ToolSpeechResult {
  name: string;
  response: Record<string, unknown>;
}

const MAX_DISTINCT_RECEIPTS = 3;

export interface CoalescedToolSpeech {
  /** One line for the whole batch; empty when nothing had a receipt. */
  text: string;
  /**
   * Results the line does not speak for: data meant for the brain, or
   * failures of a tool without a counted sentence. The caller hands those
   * back to the brain.
   */
  uncovered: number;
}

export function coalesceToolSpeech(results: readonly ToolSpeechResult[]): CoalescedToolSpeech {
  const groups = new Map<string, ToolSpeechResult[]>();
  for (const result of results) {
    const group = groups.get(result.name) ?? [];
    group.push(result);
    groups.set(result.name, group);
  }
  const sentences: string[] = [];
  let uncovered = 0;
  for (const [name, group] of groups) {
    const spoken = group.map(spokenOf).filter(Boolean);
    const counted = group.length > 1 && spoken.length ? COUNTED_RECEIPTS[name]?.(group) : undefined;
    if (counted) {
      sentences.push(counted);
      continue;
    }
    if (spoken.length) sentences.push(distinctReceipts(spoken));
    uncovered += group.length - spoken.length;
  }
  return { text: sentences.join(" "), uncovered };
}

function spokenOf(result: ToolSpeechResult): string {
  const value = result.response.spoken_response;
  return typeof value === "string" ? value.trim() : "";
}

function distinctReceipts(spoken: readonly string[]): string {
  const distinct = [...new Set(spoken)];
  if (distinct.length <= MAX_DISTINCT_RECEIPTS) return distinct.join(" ");
  const rest = distinct.length - MAX_DISTINCT_RECEIPTS;
  return `${distinct.slice(0, MAX_DISTINCT_RECEIPTS).join(" ")} And ${rest} more like that.`;
}

function tasks(count: number): string {
  return count === 1 ? "one task" : `${count} tasks`;
}

const COUNTED_RECEIPTS: Record<string, (group: readonly ToolSpeechResult[]) => string | undefined> = {
  archive_background_task(group) {
    // Only per-task results (task_id) are counted here; a sweep or batch
    // result already speaks for many tasks and keeps its own sentence.
    if (group.some((result) => result.response.ok === true && typeof result.response.task_id !== "string")) {
      return undefined;
    }
    const archived = group.filter((result) => result.response.ok === true && result.response.disposition === "archived").length;
    const deleted = group.filter((result) => result.response.ok === true && result.response.disposition === "deleted").length;
    const failed = group.filter((result) => result.response.ok !== true).length;
    const done: string[] = [];
    if (archived) done.push(`${failed || deleted ? tasks(archived) : `all ${tasks(archived)}`} archived and out of your inbox`);
    if (deleted) done.push(`${tasks(deleted)} permanently deleted`);
    const lead = done.length ? `Done — ${done.join(", and ")}.` : "";
    const tail = failed ? `${failed === 1 ? "One task" : `${failed} tasks`} couldn't be cleaned up.` : "";
    return [lead, tail].filter(Boolean).join(" ") || undefined;
  },
  stop_background_task(group) {
    const ok = group.filter((result) => result.response.ok === true).length;
    const failed = group.length - ok;
    const lead = ok ? `Stopping ${tasks(ok)}.` : "";
    const tail = failed ? `${failed === 1 ? "One task" : `${failed} tasks`} couldn't be stopped.` : "";
    return [lead, tail].filter(Boolean).join(" ") || undefined;
  },
};
