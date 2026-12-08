/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

const DEFAULT_POINTS = [
  { x: 6 / 37, y: 12 / 21, rgb: [233, 50, 56] },
  { x: 13 / 37, y: 12 / 21, rgb: [255, 124, 48] },
  { x: 19 / 37, y: 12 / 21, rgb: [217, 162, 5] },
  { x: 24 / 37, y: 12 / 21, rgb: [117, 192, 79] },
  { x: 29 / 37, y: 12 / 21, rgb: [35, 186, 225] },
  { x: 34 / 37, y: 5 / 21, rgb: [20, 67, 125] }
];
function createGolfLobbyDetector({ helperSourcePath, userDataPath, points = DEFAULT_POINTS,
  tolerance = 45, onDiagnostic = () => {} }) {
  const helperPath = path.join(userDataPath, "golf-lobby-snapshot.ps1");
  fs.copyFileSync(helperSourcePath, helperPath);
  const configured = Array.isArray(points) && points.length === 6 && points.every((p) =>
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
        const raw = JSON.parse(await run(["-PointsJson", JSON.stringify(configured.map(({ x, y }) => ({ x, y })))]));
        if (!Array.isArray(raw.colors) || raw.colors.length !== 6) throw new Error("invalid_pixel_count");
        const lobby = raw.colors.every((color, index) =>
          ["r", "g", "b"].every((channel, c) => Number.isInteger(color[channel]) &&
            Math.abs(color[channel] - configured[index].rgb[c]) <= limit));
        onDiagnostic({ event: "lobby_pixels", colors: raw.colors, display: raw.display, lobby, tolerance: limit });
        return { lobby, display: raw.display };
      } catch (error) {
        onDiagnostic({ event: "lobby_sample_failed", error: error.message });
        return { lobby: null, display: null };
      }
    },
    focusGame() { return run(["-Focus"]).catch((error) => onDiagnostic({ event: "ud7_focus_failed", error: error.message })); }
  };
}
module.exports = { createGolfLobbyDetector, DEFAULT_POINTS };
