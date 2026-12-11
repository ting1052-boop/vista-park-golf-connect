/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

// UD7 lobby (Songdo golf 7, 1280x800): the red/orange/yellow/green cards at 70% height, plus the dark-blue
// background top right. A card is either lit (colour background, white golfer) or unlit (white background,
// colour golfer) — golf 7 showed both (2026-12-09 lit, 2026-12-11 red/green unlit). So each card is scanned
// across most of its width from its centre: the colour sits on the left when unlit and on the right when lit.
// The fifth "이어하기" card is left out: it only lights up after a stroke round.
const DEFAULT_POINTS = [
  { x: 0.187, y: 0.7, rgb: [234, 50, 58] },
  { x: 0.336, y: 0.7, rgb: [255, 124, 48] },
  { x: 0.484, y: 0.7, rgb: [217, 162, 5] },
  { x: 0.663, y: 0.7, rgb: [119, 192, 80] },
  { x: 34 / 37, y: 5 / 21, rgb: [20, 67, 125] }
];
// ±5% of the width = 9 samples about 16px apart across a 158px card (1280 wide).
const DEFAULT_SPREAD = 0.05;
// A point matches when any of its sampled pixels is within tolerance of the expected colour.
function pointMatches(samples, rgb, limit) {
  return (Array.isArray(samples) ? samples : [samples]).some((color) => color && ["r", "g", "b"].every((channel, c) =>
    Number.isInteger(color[channel]) && Math.abs(color[channel] - rgb[c]) <= limit));
}
function createGolfLobbyDetector({ helperSourcePath, userDataPath, points = DEFAULT_POINTS,
  tolerance = 45, spread = DEFAULT_SPREAD, onDiagnostic = () => {} }) {
  const helperPath = path.join(userDataPath, "golf-lobby-snapshot.ps1");
  fs.copyFileSync(helperSourcePath, helperPath);
  const configured = Array.isArray(points) && points.length >= 3 && points.every((p) =>
    Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 &&
    Array.isArray(p.rgb) && p.rgb.length === 3 && p.rgb.every((v) => Number.isInteger(v) && v >= 0 && v <= 255))
    ? points : DEFAULT_POINTS;
  const limit = Number.isFinite(tolerance) ? Math.max(0, Math.min(255, tolerance)) : 45;
  function run(args) { return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helperPath, ...args],
      { windowsHide: true, timeout: 5000, maxBuffer: 8192 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  }); }
  return {
    async sample() {
      try {
        const raw = JSON.parse(await run(["-PointsJson", JSON.stringify(configured.map(({ x, y }) => ({ x, y }))),
          "-Spread", String(Number.isFinite(spread) ? spread : DEFAULT_SPREAD)]));
        if (!Array.isArray(raw.colors) || raw.colors.length !== configured.length) throw new Error("invalid_pixel_count");
        const matched = raw.colors.map((samples, index) => pointMatches(samples, configured[index].rgb, limit));
        const lobby = matched.every(Boolean);
        onDiagnostic({ event: "lobby_pixels", matched, centers: raw.colors.map((s) => Array.isArray(s) ? s[Math.floor(s.length / 2)] : s),
          display: raw.display, lobby, tolerance: limit });
        return { lobby, display: raw.display };
      } catch (error) {
        onDiagnostic({ event: "lobby_sample_failed", error: error.message });
        return { lobby: null, display: null };
      }
    },
    focusGame() { return run(["-Focus"]).catch((error) => onDiagnostic({ event: "ud7_focus_failed", error: error.message })); }
  };
}
module.exports = { createGolfLobbyDetector, DEFAULT_POINTS, pointMatches };
