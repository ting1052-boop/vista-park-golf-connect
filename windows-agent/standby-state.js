// The detector supplies true/false/null; null is a failed sample and cannot advance leave detection.
function createStandbyState({ usage, now = Date.now, lobbyMs = 10 * 60_000, countdownMs = 30_000 }) {
  let phase = usage.active() ? "active" : "standby";
  let lobbySince = null;
  let countdownAt = null;
  let noticeAt = null;
  let noticeShown = Boolean(usage.active()?.noticeShown);
  let escapeUntil = 0;

  function view() {
    const active = usage.active();
    const time = now();
    return { phase, active, overtime: Boolean(active && time >= Date.parse(active.endsAt)),
      countdownSeconds: countdownAt === null ? null : Math.max(0, Math.ceil((countdownAt + countdownMs - time) / 1000)),
      notice: noticeAt !== null && time < noticeAt + 30_000,
      escaped: time < escapeUntil };
  }
  function start() {
    if (phase !== "standby" || now() < escapeUntil) return view();
    usage.observe({ gameRunning: true, healthy: true, trigger: true,
      source: "foreground_input", confidence: "high", lastInputAt: now(), observedMs: now() });
    if (usage.active()) { phase = "active"; lobbySince = null; noticeShown = false; }
    return view();
  }
  function input() {
    if (phase === "standby") return start();
    if (phase === "countdown") { phase = "active"; countdownAt = null; lobbySince = null; }
    return view();
  }
  function escape() {
    escapeUntil = now() + 10 * 60_000;
    if (phase === "countdown") { phase = "active"; countdownAt = null; lobbySince = null; }
    return view();
  }
  function dismissNotice() { noticeAt = null; return view(); }
  function clock() {
    const time = now();
    const active = usage.active();
    if (!active && phase !== "standby") { phase = "standby"; lobbySince = null; countdownAt = null; noticeAt = null; }
    if (active && !noticeShown && time >= Date.parse(active.endsAt)) {
      noticeShown = true;
      noticeAt = time;
    }
    if (noticeAt !== null && time >= noticeAt + 30_000) noticeAt = null;
    return view();
  }
  function tick(lobby) {
    clock();
    const time = now();
    if (time < escapeUntil) { lobbySince = null; return view(); }
    if (phase === "active") {
      if (lobby === true) {
        if (lobbySince === null) lobbySince = time;
        if (time - lobbySince >= lobbyMs) { phase = "countdown"; countdownAt = time; }
      } else { lobbySince = null; }
    } else if (phase === "countdown") {
      if (lobby !== true) { phase = "active"; countdownAt = null; lobbySince = null; }
      else if (time - countdownAt >= countdownMs) {
        usage.end("lobby_idle");
        phase = "standby"; lobbySince = null; countdownAt = null; noticeAt = null;
      }
    }
    return view();
  }
  return { view, start, input, escape, dismissNotice, clock, tick };
}
module.exports = { createStandbyState };
