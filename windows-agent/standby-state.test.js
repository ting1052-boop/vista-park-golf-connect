/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const { createUsageWindowMonitor } = require("./usage-window-monitor");
const { createStandbyState } = require("./standby-state");

let time = Date.parse("2026-12-07T00:00:00.000Z");
let id = 0;
const usage = createUsageWindowMonitor({ bayCode: "SD-R-07", now: () => time,
  createId: () => `test-${++id}`, keepActiveAfterEnd: true });
const state = createStandbyState({ usage, now: () => time });
let lobby = false;
const detector = { sample: () => lobby };
const tick = () => state.tick(detector.sample());

assert.equal(state.view().phase, "standby");
state.input();
assert.equal(state.view().phase, "active");
assert.equal(usage.listEvents()[0].eventType, "usage_started");
const startedAt = usage.active().startedAt;
time += 60 * 60_000;
tick();
assert.equal(state.view().notice, true);
assert.equal(state.view().overtime, true);
assert.equal(state.view().phase, "active");
assert.equal(usage.active().startedAt, startedAt);
assert.equal(usage.listEvents().length, 1);
time += 30_000; tick();
assert.equal(state.view().notice, false);
lobby = true; tick();
time += 9 * 60_000; tick();
assert.equal(state.view().phase, "active");
time += 60_000; tick();
assert.equal(state.view().phase, "countdown");
time += 15_000; state.input();
assert.equal(state.view().phase, "active");
tick();
time += 9 * 60_000; tick();
assert.equal(state.view().phase, "active", "input restarts the lobby timer");
time += 60_000; tick();
assert.equal(state.view().phase, "countdown");
time += 30_000; tick();
assert.equal(state.view().phase, "standby");
assert.equal(usage.listEvents()[1].eventType, "usage_ended");
assert.equal(usage.listEvents()[1].endReason, "lobby_idle");

state.input();
lobby = true; tick();
time += 5 * 60_000; lobby = null; tick();
time += 5 * 60_000; lobby = true; tick();
assert.equal(state.view().phase, "active", "failed sample breaks continuous detection");
state.escape();
assert.equal(state.view().escaped, true);
console.log("Standby state tests passed");
