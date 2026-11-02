import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Server as HttpServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AppConfig } from "../src/config.js";
import type { HermesRunsPort } from "../src/application/live-gateway/ports/hermes-runs.port.js";
import { LiveGatewaySession } from "../src/application/live-gateway/live-gateway-session.js";
import type { Logger } from "../src/logger.js";
import { MockLiveAdapter } from "../src/adapters/outbound/realtime/mock-live.adapter.js";
import { FileTaskStore } from "../src/adapters/outbound/task-store/file-task-store.js";
import { createTaskRecord, transitionTask } from "../src/domain/tasks/index.js";
import type { DelegateWorkInput, DelegateWorkResult } from "../src/application/external-work/delegation.service.js";
import { createAgentWatchRecord, hashWatchOwnerId, type AgentWatchRecord } from "../src/domain/external-work/index.js";
import {
  startServer,
  type TaskSupervisorRuntime,
} from "../src/adapters/inbound/http/server.js";
import { createTaskNarrationService } from "../src/application/live-gateway/task-narration.service.js";
import type { ExternalAgentMonitor } from "../src/application/external-work/external-agent-monitor.js";
import type { NarratorLlmClient } from "../src/adapters/outbound/narrator/narrator-llm.client.js";

const openServers: Array<{ close(): Promise<void> }> = [];
const taskStateDirectory = realpathSync(tmpdir());
const taskStateDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((server) => server.close()));
  vi.restoreAllMocks();
  for (const directory of taskStateDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("HTTP server", () => {
  it("makes shutdown idempotent while releasing task state once", async () => {
    const taskSupervisor = {
      registerOwner: vi.fn(() => "owner_test"),
      initialize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      health: vi.fn(async () => undefined),
    } as unknown as TaskSupervisorRuntime;
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor,
      logger: fakeLogger(),
    });

    const first = server.close();
    const second = server.close();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(taskSupervisor.close).toHaveBeenCalledOnce();
  });

  it("rejects server shutdown when durable task-state shutdown is not clean", async () => {
    const shutdownFailure = new Error("accepted Hermes run ID is not durable");
    const taskSupervisor = {
      registerOwner: vi.fn(() => "owner_test"),
      initialize: vi.fn(async () => undefined),
      close: vi.fn(async () => {
        throw shutdownFailure;
      }),
      health: vi.fn(async () => undefined),
    } as unknown as TaskSupervisorRuntime;
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor,
      logger: fakeLogger(),
    });

    const firstClose = server.close();
    expect(server.close()).toBe(firstClose);
    await expect(firstClose).rejects.toBe(shutdownFailure);
    expect(taskSupervisor.close).toHaveBeenCalledOnce();
  });

  it("aggregates live-session and task-state shutdown failures after forcing transport cleanup", async () => {
    const sessionFailure = new Error("live session missed its cleanup contract");
    const taskStateFailure = new Error("task-state lock release failed");
    vi.spyOn(LiveGatewaySession.prototype, "close").mockRejectedValue(sessionFailure);
    const taskSupervisor = {
      registerOwner: vi.fn(() => "owner_test"),
      initialize: vi.fn(async () => undefined),
      close: vi.fn(async () => {
        throw taskStateFailure;
      }),
      health: vi.fn(async () => undefined),
    } as unknown as TaskSupervisorRuntime;
    const logger = fakeLogger();
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor,
      logger,
    });
    const socket = await openUncooperativeWebSocket(server.url);
    try {
      const failure = await server.close().then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(AggregateError);
      expect((failure as AggregateError).errors).toEqual([sessionFailure, taskStateFailure]);
      expect(taskSupervisor.close).toHaveBeenCalledOnce();
      expect(logger.error).toHaveBeenCalledWith(
        "live session cleanup failed",
        expect.objectContaining({ error: sessionFailure.message }),
      );
    } finally {
      socket.destroy();
    }
  });

  it("handles an early HTTP close rejection until ordered shutdown aggregation observes it", async () => {
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    const socket = await openUncooperativeWebSocket(server.url);
    const earlyCloseFailure = new Error("HTTP close callback failed early");
    const originalClose = HttpServer.prototype.close;
    vi.spyOn(LiveGatewaySession.prototype, "close").mockImplementation(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    });
    vi.spyOn(HttpServer.prototype, "close").mockImplementation(function (
      this: HttpServer,
      callback?: (error?: Error) => void,
    ) {
      const result = originalClose.call(this);
      queueMicrotask(() => callback?.(earlyCloseFailure));
      return result;
    });
    const unhandled: unknown[] = [];
    const captureUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", captureUnhandled);
    try {
      await expect(server.close()).rejects.toBe(earlyCloseFailure);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", captureUnhandled);
      socket.destroy();
    }
  });

  it("reaps zombie live clients that stop answering keepalive pings", async () => {
    const server = await startServer({
      config: testConfig({ server: { wsKeepaliveMs: 60 } }),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);
    const socket = await openUncooperativeWebSocket(server.url);
    // The raw peer never answers protocol pings: two missed keepalives must
    // terminate it so the session (and its provider slot) is released.
    const closed = new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.once("error", () => resolve());
    });
    await expect(Promise.race([
      closed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("zombie socket survived the reaper")), 2_000)),
    ])).resolves.toBeUndefined();
  });

  it("forces an uncooperative WebSocket closed and releases the task-store lock", async () => {
    const config = testConfig();
    const first = await startServer({
      config,
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    const socket = await openUncooperativeWebSocket(first.url);
    let shutdownTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await expect(Promise.race([
        first.close(),
        new Promise<never>((_resolve, reject) => {
          shutdownTimeout = setTimeout(
            () => reject(new Error("server shutdown remained blocked by WebSocket peer")),
            3_000,
          );
        }),
      ])).resolves.toBeUndefined();

      const second = await startServer({
        config,
        hermes: fakeHermes(),
        liveModel: new MockLiveAdapter(),
        logger: fakeLogger(),
      });
      await second.close();
    } finally {
      if (shutdownTimeout) clearTimeout(shutdownTimeout);
      socket.destroy();
    }
  });


  it("serves the delegation bridge: auth, validation, verified receipts, honest failures", async () => {
    const calls: DelegateWorkInput[] = [];
    let failNext: Error | null = null;
    const delegations = {
      async delegate(input: DelegateWorkInput): Promise<DelegateWorkResult> {
        calls.push(input);
        if (failNext) {
          const error = failNext;
          failNext = null;
          throw error;
        }
        const watch: AgentWatchRecord = createAgentWatchRecord({
          ownerId: hashWatchOwnerId(input.ownerIdentity),
          host: input.host,
          harness: input.harness,
          agentSessionValue: "4432988d-611f-437a-8b3a-9937984a86e2",
          paneId: "w4:p1",
          objective: input.objective,
          acceptanceCriteria: input.acceptanceCriteria,
          ...(input.linkedTaskId !== undefined ? { linkedTaskId: input.linkedTaskId } : {}),
        });
        return { watch, reconciled: calls.length > 1 };
      },
    };
    const server = await startServer({
      config: testConfig({ server: { authToken: "gateway-secret" } }),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
      delegations,
    });
    openServers.push(server);

    const unauthorized = await fetch(`${server.url}/v1/delegations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idempotency_key: "diamond-fix-1", host: "exodia", repository: "/r", objective: "o" }),
    });
    expect(unauthorized.status).toBe(401);

    const invalid = await fetch(`${server.url}/v1/delegations`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer gateway-secret" },
      body: JSON.stringify({ idempotency_key: "short", host: "laptop", repository: "relative", objective: "" }),
    });
    expect(invalid.status).toBe(400);
    expect((await invalid.json() as { error: string }).error).toContain("idempotency_key");

    const ok = await fetch(`${server.url}/v1/delegations`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer gateway-secret" },
      body: JSON.stringify({
        idempotency_key: "diamond-fix-2026-09-24",
        host: "exodia",
        repository: "/repositories/diamond",
        objective: "Fix the diamond indicator.",
        acceptance_criteria: ["Plot renders"],
      }),
    });
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({
      status: "delegated",
      reconciled: false,
      host: "exodia",
      pane_id: "w4:p1",
      watch_id: expect.stringMatching(/^watch_[0-9a-f]{32}$/),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ host: "exodia", repository: "/repositories/diamond" });

    // An ambiguous launch is reported honestly, never turned into a receipt.
    failNext = new Error("herdr transport died after the agent started");
    const failed = await fetch(`${server.url}/v1/delegations`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer gateway-secret" },
      body: JSON.stringify({
        idempotency_key: "ambiguous-launch",
        host: "mac-mini",
        repository: "/Volumes/T7/amp",
        objective: "Archive recordings.",
      }),
    });
    expect(failed.status).toBe(502);
    await expect(failed.json()).resolves.toMatchObject({ status: "delegation_failed" });
    await server.close();
  });

  it("says external work is disabled when no delegation bridge is configured", async () => {
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);
    const response = await fetch(`${server.url}/v1/delegations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idempotency_key: "diamond-fix-1", host: "exodia", repository: "/r", objective: "o" }),
    });
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ status: "external_work_disabled" });
  });

  it("serves health and capabilities", async () => {
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    await expect(fetch(`${server.url}/health`).then((res) => res.json())).resolves.toMatchObject({
      status: "ok",
      service: "hermes-live",
    });
    await expect(fetch(`${server.url}/v1/capabilities`).then((res) => res.json())).resolves.toMatchObject({
      object: "hermes_live.capabilities",
      protocolVersion: 12,
      supportedProtocolVersions: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      realtime: {
        provider: "openai",
        model: "gpt-realtime-2",
        audio: {
          input: { enabled: true, mimeType: "audio/pcm;rate=24000", recommendedFrameMs: 50 },
          output: { enabled: true, mimeType: "audio/pcm;rate=24000" },
          turnDetection: "disabled",
        },
      },
      hermes: {
        approvals: {
          uiSupported: false,
          interactive: false,
          fallback: "deny_all_then_stop",
          requiredFeature: "run_approval_response_by_id",
          negotiated: true,
        },
      },
      tasks: {
        scope: "owner",
        durable: true,
        persistence: "local_file",
        disconnectContinuation: true,
        gatewayRestartRecovery: "reconcile_by_upstream_run_id",
        hermesRestartRecovery: false,
        ambiguousDispatch: "fenced_no_automatic_retry",
        maxConcurrent: 3,
        maxQueued: 32,
        maxRetained: 200,
      },
      features: {
        gateway_speech_vad: true,
        hermes_conversations: true,
        conversation_create: true,
        conversation_resume: true,
        background_tasks: true,
        durable_task_state: true,
        task_reconnect_snapshot: true,
        exact_task_stop: true,
        task_notifications: true,
        openai_realtime: true,
        hermes_approval: false,
        hermes_approval_ui: false,
        hermes_approval_fallback_deny_all: true,
        hermes_approval_fallback_stops_run: true,
        hermes_approval_requires_targeted_response: true,
      },
    });
  });

  it("lists and creates persisted Hermes conversations through the authenticated gateway", async () => {
    const hermes = fakeHermes();
    const server = await startServer({
      config: testConfig(),
      hermes,
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    const listed = await fetch(`${server.url}/v1/conversations?limit=10&offset=2&source=web`);
    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toEqual({
      object: "list",
      conversations: [{ id: "session_existing", title: "Existing chat" }],
    });
    expect(hermes.listSessions).toHaveBeenCalledWith({ limit: 10, offset: 2, source: "web" });

    const created = await fetch(`${server.url}/v1/conversations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Voice planning" }),
    });
    expect(created.status).toBe(201);
    await expect(created.json()).resolves.toMatchObject({
      object: "hermes_live.conversation",
      conversation: { id: "session_created", title: "Voice planning" },
    });
    expect(hermes.createSession).toHaveBeenCalledWith({ title: "Voice planning" });

    expect(await fetch(`${server.url}/v1/conversations?limit=-1`).then((response) => response.status)).toBe(400);
    expect(await fetch(`${server.url}/v1/conversations`, {
      method: "POST",
      body: JSON.stringify({ title: "", extra: true }),
    }).then((response) => response.status)).toBe(400);
  });

  it("keeps approvals fail-closed even when Hermes advertises targeted responses", async () => {
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes({ run_approval_response_by_id: true }),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    await expect(fetch(`${server.url}/v1/capabilities`).then((res) => res.json())).resolves.toMatchObject({
      hermes: {
        approvals: {
          uiSupported: false,
          interactive: false,
          upstreamTargetedResponseAdvertised: true,
          fallback: "deny_all_then_stop",
          requiredFeature: "run_approval_response_by_id",
          negotiated: true,
        },
      },
      features: { hermes_approval: false, hermes_approval_ui: false },
    });
  });

  it("marks approval negotiation unavailable without inventing an approval UI", async () => {
    const hermes = fakeHermes();
    vi.mocked(hermes.capabilities).mockRejectedValueOnce(new Error("Hermes unavailable"));
    const server = await startServer({
      config: testConfig(),
      hermes,
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    const response = await fetch(`${server.url}/v1/capabilities`);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      hermes: {
        approvals: {
          uiSupported: false,
          interactive: false,
          fallback: "deny_all_then_stop",
          requiredFeature: "run_approval_response_by_id",
          negotiated: false,
        },
      },
      features: { hermes_approval: false, hermes_approval_ui: false },
    });
  });

  it("serves the continuous browser UI and exact asset allowlist", async () => {
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    expect(await fetch(`${server.url}/`).then((res) => res.status)).toBe(200);
    expect(await fetch(`${server.url}/hermes-live-client.js`).then((res) => res.status)).toBe(200);
    expect(await fetch(`${server.url}/mic-worklet.js`).then((res) => res.status)).toBe(200);
    expect(await fetch(`${server.url}/diagnostics.js`).then((res) => res.status)).toBe(200);
    for (const asset of ["entity-facekit.js", "facekit-data.js", "FACEKIT-LICENSE.txt"]) {
      const response = await fetch(`${server.url}/${asset}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toContain("script-src 'self'");
    }
    const capabilities = await fetch(`${server.url}/v1/capabilities`).then((res) => res.json());
    expect(capabilities.features).not.toHaveProperty("browser_demo");
  });

  it("serves diagnostics metrics with the same auth as other API routes", async () => {
    const server = await startServer({
      config: testConfig({ server: { authToken: "diag-token" } }),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);
    const auth = { authorization: "Bearer diag-token" };

    expect(await fetch(`${server.url}/v1/metrics`).then((res) => res.status)).toBe(401);
    expect(
      await fetch(`${server.url}/v1/metrics`, { headers: { authorization: "Bearer wrong" } }).then((res) => res.status),
    ).toBe(401);
    expect(
      await fetch(`${server.url}/v1/metrics`, { method: "POST", headers: auth }).then((res) => res.status),
    ).toBe(405);

    const body = await fetch(`${server.url}/v1/metrics`, { headers: auth }).then((res) => {
      expect(res.status).toBe(200);
      return res.json();
    });
    expect(body.ts).toEqual(expect.any(Number));
    expect(body.gatewayCpuPct).toEqual(expect.any(Number));
    expect(body.loadAvg).toEqual([expect.any(Number), expect.any(Number), expect.any(Number)]);
    expect(body.cores).toBeGreaterThan(0);
    expect(body.eventLagMs).toEqual(expect.any(Number));
    // No live sessions: no audio has been emitted yet. The optional voice-stack
    // signal depends on this host's processes, so only its type is asserted.
    expect(body.lastAudioOutputMsAgo).toBeNull();
    expect(body.gatewayAudioGapP50Ms).toBeNull();
    expect(body.gatewayAudioGapP95Ms).toBeNull();
    expect(body.voiceStackCpuPct === null || typeof body.voiceStackCpuPct === "number").toBe(true);

    // A second poll computes CPU over the elapsed interval instead of erroring.
    const second = await fetch(`${server.url}/v1/metrics`, { headers: auth }).then((res) => res.json());
    expect(second.gatewayCpuPct).toEqual(expect.any(Number));
  });

  it("returns not_ready when Hermes capabilities fail", async () => {
    const hermes = fakeHermes();
    vi.mocked(hermes.assertRunsSupported).mockRejectedValueOnce(new Error("down"));
    const server = await startServer({
      config: testConfig(),
      hermes,
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    const response = await fetch(`${server.url}/ready`);
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.status).toBe("not_ready");
  });

  it("returns not_ready when the running task store cannot be read", async () => {
    const taskSupervisor = {
      registerOwner: vi.fn(() => "owner_test"),
      initialize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      health: vi.fn(async () => {
        throw new Error("poisoned task store at /private/tasks-v1.json");
      }),
    } as unknown as TaskSupervisorRuntime;
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor,
      logger: fakeLogger(),
    });
    openServers.push(server);

    const response = await fetch(`${server.url}/ready`);
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      status: "not_ready",
      checks: {
        gateway: { ok: true },
        hermes: { ok: true },
        realtime: { ok: true },
        tasks: {
          ok: false,
          checked: true,
          durable: true,
          error: "Task state is unavailable. Check the gateway logs.",
        },
      },
    });
    expect(JSON.stringify(body)).not.toContain("/private/tasks-v1.json");
  });

  it("closes task state ownership when supervisor initialization fails", async () => {
    const taskSupervisor = {
      registerOwner: vi.fn(() => "owner_test"),
      initialize: vi.fn(async () => {
        throw new Error("corrupt task state");
      }),
      close: vi.fn(async () => undefined),
      health: vi.fn(async () => undefined),
    } as unknown as TaskSupervisorRuntime;

    await expect(startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor,
      logger: fakeLogger(),
    })).rejects.toThrow("corrupt task state");
    expect(taskSupervisor.close).toHaveBeenCalledOnce();
  });

  it("surfaces a startup cleanup failure instead of masking the dirty lock release", async () => {
    const initializeError = new Error("corrupt task state");
    const cleanupError = new Error("task-state lock release failed");
    const taskSupervisor = {
      registerOwner: vi.fn(() => "owner_test"),
      initialize: vi.fn(async () => {
        throw initializeError;
      }),
      close: vi.fn(async () => {
        throw cleanupError;
      }),
      health: vi.fn(async () => undefined),
    } as unknown as TaskSupervisorRuntime;

    const starting = startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor,
      logger: fakeLogger(),
    });

    await expect(starting).rejects.toMatchObject({
      errors: [initializeError, cleanupError],
      message: expect.stringContaining("task-state cleanup also failed"),
    });
    expect(taskSupervisor.close).toHaveBeenCalledOnce();
  });

  it("surfaces a real task-store partial lock release through startup cleanup", async () => {
    const config = testConfig();
    const lockDirectory = `${config.tasks.stateFile}.lock`;
    const unexpectedLockEntry = join(lockDirectory, "unexpected-entry");
    writeFileSync(config.tasks.stateFile, "{not-json", { mode: 0o600 });
    let injected = false;
    const store = new FileTaskStore({
      directory: dirname(config.tasks.stateFile),
      filename: basename(config.tasks.stateFile),
      now: () => {
        if (!injected) {
          injected = true;
          writeFileSync(unexpectedLockEntry, "inspect before removing", { mode: 0o600 });
        }
        return 100;
      },
    });
    const taskSupervisor = {
      registerOwner: vi.fn(() => "owner_test"),
      initialize: vi.fn(async () => {
        await store.list();
      }),
      close: vi.fn(async () => store.close()),
      health: vi.fn(async () => undefined),
    } as unknown as TaskSupervisorRuntime;

    const failure = await startServer({
      config,
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor,
      logger: fakeLogger(),
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure).toMatchObject({
      message: expect.stringContaining("task-state cleanup also failed"),
    });
    const [initializeFailure, cleanupFailure] = (failure as AggregateError).errors;
    expect(initializeFailure).toBeInstanceOf(AggregateError);
    expect(initializeFailure).toMatchObject({
      message: expect.stringContaining("writer lock could not be released cleanly"),
    });
    expect(cleanupFailure).toMatchObject({
      name: "TaskStoreCorruptionError",
      message: expect.stringContaining("only partially released"),
    });
    expect(taskSupervisor.close).toHaveBeenCalledOnce();
    expect(existsSync(unexpectedLockEntry)).toBe(true);
  });

  it("surfaces lock cleanup failure when startup is interrupted", async () => {
    const startupReason = new Error("test startup shutdown");
    const initializeInterrupted = new Error("initialization interrupted");
    const cleanupError = new Error("task-state lock release failed");
    let markInitializeStarted!: () => void;
    let rejectInitialize!: (error: Error) => void;
    const initializeStarted = new Promise<void>((resolve) => {
      markInitializeStarted = resolve;
    });
    const taskSupervisor = {
      registerOwner: vi.fn(() => "owner_test"),
      initialize: vi.fn(async () => await new Promise<void>((_resolve, reject) => {
        rejectInitialize = reject;
        markInitializeStarted();
      })),
      close: vi.fn(async () => {
        rejectInitialize(initializeInterrupted);
        throw cleanupError;
      }),
      health: vi.fn(async () => undefined),
    } as unknown as TaskSupervisorRuntime;
    const startupAbort = new AbortController();
    const starting = startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor,
      logger: fakeLogger(),
      signal: startupAbort.signal,
    });
    await initializeStarted;

    startupAbort.abort(startupReason);

    await expect(starting).rejects.toMatchObject({
      errors: [startupReason, cleanupError],
      message: expect.stringContaining("task-state cleanup also failed"),
    });
    expect(taskSupervisor.close).toHaveBeenCalledOnce();
  });

  it("aborts blocked startup and releases the real task-store lock before rejecting", async () => {
    const config = testConfig();
    const seed = new FileTaskStore({
      directory: dirname(config.tasks.stateFile),
      filename: basename(config.tasks.stateFile),
      maxRecords: config.tasks.historyLimit + config.tasks.maxConcurrent + config.tasks.maxQueued,
      retentionMs: config.tasks.retentionMs,
      terminalReserveSlots: config.tasks.maxConcurrent,
    });
    const queued = createTaskRecord({ ownerIdentity: "startup-owner", input: "Recover during startup", now: 1 });
    const running = transitionTask(transitionTask(queued, "dispatching", { now: 2 }), "running", {
      now: 3,
      runId: "run_blocked_startup",
    });
    await seed.put(running);
    await seed.close();

    const hermes = fakeHermes();
    let markReconciliationStarted!: () => void;
    const reconciliationStarted = new Promise<void>((resolve) => {
      markReconciliationStarted = resolve;
    });
    hermes.getRun = vi.fn(async (_runId, options) => await new Promise<never>((_resolve, reject) => {
      markReconciliationStarted();
      const signal = options instanceof AbortSignal ? options : options?.signal;
      const abort = () => reject(Object.assign(new Error("startup reconciliation aborted"), { name: "AbortError" }));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    }));
    const startupAbort = new AbortController();
    const starting = startServer({
      config,
      hermes,
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
      signal: startupAbort.signal,
    });
    await reconciliationStarted;
    const lockDirectory = `${config.tasks.stateFile}.lock`;
    expect(existsSync(lockDirectory)).toBe(true);

    const reason = new Error("test startup shutdown");
    startupAbort.abort(reason);
    startupAbort.abort(reason);
    await expect(starting).rejects.toBe(reason);
    expect(existsSync(lockDirectory)).toBe(false);

    const replacement = new FileTaskStore({
      directory: dirname(config.tasks.stateFile),
      filename: basename(config.tasks.stateFile),
      maxRecords: config.tasks.historyLimit + config.tasks.maxConcurrent + config.tasks.maxQueued,
      retentionMs: config.tasks.retentionMs,
      terminalReserveSlots: config.tasks.maxConcurrent,
    });
    await expect(replacement.list()).resolves.toHaveLength(1);
    await replacement.close();
  });

  it("returns not_ready when Hermes is missing required run features", async () => {
    const hermes = fakeHermes();
    vi.mocked(hermes.assertRunsSupported).mockRejectedValueOnce(
      new Error("Hermes API Server is missing required features: run_events_sse"),
    );
    const server = await startServer({
      config: testConfig(),
      hermes,
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    const response = await fetch(`${server.url}/ready`);
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toMatchObject({
      status: "not_ready",
      checks: {
        gateway: {
          ok: true,
          authRequired: false,
        },
        hermes: {
          ok: false,
          baseUrl: "http://127.0.0.1:8642",
          error: "Hermes API Server is missing required features: run_events_sse",
        },
        realtime: {
          ok: true,
          configured: true,
          injected: true,
          provider: "openai",
          sessionChecked: false,
        },
        tasks: { ok: true, checked: true, durable: true },
      },
    });
  });

  it("reports injected realtime providers explicitly in readiness", async () => {
    const server = await startServer({
      config: testConfig({ openai: { apiKey: undefined } }),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    const response = await fetch(`${server.url}/ready`);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: "ready",
      service: "hermes-live",
      checks: {
        hermes: { ok: true, baseUrl: "http://127.0.0.1:8642" },
        realtime: {
          ok: true,
          configured: true,
          injected: true,
          provider: "openai",
          model: "gpt-realtime-2",
          sessionChecked: false,
        },
      },
    });
  });

  it("logs internal HTTP failures without exposing their details to clients", async () => {
    const hermes = fakeHermes();
    vi.mocked(hermes.assertRunsSupported).mockResolvedValueOnce({
      model: "hermes-agent",
      features: {
        ...sessionFeatures(),
        nonSerializableInternalValue: 1n,
      },
    });
    const logger = fakeLogger();
    const server = await startServer({
      config: testConfig(),
      hermes,
      liveModel: new MockLiveAdapter(),
      logger,
    });
    openServers.push(server);

    const response = await fetch(`${server.url}/ready`);

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ status: "error", error: "Internal server error." });
    expect(logger.error).toHaveBeenCalledWith("http handler failed", {
      error: expect.stringContaining("BigInt"),
    });
  });

  it("honors CORS allowlist for configured origins", async () => {
    const server = await startServer({
      config: testConfig({ server: { allowOrigin: "https://app.example.com" } }),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    const response = await fetch(`${server.url}/health`, { headers: { origin: "https://app.example.com" } });

    expect(response.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(response.headers.get("access-control-allow-methods")).toBe("GET, HEAD, POST, OPTIONS");
  });

  it("limits JSON endpoints to GET and HEAD", async () => {
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    const head = await fetch(`${server.url}/health`, { method: "HEAD" });
    const post = await fetch(`${server.url}/v1/capabilities`, { method: "POST" });

    expect(head.status).toBe(200);
    expect(head.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await head.text()).toBe("");
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
    await expect(post.json()).resolves.toMatchObject({ status: "method_not_allowed" });
  });

  it("keeps health public but protects readiness, capabilities, and conversations when auth is configured", async () => {
    const server = await startServer({
      config: testConfig({ server: { authToken: "secret-token" } }),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    expect(await fetch(`${server.url}/health`).then((res) => res.status)).toBe(200);
    expect(await fetch(`${server.url}/ready`).then((res) => res.status)).toBe(401);
    expect(await fetch(`${server.url}/v1/capabilities`).then((res) => res.status)).toBe(401);
    expect(await fetch(`${server.url}/v1/conversations`).then((res) => res.status)).toBe(401);
    expect(await fetch(`${server.url}/v1/capabilities?token=secret-token`).then((res) => res.status)).toBe(401);

    const authorized = await fetch(`${server.url}/v1/capabilities`, {
      headers: { authorization: "Bearer secret-token" },
    });

    expect(authorized.status).toBe(200);
    await expect(authorized.json()).resolves.toMatchObject({
      features: { auth_required: true },
    });
  });

  it("narrates a task through the configured LLM once per revision", async () => {
    const record = seededCompletedTaskRecord();
    const summarize = vi.fn(async () => "**Done** — checks passed");
    const narration = createTaskNarrationService({
      client: { summarize, model: "qwen3.8-27b" } as unknown as NarratorLlmClient,
    });
    const taskSupervisor = {
      registerOwner: vi.fn(() => "owner_test"),
      initialize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      health: vi.fn(async () => undefined),
      get: vi.fn(async (_owner: string, taskId: string) => (taskId === record.taskId ? record : undefined)),
    } as unknown as TaskSupervisorRuntime;
    const server = await startServer({
      config: testConfig({ server: { authToken: "secret-token" } }),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor,
      narration,
      logger: fakeLogger(),
    });
    openServers.push(server);

    const url = `${server.url}/v1/task-narration`;
    const auth = { authorization: "Bearer secret-token", "content-type": "application/json" };
    // Auth is enforced, the method is POST-only, and the body must be JSON.
    expect((await fetch(url, { method: "POST", body: JSON.stringify({ taskId: record.taskId }) })).status).toBe(401);
    expect((await fetch(url, { method: "GET", headers: auth })).status).toBe(405);
    expect((await fetch(url, { method: "POST", headers: auth, body: "{nope" })).status).toBe(400);
    expect((await fetch(url, { method: "POST", headers: auth, body: JSON.stringify({}) })).status).toBe(400);
    expect((await fetch(url, { method: "POST", headers: auth, body: JSON.stringify({ taskId: "not a task id" }) })).status).toBe(400);
    expect((await fetch(url, { method: "POST", headers: auth, body: JSON.stringify({ taskId: "task_00000000000000000000000000000000" }) })).status).toBe(404);

    const post = () => fetch(url, { method: "POST", headers: auth, body: JSON.stringify({ taskId: record.taskId }) });
    const first = await post();
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({
      taskId: record.taskId,
      markdown: "**Done** — checks passed",
      model: "qwen3.8-27b",
      cached: false,
    });
    // The second request is served from the revision cache.
    await expect((await post()).json()).resolves.toMatchObject({ cached: true });
    expect(summarize).toHaveBeenCalledTimes(1);
    // Records are resolved from the gateway's own inbox, never client input.
    expect(taskSupervisor.get).toHaveBeenCalledWith(expect.any(String), record.taskId);
  });

  it("serves the task inspector trace with Hermes activity and linked agent terminals", async () => {
    const record = seededCompletedTaskRecord();
    const trace = [
      { seq: 1, at: 1, kind: "tool", title: "terminal", text: "npm test", state: "ok", result: "3 passed", durationMs: 1200 },
      { seq: 2, at: 2, kind: "text", text: "All green.\n\n- tests: ok" },
    ];
    const taskSupervisor = {
      registerOwner: vi.fn(() => "owner_test"),
      initialize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      health: vi.fn(async () => undefined),
      get: vi.fn(async (_owner: string, taskId: string) => (taskId === record.taskId ? record : undefined)),
      runTrace: vi.fn(async (_owner: string, taskId: string) => (taskId === record.taskId ? trace : undefined)),
    } as unknown as TaskSupervisorRuntime;
    const watch = createAgentWatchRecord({
      ownerId: hashWatchOwnerId("agent:main:hermes-live:profile:default:user:voice"),
      host: "exodia",
      harness: "herdr",
      agentSessionValue: "session-abcdef123456789",
      paneId: "w4:p1",
      objective: "Run the checks",
      acceptanceCriteria: ["checks pass"],
      linkedTaskId: record.taskId,
      now: 1_780_000_000_000,
    });
    const inspectLinkedTask = vi.fn(async () => [{ watch, output: "$ npm test\n  3 passed\n\n" }]);
    const externalMonitor = {
      subscribe: vi.fn(() => () => undefined),
      initialize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      inspectLinkedTask,
    } as unknown as ExternalAgentMonitor;
    const server = await startServer({
      config: testConfig({ server: { authToken: "secret-token" } }),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor,
      externalMonitor,
      logger: fakeLogger(),
    });
    openServers.push(server);

    const url = (taskId: string) => `${server.url}/v1/task-trace?taskId=${encodeURIComponent(taskId)}`;
    const auth = { authorization: "Bearer secret-token" };
    expect((await fetch(url(record.taskId))).status).toBe(401);
    expect((await fetch(url(record.taskId), { method: "POST", headers: auth })).status).toBe(405);
    expect((await fetch(url("not a task id"), { headers: auth })).status).toBe(400);
    expect((await fetch(url("task_00000000000000000000000000000000"), { headers: auth })).status).toBe(404);

    const response = await fetch(url(record.taskId), { headers: auth });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.task).toMatchObject({ taskId: record.taskId, state: "completed", result: { output: "3 checks passed" } });
    expect(body.hermes.entries).toEqual(trace);
    expect(body.agents).toEqual([expect.objectContaining({
      watchId: watch.watchId,
      host: "exodia",
      paneId: "w4:p1",
      agentSession: "session-abcd",
      objective: "Run the checks",
      // Trailing blank lines are trimmed; the terminal's own spacing is kept.
      output: "$ npm test\n  3 passed",
    })]);
    expect(inspectLinkedTask).toHaveBeenCalledWith("agent:main:hermes-live:profile:default:user:voice", record.taskId, 200);
  });

  it("answers 503 when no narrator LLM is configured and 502 when it fails", async () => {
    const record = seededCompletedTaskRecord();
    const taskSupervisor = () => ({
      registerOwner: vi.fn(() => "owner_test"),
      initialize: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      health: vi.fn(async () => undefined),
      get: vi.fn(async () => record),
    }) as unknown as TaskSupervisorRuntime;

    const bare = await startServer({
      config: testConfig({ server: { authToken: "secret-token" } }),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor: taskSupervisor(),
      logger: fakeLogger(),
    });
    openServers.push(bare);
    const auth = { authorization: "Bearer secret-token", "content-type": "application/json" };
    expect((await fetch(`${bare.url}/v1/task-narration`, {
      method: "POST", headers: auth, body: JSON.stringify({ taskId: record.taskId }),
    })).status).toBe(503);

    const failing = createTaskNarrationService({
      client: { summarize: vi.fn(async () => { throw new Error("LLM down"); }), model: "m" } as unknown as NarratorLlmClient,
    });
    const wedged = await startServer({
      config: testConfig({ server: { authToken: "secret-token" } }),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      taskSupervisor: taskSupervisor(),
      narration: failing,
      logger: fakeLogger(),
    });
    openServers.push(wedged);
    const response = await fetch(`${wedged.url}/v1/task-narration`, {
      method: "POST", headers: auth, body: JSON.stringify({ taskId: record.taskId }),
    });
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({ status: "narration_failed" });
  });

  it("rejects malformed WebSocket upgrades without taking down the HTTP server", async () => {
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);

    const malformedTarget = await rawHttpRequest(
      server.url,
      "GET //[ HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
    );
    const malformedHost = await rawHttpRequest(
      server.url,
      "GET /v1/live HTTP/1.1\r\nHost: [\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
    );

    expect(malformedTarget).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    expect(malformedHost).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    await expect(fetch(`${server.url}/health`).then((res) => res.json())).resolves.toMatchObject({
      status: "ok",
      service: "hermes-live",
    });
  });

  it("rejects startup when the listen port is already in use", async () => {
    const server = await startServer({
      config: testConfig(),
      hermes: fakeHermes(),
      liveModel: new MockLiveAdapter(),
      logger: fakeLogger(),
    });
    openServers.push(server);
    const occupiedPort = Number(new URL(server.url).port);

    await expect(
      startServer({
        config: testConfig({ server: { port: occupiedPort } }),
        hermes: fakeHermes(),
        liveModel: new MockLiveAdapter(),
        logger: fakeLogger(),
      }),
    ).rejects.toThrow(/Failed to start hermes-live on 127\.0\.0\.1:\d+/);
  });

  it("rejects network-accessible starts without gateway auth even through the library API", async () => {
    await expect(
      startServer({
        config: testConfig({ server: { host: "0.0.0.0" } }),
        hermes: fakeHermes(),
        liveModel: new MockLiveAdapter(),
        logger: fakeLogger(),
      }),
    ).rejects.toThrow(/HERMES_LIVE_AUTH_TOKEN/);
  });

  it("rejects default Hermes clients without Hermes API credentials through the library API", async () => {
    await expect(
      startServer({
        config: testConfig(),
        liveModel: new MockLiveAdapter(),
        logger: fakeLogger(),
      }),
    ).rejects.toThrow(/HERMES_AGENT_API_SERVER_KEY/);
  });

  it("rejects default realtime providers without provider credentials through the library API", async () => {
    await expect(
      startServer({
        config: testConfig({ openai: { apiKey: undefined } }),
        hermes: fakeHermes(),
        logger: fakeLogger(),
      }),
    ).rejects.toThrow(/OPENAI_API_KEY/);
  });
});

function fakeHermes(extraFeatures: Record<string, unknown> = {}): HermesRunsPort {
  const capabilities = {
    model: "hermes-agent",
    features: {
      run_submission: true,
      run_events_sse: true,
      run_stop: true,
      run_approval_response: true,
      ...sessionFeatures(),
      ...extraFeatures,
    },
  };
  return {
    baseUrl: "http://127.0.0.1:8642",
    capabilities: vi.fn(async () => capabilities),
    assertRunsSupported: vi.fn(async () => capabilities),
    assertSessionsSupported: vi.fn(async () => capabilities),
    listSessions: vi.fn(async () => [{ id: "session_existing", title: "Existing chat" }]),
    createSession: vi.fn(async (options?: { title?: string }) => ({
      id: "session_created",
      ...(options?.title ? { title: options.title } : {}),
    })),
  } as unknown as HermesRunsPort;
}

function sessionFeatures(): Record<string, true> {
  return {
    session_resources: true,
    session_chat: true,
    session_chat_streaming: true,
    model_options: true,
    session_model_lock: true,
  };
}

function rawHttpRequest(serverUrl: string, request: string): Promise<string> {
  const url = new URL(serverUrl);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    socket.setTimeout(2_000);
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("error", reject);
    socket.on("timeout", () => socket.destroy(new Error("Timed out waiting for the raw HTTP response.")));
  });
}

function openUncooperativeWebSocket(serverUrl: string): Promise<ReturnType<typeof createConnection>> {
  const url = new URL(serverUrl);
  const host = `${url.hostname}:${url.port}`;
  const request = [
    "GET /v1/live HTTP/1.1",
    `Host: ${host}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version: 13",
    `Origin: http://${host}`,
    "",
    "",
  ].join("\r\n");
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    let response = "";
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error("Timed out opening raw WebSocket peer."));
    }, 2_000);
    socket.on("connect", () => socket.write(request));
    socket.on("data", (chunk: Buffer) => {
      response += chunk.toString("latin1");
      if (!response.includes("\r\n\r\n")) return;
      clearTimeout(timeout);
      if (!response.startsWith("HTTP/1.1 101")) {
        socket.destroy();
        reject(new Error(`Raw WebSocket upgrade failed: ${response.split("\r\n", 1)[0]}`));
        return;
      }
      socket.removeAllListeners("data");
      resolve(socket);
    });
    socket.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

function testConfig(
  overrides: {
    server?: Partial<AppConfig["server"]>;
    hermes?: Partial<AppConfig["hermes"]>;
    realtime?: Partial<AppConfig["realtime"]>;
    local?: Partial<AppConfig["local"]>;
    gemini?: Partial<AppConfig["gemini"]>;
    openai?: Partial<AppConfig["openai"]>;
    narrator?: Partial<AppConfig["narrator"]>;
    laya?: Partial<AppConfig["laya"]>;
  } = {},
): AppConfig {
  return {
    server: {
      host: "127.0.0.1",
      port: 0,
      sessionPrefix: "agent:main:hermes-live",
      defaultProfileId: "default",
      defaultUserLabel: "voice",
      trustClientIdentity: false,
      maxSessions: 8,
      maxAudioBytes: 2_000_000,
      maxTextChars: 20_000,
      providerReadyTimeoutMs: 15_000,
      ...overrides.server,
      allowUnauthenticated: overrides.server?.allowUnauthenticated ?? false,
    },
    hermes: {
      baseUrl: "http://127.0.0.1:8642",
      model: "hermes-agent",
      timeoutMs: 30_000,
      streamIdleTimeoutMs: 120_000,
      asyncTools: false,
      ...overrides.hermes,
    },
    tasks: {
      stateFile: createTaskStateFile("hermes-live-http-test-"),
      maxConcurrent: 3,
      trustDeclaredReadOnly: false,
      maxQueued: 32,
      historyLimit: 200,
      retentionMs: 7 * 24 * 60 * 60 * 1_000,
      pollIntervalMs: 25,
    },
    realtime: { provider: "openai", model: "gpt-realtime-2", ...overrides.realtime },
    local: {
      url: "ws://127.0.0.1:8765/v1/realtime",
      voice: "Aiden",
      allowRemote: false,
      ...overrides.local,
    },
    riva: {
      asrUrl: "ws://127.0.0.1:19000/v1/realtime?intent=transcription",
      ttsUrl: "ws://127.0.0.1:19001/v1/realtime?intent=synthesize",
      brainUrl: "http://127.0.0.1:30000/v1/chat/completions",
      brainModel: "qwen3.8-27b",
      voice: "Magpie-Multilingual.EN-US.Jason",
      wsKeepaliveMs: 0,
      brainMaxTokens: 2_048,
      brainReasoningEffort: "off",
      echoGuard: true,
    },
    gemini: { model: "gemini-3.1-flash-live-preview", enterprise: false, location: "us-central1", ...overrides.gemini },
    openai: {
      apiKey: "test",
      baseUrl: "wss://api.openai.com/v1/realtime",
      model: "gpt-realtime-2",
      voice: "marin",
      reasoningEffort: "low",
      turnDetection: "disabled",
      inputAudioFormat: "pcm16",
      outputAudioFormat: "pcm16",
      ...overrides.openai,
    },
    vad: testVadConfig(),
    filler: { enabled: false, delayMs: 2_500, intervalMs: 15_000, maxPerTool: 3 },
    tts: { requestTimeoutMs: 15_000, maxChars: 1_000 },
    narrator: { model: "qwen3.8-27b", requestTimeoutMs: 30_000, ...overrides.narrator },
    laya: { shadowEnabled: false, timeoutMs: 1_500, ...overrides.laya },
    context: testContextConfig(),
  };
}

function createTaskStateFile(prefix: string): string {
  const directory = mkdtempSync(join(taskStateDirectory, prefix));
  taskStateDirectories.push(directory);
  return join(directory, "tasks-v1.json");
}

/** A completed task record with retained output, ready for narration. */
function seededCompletedTaskRecord(): ReturnType<typeof createTaskRecord> {
  const now = 1_780_000_000_000;
  const queued = createTaskRecord({ ownerIdentity: "agent:main:hermes-live:default:voice", input: "Inspect the repository", now });
  const running = transitionTask(transitionTask(queued, "dispatching", { now: now + 1 }), "running", { now: now + 2, runId: "run_test" });
  return transitionTask(running, "completed", { now: now + 3, output: "3 checks passed", summary: "Repository checks passed." });
}

function testContextConfig(): AppConfig["context"] {
  return {
    hermesHome: "/nonexistent-hermes-home",
    digestEnabled: true,
    voiceThreadTitle: "Hermes Live Voice",
    recallSessionTitle: "Hermes Live Voice Recall",
    recallTimeoutMs: 30_000,
  };
}

function testVadConfig(): AppConfig["vad"] {
  return {
    engine: "smart",
    startProbability: 0.5,
    stopProbability: 0.25,
    startSustainMs: 100,
    stopSustainMs: 500,
    echoStartProbability: 0.7,
    echoStartSustainMs: 200,
    prerollMs: 250,
    tailMs: 400,
    halfDuplex: false,
    turnTailMs: 1_000,
  };
}

function fakeLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}
