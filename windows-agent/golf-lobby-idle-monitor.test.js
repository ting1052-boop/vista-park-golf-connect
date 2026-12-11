/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createGolfLobbyIdleMonitor } = require("./golf-lobby-idle-monitor");
const { DEFAULT_POINTS, pointMatches } = require("./golf-lobby-detector");

test("lobby points use only the three left cards and tolerate a white silhouette pixel", () => {
  assert.equal(DEFAULT_POINTS.length, 4);
  assert.ok(!DEFAULT_POINTS.some((p) => ["35,186,225", "119,192,80"].includes(p.rgb.join())));
  const white = { r: 255, g: 255, b: 255 };
  const red = { r: 233, g: 50, b: 56 };
  assert.equal(pointMatches([white, white, red], [233, 50, 56], 45), true);
  assert.equal(pointMatches([white, white, white], [233, 50, 56], 45), false);
  // golf 7 field reading 2026-12-09: a single sample (old helper output) still works
  assert.equal(pointMatches({ r: 255, g: 124, b: 49 }, [255, 124, 48], 45), true);
});

function harness(sample) {
  let active = { usageId: "visit-1" };
  const ends = [];
  const usageWindow = {
    active: () => active,
    end: (reason) => { ends.push(reason); active = null; return true; }
  };
  const monitor = createGolfLobbyIdleMonitor({ usageWindow, sample, timeoutMs: 20 });
  return { monitor, ends, activate: () => { active = { usageId: "visit-2" }; }, deactivate: () => { active = null; } };
}

test("three consecutive lobby samples end the active window once", async () => {
  const { monitor, ends, activate } = harness(async () => ({ lobby: true }));
  monitor.setGameRunning(true);
  for (let i = 0; i < 2; i++) await monitor.tick();
  assert.deepEqual(ends, []);
  await monitor.tick();
  assert.deepEqual(ends, ["lobby_idle"]);
  await monitor.tick();
  assert.equal(ends.length, 1);
  activate();
  await monitor.tick();
  assert.equal(ends.length, 1, "a new visit starts with a fresh streak");
});

test("a non-lobby sample resets the streak", async () => {
  let count = 0;
  const { monitor, ends } = harness(async () => ({ lobby: ++count !== 3 }));
  monitor.setGameRunning(true);
  // lobby, lobby, NOT lobby (reset), lobby, lobby -> still 2 in a row
  for (let i = 0; i < 5; i++) await monitor.tick();
  assert.deepEqual(ends, []);
  await monitor.tick();
  assert.deepEqual(ends, ["lobby_idle"]);
});

test("no sampling during the first 30 minutes of a visit", async () => {
  let calls = 0;
  let clock = Date.parse("2026-12-08T10:00:00Z");
  const active = { usageId: "visit", startedAt: "2026-12-08T10:00:00Z" };
  const monitor = createGolfLobbyIdleMonitor({
    usageWindow: { active: () => active, end: () => true },
    sample: async () => { calls++; return { lobby: true }; },
    timeoutMs: 20, now: () => clock
  });
  monitor.setGameRunning(true);
  clock += 29 * 60_000; await monitor.tick();
  assert.equal(calls, 0);
  clock += 2 * 60_000; await monitor.tick();
  assert.equal(calls, 1);
});

test("a restart right after a timed-out visit is checked immediately", async () => {
  let calls = 0;
  const clock = Date.parse("2026-12-08T10:00:00Z");
  const active = { usageId: "tap-exit", startedAt: "2026-12-08T10:00:00Z", continuation: true };
  const monitor = createGolfLobbyIdleMonitor({
    usageWindow: { active: () => active, end: () => true },
    sample: async () => { calls++; return { lobby: true }; },
    timeoutMs: 20, now: () => clock
  });
  monitor.setGameRunning(true);
  await monitor.tick();
  assert.equal(calls, 1);
});

test("inactive or stopped UD7 does not sample", async () => {
  let calls = 0;
  const { monitor, deactivate } = harness(async () => { calls++; return { lobby: true }; });
  await monitor.tick();
  monitor.setGameRunning(true);
  deactivate();
  for (let i = 0; i < 10; i++) await monitor.tick();
  assert.equal(calls, 0);
  monitor.setGameRunning(false);
  await monitor.tick();
  assert.equal(calls, 0);
});

test("a hung sample times out without holding the next agent work", async () => {
  const { monitor, ends } = harness(() => new Promise(() => {}));
  monitor.setGameRunning(true);
  const started = Date.now();
  await monitor.tick();
  assert.ok(Date.now() - started < 500);
  assert.deepEqual(ends, []);
  monitor.setGameRunning(false);
  await monitor.tick();
});
