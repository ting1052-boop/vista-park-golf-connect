import assert from "node:assert/strict";
import test from "node:test";
import { normalizeGameTelemetry } from "./game-telemetry.ts";

const now = new Date("2026-12-08T14:50:00Z");
const telemetry = (lastInputAt: string) => ({
  schemaVersion: 2, sampleSequence: 1, monitorInstanceId: "m", detectorVersion: "golf-input-v1-agent-0.10.9",
  observedAt: "2026-12-08T14:49:00Z", gameRunning: true, currentHole: null, gameState: "unknown",
  roundStatus: "unknown", stateSource: "process", confidence: "low", reasonCode: "process_only",
  gameMode: "unknown", holeStatus: "unknown", contextEpoch: 0, courseId: null, roundId: null, gameInstanceId: null,
  holeObservedAt: null, lastKnownHole: null, lastKnownHoleAt: null, layoutVersion: null, holeSource: null,
  usage: {
    state: "active", usageId: "u1", source: "foreground_input", windowPolicy: "rolling_60", confidence: "medium",
    observedAt: "2026-12-08T14:49:00Z", startedAt: "2026-12-08T14:45:30Z", endsAt: "2026-12-08T15:45:30Z",
    lastInputAt
  }
});

test("a single click a few seconds before the agent sampled it is accepted (golf 7, 2026-12-08)", () => {
  const result = normalizeGameTelemetry(telemetry("2026-12-08T14:45:10Z"), now);
  assert.equal(result?.usage?.state, "active");
});

test("an input far before the window start is still rejected", () => {
  assert.equal(normalizeGameTelemetry(telemetry("2026-12-08T14:30:00Z"), now), null);
});
