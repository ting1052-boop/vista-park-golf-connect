import assert from "node:assert/strict";
import test from "node:test";
import { countTodayUsageVisits, type UsageStartForVisit } from "./usage-visit-count.ts";

test("golf rolling windows and replayed usage IDs count as one visit", () => {
  const day = Date.parse("2026-12-07T00:00:00Z");
  const row = (id: string, startMinutes: number, source: UsageStartForVisit["source"] = "foreground_input") => ({
    bay_id: "golf-2", usage_id: id, source,
    started_at: new Date(day + startMinutes * 60_000).toISOString(),
    ends_at: new Date(day + (startMinutes + 60) * 60_000).toISOString()
  });
  const rows = [row("a", 0), row("b", 60), row("b", 60), row("c", 131), row("d", 191),
    { ...row("park", 5, "park_log"), bay_id: "park-1" }];
  const counts = countTodayUsageVisits(rows, day);
  assert.equal(counts.get("golf-2"), 2);
  assert.equal(counts.get("park-1"), 1);
});

test("a previous-day golf window can continue into today", () => {
  const day = Date.parse("2026-12-07T00:00:00Z");
  const rows: UsageStartForVisit[] = [
    { bay_id: "golf-7", usage_id: "old", source: "foreground_input",
      started_at: new Date(day - 55 * 60_000).toISOString(), ends_at: new Date(day + 5 * 60_000).toISOString() },
    { bay_id: "golf-7", usage_id: "next", source: "foreground_input",
      started_at: new Date(day + 6 * 60_000).toISOString(), ends_at: new Date(day + 66 * 60_000).toISOString() }
  ];
  assert.equal(countTodayUsageVisits(rows, day).get("golf-7") ?? 0, 0);
});
