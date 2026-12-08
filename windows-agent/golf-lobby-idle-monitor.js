/* eslint-disable @typescript-eslint/no-require-imports */
// Owner decision 2026-12-08: a session always plays at least 30 minutes, so do not sample then.
// After 30 minutes check every 2 minutes; 3 consecutive lobby samples (about 5 minutes) = customer left.
const SKIP_FIRST_MS = 30 * 60_000;
const LOBBY_STREAK_TO_END = 3;

function createGolfLobbyIdleMonitor({ usageWindow, sample, onEnd = () => {}, onFailure = () => {},
  intervalMs = 2 * 60_000, timeoutMs = 7_000, schedule = setInterval, cancel = clearInterval, now = Date.now }) {
  let gameRunning = false;
  let streak = 0;
  let pending = false;
  let failureLogged = false;
  let timer = null;
  let lastUsageId = null;

  function setGameRunning(value) {
    gameRunning = value === true;
    if (!gameRunning) { streak = 0; lastUsageId = null; }
  }

  async function tick() {
    const active = usageWindow.active();
    if (pending || !gameRunning || !active) {
      if (!active) { streak = 0; lastUsageId = null; }
      return;
    }
    if (active.usageId !== lastUsageId) { streak = 0; lastUsageId = active.usageId; }
    const startedMs = Date.parse(active.startedAt ?? "");
    if (!active.continuation && Number.isFinite(startedMs) && now() - startedMs < SKIP_FIRST_MS) return;
    pending = true;
    let timeout;
    try {
      const result = await Promise.race([
        Promise.resolve().then(sample),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("lobby sample timeout")), timeoutMs); })
      ]);
      if (!gameRunning || usageWindow.active()?.usageId !== active.usageId) { streak = 0; return; }
      failureLogged = false;
      streak = result?.lobby === true ? streak + 1 : 0;
      if (streak >= LOBBY_STREAK_TO_END) {
        streak = 0;
        if (usageWindow.end("lobby_idle")) onEnd();
      }
    } catch (error) {
      streak = 0;
      if (!failureLogged) { failureLogged = true; onFailure(error); }
    } finally {
      clearTimeout(timeout);
      pending = false;
    }
  }

  function start() {
    if (!timer) timer = schedule(() => { void tick(); }, intervalMs);
  }
  function stop() {
    if (timer) cancel(timer);
    timer = null;
  }
  return { start, stop, tick, setGameRunning };
}

module.exports = { createGolfLobbyIdleMonitor };
