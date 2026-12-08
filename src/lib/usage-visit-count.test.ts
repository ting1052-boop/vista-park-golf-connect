import assert from "node:assert/strict";
import test from "node:test";
import { countTodayUsageVisits, type UsageStartForVisit } from "./usage-visit-count.ts";

const day = Date.parse("2026-12-07T00:00:00Z");
const row = (id: string, startMinutes: number, source: UsageStartForVisit["source"] = "foreground_input") => ({
  bay_id: "golf-2", usage_id: id, source,
  started_at: new Date(day + startMinutes * 60_000).toISOString(),
  ends_at: new Date(day + (startMinutes + 60) * 60_000).toISOString()
});

test("each start after the previous window ended is a new visit; duplicate usage IDs count once", () => {
  // a 0-60, b 60-120 (next resident right at the handover), c 125, d 191; b replayed twice.
  const rows = [row("a", 0), row("b", 60), row("b", 60), row("c", 125), row("d", 191),
    { ...row("park", 5, "park_log"), bay_id: "park-1" }];
  const counts = countTodayUsageVisits(rows, day);
  assert.equal(counts.get("golf-2"), 4);
  assert.equal(counts.get("park-1"), 1);
});

test("a start inside the previous window (agent restart replay) is merged", () => {
  const rows = [row("a", 0), row("restart", 20), row("next", 85)];
  assert.equal(countTodayUsageVisits(rows, day).get("golf-2"), 2);
});

test("a window that began yesterday and is still running absorbs an overlapping restart", () => {
  const rows: UsageStartForVisit[] = [
    { bay_id: "golf-7", usage_id: "old", source: "foreground_input",
      started_at: new Date(day - 55 * 60_000).toISOString(), ends_at: new Date(day + 5 * 60_000).toISOString() },
    { bay_id: "golf-7", usage_id: "restart", source: "foreground_input",
      started_at: new Date(day + 2 * 60_000).toISOString(), ends_at: new Date(day + 62 * 60_000).toISOString() }
  ];
  assert.equal(countTodayUsageVisits(rows, day).get("golf-7") ?? 0, 0);
});

test("an early lobby end makes the next fresh input a new visit", () => {
  const first = { ...row("first", 0), event_type: "usage_started" as const };
  const ended = { ...first, event_type: "usage_ended" as const,
    occurred_at: new Date(day + 5 * 60_000).toISOString() };
  const next = { ...row("next", 6), event_type: "usage_started" as const };
  assert.equal(countTodayUsageVisits([next, ended, first], day).get("golf-2"), 2);
  assert.equal(countTodayUsageVisits([next, first], day).get("golf-2"), 1);
});
