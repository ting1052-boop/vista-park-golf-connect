/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const test = require("node:test");
const { startAgentLoopRuntime } = require("./agent-loop-runtime");

for (const failure of ["hanging", "throwing"]) {
  test(`standby ${failure} sample cannot stop transport heartbeats`, async () => {
    const timers = [];
    const errors = [];
    let ticks = 0;
    let heartbeats = 0;
    const sample = failure === "hanging"
      ? () => new Promise(() => {})
      : () => { throw new Error("lobby sample failed"); };
    startAgentLoopRuntime({
      tick: async () => { ticks += 1; heartbeats += 1; },
      refreshTelemetry: () => {},
      startStandby: sample,
      pollIntervalMs: 300_000,
      telemetryIntervalMs: 30_000,
      schedule: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
      onError: (kind, error) => errors.push([kind, error.message])
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ticks, 1);
    assert.equal(heartbeats, 1);
    assert.ok(timers.some((timer) => timer.delay === 300_000));
    timers.find((timer) => timer.delay === 300_000).fn();
    await Promise.resolve();
    assert.equal(ticks, 2);
    assert.equal(heartbeats, 2);
    assert.deepEqual(errors, failure === "throwing" ? [["standby", "lobby sample failed"]] : []);
  });
}
