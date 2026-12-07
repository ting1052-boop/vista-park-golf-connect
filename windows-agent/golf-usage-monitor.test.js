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
  assert.equal(resolveGolfUsageConfig({ bayCode: "SD-R-01" }).enabled, true);
  assert.equal(resolveGolfUsageConfig({ bayCode: "VISTA-XII:A-07" }).enabled, true);
  assert.equal(resolveGolfUsageConfig({ bayCode: "SD-P-01", gameMonitoringEnabled: true }).profile, "park_log");
  assert.equal(resolveGolfUsageConfig({ bayCode: "A-02" }).enabled, false);
  console.log("Golf usage monitor tests passed");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
