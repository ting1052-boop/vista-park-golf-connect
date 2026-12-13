/* eslint-disable @typescript-eslint/no-require-imports */

const { app, BrowserWindow, desktopCapturer, ipcMain, screen, globalShortcut, powerMonitor } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { execFile } = require("node:child_process");
const { mergeBaysConfig, resolveBayPolicy, parseConfigText } = require("./agent-config");
const { createGameLogProbe } = require("./game-log-probe");
const { createScreenGolfMonitor } = require("./screen-golf-monitor");
const { createGameLogLocator, expandPattern, installRootOf } = require("./game-log-locator");
const { reconcileHoleLogs } = require("./native-hole-log");
const { createScreenHoleDetector } = require("./screen-hole-detector");
const { createRoundEventOutbox } = require("./round-event-outbox");
const { resolveGolfUsageConfig, createGolfUsageMonitor, createWindowsInputReader } = require("./golf-usage-monitor");
const { createUsageWindowMonitor } = require("./usage-window-monitor");
const { createStandbyState } = require("./standby-state");
const { createGolfLobbyDetector } = require("./golf-lobby-detector");
const { createGolfLobbyIdleMonitor } = require("./golf-lobby-idle-monitor");
const { pathToFileURL } = require("node:url");
const { createObserverTransport } = require("./observer-transport");
const { createRoundLedger } = require("./round-ledger");
const { createRoundReportOutbox } = require("./round-report-outbox");
const { createApiBaseSwitch } = require("./api-base-switch");
const { startAgentLoopRuntime } = require("./agent-loop-runtime");

const ROOT = __dirname; // bundled, read-only when packaged (asar)
const BAYS_CONFIG_PATH = path.join(ROOT, "bays.config.json");
const LOCAL_BAYS_CONFIG_PATH = path.join(ROOT, "bays.config.local.json");
// Machine-wide config written by the PC setup tool (runs elevated). Any Windows
// account that logs in reads the same bay and token, so an install done under an
// admin account still works for the bay's everyday account.
const MACHINE_CONFIG_DIR = path.join(process.env.ProgramData || "C:\\ProgramData", "VISTA", "agent");
const VERSION = "0.10.11";

if (process.env.VISTA_AGENT_OFFLINE === "1" && process.env.VISTA_AGENT_PROFILE_DIR) {
  app.setPath("userData", path.resolve(process.env.VISTA_AGENT_PROFILE_DIR));
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

// Writable locations. In a packaged exe, ROOT is inside a read-only archive,
// so the selected bay, the local test session, and logs all live in userData.
let USER_DATA = ROOT;
let USER_CONFIG_PATH = path.join(ROOT, "agent.config.json");
let LOG_DIR = path.join(ROOT, "logs");
let ROUND_OUTBOX_PATH = path.join(ROOT, "round-event-outbox.json");
let ROUND_LEDGER_PATH = path.join(ROOT, "round-ledger-v1.json");
let ROUND_REPORT_OUTBOX_PATH = path.join(ROOT, "round-report-outbox-v1.json");

let mainWindow = null;
let setupWindow = null;
let currentMode = null;
let config = null;
let baysConfig = null;
let activeSessionId = null;
let dismissedWarningSessionId = null;
let extensionRequestState = null;
let pollTimer = null;
let endNotice = null;
let shutdownTimer = null;
const processingAgentCommandIds = new Set();
const gameMonitorInstanceId = randomUUID();
let gameSampleSequence = 0;
let gameTelemetryRefreshPromise = null;
let latestGameTelemetry = null;
let gameLogProbeTimer = null;
let gameTelemetryTimer = null;
let screenGolfMonitor = null;
let golfUsageMonitor = null;
let usageWindowMonitor = null;
let standbyState = null;
let lobbyDetector = null;
let lobbyIdleMonitor = null;
let standbyWindows = [];
let standbyTimer = null;
let inputTimer = null;
let inputPollPending = false;
let lastInputTick = null;
let ud7Display = null;
let screenHoleDetector = null;
let roundEventOutbox = null;
let roundLedger = null;
let roundReportOutbox = null;
let gameLogLocator = null;
let holeReconcilePromise = null;
let holeReconcileAt = 0;
let holeReconcileGameRunning = null;
let lastHeartbeatIssueKey = null;
let lastHeartbeatIssueLoggedAt = 0;
let agentTransport = null;
let cachedSession = null;
let apiBaseSwitch = null;
const standbyFailuresLogged = new Set();

function logStandbyFailureOnce(kind, error) {
  if (standbyFailuresLogged.has(kind)) return;
  standbyFailuresLogged.add(kind);
  log("Standby helper failed", { kind, error: error?.message ?? String(error) });
}

function withTimeout(work, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve().then(work),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timeout`)), ms); })
  ]).finally(() => clearTimeout(timer));
}

app.on("second-instance", () => {
  const window = setupWindow && !setupWindow.isDestroyed() ? setupWindow : mainWindow;
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
});

function nowIso() {
  return new Date().toISOString();
}

function hasAgentCredentials() {
  const token = String(config?.agentToken ?? "").trim();
  return Boolean(config?.apiBaseUrl && token && !/^(?:change-me|replace_with_)/iu.test(token));
}

function ensureLogDir() {
  if (!fs.existsSync(LOG_DIR)) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  }
}

function log(message, extra = undefined) {
  ensureLogDir();
  const line = `[${nowIso()}] ${message}${extra === undefined ? "" : ` ${JSON.stringify(extra)}`}`;
  console.log(line);
  try {
    fs.appendFileSync(path.join(LOG_DIR, "vista-agent-overlay.log"), `${line}\n`, "utf8");
  } catch {
    // logging must never crash the agent
  }
}

function writeGameDiagnostic(event) {
  ensureLogDir();
  try {
    fs.appendFileSync(
      path.join(LOG_DIR, "game-monitor-diagnostics.log"),
      `${JSON.stringify({ agentVersion: VERSION, ...event })}\n`,
      "utf8"
    );
  } catch {
    // diagnostics must never interrupt the agent
  }
}

async function startGameLogDiagnostics() {
  if (gameLogProbeTimer) clearInterval(gameLogProbeTimer);
  gameLogProbeTimer = null;
  if (!config.gameLogDiagnosticsEnabled || config.gameLogDirectories.length === 0) return;

  // C:\PARK_*\... 처럼 설치 폴더 이름이 바뀌어도 따라가도록 패턴을 펼친다.
  const directories = (await Promise.all(config.gameLogDirectories.map((item) => expandPattern(String(item))))).flat();
  const probe = createGameLogProbe({
    directories,
    onDiagnostic: writeGameDiagnostic
  });
  await probe.scan().catch((error) => {
    writeGameDiagnostic({ event: "scan_failed", errorCode: error?.code ?? "unknown", observedAt: nowIso() });
  });
  gameLogProbeTimer = setInterval(() => {
    void probe.scan().catch((error) => {
      writeGameDiagnostic({ event: "scan_failed", errorCode: error?.code ?? "unknown", observedAt: nowIso() });
    });
  }, config.gameLogProbeIntervalSeconds * 1000);
}

function readJson(filePath) {
  return parseConfigText(fs.readFileSync(filePath, "utf8"));
}

function readOptionalJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return readJson(filePath);
  } catch (error) {
    // A half-written file must not stop the agent; fall back to the other layers.
    log("Ignoring unreadable config file", { file: path.basename(filePath), error: error.message });
    return null;
  }
}

// Layers, later wins: shipped defaults -> per-user file (USB installer) -> machine
// file (PC setup tool). The setup tool rotates the bay token when it installs, so
// its file must override an older per-user token on the same PC.
function loadBaysConfig() {
  let merged = mergeBaysConfig(readJson(BAYS_CONFIG_PATH));
  const userLocal =
    readOptionalJson(path.join(USER_DATA, "bays.config.local.json")) ??
    (!app.isPackaged ? readOptionalJson(LOCAL_BAYS_CONFIG_PATH) : null);
  if (userLocal) merged = mergeBaysConfig(merged, userLocal);
  const machineLocal = readOptionalJson(path.join(MACHINE_CONFIG_DIR, "bays.config.local.json"));
  if (machineLocal) merged = mergeBaysConfig(merged, machineLocal);
  return merged;
}

function loadMonitorOverrides() {
  const monitorPath = path.join(USER_DATA, "monitor.config.json");
  if (!fs.existsSync(monitorPath)) return {};
  try {
    const raw = readJson(monitorPath);
    const allowed = [
      "golfUsageMonitoringEnabled", "golfUsageProcessNames",
      "usageWindowPolicy",
      "standbyBackgroundImage", "lobbyPixelPoints", "lobbyPixelTolerance",
      "gameTelemetryIntervalSeconds", "gameHoleDetectionEnabled", "gameCaptureSourceName",
      "gameHoleRoi", "gameHoleAllowDigitsOnlyInRoi", "gameHoleConfirmationCount",
      "gameHoleSampleWindow", "gameHoleSampleWindowSeconds", "gameHoleStaleSeconds", "gameHoleLayoutVersion"
    ];
    return Object.fromEntries(allowed.filter((key) => raw[key] !== undefined).map((key) => [key, raw[key]]));
  } catch (error) {
    log("Failed to read monitor.config.json", { error: error.message });
    return {};
  }
}

// The selected bay is stored as { bayCode } in userData. We merge shared
// settings + the matching bay preset at load time, so updating shared config
// only requires a new build, never per-PC editing.
function loadConfig() {
  // The machine selection (setup tool) wins; the per-user one (bay picker / USB
  // installer) is the fallback. Take the first selection that names a known bay.
  const bay = [path.join(MACHINE_CONFIG_DIR, "agent.config.json"), USER_CONFIG_PATH]
    .map((file) => readOptionalJson(file)?.bayCode ?? null)
    .map((code) => baysConfig.bays.find((entry) => entry.bayCode === code))
    .find(Boolean);
  if (!bay) return null;

  const merged = { ...baysConfig.shared, ...bay, ...loadMonitorOverrides() };
  const golfUsage = resolveGolfUsageConfig(merged);

  return {
    ...merged,
    pcName: merged.pcName || os.hostname(),
    sessionSource: merged.sessionSource || "local",
    sessionFile: merged.sessionFile || "agent-session.json",
    pollIntervalSeconds: Number(merged.pollIntervalSeconds || 3),
    warningBeforeMinutes: Number(merged.warningBeforeMinutes || 10),
    // monitorOnly / showsCustomerUi / mayEndServerSession / autoShutdownAfterEndMinutes
    ...resolveBayPolicy(merged),
    criticalBeforeMinutes: Number(merged.criticalBeforeMinutes || 3),
    extensionMinutes: Number(merged.extensionMinutes || 30),
    extensionPrice: Number(merged.extensionPrice || 6000),
    offlineMode: process.env.VISTA_AGENT_OFFLINE === "1",
    golfUsageMonitoringEnabled: golfUsage.enabled,
    usageMonitoringProfile: golfUsage.enabled
      ? (merged.usageMonitoringProfile || golfUsage.profile)
      : (merged.usageMonitoringEnabled === true ? merged.usageMonitoringProfile : null),
    usageWindowPolicy: merged.usageWindowPolicy === "clock_hour" ? "clock_hour" : "rolling_60",
    standbyScreenEnabled: merged.standbyScreenEnabled === true,
    standbyBackgroundImage: typeof merged.standbyBackgroundImage === "string" ? merged.standbyBackgroundImage : null,
    lobbyPixelPoints: merged.lobbyPixelPoints,
    lobbyPixelTolerance: merged.lobbyPixelTolerance,
    gameMonitoringEnabled: golfUsage.enabled || merged.gameMonitoringEnabled === true,
    roundCountingEnabled: merged.roundCountingEnabled === true,
    gameProcessNames: golfUsage.enabled ? golfUsage.processNames : Array.isArray(merged.gameProcessNames) ? merged.gameProcessNames : [],
    gameStateLogFile:
      typeof merged.gameStateLogFile === "string"
        ? merged.gameStateLogFile
        : "C:\\PARK_260713-VISTA\\ScreenGolf\\Saved\\Logs\\ScreenGolf.log",
    // 게임 폴더 이름에 설치 날짜가 들어가 재설치 때마다 바뀐다. 고정 경로만 보면
    // 조용히 어긋나므로, 후보를 패턴으로 찾아 가장 최근에 쓰인 로그를 따라간다.
    gameStateLogPatterns: Array.isArray(merged.gameStateLogPatterns)
      ? merged.gameStateLogPatterns
      : ["C:\\PARK_*\\ScreenGolf\\Saved\\Logs\\ScreenGolf.log"],
    gameLogDiagnosticsEnabled: merged.gameLogDiagnosticsEnabled !== false,
    gameLogDirectories: Array.isArray(merged.gameLogDirectories)
      ? merged.gameLogDirectories
      : ["C:\\PARK_*\\Launch\\Logs"],
    gameLogProbeIntervalSeconds: Math.max(5, Number(merged.gameLogProbeIntervalSeconds || 10)),
    gameTelemetryIntervalSeconds: Math.max(golfUsage.enabled ? 5 : 1, Number(merged.gameTelemetryIntervalSeconds || 2)),
    gameHoleDetectionEnabled: merged.gameHoleDetectionEnabled === true,
    gameCaptureSourceName: String(merged.gameCaptureSourceName || ""),
    gameHoleRoi: merged.gameHoleRoi && typeof merged.gameHoleRoi === "object" ? merged.gameHoleRoi : null,
    gameHoleAllowDigitsOnlyInRoi: merged.gameHoleAllowDigitsOnlyInRoi === true,
    gameHoleConfirmationCount: Math.max(2, Number(merged.gameHoleConfirmationCount || 2)),
    gameHoleSampleWindow: Math.max(2, Number(merged.gameHoleSampleWindow || 3)),
    gameHoleSampleWindowSeconds: Math.max(2, Number(merged.gameHoleSampleWindowSeconds || 6)),
    gameHoleStaleSeconds: Math.max(2, Number(merged.gameHoleStaleSeconds || 5)),
    gameHoleLayoutVersion: String(merged.gameHoleLayoutVersion || "unconfigured"),
    allowCloseWithEsc: merged.allowCloseWithEsc !== false
  };
}

function saveSelectedBay(bayCode) {
  fs.writeFileSync(USER_CONFIG_PATH, JSON.stringify({ bayCode }, null, 2), "utf8");
}

// Local test session: prefer userData (writable in packaged exe), fall back to
// the bundled example folder so pre-package dev testing still works.
function resolveSessionPath() {
  const inUserData = path.join(USER_DATA, config.sessionFile);
  if (fs.existsSync(inUserData)) return inUserData;
  return path.join(ROOT, config.sessionFile);
}

function loadLocalSession() {
  const sessionPath = resolveSessionPath();

  if (!fs.existsSync(sessionPath)) {
    return null;
  }

  try {
    const session = readJson(sessionPath);
    if (session.status !== "active" && session.status !== "extended") return null;
    if (!session.endsAt) return null;
    return session;
  } catch (error) {
    log("Failed to read local session", { error: error.message });
    return null;
  }
}

async function loadServerSession() {
  if (config.offlineMode) return null;
  if (!hasAgentCredentials()) {
    return null;
  }

  const baseUrl = String(config.apiBaseUrl).replace(/\/$/, "");
  const url = `${baseUrl}/api/agent/session?agentId=${encodeURIComponent(config.agentId)}`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
    headers: {
      Authorization: `Bearer ${config.agentToken}`,
      "x-vista-agent-id": config.agentId,
      "x-vista-agent-version": VERSION,
      ...agentTransport.sessionHeaders()
    }
  });

  if (!response.ok) {
    throw new Error(`session ${response.status}`);
  }

  const data = await response.json();
  if (data?.ok === false) throw new Error("session response invalid");
  if (data?.ok === true) apiBaseSwitch.acceptHint(data.apiBaseUrl);
  agentTransport.acceptSession(data);
  for (const command of Array.isArray(data.commands) ? data.commands : []) {
    await processAgentCommand(command);
  }
  return data.session ?? null;
}

async function reportAgentCommand(commandId, ok, errorMessage = null) {
  const baseUrl = String(config.apiBaseUrl).replace(/\/$/, "");
  const response = await fetch(`${baseUrl}/api/agent/command-result`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.agentToken}`,
      "x-vista-agent-id": config.agentId
    },
    body: JSON.stringify({ commandId, ok, error: errorMessage })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    throw new Error(data.message ?? `command result ${response.status}`);
  }
}

async function processAgentCommand(command) {
  if (!command || command.type !== "shutdown_pc" || typeof command.id !== "string") return;
  if (processingAgentCommandIds.has(command.id)) return;

  processingAgentCommandIds.add(command.id);
  try {
    await reportAgentCommand(command.id, true);
    log("Store close command accepted; Windows shutdown scheduled", { commandId: command.id });
    setTimeout(() => {
      execFile(
        "shutdown.exe",
        ["/s", "/f", "/t", "10", "/c", "VISTA 留ㅼ옣 醫낅즺: 10珥???PC瑜?醫낅즺?⑸땲??"],
        { windowsHide: true },
        (error) => {
          if (error) log("Store close PC shutdown command failed", { commandId: command.id, error: error.message });
        }
      );
    }, 500);
  } catch (error) {
    log("Store close command acknowledgement failed; shutdown cancelled", {
      commandId: command.id,
      error: error.message
    });
  } finally {
    processingAgentCommandIds.delete(command.id);
  }
}

async function loadSession({ propagateServerError = false } = {}) {
  if (config.sessionSource === "server") {
    try {
      return await loadServerSession();
    } catch (error) {
      if (propagateServerError) throw error;
      log("Server session fetch failed, falling back to local session", { error: error.message });
    }
  }

  return loadLocalSession();
}

function getRemainingSeconds(session) {
  if (!session?.endsAt) return null;
  return Math.max(0, Math.floor((new Date(session.endsAt).getTime() - Date.now()) / 1000));
}

function clearEndNotice() {
  if (shutdownTimer) {
    clearTimeout(shutdownTimer);
    shutdownTimer = null;
  }

  endNotice = null;
}

async function completeExpiredSession(accessSessionId) {
  if (config.offlineMode) return;
  if (!hasAgentCredentials()) throw new Error("agent_credentials_missing");
  const baseUrl = String(config.apiBaseUrl).replace(/\/$/, "");
  const response = await fetch(`${baseUrl}/api/agent/session/end`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.agentToken}`,
      "x-vista-agent-id": config.agentId
    },
    body: JSON.stringify({ accessSessionId })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    throw new Error(data.message ?? `HTTP ${response.status}`);
  }
}

async function shutdownIfStillIdle(accessSessionId) {
  shutdownTimer = null;
  if (config.offlineMode) return;

  try {
    const currentSession = await loadServerSession();
    const remainingSeconds = getRemainingSeconds(currentSession);

    if (
      currentSession &&
      (currentSession.accessSessionId !== accessSessionId || (remainingSeconds ?? 0) > 0)
    ) {
      clearEndNotice();
      await tick();
      return;
    }
  } catch (error) {
    log("Auto shutdown cancelled because the server could not be checked", { error: error.message });
    return;
  }

  log("No new session after end notice; shutting down PC", { accessSessionId });
  execFile("shutdown.exe", ["/s", "/f", "/t", "0"], { windowsHide: true }, (error) => {
    if (error) {
      log("PC shutdown command failed", { error: error.message });
    }
  });
}

function scheduleAutoShutdown(accessSessionId) {
  const delayMs = Math.max(0, config.autoShutdownAfterEndMinutes * 60_000);
  if (delayMs === 0) return;

  if (shutdownTimer) clearTimeout(shutdownTimer);
  shutdownTimer = setTimeout(() => {
    void shutdownIfStillIdle(accessSessionId);
  }, delayMs);
}

function beginEndNotice(session) {
  // Monitor-only bays never change server state. Blocking it here also blocks the
  // auto-shutdown chain, which is only ever scheduled from this function's callback.
  if (!config.mayEndServerSession) return;
  if (endNotice?.accessSessionId === session.accessSessionId) return;

  clearEndNotice();
  endNotice = {
    accessSessionId: session.accessSessionId,
    endsAt: session.endsAt,
    completionState: "ending",
    autoShutdownAt: null
  };

  void completeExpiredSession(session.accessSessionId)
    .then(() => {
      if (!endNotice || endNotice.accessSessionId !== session.accessSessionId) return;

      endNotice.completionState = "completed";
      if (config.autoShutdownAfterEndMinutes > 0) {
        endNotice.autoShutdownAt = new Date(Date.now() + config.autoShutdownAfterEndMinutes * 60_000).toISOString();
        scheduleAutoShutdown(session.accessSessionId);
      }
    })
    .catch((error) => {
      if (!endNotice || endNotice.accessSessionId !== session.accessSessionId) return;
      endNotice.completionState = "failed";
      log("Expired session completion failed", { error: error.message, accessSessionId: session.accessSessionId });
    });
}

function runTasklist() {
  return new Promise((resolve) => {
    execFile("tasklist.exe", ["/FO", "CSV", "/NH"], { windowsHide: true, timeout: 2_000 }, (error, stdout) => {
      if (error) {
        resolve({ ok: false, stdout: "", reason: error.killed ? "timeout" : "process_query_failed" });
        return;
      }

      resolve({ ok: true, stdout: stdout || "", reason: null });
    });
  });
}

function createGameTelemetry({
  gameRunning,
  gameState,
  currentHole = null,
  roundStatus,
  stateSource,
  confidence,
  reasonCode,
  detectorVersion = `process-v2-agent-${VERSION}`,
  observedAt = nowIso(),
  ...details
}) {
  gameSampleSequence += 1;
  return {
    schemaVersion: 2,
    sampleSequence: gameSampleSequence,
    monitorInstanceId: gameMonitorInstanceId,
    gameRunning,
    gameState,
    currentHole,
    roundStatus,
    stateSource,
    confidence,
    observedAt,
    reasonCode,
    detectorVersion,
    gameMode: details.gameMode ?? (gameRunning === false ? "none" : "unknown"),
    courseId: details.courseId ?? null,
    roundId: details.roundId ?? null,
    gameInstanceId: details.gameInstanceId ?? null,
    contextEpoch: Number.isSafeInteger(details.contextEpoch) ? details.contextEpoch : 0,
    holeStatus: details.holeStatus ?? "unknown",
    holeSource: details.holeSource ?? null,
    holeObservedAt: details.holeObservedAt ?? null,
    lastKnownHole: details.lastKnownHole ?? null,
    lastKnownHoleAt: details.lastKnownHoleAt ?? null,
    layoutVersion: config?.gameHoleLayoutVersion ?? "unconfigured",
    ...(details.usage ? { usage: details.usage } : {})
  };
}

async function collectGameTelemetry() {
  if (!config.gameMonitoringEnabled) {
    return createGameTelemetry({
      gameRunning: null,
      gameState: "unknown",
      roundStatus: "unknown",
      stateSource: "none",
      confidence: "unknown",
      reasonCode: "unsupported"
    });
  }

  const processNames = config.gameProcessNames.map((name) => String(name).trim()).filter(Boolean);
  if (processNames.length === 0) {
    return createGameTelemetry({
      gameRunning: null,
      gameState: "unknown",
      roundStatus: "unknown",
      stateSource: "none",
      confidence: "unknown",
      reasonCode: "unconfigured"
    });
  }

  const result = await runTasklist();
  if (!result.ok) {
    lobbyIdleMonitor?.setGameRunning(false);
    return createGameTelemetry({
      gameRunning: null,
      gameState: "unknown",
      roundStatus: "unknown",
      stateSource: "process",
      confidence: "unknown",
      reasonCode: result.reason,
      ...(standbyState ? { usage: usageWindowMonitor.observe({ gameRunning: true, trigger: false, healthy: true }) } : {})
    });
  }

  const configuredNames = new Set(processNames.map((name) => name.toLowerCase()));
  const runningNames = result.stdout
    .split(/\r?\n/)
    .map((line) => /^"((?:[^"]|"")*)"/.exec(line)?.[1]?.replace(/""/g, '"').toLowerCase())
    .filter(Boolean);
  lobbyIdleMonitor?.setGameRunning(runningNames.includes("ud7.exe"));
  const gameRunning = runningNames.some((name) => configuredNames.has(name));

  if (standbyState) {
    const usage = usageWindowMonitor.observe({ gameRunning: true, trigger: false, healthy: true });
    return createGameTelemetry({ gameRunning, gameState: gameRunning ? "unknown" : "not_running",
      roundStatus: "unknown", stateSource: "process", confidence: "low", usage,
      detectorVersion: `songdo-standby-v1-agent-${VERSION}` });
  }

  if (golfUsageMonitor) {
    const usage = await golfUsageMonitor.observe(gameRunning);
    return createGameTelemetry({
      gameRunning,
      gameState: gameRunning ? "unknown" : "not_running",
      roundStatus: gameRunning ? "unknown" : "not_started",
      stateSource: "process",
      confidence: "low",
      reasonCode: gameRunning ? "process_only" : null,
      usage,
      detectorVersion: `golf-input-v1-agent-${VERSION}`
    });
  }

  let observedState = screenGolfMonitor ? await screenGolfMonitor.observe(gameRunning) : null;
  if (observedState && screenHoleDetector) {
    const observedEpoch = observedState.contextEpoch;
    const observedGameInstanceId = observedState.gameInstanceId;
    const holeObservation = await screenHoleDetector.observe(observedState);
    const currentContext = screenGolfMonitor.getState();
    if (currentContext?.contextEpoch === observedEpoch && currentContext?.gameInstanceId === observedGameInstanceId) {
      observedState = screenGolfMonitor.applyHoleObservation(holeObservation) ?? observedState;
    }
  }
  if (observedState) {
    const usage = usageWindowMonitor?.observe({
      gameRunning,
      trigger: observedState.usageStartSignal === true,
      healthy: true,
      source: "park_log",
      confidence: "high"
    });
    return createGameTelemetry({
      gameRunning,
      ...observedState,
      ...(usage ? { usage } : {}),
      detectorVersion: `screen-golf-v2-agent-${VERSION}`
    });
  }

  const usage = usageWindowMonitor?.observe({ gameRunning, trigger: false, healthy: false });

  return createGameTelemetry({
    gameRunning,
    gameState: gameRunning ? "unknown" : "not_running",
    roundStatus: gameRunning ? "unknown" : "not_started",
    stateSource: "process",
    confidence: gameRunning ? "low" : "high",
    reasonCode: gameRunning ? "recognition_pending" : null,
    gameMode: gameRunning ? "unknown" : "none",
    ...(usage ? { usage } : {})
  });
}

function refreshGameTelemetry() {
  if (gameTelemetryRefreshPromise) return gameTelemetryRefreshPromise;
  gameTelemetryRefreshPromise = collectGameTelemetry()
    .then((telemetry) => {
      latestGameTelemetry = telemetry;
      if (roundLedger) {
        try {
          roundLedger.observe(telemetry);
        } catch (error) {
          log("Round ledger update failed", { error: error.message });
        }
        maybeReconcileHoleLogs(telemetry.gameRunning);
      }
      return telemetry;
    })
    .catch((error) => {
      log("Game telemetry refresh failed", { error: error.message });
      latestGameTelemetry = createGameTelemetry({
        gameRunning: null,
        gameState: "unknown",
        roundStatus: "unknown",
        stateSource: "none",
        confidence: "unknown",
        reasonCode: "process_query_failed"
      });
      return latestGameTelemetry;
    })
    .finally(() => {
      gameTelemetryRefreshPromise = null;
      observeTransportChanges();
    });
  return gameTelemetryRefreshPromise;
}

// main 로그 홀 대조(설계서 §6.4): Agent 시작 직후, 게임이 꺼진 것을 본 직후, 그 밖에는 10분마다.
// 게임 실행 중에는 파일이 잠겨 있어 열기만 시도하고 건너뛴다.
function maybeReconcileHoleLogs(gameRunning) {
  const stopped = gameRunning === false && holeReconcileGameRunning !== false;
  holeReconcileGameRunning = gameRunning;
  if (holeReconcilePromise || !roundLedger || !gameLogLocator) return;
  if (!stopped && Date.now() - holeReconcileAt < 10 * 60_000) return;
  if (roundLedger.pendingHoleRounds().length === 0) return;
  holeReconcileAt = Date.now();
  holeReconcilePromise = gameLogLocator.resolve()
    .then((logFile) => logFile && reconcileHoleLogs({
      ledger: roundLedger,
      logDirectory: path.join(installRootOf(logFile), "ScreenGolf", "Binaries", "Win64", "Logs")
    }))
    .then((result) => {
      if (result?.completed || result?.locked) writeGameDiagnostic({ event: "hole_log_reconciled", ...result, observedAt: nowIso() });
    })
    .catch((error) => log("Hole log reconcile failed", { error: error.message }))
    .finally(() => {
      holeReconcilePromise = null;
      observeTransportChanges();
    });
}

function observeTransportChanges() {
  agentTransport?.observe(latestGameTelemetry, [
    ...(roundEventOutbox?.list(20) ?? []),
    ...(usageWindowMonitor?.listEvents(20) ?? []),
    ...(roundReportOutbox?.list(10) ?? [])
  ]);
}

function determineMode(session, remainingSeconds) {
  if (!session) return "hidden";
  if ((remainingSeconds ?? 0) <= 0) return "lock";

  const warningSeconds = config.warningBeforeMinutes * 60;

  if ((remainingSeconds ?? 0) <= warningSeconds && dismissedWarningSessionId !== session.accessSessionId) {
    return "warning";
  }

  return "hidden";
}

function getWindowBounds(mode) {
  const { workArea } = screen.getPrimaryDisplay();

  if (mode === "lock") {
    return {
      x: workArea.x,
      y: workArea.y,
      width: workArea.width,
      height: workArea.height
    };
  }

  if (mode === "warning") {
    return {
      x: workArea.x + workArea.width - 684,
      y: workArea.y + 24,
      width: 660,
      height: 480
    };
  }

  return {
    x: workArea.x + Math.round((workArea.width - 300) / 2),
    y: workArea.y + 24,
    width: 300,
    height: 86
  };
}

function createWindow(mode) {
  const bounds = getWindowBounds(mode);
  const isMini = mode === "mini";
  const isLock = mode === "lock";

  const window = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: !isLock,
    resizable: false,
    movable: !isLock,
    minimizable: false,
    maximizable: false,
    fullscreenable: isLock,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: mode === "warning" || isLock,
    webPreferences: {
      preload: path.join(ROOT, "electron-preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  window.setAlwaysOnTop(true, "screen-saver");
  window.loadFile(path.join(ROOT, "renderer", "index.html"));

  if (isMini) {
    window.setIgnoreMouseEvents(true, { forward: true });
  }

  window.on("close", (event) => {
    if (currentMode === "lock" && !config.allowCloseWithEsc) {
      event.preventDefault();
    }
  });

  return window;
}

function ensureWindow(mode) {
  if (mode === "hidden") {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.destroy();
    }
    mainWindow = null;
    currentMode = mode;
    return;
  }

  if (mainWindow && currentMode === mode && !mainWindow.isDestroyed()) {
    return;
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.destroy();
  }

  currentMode = mode;
  mainWindow = createWindow(mode);
}

async function postHeartbeat(payload) {
  if (config.offlineMode) return { ok: false, skipped: true };
  if (!hasAgentCredentials()) {
    return { ok: false, skipped: true };
  }

  const baseUrl = String(config.apiBaseUrl).replace(/\/$/, "");
  const response = await fetch(`${baseUrl}/api/agent/heartbeat`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.agentToken}`,
      "x-vista-agent-id": config.agentId,
      "x-vista-agent-version": VERSION
    },
    body: JSON.stringify(payload)
  });

  const responseBody = await response.json().catch(() => null);
  return {
    ok: response.ok,
    status: response.status,
    observerPolicy: responseBody?.observerPolicy,
    apiBaseUrl: response.ok && responseBody?.ok === true ? responseBody.apiBaseUrl : null,
    commands: Array.isArray(responseBody?.commands) ? responseBody.commands : [],
    gameTelemetryAccepted:
      responseBody && typeof responseBody.gameTelemetryAccepted === "boolean"
        ? responseBody.gameTelemetryAccepted
        : null,
    acceptedGameTelemetrySchemaVersions: Array.isArray(responseBody?.acceptedGameTelemetrySchemaVersions)
      ? responseBody.acceptedGameTelemetrySchemaVersions
      : [],
    roundEventAckIds: Array.isArray(responseBody?.roundEventAckIds) ? responseBody.roundEventAckIds : [],
    roundEventRejected: Array.isArray(responseBody?.roundEventRejected) ? responseBody.roundEventRejected : [],
    roundReportAcks: Array.isArray(responseBody?.roundReportAcks) ? responseBody.roundReportAcks : [],
    roundReportRejected: Array.isArray(responseBody?.roundReportRejected) ? responseBody.roundReportRejected : [],
    usageEventAckIds: Array.isArray(responseBody?.usageEventAckIds) ? responseBody.usageEventAckIds : [],
    usageEventRejected: Array.isArray(responseBody?.usageEventRejected) ? responseBody.usageEventRejected : []
  };
}

function recordHeartbeatResult(result) {
  if (result.skipped) return;
  const issueKey = !result.ok
    ? `http_${result.status ?? "unknown"}`
    : result.gameTelemetryAccepted === false
      ? "telemetry_rejected"
      : null;
  const now = Date.now();

  if (issueKey) {
    if (issueKey !== lastHeartbeatIssueKey || now - lastHeartbeatIssueLoggedAt >= 300_000) {
      log("Heartbeat warning", { reason: issueKey });
      lastHeartbeatIssueLoggedAt = now;
    }
    lastHeartbeatIssueKey = issueKey;
    return;
  }

  if (lastHeartbeatIssueKey) log("Heartbeat recovered");
  lastHeartbeatIssueKey = null;
}

function updateAgentState(session) {
  let remainingSeconds = getRemainingSeconds(session);
  // OCR runs on its own loop. Session warnings and shutdown must never wait for it.
  if (!latestGameTelemetry) void refreshGameTelemetry();
  const gameTelemetry =
    latestGameTelemetry ??
    createGameTelemetry({
      gameRunning: null,
      gameState: "unknown",
      roundStatus: "unknown",
      stateSource: "none",
      confidence: "unknown",
      reasonCode: config.gameMonitoringEnabled ? "unconfigured" : "unsupported"
    });
  const gameAppRunning = gameTelemetry.gameRunning;
  let mode = "hidden";

  if (session && (remainingSeconds ?? 0) <= 0) {
    beginEndNotice(session);
    mode = "lock";
  } else if (endNotice) {
    const hasNewSession = session && session.accessSessionId !== endNotice.accessSessionId;
    if (hasNewSession || (session && (remainingSeconds ?? 0) > 0)) {
      clearEndNotice();
      mode = determineMode(session, remainingSeconds);
    } else {
      mode = "lock";
    }
  } else {
    mode = determineMode(session, remainingSeconds);
  }

  if (!session && endNotice) {
    session = {
      accessSessionId: endNotice.accessSessionId,
      customerLabel: null,
      startsAt: null,
      endsAt: endNotice.endsAt,
      status: "completed"
    };
    remainingSeconds = 0;
  }

  if (session?.accessSessionId && activeSessionId !== session.accessSessionId) {
    activeSessionId = session.accessSessionId;
    dismissedWarningSessionId = null;
    extensionRequestState = null;
  }

  ensureWindow(config.showsCustomerUi ? mode : "hidden");

  const state = {
    mode,
    now: nowIso(),
    agent: {
      agentId: config.agentId,
      bayCode: config.bayCode,
      pcName: config.pcName,
      version: VERSION,
      gameAppRunning
    },
    session: session
      ? {
          accessSessionId: session.accessSessionId,
          customerLabel: session.customerLabel ?? "?댁슜 怨좉컼",
          startsAt: session.startsAt ?? null,
          endsAt: session.endsAt,
          status: session.status,
          remainingSeconds
        }
      : null,
    policy: {
      warningBeforeMinutes: config.warningBeforeMinutes,
      criticalBeforeMinutes: config.criticalBeforeMinutes,
      extensionMinutes: config.extensionMinutes,
      extensionPrice: config.extensionPrice
    },
    extensionRequest: extensionRequestState,
    endNotice: endNotice
      ? {
          completionState: endNotice.completionState,
          autoShutdownAt: endNotice.autoShutdownAt
        }
      : null
  };

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("agent-state", state);
  }

  return {
    agentId: config.agentId,
    storeId: config.storeId,
    bayId: config.bayId,
    bayCode: config.bayCode,
    pcName: config.pcName,
    agentVersion: VERSION,
    status: session ? (remainingSeconds === 0 ? "expired" : "playing") : "idle",
    accessSessionId: session?.accessSessionId ?? null,
    remainingSeconds,
    gameAppRunning,
    ...(config.gameMonitoringEnabled ? { gameTelemetry } : {}),
    ...(roundEventOutbox ? { roundEvents: roundEventOutbox.list(20) } : {}),
    ...(roundReportOutbox ? { roundReports: roundReportOutbox.list(10) } : {}),
    ...(usageWindowMonitor ? { usageEvents: usageWindowMonitor.listEvents(20) } : {}),
    screenLocked: config.showsCustomerUi && mode === "lock",
    lastSeenAt: nowIso()
  };
}

async function syncAgentTransport() {
  try {
  cachedSession = agentTransport.isObserver()
    ? null
    : await loadSession({ propagateServerError: agentTransport.isEligible() });
  const payload = updateAgentState(cachedSession);
  if (agentTransport.isObserver()) payload.observerProtocol = 2;
  const heartbeatResult = await postHeartbeat(payload);
  if (heartbeatResult.ok) apiBaseSwitch.acceptHint(heartbeatResult.apiBaseUrl);
  // Event persistence can succeed even when command claiming returns HTTP 500.
  if (roundEventOutbox) {
    roundEventOutbox.applyServerResult(heartbeatResult.roundEventAckIds, heartbeatResult.roundEventRejected);
  }
  if (usageWindowMonitor) {
    usageWindowMonitor.applyServerResult(heartbeatResult.usageEventAckIds, heartbeatResult.usageEventRejected);
  }
  if (roundReportOutbox) {
    roundReportOutbox.applyServerResult(heartbeatResult.roundReportAcks, heartbeatResult.roundReportRejected);
  }
  if (heartbeatResult.ok) {
    for (const command of heartbeatResult.commands ?? []) await processAgentCommand(command);
  }
  agentTransport.acceptHeartbeat(heartbeatResult);
  recordHeartbeatResult(heartbeatResult);
  if (!heartbeatResult.ok && !heartbeatResult.skipped) throw new Error(`heartbeat ${heartbeatResult.status}`);
  apiBaseSwitch.pollSucceeded();
  } catch (error) {
    apiBaseSwitch.pollFailed();
    throw error;
  }
}

async function tick() {
  await agentTransport.poll();
  updateAgentState(cachedSession);
}

async function requestExtension(requestedMinutes) {
  const session = await loadSession();
  const safeRequestedMinutes = Math.max(30, Math.round(Number(requestedMinutes || config.extensionMinutes) / 30) * 30);
  const priceAmount = Math.max(0, Math.round((safeRequestedMinutes / config.extensionMinutes) * config.extensionPrice));

  if (!session) {
    extensionRequestState = { status: "failed", message: "吏꾪뻾 以묒씤 ?댁슜 ?몄뀡???놁뒿?덈떎." };
    return extensionRequestState;
  }

  extensionRequestState = { status: "pending", message: "?곗옣 ?붿껌??蹂대궡??以묒엯?덈떎." };

  if (!hasAgentCredentials()) {
    extensionRequestState = {
      status: "local_demo",
      message: `${safeRequestedMinutes}遺??곗옣 ?붿껌??湲곕줉?섏뿀?듬땲?? ?쒕쾭 API ?곌껐 ???뚯뒪??紐⑤뱶?낅땲??`
    };
    return extensionRequestState;
  }

  try {
    const baseUrl = String(config.apiBaseUrl).replace(/\/$/, "");
    const response = await fetch(`${baseUrl}/api/agent/extension-request`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.agentToken}`,
        "x-vista-agent-id": config.agentId
      },
      body: JSON.stringify({
        accessSessionId: session.accessSessionId,
        requestedMinutes: safeRequestedMinutes,
        priceAmount
      })
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) {
      throw new Error(data.message ?? `HTTP ${response.status}`);
    }

    extensionRequestState = {
      status: data.status ?? "requested",
      message: data.message ?? "?곗옣 ?붿껌???묒닔?섏뿀?듬땲??"
    };
  } catch (error) {
    extensionRequestState = {
      status: "failed",
      message: `?곗옣 ?붿껌 ?ㅽ뙣: ${error.message}`
    };
  }

  return extensionRequestState;
}

ipcMain.handle("confirm-warning", async () => {
  const session = await loadSession();

  if (session?.accessSessionId) {
    dismissedWarningSessionId = session.accessSessionId;
  }

  await tick();
  return { ok: true };
});

ipcMain.handle("request-extension", async (_event, requestedMinutes) => {
  const result = await requestExtension(requestedMinutes);
  await tick();
  return result;
});

ipcMain.handle("close-agent", () => {
  if (config?.allowCloseWithEsc) {
    app.quit();
  }
});

// --- First-run bay picker -------------------------------------------------

function createSetupWindow() {
  const window = new BrowserWindow({
    width: 720,
    height: 560,
    frame: true,
    resizable: false,
    title: "VISTA Bay Agent ?ㅼ젙",
    webPreferences: {
      preload: path.join(ROOT, "electron-preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  window.loadFile(path.join(ROOT, "renderer", "setup.html"));
  return window;
}

ipcMain.handle("get-bays", () => {
  return baysConfig.bays.map((bay) => ({
    bayCode: bay.bayCode,
    label: bay.label ?? bay.bayCode
  }));
});

ipcMain.handle("select-bay", (_event, bayCode) => {
  const exists = baysConfig.bays.some((bay) => bay.bayCode === bayCode);
  if (!exists) return { ok: false, message: "?????녿뒗 ??앹엯?덈떎." };

  saveSelectedBay(bayCode);
  config = loadConfig();
  log("Bay selected", { bayCode });

  if (setupWindow && !setupWindow.isDestroyed()) {
    setupWindow.destroy();
    setupWindow = null;
  }

  void startAgentLoop();
  return { ok: true };
});

function renderStandby() {
  try { renderStandbyWindows(); }
  catch (error) { logStandbyFailureOnce("render", error); }
}

function renderStandbyWindows() {
  if (!standbyState) return;
  const view = standbyState.view();
  const displays = screen.getAllDisplays();
  const gameDisplay = ud7Display ? screen.getDisplayMatching(ud7Display) : screen.getPrimaryDisplay();
  const both = [gameDisplay, ...displays.filter((item) => item.id !== gameDisplay.id)].slice(0, 2);
  const kind = view.escaped ? null : view.phase === "standby" ? "standby"
    : view.phase === "countdown" ? "countdown" : view.notice ? "notice" : null;
  const targets = kind === "notice" ? [gameDisplay] : kind ? both : [];
  const wanted = targets.map((display) => `${kind}:${display.id}`);
  for (const item of standbyWindows.filter((item) => !wanted.includes(item.key))) item.window.destroy();
  standbyWindows = standbyWindows.filter((item) => wanted.includes(item.key) && !item.window.isDestroyed());
  for (const display of targets) {
    const key = `${kind}:${display.id}`;
    let item = standbyWindows.find((entry) => entry.key === key);
    if (!item) {
      const b = display.bounds;
      const bounds = kind === "notice" ? { x: b.x + Math.round(b.width * .1), y: b.y + Math.round(b.height * .08),
        width: Math.round(b.width * .8), height: Math.min(250, Math.round(b.height * .35)) } : b;
      const window = new BrowserWindow({ ...bounds, frame: false, show: false, skipTaskbar: true,
        alwaysOnTop: true, fullscreenable: kind !== "notice", resizable: false, movable: false,
        transparent: kind === "countdown", focusable: kind !== "countdown",
        webPreferences: { preload: path.join(ROOT, "standby-preload.js"), contextIsolation: true, nodeIntegration: false } });
      window.setAlwaysOnTop(true, "screen-saver");
      if (kind === "countdown") window.setIgnoreMouseEvents(true, { forward: true });
      window.webContents.on("did-finish-load", () => {
        try {
        if (!window.isDestroyed()) {
          window.showInactive();
          if (kind === "standby") window.focus();
          renderStandby();
        }
        } catch (error) { logStandbyFailureOnce("window_load", error); }
      });
      void window.loadFile(path.join(ROOT, "screens", "standby.html"))
        .catch((error) => logStandbyFailureOnce("window_file", error));
      item = { key, window };
      standbyWindows.push(item);
    }
    if (!item.window.webContents.isLoading()) {
      const imagePath = config.standbyBackgroundImage;
      const imageUrl = imagePath && fs.existsSync(imagePath) ? pathToFileURL(imagePath).href : null;
      item.window.webContents.send("standby-state", { phase: view.phase, kind,
        countdownSeconds: view.countdownSeconds, imageUrl });
    }
  }
}

ipcMain.on?.("standby-input", (event) => {
  try {
  if (!standbyState || !standbyWindows.some((item) => item.window.webContents === event.sender)) return;
  const prior = standbyState.view().phase;
  standbyState.input();
  renderStandby();
  if (prior === "standby") {
    const usage = usageWindowMonitor.observe({ gameRunning: true, trigger: false, healthy: true });
    latestGameTelemetry = {
      ...(latestGameTelemetry ?? createGameTelemetry({ gameRunning: true, gameState: "unknown",
        roundStatus: "unknown", stateSource: "process", confidence: "low" })),
      usage
    };
    observeTransportChanges();
    agentTransport?.requestImmediate();
    void lobbyDetector?.focusGame().catch((error) => logStandbyFailureOnce("focus", error));
    void refreshGameTelemetry().catch((error) => logStandbyFailureOnce("telemetry", error));
  }
  } catch (error) { logStandbyFailureOnce("input", error); }
});
ipcMain.on?.("standby-dismiss", (event) => {
  try {
  if (!standbyState || !standbyWindows.some((item) => item.window.webContents === event.sender)) return;
  standbyState.dismissNotice(); renderStandby();
  } catch (error) { logStandbyFailureOnce("dismiss", error); }
});

function startStandby() {
  if (standbyTimer) clearInterval(standbyTimer);
  if (inputTimer) clearInterval(inputTimer);
  standbyState = createStandbyState({ usage: usageWindowMonitor });
  try {
    lobbyDetector = createGolfLobbyDetector({ helperSourcePath: path.join(ROOT, "golf-lobby-snapshot.ps1"),
      userDataPath: USER_DATA, points: config.lobbyPixelPoints, tolerance: config.lobbyPixelTolerance,
      onDiagnostic: (event) => {
        writeGameDiagnostic(event);
        if (event.event === "lobby_sample_failed" || event.event === "ud7_focus_failed")
          logStandbyFailureOnce(event.event, event.error);
      } });
  } catch (error) { logStandbyFailureOnce("lobby_setup", error); }
  globalShortcut.register("Control+Alt+Shift+F12", () => {
    try { standbyState.escape(); renderStandby(); log("Standby operator escape activated"); }
    catch (error) { logStandbyFailureOnce("escape", error); }
  });
  const inputReader = createWindowsInputReader({ helperSourcePath: path.join(ROOT, "golf-input-snapshot.ps1"), userDataPath: USER_DATA });
  inputTimer = setInterval(async () => {
    try {
    standbyState.clock();
    if (inputPollPending) { renderStandby(); return; }
    inputPollPending = true;
    try {
      const snap = await withTimeout(inputReader, 6000, "input sample");
      if (!snap) logStandbyFailureOnce("input_sample", "empty or invalid input sample");
      if (snap && Number.isSafeInteger(snap.inputTick)) {
        if (standbyState.view().phase === "countdown" && lastInputTick !== null && snap.inputTick !== lastInputTick) standbyState.input();
        lastInputTick = snap.inputTick;
      }
      renderStandby();
    } catch (error) { logStandbyFailureOnce("input_sample", error); }
    finally { inputPollPending = false; }
    } catch (error) { logStandbyFailureOnce("input_loop", error); }
  }, 1000);
  let samplePending = false;
  const sample = async () => {
    if (samplePending) return;
    samplePending = true;
    try {
      const result = lobbyDetector
        ? await withTimeout(() => lobbyDetector.sample(), 7000, "lobby sample")
        : { lobby: null, display: null };
      if (result.display) ud7Display = result.display;
      const previous = standbyState.view().phase;
      standbyState.tick(result.lobby);
      if (previous !== standbyState.view().phase) {
        void refreshGameTelemetry().catch((error) => logStandbyFailureOnce("telemetry", error));
      }
      renderStandby();
    } catch (error) { logStandbyFailureOnce("lobby_sample", error); }
    finally { samplePending = false; }
  };
  standbyTimer = setInterval(() => { void sample(); }, 30_000);
  void sample();
}

async function startAgentLoop() {
  agentTransport?.stop();
  lobbyIdleMonitor?.stop();
  lobbyIdleMonitor = null;
  cachedSession = null;
  agentTransport = createObserverTransport({ config, run: syncAgentTransport, onError: (error) => log("Agent transport failed", { error: error.message }) });
  golfUsageMonitor = null;
  usageWindowMonitor = config.usageMonitoringProfile
    ? createUsageWindowMonitor({
        filePath: path.join(USER_DATA, "usage-window.json"),
        bayCode: config.bayCode,
        durationMs: 60 * 60_000,
        windowPolicy: config.usageWindowPolicy,
        timezoneOffsetMinutes: 9 * 60,
        agentVersion: VERSION,
        onDiagnostic: (event) => log("Usage window state recovery", event),
        keepActiveAfterEnd: config.standbyScreenEnabled
      })
    : null;
  if (config.usageMonitoringProfile === "golf_input" && !config.standbyScreenEnabled) {
    // Filled in below once the start-screen detector exists; until then input starts use as before.
    let checkLobby = null;
    try {
      golfUsageMonitor = createGolfUsageMonitor({
        processNames: config.gameProcessNames,
        usageWindow: usageWindowMonitor,
        getSystemIdleTime: () => powerMonitor.getSystemIdleTime(),
        isLobby: () => (checkLobby ? checkLobby() : null)
      });
    } catch (error) {
      log("Golf usage observer unavailable", { error: error.message });
    }
    if (golfUsageMonitor && config.gameMonitoringEnabled) {
      try {
        const detector = createGolfLobbyDetector({ helperSourcePath: path.join(ROOT, "golf-lobby-snapshot.ps1"),
          userDataPath: USER_DATA, points: config.lobbyPixelPoints, tolerance: config.lobbyPixelTolerance,
          onDiagnostic: writeGameDiagnostic });
        lobbyDetector = detector;
        checkLobby = async () => (await detector.sample()).lobby;
        lobbyIdleMonitor = createGolfLobbyIdleMonitor({ usageWindow: usageWindowMonitor,
          sample: async () => {
            const result = await lobbyDetector.sample();
            if (result.lobby === null) throw new Error("lobby snapshot unavailable");
            return result;
          },
          onFailure: (error) => log("Lobby idle sample failed", { error: error.message }),
          onEnd: () => {
            latestGameTelemetry = { ...latestGameTelemetry,
              usage: usageWindowMonitor.observe({ gameRunning: true, trigger: false, healthy: true }) };
            observeTransportChanges();
            agentTransport?.requestImmediate();
          } });
        lobbyIdleMonitor.start();
      } catch (error) { log("Lobby idle observer unavailable", { error: error.message }); }
    }
  }
  roundEventOutbox = createRoundEventOutbox({ filePath: ROUND_OUTBOX_PATH, bayCode: config.bayCode,
    onDiagnostic: (event) => log("Round event outbox recovery", event) });
  roundReportOutbox = config.roundCountingEnabled
    ? createRoundReportOutbox({ filePath: ROUND_REPORT_OUTBOX_PATH, bayCode: config.bayCode })
    : null;
  roundLedger = config.roundCountingEnabled
    ? createRoundLedger({
        filePath: ROUND_LEDGER_PATH,
        agentVersion: VERSION,
        onReport: (report) => {
          roundReportOutbox.enqueue(report);
          observeTransportChanges();
        }
      })
    : null;
  gameLogLocator = createGameLogLocator({
    logFile: config.gameStateLogFile,
    patterns: config.gameStateLogPatterns
  });
  screenGolfMonitor = createScreenGolfMonitor({
    logFile: config.gameStateLogFile,
    locator: gameLogLocator,
    onDiagnostic: writeGameDiagnostic,
    onRoundEnded: (event) => {
      try {
        roundEventOutbox.enqueue({ ...event, agentVersion: VERSION });
        observeTransportChanges();
        log("Regular game returned to lobby", { eventId: event.eventId, roundId: event.roundId });
      } catch (error) {
        log("Round event could not be persisted", { error: error.message });
      }
    }
  });
  screenHoleDetector = config.gameHoleDetectionEnabled
    ? createScreenHoleDetector({
        desktopCapturer,
        userDataPath: USER_DATA,
        helperSourcePath: path.join(ROOT, "hole-ocr.ps1"),
        exactSourceName: config.gameCaptureSourceName,
        roi: config.gameHoleRoi,
        allowDigitsOnly: config.gameHoleAllowDigitsOnlyInRoi,
        confirmationCount: config.gameHoleConfirmationCount,
        sampleWindow: config.gameHoleSampleWindow,
        sampleWindowMs: config.gameHoleSampleWindowSeconds * 1000,
        staleAfterMs: config.gameHoleStaleSeconds * 1000,
        layoutVersion: config.gameHoleLayoutVersion,
        onDiagnostic: writeGameDiagnostic
      })
    : null;
  if (gameTelemetryTimer) clearInterval(gameTelemetryTimer);
  if (pollTimer) clearInterval(pollTimer);
  ({ pollTimer, telemetryTimer: gameTelemetryTimer } = startAgentLoopRuntime({
    tick, refreshTelemetry: refreshGameTelemetry,
    startDiagnostics: startGameLogDiagnostics,
    startStandby: config.standbyScreenEnabled && usageWindowMonitor ? startStandby : null,
    pollIntervalMs: Math.max(1, config.pollIntervalSeconds) * 1000,
    telemetryIntervalMs: config.gameTelemetryIntervalSeconds * 1000,
    onError: (kind, error) => kind === "standby"
      ? logStandbyFailureOnce("setup", error)
      : log("Agent loop task failed", { kind, error: error.message })
  }));
}

app.whenReady().then(async () => {
  USER_DATA = app.getPath("userData");
  USER_CONFIG_PATH = path.join(USER_DATA, "agent.config.json");
  LOG_DIR = path.join(USER_DATA, "logs");
  ROUND_OUTBOX_PATH = path.join(USER_DATA, "round-event-outbox-v1.json");
  ROUND_LEDGER_PATH = path.join(USER_DATA, "round-ledger-v1.json");
  ROUND_REPORT_OUTBOX_PATH = path.join(USER_DATA, "round-report-outbox-v1.json");

  baysConfig = loadBaysConfig();
  config = loadConfig();

  if (!config) {
    log("No bay selected yet, opening setup window");
    setupWindow = createSetupWindow();
    return;
  }

  apiBaseSwitch = createApiBaseSwitch({
    userDataPath: USER_DATA,
    configuredBaseUrl: config.apiBaseUrl,
    onChange: (baseUrl) => { config.apiBaseUrl = baseUrl; },
    onRevert: ({ restored }) => log("API base reverted after sustained poll failures", { restored })
  });
  config.apiBaseUrl = apiBaseSwitch.current();

  log("VISTA Electron Agent started", {
    agentId: config.agentId,
    bayCode: config.bayCode,
    pcName: config.pcName,
    sessionSource: config.sessionSource
  });

  await startAgentLoop();
});

app.on("window-all-closed", () => {
  // Keep the agent process alive. The window is recreated whenever the mode changes.
  // Exception: if we are still in setup (no bay chosen) and the user closes it, quit.
  if (!config) {
    app.quit();
  }
});

app.on("before-quit", () => {
  lobbyIdleMonitor?.stop();
  globalShortcut?.unregisterAll();
  if (standbyTimer) clearInterval(standbyTimer);
  if (inputTimer) clearInterval(inputTimer);
  agentTransport?.stop();
  if (pollTimer) clearInterval(pollTimer);
  if (gameLogProbeTimer) clearInterval(gameLogProbeTimer);
  if (gameTelemetryTimer) clearInterval(gameTelemetryTimer);
});
