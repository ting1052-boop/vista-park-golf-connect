/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");

function validApiBaseUrl(value) {
  if (typeof value !== "string" || value !== value.trim()) return null;
  if (!/^https:\/\/[^/?#\\@]+\/?$/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function createApiBaseSwitch({ userDataPath, configuredBaseUrl, onChange = () => {}, onRevert = () => {},
  now = Date.now, failureWindowMs = 10 * 60_000, retryBlockMs = 6 * 60 * 60_000 }) {
  const filePath = path.join(userDataPath, "api-base-switch.json");
  const configured = validApiBaseUrl(configuredBaseUrl);
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(filePath, "utf8")); } catch { /* no valid persisted hint */ }
  // Precedence: persisted authenticated server hint > local shared.apiBaseUrl > shipped default.
  // A server switch retains the previous known-good base. A failed candidate reverts after
  // ten minutes of failed polls; the reverted base is persisted across Agent restarts.
  let current = validApiBaseUrl(saved?.apiBaseUrl) || configured || configuredBaseUrl;
  let fallback = validApiBaseUrl(saved?.fallbackApiBaseUrl) || configured || null;
  let pending = null;
  let firstFailureAt = null;
  // After a revert, ignore hints for the base that just failed for a while. Otherwise a server
  // that keeps sending the hint makes the Agent go offline for ten minutes again and again.
  let blocked = null;

  function persist() {
    const temp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ apiBaseUrl: current, fallbackApiBaseUrl: fallback }), "utf8");
    try { fs.renameSync(temp, filePath); }
    catch (error) { try { fs.unlinkSync(temp); } catch {} throw error; }
  }

  return {
    current: () => current,
    // Caller invokes this only for HTTP-successful, authenticated session/heartbeat JSON.
    acceptHint(value) {
      const next = validApiBaseUrl(value);
      if (blocked && next === blocked.url && now() < blocked.until) return;
      if (next && next !== current) pending = next;
    },
    pollSucceeded() {
      firstFailureAt = null;
      if (!pending || pending === current) { pending = null; return; }
      const previous = current;
      current = pending;
      fallback = previous;
      pending = null;
      try { persist(); } catch { current = previous; return; }
      onChange(current);
    },
    pollFailed() {
      pending = null;
      if (!fallback || fallback === current) return;
      if (firstFailureAt === null) firstFailureAt = now();
      if (now() - firstFailureAt < failureWindowMs) return;
      const failed = current;
      current = fallback;
      fallback = configured && configured !== current ? configured : null;
      firstFailureAt = null;
      blocked = { url: failed, until: now() + retryBlockMs };
      try { persist(); } catch { /* current process still reverts */ }
      onRevert({ failed, restored: current });
      onChange(current);
    }
  };
}

module.exports = { validApiBaseUrl, createApiBaseSwitch };
