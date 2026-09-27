import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { AppConfig } from "../../../config.js";
import { selectCompactOpenAIHermesLiveTools } from "../../../application/live-gateway/tool-definitions.js";
import type {
  LiveModelAdapter, LiveModelConnectParams, LiveModelSession,
  LiveTaskNotification, LiveToolCall,
} from "../../../application/live-gateway/ports/realtime-model.port.js";
import { RivaEchoGuard } from "./riva-echo-guard.js";
import { SentenceChunker, SseJsonDecoder, ThinkStripper, ToolCallAssembler } from "./brain-stream.js";
import { normalizePcm16Audio } from "../../../domain/audio/pcm.js";
import { DEFAULT_SPOKEN_MAX_CHARS, prepareSpokenContent } from "../../../domain/speech/spoken-content.js";
import { coalesceToolSpeech, type ToolSpeechResult } from "../../../domain/speech/tool-speech-batch.js";
import type { RealtimeResponseTruncation } from "../../../domain/protocol/client-protocol.js";

const ASR_RATE = 16_000;
const TTS_RATE = 22_050;
const MAX_EVENT_BYTES = 16 * 1024 * 1024;
const MAX_TTS_BYTES = 16 * 1024 * 1024;
/** Thinking models may emit <think> blocks; only the answer is spoken. */
const THINK_BLOCK = /<think>[\s\S]*?<\/think>/g;
/** Deterministic spoken-content cleanup happens at this TTS boundary (plan §E). */
/** Cap for the doubled-budget empty-answer retry (matches the config ceiling). */
const BRAIN_RETRY_TOKEN_CEILING = 8_192;
const BRAIN_TIMEOUT_MS = 90_000;
const TTS_TIMEOUT_MS = 90_000;
const ASR_FINAL_TIMEOUT_MS = 15_000;
const SHORT_FRAGMENT_WAIT_MS = 1_100;
const MAX_HISTORY = 12;

type JsonObject = Record<string, unknown>;
export type BrainMessage = { role: "system" | "user" | "assistant" | "tool"; content: string; tool_call_id?: string; tool_calls?: unknown[] };

/** Bridges NVIDIA Speech NIM's separate ASR/TTS sockets to Hermes' live session. */
/** Quiet period after which settled receipts stop waiting for slower sibling calls. */
const TOOL_BATCH_SPEECH_GRACE_MS = 2_500;

export class RivaRealtimeAdapter implements LiveModelAdapter {
  constructor(
    private readonly config: AppConfig["riva"],
    private readonly connectTimeoutMs = 30_000,
  ) {}

  async connect(params: LiveModelConnectParams): Promise<LiveModelSession> {
    const asr = await connectRivaSocket(this.config.asrUrl, "transcription_sessions", this.config.mintApiKey, this.connectTimeoutMs);
    const session = new RivaRealtimeSession(this.config, params, asr.ws, this.connectTimeoutMs);
    session.configureAsr(asr.ws, asr.session);
    params.callbacks.onOpen?.();
    if (this.config.brainPrewarm === true) session.prewarmBrain();
    return session;
  }
}

class RivaRealtimeSession implements LiveModelSession {
  private readonly history: BrainMessage[] = [];
  private readonly pendingCalls = new Map<string, LiveToolCall>();
  /**
   * Settled results of the current tool-call batch. Receipts are spoken once
   * per batch, coalesced, so a fan-out of identical calls ("archive these 26
   * tasks") yields one counted sentence instead of 26 copies of the same one.
   */
  private batchResults: Array<ToolSpeechResult & { suppressSpeech: boolean }> = [];
  private batchFlushTimer?: NodeJS.Timeout;
  private queue: Promise<void> = Promise.resolve();
  private activeAbort?: AbortController;
  private tts?: WebSocket;
  private activeResponseId?: string;
  private audioBuffered = false;
  private awaitingTranscript = false;
  private transcriptParts: string[] = [];
  private transcriptTimer?: ReturnType<typeof setTimeout>;
  private transcriptDone?: Promise<void>;
  private shortFragment?: { text: string; timer: ReturnType<typeof setTimeout> };
  private resolveTranscript?: () => void;
  private asrReconnect?: Promise<void>;
  private asrKeepalive?: ReturnType<typeof setInterval>;
  private asr?: WebSocket;
  private readonly echoGuard: RivaEchoGuard | undefined;
  private closed = false;
  private generation = 0;
  /** Bumped on barge-in/close: queued speech from an older epoch is stale. */
  private speechEpoch = 0;
  private queuedSpeech = 0;

  constructor(
    private readonly config: AppConfig["riva"],
    private readonly params: LiveModelConnectParams,
    asr: WebSocket,
    private readonly connectTimeoutMs: number,
  ) {
    this.asr = asr;
    this.attachAsr(asr);
    this.echoGuard = config.echoGuard ? new RivaEchoGuard() : undefined;
  }

  configureAsr(ws: WebSocket, mint: JsonObject): void {
    const transcription = mint.input_audio_transcription as JsonObject | undefined;
    const model = typeof transcription?.model === "string"
      ? transcription.model : "parakeet-1.1b-en-US-asr-streaming";
    sendJson(ws, {
      type: "transcription_session.update",
      session: {
        modalities: ["text"], input_audio_format: "pcm16",
        input_audio_transcription: { language: "en-US", model },
        input_audio_params: { sample_rate_hz: ASR_RATE, num_channels: 1 },
        recognition_config: { enable_automatic_punctuation: true },
        ...wordBoosting(this.config),
      },
    });
  }

  async sendRealtimeAudio(audio: { data: string; mimeType: string }): Promise<void> {
    if (this.closed) throw new Error("Riva session is closed.");
    if (this.transcriptDone) await this.transcriptDone;
    await this.ensureAsr();
    const normalized = normalizePcm16Audio(audio, ASR_RATE);
    sendJson(this.asr!, { type: "input_audio_buffer.append", audio: normalized.data });
    this.audioBuffered = true;
  }

  async sendAudioStreamEnd(): Promise<boolean> {
    if (!this.audioBuffered || this.closed || !this.asr) return false;
    this.audioBuffered = false;
    this.awaitingTranscript = true;
    this.transcriptParts = [];
    this.transcriptDone = new Promise<void>((resolve) => { this.resolveTranscript = resolve; });
    sendJson(this.asr, { type: "input_audio_buffer.commit" });
    sendJson(this.asr, { type: "input_audio_buffer.done" });
    this.clearTranscriptTimer();
    this.transcriptTimer = setTimeout(() => {
      if (!this.awaitingTranscript || this.closed) return;
      this.awaitingTranscript = false;
      this.params.callbacks.onError?.(new Error("Riva ASR did not return a final transcript."));
      const responseId = randomUUID();
      this.params.callbacks.onEvent({ type: "response", status: "started", responseId });
      this.params.callbacks.onEvent({ type: "response", status: "failed", responseId });
      this.releaseTranscript();
      this.rotateAsr();
    }, ASR_FINAL_TIMEOUT_MS);
    this.transcriptTimer.unref?.();
    return true;
  }

  async sendText(text: string): Promise<void> {
    const input = text.trim();
    if (!input || this.closed) return;
    this.flushShortFragment();
    this.enqueue(() => this.respond(input));
  }

  async cancelResponse(_reason?: string, _truncate?: RealtimeResponseTruncation): Promise<boolean> {
    // Barge-in invalidates queued speech too: a receipt that has not started
    // speaking yet is stale and must die before it reaches synthesis.
    this.speechEpoch += 1;
    this.batchResults = [];
    if (this.batchFlushTimer) clearTimeout(this.batchFlushTimer);
    this.batchFlushTimer = undefined;
    if (this.activeResponseId === undefined && this.queuedSpeech === 0) return false;
    if (this.activeResponseId !== undefined) {
      this.generation += 1;
      this.activeAbort?.abort();
      this.tts?.close();
      this.params.callbacks.onEvent({ type: "response", status: "cancelled", responseId: this.activeResponseId });
      this.activeResponseId = undefined;
    }
    return true;
  }

  async sendToolResponse(call: LiveToolCall, response: JsonObject, options?: { suppressSpeech?: boolean }): Promise<void> {
    if (!call.id || !this.pendingCalls.delete(call.id) || this.closed) return;
    const spoken = typeof response.spoken_response === "string" ? response.spoken_response.trim() : "";
    this.history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(response) });
    this.batchResults.push({ name: call.name, response, suppressSpeech: options?.suppressSpeech === true });
    if (this.pendingCalls.size > 0) {
      // A slow sibling (a Hermes round trip) must not hold ready receipts
      // hostage, but a fan-out settles one call after another: speak once
      // the batch has been quiet for a short grace, not at a fixed deadline.
      if (spoken || this.batchFlushTimer) {
        if (this.batchFlushTimer) clearTimeout(this.batchFlushTimer);
        this.batchFlushTimer = setTimeout(() => this.flushToolBatch(), TOOL_BATCH_SPEECH_GRACE_MS);
        this.batchFlushTimer.unref?.();
      }
      return;
    }
    this.flushToolBatch();
  }

  /**
   * Speak the batch's receipts as one coalesced line. Results the line does
   * not cover (data for the brain, an unexplained failure) hand the turn back
   * to the brain once the last call settles, exactly as a lone receipt-less
   * call always has; the brain sees the spoken receipts in history.
   */
  private flushToolBatch(): void {
    if (this.batchFlushTimer) clearTimeout(this.batchFlushTimer);
    this.batchFlushTimer = undefined;
    const results = this.batchResults;
    this.batchResults = [];
    // Receipts another speaker already voiced (sidecar) count as covered.
    const { text, uncovered } = coalesceToolSpeech(results.filter((result) => !result.suppressSpeech));
    if (text) this.enqueueSpeech(text);
    if (this.pendingCalls.size === 0 && uncovered > 0) this.enqueue(() => this.completeToolResponse());
  }

  async sendTaskNotification(notification: LiveTaskNotification): Promise<void> {
    if (this.closed) return;
    this.enqueueSpeech(notification.speech ?? notification.announcement, "task_notification");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.generation += 1;
    this.speechEpoch += 1;
    if (this.batchFlushTimer) clearTimeout(this.batchFlushTimer);
    this.batchFlushTimer = undefined;
    this.clearTranscriptTimer();
    if (this.shortFragment) clearTimeout(this.shortFragment.timer);
    this.shortFragment = undefined;
    this.clearAsrKeepalive();
    this.releaseTranscript();
    this.activeAbort?.abort();
    this.tts?.close();
    this.asr?.close();
  }

  private onAsrMessage(raw: WebSocket.RawData): void {
    const event = parseEvent(raw);
    if (!event) return;
    if (event.type === "error" || event.type === "conversation.item.input_audio_transcription.failed") {
      this.awaitingTranscript = false;
      this.clearTranscriptTimer();
      this.params.callbacks.onError?.(new Error(providerError(event)));
      const responseId = randomUUID();
      this.params.callbacks.onEvent({ type: "response", status: "started", responseId });
      this.params.callbacks.onEvent({ type: "response", status: "failed", responseId });
      this.releaseTranscript();
      this.rotateAsr();
      return;
    }
    if (event.type !== "conversation.item.input_audio_transcription.completed" || !this.awaitingTranscript) return;
    const transcript = typeof event.transcript === "string" ? event.transcript.trim() : "";
    if (transcript) this.transcriptParts = mergeTranscriptParts(this.transcriptParts, transcript);
    if (event.is_last_result !== true) return;
    this.awaitingTranscript = false;
    this.clearTranscriptTimer();
    const input = this.transcriptParts.join(" ").trim();
    this.transcriptParts = [];
    this.releaseTranscript();
    this.rotateAsr();
    if (!input || this.closed) {
      if (!this.closed) {
        const responseId = randomUUID();
        this.params.callbacks.onEvent({ type: "response", status: "started", responseId });
        this.params.callbacks.onEvent({ type: "response", status: "completed", responseId });
      }
      return;
    }
    if (this.echoGuard?.isEcho(input)) {
      // Speaker-to-mic feedback: the transcript is the agent's own recent
      // speech, never a user turn. Drop it before it reaches the brain.
      this.params.callbacks.onDroppedTurn?.({ kind: "echo", text: input });
      return;
    }
    this.routeVoiceTranscript(input);
  }

  private routeVoiceTranscript(text: string): void {
    const earlier = this.shortFragment;
    if (earlier) {
      clearTimeout(earlier.timer);
      this.shortFragment = undefined;
    }
    const input = earlier ? `${earlier.text} ${text}` : text;
    if (isShortSpeechFragment(input)) {
      const timer = setTimeout(() => this.flushShortFragment(), SHORT_FRAGMENT_WAIT_MS);
      timer.unref?.();
      this.shortFragment = { text: input, timer };
      return;
    }
    this.dispatchVoiceTranscript(input);
  }

  private flushShortFragment(): void {
    const pending = this.shortFragment;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.shortFragment = undefined;
    if (!this.closed) this.dispatchVoiceTranscript(pending.text);
  }

  private dispatchVoiceTranscript(input: string): void {
    this.params.callbacks.onEvent({ type: "text", speaker: "user", text: input, final: true });
    this.enqueue(() => this.respond(input));
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((error: unknown) => {
      if (!this.closed) this.params.callbacks.onError?.(error);
    });
  }

  /** Queue spoken text that a barge-in can still cancel before it starts. */
  private enqueueSpeech(text: string, scope: "conversation" | "task_notification" = "conversation"): void {
    const epoch = this.speechEpoch;
    this.queuedSpeech += 1;
    this.enqueue(async () => {
      this.queuedSpeech -= 1;
      if (this.closed || epoch !== this.speechEpoch) return;
      await this.speakResponse(text, scope);
    });
  }

  private clearTranscriptTimer(): void {
    if (this.transcriptTimer) clearTimeout(this.transcriptTimer);
    this.transcriptTimer = undefined;
  }

  private releaseTranscript(): void {
    this.resolveTranscript?.();
    this.resolveTranscript = undefined;
    this.transcriptDone = undefined;
  }

  private attachAsr(ws: WebSocket): void {
    ws.on("message", (raw) => {
      if (this.asr === ws) this.onAsrMessage(raw);
    });
    ws.on("error", (error) => {
      if (this.asr === ws && !this.closed) this.params.callbacks.onError?.(error);
    });
    ws.on("close", (code, reason) => {
      if (this.asr !== ws || this.closed) return;
      this.clearAsrKeepalive();
      this.asr = undefined;
      if (!this.awaitingTranscript) {
        // NIMs idle-close quiet transcription sockets (~90 s observed). Between
        // turns that is fully recoverable: reconnect silently instead of
        // tearing down the live client session.
        void this.ensureAsr().catch((error: unknown) => {
          if (!this.closed) this.params.callbacks.onError?.(error);
        });
        return;
      }
      this.clearTranscriptTimer();
      this.params.callbacks.onClose?.({ code, reason: reason.toString("utf8") });
    });
    this.armAsrKeepalive(ws);
  }

  private armAsrKeepalive(ws: WebSocket): void {
    this.clearAsrKeepalive();
    if (!this.config.wsKeepaliveMs) return;
    this.asrKeepalive = setInterval(() => {
      if (this.asr === ws && ws.readyState === WebSocket.OPEN) ws.ping();
    }, this.config.wsKeepaliveMs);
    this.asrKeepalive.unref?.();
  }

  private clearAsrKeepalive(): void {
    if (this.asrKeepalive) clearInterval(this.asrKeepalive);
    this.asrKeepalive = undefined;
  }

  private rotateAsr(): void {
    const old = this.asr;
    this.asr = undefined;
    this.clearAsrKeepalive();
    old?.close();
    void this.ensureAsr().catch((error: unknown) => {
      if (!this.closed) this.params.callbacks.onError?.(error);
    });
  }

  private async ensureAsr(): Promise<void> {
    if (this.closed) throw new Error("Riva session is closed.");
    if (this.asr?.readyState === WebSocket.OPEN) return;
    if (!this.asrReconnect) {
      this.asrReconnect = (async () => {
        const opened = await connectRivaSocket(this.config.asrUrl, "transcription_sessions", this.config.mintApiKey, this.connectTimeoutMs);
        if (this.closed) { opened.ws.close(); return; }
        this.asr = opened.ws;
        this.attachAsr(opened.ws);
        this.configureAsr(opened.ws, opened.session);
      })().finally(() => { this.asrReconnect = undefined; });
    }
    await this.asrReconnect;
  }

  private async respond(input: string): Promise<void> {
    this.history.push({ role: "user", content: input });
    let turnContext: string | undefined;
    try {
      turnContext = this.params.contextForTurn?.(input);
    } catch {
      // Retrieval is optional: a failed lookup never blocks the turn.
    }
    await this.askBrain(turnContext);
  }

  private async completeToolResponse(): Promise<void> {
    await this.askBrain();
  }

  /**
   * One brain request shape for turns and the cache prewarm: the system
   * prompt and tools render first, so both share the same cached prefix.
   */
  private brainRequest(history: readonly BrainMessage[], turnContext?: string): JsonObject {
    const messages: BrainMessage[] = [
      { role: "system", content: this.params.systemInstruction },
      ...history,
    ];
    // Reference context for this turn only, prefixed to the user's utterance
    // in this request: the cached prefix (system prompt + earlier history)
    // stays intact and history never accumulates retrieved text. It cannot be
    // a second system message — Qwen-style chat templates reject any system
    // message after the first (HTTP 400 "System message must be at the
    // beginning").
    const last = messages.at(-1);
    if (turnContext && last?.role === "user") {
      messages[messages.length - 1] = { ...last, content: `${turnContext}\n\n${last.content}` };
    }
    const tools = selectCompactOpenAIHermesLiveTools(this.params.availableTools).map((tool) => ({
      type: "function" as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
    const request: JsonObject = {
      model: this.config.brainModel, messages,
      max_tokens: this.config.brainMaxTokens, stream: false,
    };
    if (this.config.brainThinking === false) {
      // Qwen-style templates: answer directly, no reasoning phase at all.
      request.chat_template_kwargs = { enable_thinking: false };
    } else if (this.config.brainReasoningEffort !== "off") {
      request.reasoning_effort = this.config.brainReasoningEffort;
    }
    if (tools.length) request.tools = tools;
    return request;
  }

  /**
   * Prefill the session's system prompt and tools into the server's prefix
   * cache while the user is still getting started, so the first real turn
   * does not pay the full prompt prefill (~1.5 s for ~3.6k tokens live).
   * Best effort: failures only cost the first turn its warm cache.
   */
  prewarmBrain(): void {
    const request: JsonObject = { ...this.brainRequest([{ role: "user", content: "." }]), max_tokens: 1 };
    delete request.reasoning_effort;
    request.chat_template_kwargs = { enable_thinking: false };
    void fetch(this.config.brainUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(this.config.brainApiKey ? { Authorization: `Bearer ${this.config.brainApiKey}` } : {}),
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(BRAIN_TIMEOUT_MS),
    }).then((response) => response.body?.cancel()).catch(() => undefined);
  }

  private async askBrain(turnContext?: string): Promise<void> {
    if (this.closed) return;
    const responseId = randomUUID();
    const generation = this.generation;
    const abort = new AbortController();
    this.activeAbort = abort;
    this.activeResponseId = responseId;
    this.params.callbacks.onEvent({ type: "response", status: "started", responseId });
    let streamed: StreamedSpeech | undefined;
    try {
      const request = this.brainRequest(boundedHistory(this.history, MAX_HISTORY), turnContext);
      let outcome: { content: string; toolCalls: JsonObject[] };
      if (this.config.brainStreaming === true) {
        streamed = new StreamedSpeech((sentence) => this.speakStreamedSentence(sentence, generation));
        outcome = await this.fetchBrainStream({ ...request, stream: true }, abort.signal, streamed);
      } else {
        outcome = await this.fetchBrain(request, abort.signal);
      }
      // A thinking brain can spend its whole budget reasoning and return empty
      // content (finish_reason "length"): retry once with the effort cap off
      // and a doubled budget before falling back to a spoken recovery line.
      if (!outcome.content && outcome.toolCalls.length === 0) {
        const retry: JsonObject = { ...request, max_tokens: Math.min(this.config.brainMaxTokens * 2, BRAIN_RETRY_TOKEN_CEILING) };
        delete retry.reasoning_effort;
        outcome = await this.fetchBrain(retry, abort.signal);
      }
      if (!outcome.content && outcome.toolCalls.length === 0) {
        outcome = { content: "I lost my thread — say that again?", toolCalls: [] };
      }
      if (this.closed || this.generation !== generation) return;
      const { content, toolCalls } = outcome;
      this.history.push({ role: "assistant", content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      if (toolCalls.length) {
        // A streamed preamble ("Let me check.") may already be speaking; it
        // finishes in order before the tool's own spoken receipt.
        streamed?.halt();
        for (const tool of toolCalls) {
          const fn = tool.function as JsonObject | undefined;
          if (typeof tool.id !== "string" || typeof fn?.name !== "string") {
            // Settle malformed calls explicitly: an unanswered tool_call id
            // would orphan the exchange and poison every later brain request.
            this.history.push({
              role: "tool",
              tool_call_id: typeof tool.id === "string" ? tool.id : `invalid_${randomUUID().slice(0, 8)}`,
              content: JSON.stringify({ ok: false, error: "Tool call was malformed and was not executed." }),
            });
            continue;
          }
          let args: JsonObject;
          try { args = JSON.parse(String(fn.arguments ?? "{}")) as JsonObject; } catch { args = {}; }
          const call: LiveToolCall = { id: tool.id, name: fn.name, args };
          this.pendingCalls.set(call.id!, call);
          this.params.callbacks.onEvent({ type: "tool_call", call });
        }
        await streamed?.finish();
      } else if (streamed?.started) {
        const spoken = await streamed.finish();
        if (this.generation === generation) this.emitSpokenText(spoken);
      } else if (content) {
        await this.speakBrainAnswer(content, generation);
      }
      if (this.generation === generation) this.finish(responseId, "completed");
    } catch (error) {
      streamed?.halt();
      await streamed?.finish().catch(() => undefined);
      if (this.generation === generation && !this.closed) {
        this.params.callbacks.onError?.(error);
        this.finish(responseId, "failed");
      }
    } finally {
      if (this.activeAbort === abort) this.activeAbort = undefined;
    }
  }

  /**
   * Streamed brain call: answer text feeds the sentence pipeline as it
   * arrives while tool-call fragments assemble; the returned outcome matches
   * the non-streaming shape (full think-stripped content + tool calls).
   */
  private async fetchBrainStream(
    request: JsonObject,
    signal: AbortSignal,
    speech: StreamedSpeech,
  ): Promise<{ content: string; toolCalls: JsonObject[] }> {
    const result = await fetch(this.config.brainUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(this.config.brainApiKey ? { Authorization: `Bearer ${this.config.brainApiKey}` } : {}),
      },
      body: JSON.stringify(request),
      signal: AbortSignal.any([signal, AbortSignal.timeout(BRAIN_TIMEOUT_MS)]),
    });
    if (!result.ok) throw new Error(`Riva brain returned HTTP ${result.status}.`);
    if (!result.body) throw new Error("Riva brain returned an empty stream.");
    const decoder = new SseJsonDecoder();
    const think = new ThinkStripper();
    const tools = new ToolCallAssembler();
    let content = "";
    const reader = result.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const event of decoder.push(value)) {
        const delta = ((event.choices as JsonObject[] | undefined)?.[0]?.delta ?? {}) as JsonObject;
        // Servers send `tool_calls: null` on every plain-text delta when tools
        // are offered; only a real fragment means the answer is a tool call.
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
          tools.push(delta.tool_calls);
          speech.halt();
        }
        if (typeof delta.content === "string" && delta.content) {
          const visible = think.push(delta.content);
          content += visible;
          speech.push(visible);
        }
      }
    }
    const rest = think.flush();
    content += rest;
    speech.push(rest);
    return { content: content.trim(), toolCalls: tools.result() };
  }

  /** One streamed sentence: transcript delta, echo-guard entry, synthesis. */
  private async speakStreamedSentence(sentence: string, generation: number): Promise<void> {
    if (this.closed || this.generation !== generation) return;
    this.echoGuard?.note(sentence);
    this.params.callbacks.onEvent({ type: "text", speaker: "assistant", text: `${sentence} `, final: false });
    await this.synthesize(sentence, generation);
  }

  private async fetchBrain(request: JsonObject, signal: AbortSignal): Promise<{ content: string; toolCalls: JsonObject[] }> {
    const result = await fetch(this.config.brainUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(this.config.brainApiKey ? { Authorization: `Bearer ${this.config.brainApiKey}` } : {}),
      },
      body: JSON.stringify(request),
      signal: AbortSignal.any([signal, AbortSignal.timeout(BRAIN_TIMEOUT_MS)]),
    });
    if (!result.ok) throw new Error(`Riva brain returned HTTP ${result.status}.`);
    const payload = await result.json() as JsonObject;
    const choice = (payload.choices as JsonObject[] | undefined)?.[0];
    const message = choice?.message as JsonObject | undefined;
    if (!message) return { content: "", toolCalls: [] };
    const content = stripThinkingBlocks(typeof message.content === "string" ? message.content : "").trim();
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls as JsonObject[] : [];
    return { content, toolCalls };
  }

  private async speakResponse(text: string, scope: "conversation" | "task_notification" = "conversation"): Promise<void> {
    if (this.closed) return;
    const responseId = randomUUID();
    const generation = this.generation;
    this.activeResponseId = responseId;
    // One preparation funnel: the spoken transcript, the echo-guard entry, and
    // the synthesized audio all carry the same prepared text.
    const spoken = prepareSpokenContent(text);
    this.echoGuard?.note(spoken);
    this.params.callbacks.onEvent({ type: "response", status: "started", responseId, scope });
    try {
      this.emitSpokenText(spoken);
      await this.synthesize(spoken, generation);
      if (this.generation === generation) this.finish(responseId, "completed", scope);
    } catch (error) {
      if (this.generation === generation && !this.closed) {
        this.params.callbacks.onError?.(error);
        this.finish(responseId, "failed", scope);
      }
    }
  }

  /** Brain answers share the receipt/notification preparation funnel. */
  private async speakBrainAnswer(content: string, generation: number): Promise<void> {
    const spoken = prepareSpokenContent(content);
    this.echoGuard?.note(spoken);
    this.emitSpokenText(spoken);
    await this.synthesize(spoken, generation);
  }

  private emitSpokenText(spoken: string): void {
    if (spoken) {
      this.params.callbacks.onEvent({ type: "text", speaker: "assistant", text: spoken, final: true });
    }
  }

  private async synthesize(text: string, generation: number): Promise<void> {
    const { ws } = await connectRivaSocket(this.config.ttsUrl, "synthesis_sessions", this.config.mintApiKey, this.connectTimeoutMs);
    this.tts = ws;
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      sendJson(ws, {
        type: "synthesize_session.update",
        session: {
          input_text_synthesis: { language_code: "en-US", voice_name: this.config.voice },
          output_audio_params: { sample_rate_hz: TTS_RATE, num_channels: 1, audio_format: "LINEAR_PCM" },
        },
      });
      sendJson(ws, { type: "input_text.append", text });
      sendJson(ws, { type: "input_text.commit" });
      sendJson(ws, { type: "input_text.done" });
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Riva TTS timed out.")), TTS_TIMEOUT_MS);
        const cleanup = () => { clearTimeout(timeout); ws.off("message", onMessage); ws.off("error", onError); ws.off("close", onClose); };
        const done = (error?: Error) => { cleanup(); if (error) reject(error); else resolve(); };
        const onError = (error: Error) => done(error);
        const onClose = () => done(new Error("Riva TTS closed before synthesis completed."));
        const onMessage = (raw: WebSocket.RawData) => {
          const event = parseEvent(raw);
          if (!event) return;
          if (event.type === "error" || event.type === "conversation.item.speech.failed") { done(new Error(providerError(event))); return; }
          if (event.type === "conversation.item.speech.data" && typeof event.audio === "string") {
            const chunk = Buffer.from(event.audio, "base64");
            bytes += chunk.length;
            if (bytes > MAX_TTS_BYTES) { done(new Error("Riva TTS response exceeded audio limit.")); return; }
            chunks.push(chunk);
          }
          if (event.type === "conversation.item.speech.completed" && event.is_last_result === true) done();
        };
        ws.on("message", onMessage); ws.once("error", onError); ws.once("close", onClose);
      });
      if (this.closed || this.generation !== generation || bytes === 0) return;
      const pcm = Buffer.concat(chunks);
      if (pcm.length % 2) throw new Error("Riva TTS returned odd-length PCM16 audio.");
      // Emit only after complete synthesis, so CPU/GPU inference pauses cannot
      // drain the browser playback queue in the middle of a spoken word.
      for (let offset = 0; offset < pcm.length; offset += TTS_RATE * 2 / 5) {
        if (this.closed || this.generation !== generation) return;
        const part = pcm.subarray(offset, Math.min(pcm.length, offset + TTS_RATE * 2 / 5));
        this.params.callbacks.onEvent({ type: "audio", audio: { data: part.toString("base64"), mimeType: `audio/pcm;rate=${TTS_RATE}` } });
      }
    } finally {
      if (this.tts === ws) this.tts = undefined;
      ws.close();
    }
  }

  private finish(responseId: string, status: "completed" | "failed", scope: "conversation" | "task_notification" = "conversation"): void {
    if (this.activeResponseId !== responseId) return;
    this.activeResponseId = undefined;
    this.params.callbacks.onEvent({ type: "response", status, responseId, scope });
  }
}

async function connectRivaSocket(url: string, sessionEndpoint: string, mintApiKey: string | undefined, timeoutMs: number): Promise<{ ws: WebSocket; session: JsonObject }> {
  const endpoint = new URL(url);
  const sessionUrl = new URL(`/v1/realtime/${sessionEndpoint}`, endpoint);
  sessionUrl.protocol = endpoint.protocol === "wss:" ? "https:" : "http:";
  const minted = await fetch(sessionUrl, {
    method: "POST", headers: mintApiKey ? { Authorization: `Bearer ${mintApiKey}` } : {},
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!minted.ok) throw new Error(`Riva session mint returned HTTP ${minted.status}.`);
  const session = await minted.json() as JsonObject;
  const token = (session.client_secret as JsonObject | undefined)?.value;
  const protocols = typeof token === "string" ? ["realtime", `realtime-token.${token}`] : undefined;
  const ws = new WebSocket(url, protocols, { handshakeTimeout: timeoutMs, maxPayload: MAX_EVENT_BYTES, perMessageDeflate: false, followRedirects: false });
  return await new Promise<{ ws: WebSocket; session: JsonObject }>((resolve, reject) => {
    const timer = setTimeout(() => { ws.terminate(); reject(new Error("Riva WebSocket timed out.")); }, timeoutMs);
    const cleanup = () => { clearTimeout(timer); ws.off("open", onOpen); ws.off("error", onError); ws.off("close", onClose); };
    const onOpen = () => { cleanup(); resolve({ ws, session }); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onClose = (code: number) => { cleanup(); reject(new Error(`Riva WebSocket closed during connect (${code}).`)); };
    ws.once("open", onOpen); ws.once("error", onError); ws.once("close", onClose);
  });
}

/**
 * Sentence pipeline for a streamed answer: text is chunked at sentence
 * boundaries, prepared for speech, and synthesized strictly in order while
 * the brain keeps generating. Each chunk still emits only after complete
 * synthesis, so inference pauses cannot starve playback mid-word. A spoken
 * budget mirrors the buffered path's cap.
 */
class StreamedSpeech {
  private readonly chunker = new SentenceChunker();
  private chain: Promise<void> = Promise.resolve();
  private failure: unknown;
  private readonly spoken: string[] = [];
  private spokenChars = 0;
  private halted = false;
  private truncated = false;

  constructor(private readonly speak: (sentence: string) => Promise<void>) {}

  /** True once any sentence has been queued for speech. */
  get started(): boolean {
    return this.spoken.length > 0;
  }

  push(text: string): void {
    if (this.halted || !text) return;
    for (const chunk of this.chunker.push(text)) this.enqueue(chunk);
  }

  /** Stop taking new text (a tool call began or the turn failed). */
  halt(): void {
    this.halted = true;
  }

  /** Speak the remainder (unless halted) and wait for every queued sentence. */
  async finish(): Promise<string> {
    if (!this.halted) {
      const rest = this.chunker.flush();
      if (rest) this.enqueue(rest);
    }
    this.halted = true;
    await this.chain;
    if (this.failure !== undefined) throw this.failure;
    return this.spoken.join(" ");
  }

  private enqueue(chunk: string): void {
    if (this.truncated) return;
    let sentence = prepareSpokenContent(chunk);
    if (!sentence) return;
    if (this.spokenChars + sentence.length > DEFAULT_SPOKEN_MAX_CHARS) {
      sentence = "The rest is on screen.";
      this.truncated = true;
      this.halted = true;
    }
    this.spokenChars += sentence.length;
    this.spoken.push(sentence);
    this.chain = this.chain.then(async () => {
      if (this.failure !== undefined) return;
      try {
        await this.speak(sentence);
      } catch (error) {
        this.failure = error;
      }
    });
  }
}

/**
 * Riva realtime `word_boosting` session block. The NIM applies only the first
 * list entry and rejects an empty phrase list, so a single entry is sent and
 * the block is omitted entirely when there is nothing (or zero boost) to send.
 */
export function wordBoosting(config: Pick<AppConfig["riva"], "asrWordBoost" | "asrWordBoostScore">): JsonObject {
  const phrases = config.asrWordBoost ?? [];
  const boost = config.asrWordBoostScore ?? 0;
  if (!phrases.length || boost <= 0) return {};
  return { word_boosting: { enable_word_boosting: true, word_boosting_list: [{ phrases: [...phrases], boost }] } };
}

function sendJson(ws: WebSocket, event: JsonObject): void {
  if (ws.readyState !== WebSocket.OPEN) throw new Error("Riva WebSocket is not open.");
  if (ws.bufferedAmount > MAX_EVENT_BYTES) throw new Error("Riva WebSocket output is backpressured.");
  ws.send(JSON.stringify(event));
}

function parseEvent(raw: WebSocket.RawData): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(raw.toString());
    return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
  } catch { return undefined; }
}

function providerError(event: JsonObject): string {
  const error = event.error as JsonObject | undefined;
  return typeof error?.message === "string" ? error.message : "Riva speech service reported an error.";
}

function stripThinkingBlocks(content: string): string {
  return content.replace(THINK_BLOCK, "");
}

/**
 * Bound the brain history without splitting tool-call exchanges: a leading
 * tool result whose assistant tool_calls message fell out of the window is
 * dropped too, because the brain rejects tool messages with no matching call.
 */
export function boundedHistory(messages: readonly BrainMessage[], limit: number): BrainMessage[] {
  if (messages.length <= limit) return [...messages];
  let kept = messages.slice(-limit);
  while (kept.length > 0 && kept[0]!.role === "tool") kept = kept.slice(1);
  return kept;
}

const TRANSCRIPT_MAX_PARTS = 32;
const TRANSCRIPT_JACCARD_THRESHOLD = 0.75;

function normalizeTranscriptText(text: string): string {
  // Punctuation is removed without a space so apostrophe drift matches
  // ("that's" ≡ "thats"); ASR output spaces its punctuation, so words that
  // sit directly against punctuation are rare.
  return text.toLowerCase().replace(/\p{P}+/gu, "").replace(/\s+/g, " ").trim();
}

/** Hold a tiny ASR fragment briefly so a split utterance can finish. */
function isShortSpeechFragment(text: string): boolean {
  const words = text.match(/[\p{L}\p{N}']+/gu) ?? [];
  if (words.length === 0 || words.length > 2) return false;
  const normalized = words.join(" ").toLowerCase();
  return !new Set([
    "hello", "hey", "hi", "yes", "no", "ok", "okay", "thanks", "thank you",
    "bye", "goodbye", "stop", "cancel", "pause", "resume", "archive all",
  ]).has(normalized);
}

function transcriptTokens(normalized: string): Set<string> {
  return new Set(normalized.split(" ").filter(Boolean));
}

function transcriptJaccard(a: Set<string>, b: Set<string>): number {
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

/** Drop parts fully contained in a longer captured part (cross-part dedup). */
function collapseTranscriptParts(parts: string[]): string[] {
  const normalized = parts.map(normalizeTranscriptText);
  return parts.filter((_, index) => {
    const own = normalized[index]!;
    return Boolean(own) && !normalized.some((other, otherIndex) =>
      otherIndex !== index && other.length > own.length && other.includes(own));
  });
}

/**
 * Parakeet re-emits near-identical segment transcripts (punctuation/casing
 * drift) that prefix-merging against only the last part cannot collapse — the
 * same phrase then reaches the brain twice inside one committed turn. Collapse
 * re-emissions against every captured part; keep genuinely new segments.
 */
export function mergeTranscriptParts(parts: string[], incoming: string): string[] {
  const incomingNormalized = normalizeTranscriptText(incoming);
  if (!incomingNormalized) return collapseTranscriptParts(parts);
  const incomingTokens = transcriptTokens(incomingNormalized);
  const multiWord = incomingTokens.size >= 2;
  const joinedNormalized = normalizeTranscriptText(parts.join(" "));
  const joinedContainsIncoming = multiWord && joinedNormalized.includes(incomingNormalized);
  let matched = false;
  for (let index = 0; index < parts.length; index += 1) {
    const raw = parts[index]!;
    const partNormalized = normalizeTranscriptText(raw);
    if (!partNormalized) continue;
    // Prefix refinement needs a meaningful stem: a 1-2 character part ("I",
    // "a") would otherwise swallow any phrase that happens to start with it.
    const prefixRelated = Math.min(partNormalized.length, incomingNormalized.length) >= 4
      && (incomingNormalized.startsWith(partNormalized) || partNormalized.startsWith(incomingNormalized));
    const nearDuplicate = multiWord
      && transcriptJaccard(incomingTokens, transcriptTokens(partNormalized)) >= TRANSCRIPT_JACCARD_THRESHOLD;
    if (incomingNormalized === partNormalized || prefixRelated || joinedContainsIncoming || nearDuplicate) {
      if (incoming.length > raw.length) parts[index] = incoming;
      matched = true;
      break;
    }
  }
  if (!matched) parts.push(incoming);
  return collapseTranscriptParts(parts).slice(-TRANSCRIPT_MAX_PARTS);
}
