import { describe, expect, it, vi } from "vitest";
import { createTaskInspectionService } from "../src/application/live-gateway/task-inspection.service.js";
import { createTaskRecord } from "../src/domain/tasks/index.js";
import type { TaskRecord } from "../src/domain/tasks/index.js";

describe("task inspection service", () => {
  const record = createTaskRecord({ ownerIdentity: "owner-identity", input: "Inspect things", now: 1_000 });

  function service(now: () => number, inspectLinkedTask = vi.fn(async () => [])) {
    return {
      inspectLinkedTask,
      inspection: createTaskInspectionService({
        tasks: {
          get: vi.fn(async (_owner: string, taskId: string): Promise<TaskRecord | undefined> =>
            (taskId === record.taskId ? record : undefined)),
        },
        ownerId: "owner_x",
        ownerIdentity: "owner-identity",
        monitor: { inspectLinkedTask },
        now,
      }),
    };
  }

  it("reuses a recent agent read across rapid polls, then reads again", async () => {
    let now = 10_000;
    const { inspection, inspectLinkedTask } = service(() => now);
    await inspection.inspect(record.taskId);
    now += 500;
    await inspection.inspect(record.taskId);
    expect(inspectLinkedTask).toHaveBeenCalledTimes(1);
    now += 2_000;
    await inspection.inspect(record.taskId);
    expect(inspectLinkedTask).toHaveBeenCalledTimes(2);
  });

  it("does not reuse a failed agent read", async () => {
    const inspectLinkedTask = vi.fn()
      .mockRejectedValueOnce(new Error("store unavailable"))
      .mockResolvedValue([]);
    const { inspection } = service(() => 0, inspectLinkedTask);
    await expect(inspection.inspect(record.taskId)).rejects.toThrow("store unavailable");
    await expect(inspection.inspect(record.taskId)).resolves.toMatchObject({ agents: [], hermes: { entries: [] } });
  });

  it("returns undefined for tasks the owner does not hold", async () => {
    const { inspection, inspectLinkedTask } = service(() => 0);
    await expect(inspection.inspect("task_00000000000000000000000000000000")).resolves.toBeUndefined();
    expect(inspectLinkedTask).not.toHaveBeenCalled();
  });
});
