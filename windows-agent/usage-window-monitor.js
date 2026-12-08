/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const SOURCES = new Set(["foreground_input", "park_log"]);
const CONFIDENCE = new Set(["low", "medium", "high"]);
const WINDOW_POLICIES = new Set(["rolling_60", "clock_hour"]);

function createUsageWindowMonitor(options) {
  const filePath = options.filePath || null;
  const bayCode = String(options.bayCode || "");
  const durationMs = Math.max(60_000, Number(options.durationMs || 60 * 60_000));
  const windowPolicy = WINDOW_POLICIES.has(options.windowPolicy) ? options.windowPolicy : "rolling_60";
  const timezoneOffsetMinutes = Number.isFinite(options.timezoneOffsetMinutes)
    ? Number(options.timezoneOffsetMinutes)
    : 9 * 60;
  const now = options.now || Date.now;
  const createId = options.createId || randomUUID;
  const agentVersion = String(options.agentVersion || "unknown");
  const maxPending = Math.max(20, Number(options.maxPending || 500));
  const keepActiveAfterEnd = options.keepActiveAfterEnd === true;
  const onDiagnostic = typeof options.onDiagnostic === "function" ? options.onDiagnostic : () => {};
  let state = { version: 2, bayCode, windowPolicy, active: null, lastEndedAt: null, lastEndReason: null, pending: [], rejected: [] };

  function quarantine(error) {
    const backup = `${filePath}.corrupt-${Date.now()}-${randomUUID()}`;
    // A locked file must not stop the Agent: continue with fresh state; the next persist overwrites it.
    try { fs.renameSync(filePath, backup); }
    catch (renameError) { error = new Error(`${error.message}; rename_failed: ${renameError.message}`); }
    const prefix = `${path.basename(filePath)}.corrupt-`;
    try {
      const backups = fs.readdirSync(path.dirname(filePath)).filter((name) => name.startsWith(prefix)).sort();
      for (const name of backups.slice(0, -3)) fs.unlinkSync(path.join(path.dirname(filePath), name));
    } catch { /* keep the quarantined state even if pruning fails */ }
    try { onDiagnostic({ event: "usage_window_state_quarantined", filePath: backup, error: error.message }); } catch { /* diagnostics cannot block recovery */ }
  }

  function load() {
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if ((parsed?.version !== 1 && parsed?.version !== 2) || parsed?.bayCode !== bayCode || !Array.isArray(parsed.pending)) {
        throw new Error("invalid_usage_window_state");
      }
      const storedPolicy = parsed.windowPolicy || "rolling_60";
      state = {
        version: 2,
        bayCode,
        windowPolicy,
        active: storedPolicy === windowPolicy && parsed.active && typeof parsed.active === "object"
          ? parsed.active
          : null,
        lastEndedAt: storedPolicy === windowPolicy && typeof parsed.lastEndedAt === "string"
          ? parsed.lastEndedAt : null,
        lastEndReason: storedPolicy === windowPolicy && typeof parsed.lastEndReason === "string"
          ? parsed.lastEndReason : null,
        pending: parsed.pending.slice(-maxPending),
        rejected: Array.isArray(parsed.rejected) ? parsed.rejected.slice(-100) : []
      };
    } catch (error) {
      quarantine(error);
    }
  }

  function persist() {
    if (!filePath) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.tmp`;
    const fd = fs.openSync(tempPath, "w");
    try {
      fs.writeFileSync(fd, JSON.stringify(state, null, 2), "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, filePath);
  }

  function enqueue(event) {
    if (state.pending.some((item) => item.eventId === event.eventId)) return;
    if (state.pending.length >= maxPending) throw new Error("usage_event_outbox_full");
    state.pending.push(event);
  }

  function eventBase(active, eventType, occurredAt) {
    return {
      eventId: createId(),
      usageId: active.usageId,
      eventType,
      windowPolicy,
      source: active.source,
      confidence: active.confidence,
      occurredAt,
      startedAt: active.startedAt,
      endsAt: active.endsAt,
      agentVersion
    };
  }

  function endActive(reason, occurredAt) {
    if (!state.active) return false;
    enqueue({ ...eventBase(state.active, "usage_ended", occurredAt), endReason: reason });
    state.lastEndedAt = occurredAt;
    state.lastEndReason = reason;
    state.active = null;
    return true;
  }

  function startActive(source, confidence, occurredAt, lastInputAt) {
    if (!SOURCES.has(source) || !CONFIDENCE.has(confidence)) return false;
    const startedMs = Date.parse(occurredAt);
    if (!Number.isFinite(startedMs)) return false;
    const shiftedMs = startedMs + timezoneOffsetMinutes * 60_000;
    const endsMs = windowPolicy === "clock_hour"
      ? Math.floor(shiftedMs / 3_600_000) * 3_600_000 + 3_600_000 - timezoneOffsetMinutes * 60_000
      : startedMs + durationMs;
    const active = {
      usageId: createId(),
      source,
      confidence,
      startedAt: new Date(startedMs).toISOString(),
      endsAt: new Date(endsMs).toISOString(),
      lastInputAt: source === "foreground_input" ? lastInputAt || occurredAt : null
    };
    const previousEndMs = state.lastEndedAt ? Date.parse(state.lastEndedAt) : NaN;
    const continuation = source === "foreground_input" && state.lastEndReason !== "lobby_idle" && Number.isFinite(previousEndMs) &&
      startedMs >= previousEndMs && startedMs - previousEndMs <= 10 * 60_000;
    // Restart within 10 min of a timed-out window is usually the leaving customer tapping UD7's "종료";
    // the lobby monitor checks these right away instead of after 30 minutes (Songdo golf 1, 2026-12-09).
    if (continuation) active.continuation = true;
    state.active = active;
    enqueue({ ...eventBase(active, "usage_started", active.startedAt), endReason: null, continuation });
    return true;
  }

  function snapshot(observedAt, healthy, gameRunning) {
    if (!healthy || gameRunning === null) {
      return {
        state: "unknown",
        windowPolicy,
        usageId: state.active?.usageId ?? null,
        source: state.active?.source ?? "foreground_input",
        confidence: "unknown",
        startedAt: state.active?.startedAt ?? null,
        endsAt: state.active?.endsAt ?? null,
        observedAt,
        lastInputAt: state.active?.lastInputAt ?? null,
        overtime: state.active ? Date.parse(observedAt) >= Date.parse(state.active.endsAt) : false
      };
    }
    if (!state.active) {
      return {
        state: "awaiting_input",
        windowPolicy,
        usageId: null,
        source: "foreground_input",
        confidence: "unknown",
        startedAt: null,
        endsAt: null,
        observedAt,
        lastInputAt: null,
        overtime: false
      };
    }
    return { state: "active", windowPolicy, ...state.active, observedAt,
      overtime: Date.parse(observedAt) >= Date.parse(state.active.endsAt) };
  }

  function observe(args) {
    const observedMs = Number.isFinite(args.observedMs) ? args.observedMs : now();
    const observedAt = new Date(observedMs).toISOString();

    let changed = false;
    if (!keepActiveAfterEnd && state.active && observedMs >= Date.parse(state.active.endsAt)) {
      changed = endActive("duration_elapsed", state.active.endsAt) || changed;
    }
    if (args.gameRunning === false) {
      changed = endActive("process_exit", observedAt) || changed;
    } else if (args.trigger === true && args.gameRunning === true && args.healthy !== false && !state.active) {
      changed = startActive(
        args.source,
        args.confidence,
        observedAt,
        args.lastInputAt ? new Date(args.lastInputAt).toISOString() : null
      ) || changed;
    } else if (state.active && args.source === "foreground_input" && args.lastInputAt) {
      const inputIso = new Date(args.lastInputAt).toISOString();
      if (state.active.lastInputAt !== inputIso) {
        state.active.lastInputAt = inputIso;
        changed = true;
      }
    }

    if (changed) persist();
    return snapshot(observedAt, args.healthy !== false, args.gameRunning ?? null);
  }

  function listEvents(limit = 20) {
    return state.pending.slice(0, Math.max(0, Math.min(20, limit))).map((event) => ({ ...event }));
  }

  function applyServerResult(ackIds = [], rejected = []) {
    const acknowledged = new Set(ackIds);
    const permanent = new Set(
      rejected
        .filter((item) => item?.eventId && item.code !== "storage_unavailable")
        .map((item) => item.eventId)
    );
    const rejectedEvents = state.pending.filter((event) => permanent.has(event.eventId));
    const nextPending = state.pending.filter(
      (event) => !acknowledged.has(event.eventId) && !permanent.has(event.eventId)
    );
    if (nextPending.length === state.pending.length) return;
    state.pending = nextPending;
    state.rejected.push(...rejectedEvents.map((event) => ({ event, rejectedAt: new Date(now()).toISOString() })));
    state.rejected = state.rejected.slice(-100);
    persist();
  }

  load();
  function end(reason = "lobby_idle") {
    const changed = endActive(reason, new Date(now()).toISOString());
    if (changed) persist();
    return changed;
  }
  return { observe, end, active: () => state.active && { ...state.active },
    listEvents, applyServerResult, pendingCount: () => state.pending.length };
}

module.exports = { createUsageWindowMonitor };
