// Task inspector: an expanded, live view of one background task.
//
// Opened from a task chip on the canvas or from the task log, it polls the
// gateway's GET /v1/task-trace read model and renders two streams side by
// side — Hermes' own run (streamed text, reasoning, tool calls with their
// results) and the terminal of every herdr agent the task delegated to, on
// whichever machine it runs. Observe-only: nothing here steers the task.
//
// Every piece of remote text lands in text nodes (or markdown.js, which is
// built the same way), so task and terminal output can never inject markup.
// The DOM is updated in place by entry key, so scroll positions, expanded
// details and text selection survive each poll.

const POLL_ACTIVE_MS = 2_000;
const POLL_SETTLED_MS = 8_000;
const STICKY_SLACK_PX = 28;
const TERMINAL_STATES = new Set(["completed", "failed", "cancelled", "unknown"]);
const STATE_GLYPHS = {
  accepted: "…", queued: "…", running: "▸", stopping: "○",
  completed: "✓", failed: "✕", cancelled: "◇", unknown: "?",
};
const OBSERVED_LABELS = {
  working: "working", idle: "idle — needs a look", blocked: "blocked", done: "done",
  unknown: "unknown", missing: "agent gone", offline: "host offline",
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clock(epoch) {
  if (!Number.isFinite(epoch)) return "";
  const date = new Date(epoch);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1_000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) return `${(ms / 1_000).toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function isNearBottom(node) {
  return node.scrollHeight - node.scrollTop - node.clientHeight < STICKY_SLACK_PX;
}

/** Replace a scroller's text, following the tail only if the reader was at it. */
function setFollowingText(node, text) {
  if (node.textContent === text) return;
  const follow = isNearBottom(node);
  node.textContent = text;
  if (follow) node.scrollTop = node.scrollHeight;
}

/**
 * @param {object} options
 * @param {string} options.endpoint Mount-aware GET URL of /v1/task-trace.
 * @param {() => string | undefined} [options.getToken] Bearer token.
 * @param {(source: string) => HTMLElement} options.renderMarkdown
 * @param {typeof fetch} [options.fetchImpl]
 */
export function createTaskInspector(options) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const getToken = options.getToken ?? (() => undefined);
  const renderMarkdown = options.renderMarkdown;

  // --- skeleton ---------------------------------------------------------------
  const root = el("div", "inspector");
  root.id = "task-inspector";
  root.hidden = true;
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-labelledby", "inspector-title");
  const scrim = el("div", "inspector-scrim");
  const panel = el("section", "inspector-panel");

  const head = el("header", "inspector-head");
  const glyph = el("span", "inspector-glyph", "·");
  const ident = el("div", "inspector-ident");
  const kicker = el("span", "rail-label", "Task inspector");
  const title = el("h2", "", "");
  title.id = "inspector-title";
  const meta = el("p", "inspector-meta", "");
  ident.append(kicker, title, meta);
  const live = el("span", "inspector-live", "live");
  const close = el("button", "inspector-close", "Close");
  close.type = "button";
  close.setAttribute("aria-label", "Close task inspector");
  head.append(glyph, ident, live, close);

  const grid = el("div", "inspector-grid");
  const hermesPane = el("section", "inspector-pane hermes-pane");
  const hermesHead = el("div", "pane-head");
  const hermesCount = el("span", "pane-count", "");
  hermesHead.append(el("span", "pane-kicker", "Orchestrator"), el("h3", "", "Hermes"), hermesCount);
  const progressLine = el("p", "pane-progress", "");
  progressLine.hidden = true;
  const timeline = el("div", "pane-body timeline");
  const timelineEmpty = el("p", "pane-empty", "");
  hermesPane.append(hermesHead, progressLine, timeline);

  const agentsPane = el("section", "inspector-pane agents-pane");
  const agentsHead = el("div", "pane-head");
  const agentsCount = el("span", "pane-count", "");
  agentsHead.append(el("span", "pane-kicker", "Delegated"), el("h3", "", "Agents"), agentsCount);
  const agentsBody = el("div", "pane-body agents");
  const agentsEmpty = el("p", "pane-empty", "");
  agentsPane.append(agentsHead, agentsBody);
  grid.append(hermesPane, agentsPane);

  const result = el("footer", "inspector-result");
  result.hidden = true;

  const status = el("p", "inspector-status", "");
  status.hidden = true;
  panel.append(head, status, grid, result);
  root.append(scrim, panel);
  document.body.append(root);

  // --- state ----------------------------------------------------------------
  let taskId;
  let timer;
  let controller;
  let returnFocus;
  let lastTask;
  const timelineNodes = new Map(); // seq → { node, signature }
  const agentNodes = new Map(); // watchId → parts

  scrim.addEventListener("click", () => api.close());
  close.addEventListener("click", () => api.close());
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      api.close();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (taskId && !document.hidden) schedule(0);
  });

  function schedule(delay) {
    clearTimeout(timer);
    if (!taskId) return;
    timer = setTimeout(poll, delay);
  }

  async function poll() {
    const current = taskId;
    if (!current || document.hidden) return;
    controller?.abort();
    controller = new AbortController();
    const headers = { accept: "application/json" };
    const token = getToken();
    if (token) headers.authorization = `Bearer ${token}`;
    let next = POLL_ACTIVE_MS;
    try {
      const response = await fetchImpl(`${options.endpoint}?taskId=${encodeURIComponent(current)}`, {
        headers, cache: "no-store", signal: controller.signal,
      });
      if (current !== taskId) return;
      if (response.status === 404) {
        showStatus("This task is no longer retained by the gateway.");
        return;
      }
      if (response.status === 503) {
        showStatus("Task inspection is not available on this gateway.");
        return;
      }
      if (!response.ok) throw new Error(`the gateway answered ${response.status}`);
      const inspection = await response.json();
      if (current !== taskId) return;
      showStatus("");
      render(inspection);
      const settled = TERMINAL_STATES.has(inspection.task?.state)
        && !inspection.agents?.some((agent) => agent.status === "watching" && agent.observedState === "working");
      next = settled ? POLL_SETTLED_MS : POLL_ACTIVE_MS;
      live.dataset.on = String(!settled);
    } catch (error) {
      if (error?.name === "AbortError" || current !== taskId) return;
      showStatus(`Inspection paused: ${error?.message ?? error}. Retrying…`);
      next = POLL_SETTLED_MS;
    }
    schedule(next);
  }

  function showStatus(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  // --- rendering ------------------------------------------------------------
  function render(inspection) {
    renderHeader(inspection.task);
    renderTimeline(inspection.hermes?.entries ?? [], inspection.task);
    renderAgents(inspection.agents ?? []);
    renderResult(inspection.task);
  }

  function renderHeader(task) {
    if (!task) return;
    lastTask = task;
    root.dataset.state = task.state;
    glyph.textContent = STATE_GLYPHS[task.state] ?? "·";
    title.textContent = task.title || `task …${task.taskId.slice(-4)}`;
    const parts = [task.state, `started ${clock(task.startedAt ?? task.createdAt)}`];
    const span = duration((task.finishedAt ?? Date.now()) - (task.startedAt ?? task.createdAt));
    if (span) parts.push(span);
    parts.push(`…${task.taskId.slice(-6)}`);
    meta.textContent = parts.join(" · ");
    const progress = !TERMINAL_STATES.has(task.state) ? task.progress?.message : "";
    progressLine.textContent = progress || "";
    progressLine.hidden = !progress;
  }

  function entrySignature(entry) {
    return `${entry.kind}|${entry.state ?? ""}|${entry.text.length}|${entry.result?.length ?? 0}|${entry.durationMs ?? ""}|${entry.title ?? ""}`;
  }

  function renderTimeline(entries, task) {
    hermesCount.textContent = entries.length ? String(entries.length).padStart(2, "0") : "";
    const follow = isNearBottom(timeline);
    const seen = new Set();
    let previous = null;
    for (const entry of entries) {
      seen.add(entry.seq);
      const signature = entrySignature(entry);
      let record = timelineNodes.get(entry.seq);
      if (!record || record.signature !== signature) {
        const node = buildEntry(entry, record?.node);
        if (record) record.node.replaceWith(node);
        record = { node, signature };
        timelineNodes.set(entry.seq, record);
      }
      // Keep DOM order equal to entry order (appends land at the end).
      const expected = previous ? previous.nextSibling : timeline.firstChild;
      if (expected !== record.node) timeline.insertBefore(record.node, expected);
      previous = record.node;
    }
    for (const [seq, record] of timelineNodes) {
      if (!seen.has(seq)) {
        record.node.remove();
        timelineNodes.delete(seq);
      }
    }
    if (!entries.length) {
      timelineEmpty.textContent = task && TERMINAL_STATES.has(task.state)
        ? "No run trace retained. The gateway keeps Hermes' live stream in memory while it runs; the final output is below."
        : "Waiting for Hermes to stream…";
      if (!timelineEmpty.isConnected) timeline.append(timelineEmpty);
    } else {
      timelineEmpty.remove();
    }
    if (follow) timeline.scrollTop = timeline.scrollHeight;
  }

  function buildEntry(entry, previousNode) {
    // Rebuilding an entry must not collapse a <details> the reader opened.
    const wasOpen = previousNode?.querySelector("details")?.open ?? false;
    let node;
    if (entry.kind === "run") {
      node = el("div", "tl-run");
      node.append(el("span", "", entry.title ?? "run"), el("time", "", clock(entry.at)));
      if (entry.text) node.append(el("span", "tl-run-detail", entry.text));
    } else if (entry.kind === "tool" || entry.kind === "subagent") {
      node = el("article", `tl-tool${entry.kind === "subagent" ? " tl-subagent" : ""}`);
      node.dataset.state = entry.state ?? "running";
      const row = el("div", "tl-tool-head");
      row.append(
        el("i", "tl-dot"),
        el("strong", "", entry.title || entry.kind),
        el("span", "tl-tool-state", entry.state === "running" ? "running" : entry.state === "error" ? "error" : "done"),
      );
      const timing = [entry.durationMs !== undefined ? duration(entry.durationMs) : "", clock(entry.at)].filter(Boolean).join(" · ");
      row.append(el("time", "", timing));
      node.append(row);
      if (entry.text) node.append(el("pre", "tl-preview", entry.text));
      if (entry.result) {
        const details = el("details", "tl-result");
        details.open = wasOpen;
        details.append(el("summary", "", `result · ${entry.result.length} chars`), el("pre", "", entry.result));
        node.append(details);
      }
    } else if (entry.kind === "reasoning") {
      node = el("details", "tl-reasoning");
      node.open = previousNode?.open ?? false;
      node.append(el("summary", "", `reasoning · ${clock(entry.at)}`), el("pre", "", entry.text));
    } else if (entry.kind === "commentary") {
      node = el("p", "tl-commentary", entry.text);
    } else {
      node = el("div", "tl-text");
      node.append(renderMarkdown(entry.text));
    }
    return node;
  }

  function renderAgents(agents) {
    agentsCount.textContent = agents.length ? String(agents.length).padStart(2, "0") : "";
    const seen = new Set();
    for (const agent of agents) {
      seen.add(agent.watchId);
      let parts = agentNodes.get(agent.watchId);
      if (!parts) {
        parts = buildAgentCard();
        agentNodes.set(agent.watchId, parts);
        agentsBody.append(parts.card);
      }
      updateAgentCard(parts, agent);
    }
    for (const [watchId, parts] of agentNodes) {
      if (!seen.has(watchId)) {
        parts.card.remove();
        agentNodes.delete(watchId);
      }
    }
    if (!agents.length) {
      agentsEmpty.textContent = lastTask?.state === "running" || lastTask?.state === "queued"
        ? "No herdr agent linked yet. When Hermes delegates, the agent's terminal streams here."
        : "No herdr agent was linked to this task.";
      if (!agentsEmpty.isConnected) agentsBody.append(agentsEmpty);
    } else {
      agentsEmpty.remove();
    }
  }

  function buildAgentCard() {
    const card = el("article", "agent-card");
    const top = el("div", "agent-head");
    const host = el("span", "agent-host");
    const label = el("span", "agent-label");
    const observed = el("span", "agent-observed");
    top.append(host, label, observed);
    const objective = el("details", "agent-objective");
    const objectiveText = el("pre", "");
    objective.append(el("summary", "", "brief"), objectiveText);
    const terminal = el("pre", "agent-terminal");
    terminal.tabIndex = 0;
    terminal.setAttribute("aria-label", "Agent terminal output");
    const readError = el("p", "agent-error");
    readError.hidden = true;
    const events = el("details", "agent-events");
    const eventList = el("ol", "");
    events.append(el("summary", "", "watch events"), eventList);
    card.append(top, objective, terminal, readError, events);
    return { card, host, label, observed, objectiveText, terminal, readError, eventList, eventsKey: "" };
  }

  function updateAgentCard(parts, agent) {
    parts.card.dataset.observed = agent.observedState ?? "unknown";
    parts.host.textContent = agent.host;
    parts.label.textContent = `${agent.harness} · ${agent.paneId} · ${agent.agentSession}`;
    const observedLabel = OBSERVED_LABELS[agent.observedState] ?? agent.observedState ?? "not observed yet";
    parts.observed.textContent = agent.status === "watching"
      ? observedLabel
      : `${observedLabel} · watch ${agent.status}`;
    if (parts.objectiveText.textContent !== agent.objective) parts.objectiveText.textContent = agent.objective;
    if (agent.output !== undefined) {
      setFollowingText(parts.terminal, agent.output || "(no output yet)");
    } else if (!parts.terminal.textContent) {
      parts.terminal.textContent = "(terminal not readable right now)";
    }
    parts.readError.textContent = agent.readError ? `Terminal read failed: ${agent.readError}` : "";
    parts.readError.hidden = !agent.readError;
    const eventsKey = agent.events.map((event) => `${event.at}:${event.type}`).join(",");
    if (eventsKey !== parts.eventsKey) {
      parts.eventsKey = eventsKey;
      parts.eventList.textContent = "";
      for (const event of agent.events) {
        const item = el("li", "");
        item.append(el("time", "", clock(event.at)), el("span", "", event.summary || event.type.replace(".", " ")));
        parts.eventList.append(item);
      }
    }
  }

  function renderResult(task) {
    if (!task || !TERMINAL_STATES.has(task.state)) {
      result.hidden = true;
      return;
    }
    const text = task.result?.output || task.result?.summary || "";
    const error = task.error ? `${task.error.code}: ${task.error.message}` : "";
    const key = `${task.state}|${text.length}|${error}`;
    if (result.dataset.key === key) {
      result.hidden = !text && !error;
      return;
    }
    result.dataset.key = key;
    result.textContent = "";
    result.append(el("span", "pane-kicker", task.state === "completed" ? "Final output" : "Outcome"));
    if (error) result.append(el("p", "inspector-error", error));
    if (text) result.append(el("pre", "inspector-output", text));
    result.hidden = !text && !error;
  }

  function reset() {
    timeline.textContent = "";
    agentsBody.textContent = "";
    timelineNodes.clear();
    agentNodes.clear();
    result.textContent = "";
    delete result.dataset.key;
    hermesCount.textContent = "";
    agentsCount.textContent = "";
    showStatus("");
  }

  const api = {
    get openTaskId() {
      return taskId;
    },
    /** Open (or retarget) the inspector; `task` seeds the header until the first poll lands. */
    open(id, task) {
      if (!id) return;
      if (taskId !== id) {
        reset();
        taskId = id;
        timelineEmpty.textContent = "Loading trace…";
        timeline.append(timelineEmpty);
      }
      if (task) renderHeader(task);
      if (root.hidden) {
        returnFocus = document.activeElement;
        root.hidden = false;
        close.focus();
      }
      live.dataset.on = "true";
      schedule(0);
    },
    close() {
      if (root.hidden) return;
      root.hidden = true;
      taskId = undefined;
      clearTimeout(timer);
      controller?.abort();
      if (returnFocus && typeof returnFocus.focus === "function" && returnFocus.isConnected) returnFocus.focus();
      returnFocus = undefined;
    },
    get isOpen() {
      return !root.hidden;
    },
  };
  return api;
}
