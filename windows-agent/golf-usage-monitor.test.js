/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const { createGolfUsageMonitor, resolveGolfUsageConfig } = require("./golf-usage-monitor");

async function main() {
  let time = 1_000_000;
  let idle = 100;
  const monitor = createGolfUsageMonitor({ getSystemIdleTime: () => idle, now: () => time });
  assert.equal((await monitor.observe(true)).state, "awaiting_input");
  time += 5000; idle += 5;
  assert.equal((await monitor.observe(true)).state, "awaiting_input", "elapsed idle time is not new input");
  time += 5000; idle = 0;
  const active = await monitor.observe(true);
  assert.equal(active.state, "active", "input in the analysis kiosk starts golf use");
  time += 30 * 60_000; idle += 30 * 60;
  assert.equal((await monitor.observe(true)).endsAt, active.endsAt);
  time += 30 * 60_000; idle += 30 * 60;
  assert.equal((await monitor.observe(true)).state, "awaiting_input");
  time += 5000; idle = 0;
  assert.equal((await monitor.observe(true)).state, "active");
  const failure = createGolfUsageMonitor({ getSystemIdleTime: () => { throw new Error("idle failed"); }, now: () => time });
  assert.equal((await failure.observe(true)).state, "awaiting_input", "idle API failure keeps working process check healthy");
  assert.equal((await monitor.observe(false)).state, "awaiting_input");
  // Owner 2026-12-13: input on the UD7 start screen waits until the screen leaves it.
  let lobby = true;
  let lobbyChecks = 0;
  const gated = createGolfUsageMonitor({ getSystemIdleTime: () => idle, now: () => time,
    isLobby: async () => { lobbyChecks += 1; return lobby; } });
  idle = 100; await gated.observe(true);
  time += 5000; idle = 0;
  const inputAt = time;
  assert.equal((await gated.observe(true)).state, "awaiting_input", "input on the start screen does not start use");
  time += 10_000; idle = 10; lobby = false;
  const started = await gated.observe(true);
  assert.equal(started.state, "active", "leaving the start screen after input starts use");
  assert.equal(started.lastInputAt, new Date(inputAt).toISOString());
  const checksWhileActive = lobbyChecks;
  time += 10_000; idle = 0;
  await gated.observe(true);
  assert.equal(lobbyChecks, checksWhileActive, "no screen check while a session is running");

  const touched = createGolfUsageMonitor({ getSystemIdleTime: () => idle, now: () => time, isLobby: async () => true });
  idle = 100; await touched.observe(true);
  time += 5000; idle = 0;
  assert.equal((await touched.observe(true)).state, "awaiting_input");
  time += 3 * 60_000; idle = 180;
  assert.equal((await touched.observe(true)).state, "awaiting_input", "a touch that never leaves the start screen expires");

  const broken = createGolfUsageMonitor({ getSystemIdleTime: () => idle, now: () => time,
    isLobby: async () => { throw new Error("snapshot failed"); } });
  idle = 100; await broken.observe(true);
  time += 5000; idle = 0;
  assert.equal((await broken.observe(true)).state, "active", "a failed screen check starts use as before");

  assert.equal(resolveGolfUsageConfig({ bayCode: "SD-R-01" }).enabled, true);
  assert.equal(resolveGolfUsageConfig({ bayCode: "VISTA-XII:A-07" }).enabled, true);
  assert.equal(resolveGolfUsageConfig({ bayCode: "SD-P-01", gameMonitoringEnabled: true }).profile, "park_log");
  assert.equal(resolveGolfUsageConfig({ bayCode: "A-02" }).enabled, false);
  console.log("Golf usage monitor tests passed");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
