/* eslint-disable @typescript-eslint/no-require-imports */
const { createUsageWindowMonitor } = require("./usage-window-monitor");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

function resolveGolfUsageConfig(config) {
  const bayCode = String(config.bayCode || "");
  const songdoPark = /(?:^|:)SD-P-0[12]$/i.test(bayCode) || /(?:^|:)P-0[12]$/i.test(bayCode) && /VISTA-XII/i.test(bayCode);
  const songdoGolf = /(?:^|:)SD-R-0[1-7]$/i.test(bayCode) ||
    /(?:^|:)A-0[1-7]$/i.test(bayCode) && /VISTA-XII/i.test(bayCode);
  if (songdoPark) {
    return {
      enabled: config.usageMonitoringEnabled !== false && config.gameMonitoringEnabled !== false,
      profile: "park_log",
      processNames: Array.isArray(config.gameProcessNames) && config.gameProcessNames.length
        ? config.gameProcessNames : ["ScreenGolf.exe"],
      durationMs: 60 * 60_000
    };
  }
  return {
    enabled: config.golfUsageMonitoringEnabled === true ||
      (config.golfUsageMonitoringEnabled !== false && songdoGolf),
    profile: "golf_input",
    processNames: Array.isArray(config.golfUsageProcessNames) && config.golfUsageProcessNames.length
      ? config.golfUsageProcessNames : ["UD7.exe"], // ParOnGolfV5 is the always-on kiosk analysis app, not the game (Songdo field check 2026-12-08)
    durationMs: 60 * 60_000
  };
}

// Owner decision 2026-12-13: input alone does not start a session while UD7 shows its start screen
// (staff or remote support touching the PC). Input is held for up to PENDING_MS; the session starts once
// the screen leaves the start screen (the customer picked a card). If the screen check fails, start as before.
const PENDING_MS = 2 * 60_000;

function createGolfUsageMonitor({ durationMs = 60 * 60_000, getSystemIdleTime, now = Date.now, usageWindow = null,
  isLobby = null }) {
  const windowMonitor = usageWindow || createUsageWindowMonitor({
    bayCode: "memory",
    durationMs,
    now,
    agentVersion: "test"
  });
  let previousInputMoment = null;
  let pendingInput = null;
  return {
    async observe(gameRunning) {
      const time = now();
      if (gameRunning !== true) {
        previousInputMoment = null;
        pendingInput = null;
        return windowMonitor.observe({ gameRunning, trigger: false, healthy: gameRunning === false, observedMs: time });
      }
      let idleSeconds;
      try { idleSeconds = getSystemIdleTime(); } catch { idleSeconds = null; }
      // A failed idle sample does not make the working game-process check unhealthy.
      if (!Number.isFinite(idleSeconds) || idleSeconds < 0) {
        return windowMonitor.observe({ gameRunning, trigger: false, healthy: true, observedMs: time });
      }
      const inputMoment = time - Math.floor(idleSeconds) * 1000;
      // Idle time is rounded to seconds; allow for that rounding between polls.
      let targetInput = previousInputMoment !== null && inputMoment - previousInputMoment > 1500;
      previousInputMoment = inputMoment;
      let lastInput = targetInput ? inputMoment : null;
      if (isLobby && !windowMonitor.active()) {
        if (targetInput) pendingInput = inputMoment;
        if (pendingInput !== null && time - pendingInput > PENDING_MS) pendingInput = null;
        if (pendingInput !== null) {
          let lobby = null;
          try { lobby = await isLobby(); } catch { lobby = null; }
          if (lobby === true) {
            targetInput = false; lastInput = null;
          } else {
            targetInput = true; lastInput = pendingInput; pendingInput = null;
          }
        }
      } else {
        pendingInput = null;
      }
      return windowMonitor.observe({
        gameRunning,
        trigger: targetInput,
        healthy: true,
        source: "foreground_input",
        confidence: "medium",
        lastInputAt: lastInput,
        observedMs: time
      });
    }
  };
}

// Legacy standby experiment still uses the snapshot helper when explicitly enabled.
function createWindowsInputReader({ helperSourcePath, userDataPath }) {
  const helperPath = path.join(userDataPath, "golf-input-snapshot.ps1");
  fs.copyFileSync(helperSourcePath, helperPath);
  return () => new Promise((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helperPath],
      { windowsHide: true, timeout: 4000, maxBuffer: 16 * 1024 }, (error, stdout) => {
        if (error) return resolve(null);
        try { resolve(JSON.parse(stdout.trim())); } catch { resolve(null); }
      });
  });
}

module.exports = { resolveGolfUsageConfig, createGolfUsageMonitor, createWindowsInputReader };
