/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

const DEFAULT_POINTS = [
  { x: .18, y: .60, rgb: [230, 40, 50] },
  { x: .33, y: .60, rgb: [250, 130, 50] },
  { x: .48, y: .60, rgb: [215, 165, 20] },
  { x: .66, y: .60, rgb: [120, 190, 80] },
  { x: .81, y: .60, rgb: [40, 180, 220] },
  { x: .08, y: .85, rgb: [20, 70, 150] }
];
function createGolfLobbyDetector({ helperSourcePath, userDataPath, points = DEFAULT_POINTS,
  tolerance = 55, onDiagnostic = () => {} }) {
  const helperPath = path.join(userDataPath, "golf-lobby-snapshot.ps1");
  fs.copyFileSync(helperSourcePath, helperPath);
  const configured = Array.isArray(points) && points.length === 6 && points.every((p) =>
    Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 &&
    Array.isArray(p.rgb) && p.rgb.length === 3 && p.rgb.every((v) => Number.isInteger(v) && v >= 0 && v <= 255))
    ? points : DEFAULT_POINTS;
  const limit = Number.isFinite(tolerance) ? Math.max(0, Math.min(255, tolerance)) : 55;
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
