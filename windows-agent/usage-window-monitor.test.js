/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createUsageWindowMonitor } = require("./usage-window-monitor");

function createIds(start = 0) {
  let value = start;
  return () => `00000000-0000-4000-8000-${String(++value).padStart(12, "0")}`;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vista-usage-window-"));
const filePath = path.join(root, "usage.json");
let time = Date.parse("2026-10-04T00:00:00.000Z");
const options = {
  filePath,
  bayCode: "SD-R-01",
  durationMs: 60 * 60_000,
  now: () => time,
  createId: createIds(),
  agentVersion: "test"
};

const monitor = createUsageWindowMonitor(options);
assert.equal(monitor.observe({ gameRunning: true, trigger: false, healthy: true }).state, "awaiting_input");
const started = monitor.observe({
  gameRunning: true,
  trigger: true,
  healthy: true,
  source: "foreground_input",
  confidence: "medium",
  lastInputAt: time
});
assert.equal(started.state, "active");
assert.equal(monitor.listEvents().length, 1);

time += 30 * 60_000;
const same = monitor.observe({
  gameRunning: true,
  trigger: true,
  healthy: true,
  source: "foreground_input",
  confidence: "medium",
  lastInputAt: time
});
assert.equal(same.usageId, started.usageId);
assert.equal(same.endsAt, started.endsAt, "입력은 60분 창을 연장하지 않는다");

const restored = createUsageWindowMonitor({ ...options, createId: createIds() });
assert.equal(restored.observe({ gameRunning: true, trigger: false, healthy: true }).usageId, started.usageId);
assert.equal(restored.listEvents().length, 1, "재시작 후 시작 이벤트를 중복 생성하지 않는다");

time += 30 * 60_000;
assert.equal(restored.observe({ gameRunning: true, trigger: false, healthy: true }).state, "awaiting_input");
assert.equal(restored.listEvents().length, 2);
assert.equal(restored.listEvents()[1].endReason, "duration_elapsed");

time += 1;
assert.equal(restored.observe({
  gameRunning: true,
  trigger: true,
  healthy: true,
  source: "foreground_input",
  confidence: "medium",
  lastInputAt: time
}).state, "active");
assert.equal(restored.listEvents().filter((event) => event.eventType === "usage_started").length, 2);
assert.equal(restored.listEvents().at(-1).continuation, true, "next rolling window is the same visit");

const again = createUsageWindowMonitor({ ...options, createId: createIds(10) });
time += 60 * 60_000;
again.observe({ gameRunning: true, trigger: false, healthy: true });
time += 11 * 60_000;
again.observe({ gameRunning: true, trigger: true, healthy: true,
  source: "foreground_input", confidence: "medium", lastInputAt: time });
assert.equal(again.listEvents().at(-1).continuation, false, "a gap over ten minutes starts a visit");

restored.applyServerResult(restored.listEvents().map((event) => event.eventId), []);
assert.equal(restored.pendingCount(), 0);

const parkFile = path.join(root, "park.json");
const park = createUsageWindowMonitor({ ...options, filePath: parkFile, bayCode: "SD-P-01", createId: createIds() });
assert.equal(park.observe({
  gameRunning: true,
  trigger: true,
  healthy: true,
  source: "park_log",
  confidence: "high"
}).source, "park_log");
time += 1_000;
assert.equal(park.observe({ gameRunning: false, trigger: false, healthy: true }).state, "awaiting_input");
assert.equal(park.listEvents()[1].endReason, "process_exit");

const clockFile = path.join(root, "clock.json");
time = Date.parse("2026-10-04T01:12:00.000Z"); // KST 10:12
const clock = createUsageWindowMonitor({
  ...options,
  filePath: clockFile,
  bayCode: "SD-R-02",
  windowPolicy: "clock_hour",
  timezoneOffsetMinutes: 540,
  createId: createIds()
});
const clockStarted = clock.observe({
  gameRunning: true,
  trigger: true,
  healthy: true,
  source: "foreground_input",
  confidence: "medium",
  lastInputAt: time
});
assert.equal(clockStarted.windowPolicy, "clock_hour");
assert.equal(clockStarted.startedAt, "2026-10-04T01:12:00.000Z");
assert.equal(clockStarted.endsAt, "2026-10-04T02:00:00.000Z", "송도 이용창은 다음 정시에 끝난다");
assert.equal(clock.listEvents()[0].windowPolicy, "clock_hour");

const unhealthy = createUsageWindowMonitor({ ...options, filePath: path.join(root, "unhealthy.json"), createId: createIds() });
assert.equal(unhealthy.observe({
  gameRunning: true,
  trigger: true,
  healthy: false,
  source: "foreground_input",
  confidence: "medium"
}).state, "unknown", "감지 실패를 이용 시작으로 바꾸지 않는다");

const corruptFile = path.join(root, "corrupt.json");
const diagnostics = [];
let recovered;
for (let attempt = 0; attempt < 4; attempt++) {
  fs.writeFileSync(corruptFile, attempt === 1 ? JSON.stringify({ version: 2, pending: [] }) : "{broken", "utf8");
  recovered = createUsageWindowMonitor({ ...options, filePath: corruptFile, createId: createIds(),
    onDiagnostic: (event) => diagnostics.push(event) });
  assert.equal(recovered.observe({ gameRunning: true, healthy: true, trigger: false }).state, "awaiting_input");
}
const backups = fs.readdirSync(root).filter((name) => name.startsWith("corrupt.json.corrupt-"));
assert.equal(backups.length, 3, "keep only three quarantined files");
assert.equal(diagnostics.length, 4, "report each recovery exactly once");
assert.ok(backups.every((name) => fs.readFileSync(path.join(root, name), "utf8").length > 0));

const originalRename = fs.renameSync;
let sawAtomicRename = false;
fs.renameSync = (source, destination) => {
  if (destination === corruptFile) {
    sawAtomicRename = true;
    assert.match(source, /\.tmp$/);
    assert.equal(fs.existsSync(source), true, "temporary file is complete before rename");
    assert.equal(fs.existsSync(destination), false, "destination stays untouched until rename");
    assert.equal(JSON.parse(fs.readFileSync(source, "utf8")).active.source, "foreground_input");
  }
  return originalRename(source, destination);
};
try {
  assert.equal(recovered.observe({ gameRunning: true, healthy: true, trigger: true,
    source: "foreground_input", confidence: "medium", lastInputAt: time }).state, "active");
} finally {
  fs.renameSync = originalRename;
}
assert.equal(sawAtomicRename, true);
assert.equal(createUsageWindowMonitor({ ...options, filePath: corruptFile }).observe({
  gameRunning: true, healthy: true, trigger: false }).state, "active");

const lobbyFile = path.join(root, "lobby.json");
const lobbyUsage = createUsageWindowMonitor({ ...options, filePath: lobbyFile, createId: createIds(100) });
lobbyUsage.observe({ gameRunning: true, healthy: true, trigger: true,
  source: "foreground_input", confidence: "medium", lastInputAt: time });
assert.equal(lobbyUsage.end("lobby_idle"), true);
time += 1000;
const resumedLobby = createUsageWindowMonitor({ ...options, filePath: lobbyFile, createId: createIds(110) });
resumedLobby.observe({ gameRunning: true, healthy: true, trigger: true,
  source: "foreground_input", confidence: "medium", lastInputAt: time });
assert.equal(resumedLobby.listEvents().at(-1).continuation, false, "lobby departure starts a new visit");

fs.rmSync(root, { recursive: true, force: true });
console.log("Usage window monitor tests passed");
