export type UsageStartForVisit = {
  bay_id: string;
  usage_id: string;
  event_type?: "usage_started" | "usage_ended";
  occurred_at?: string;
  source: "foreground_input" | "park_log";
  started_at: string;
  ends_at: string;
};

// Owner decision 2026-12-08: at Songdo the next resident usually starts right after a 60-minute
// window ends, so any start at or after the previous window's end is a new visit. Only a start that
// overlaps the previous window (an agent restart replaying the same use) is merged.

export function countTodayUsageVisits(rows: UsageStartForVisit[], dayStartMs: number): Map<string, number> {
  const counts = new Map<string, number>();
  const lastGolfWindow = new Map<string, number>();
  const seen = new Set<string>();
  const endedAt = new Map<string, number>();
  for (const row of rows) {
    if (row.event_type !== "usage_ended") continue;
    const end = Date.parse(row.occurred_at ?? "");
    if (!Number.isFinite(end)) continue;
    const key = `${row.bay_id}:${row.usage_id}`;
    endedAt.set(key, Math.min(end, endedAt.get(key) ?? end));
  }
  for (const row of [...rows].sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at))) {
    if (row.event_type === "usage_ended") continue;
    const start = Date.parse(row.started_at);
    const key = `${row.bay_id}:${row.usage_id}`;
    const end = Math.min(Date.parse(row.ends_at), endedAt.get(key) ?? Infinity);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (row.source === "park_log") {
      if (start >= dayStartMs) counts.set(row.bay_id, (counts.get(row.bay_id) ?? 0) + 1);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    const previousEnd = lastGolfWindow.get(row.bay_id);
    const overlap = previousEnd !== undefined && start < previousEnd;
    if (start >= dayStartMs && !overlap) counts.set(row.bay_id, (counts.get(row.bay_id) ?? 0) + 1);
    lastGolfWindow.set(row.bay_id, Math.max(end, previousEnd ?? end));
  }
  return counts;
}
