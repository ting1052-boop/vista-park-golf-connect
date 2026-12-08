import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAgentUsageEvent, storeAgentUsageEvents } from "./agent-usage-events.ts";

test("server accepts lobby_idle and stores a CHECK-compatible end reason", async () => {
  const now = new Date("2026-12-08T11:10:00Z");
  const event = normalizeAgentUsageEvent({
    eventId: "00000000-0000-4000-8000-000000000001",
    usageId: "00000000-0000-4000-8000-000000000002",
    eventType: "usage_ended",
    source: "foreground_input",
    windowPolicy: "rolling_60",
    confidence: "medium",
    occurredAt: "2026-12-08T11:05:00Z",
    startedAt: "2026-12-08T11:00:00Z",
    endsAt: "2026-12-08T12:00:00Z",
    endReason: "lobby_idle",
    agentVersion: "0.10.9"
  }, now);
  assert.ok(event);
  assert.equal(event.endReason, "lobby_idle");

  let inserted: Record<string, unknown> | undefined;
  const supabase = {
    from(table: string) {
      assert.equal(table, "agent_usage_events");
      return { async insert(row: Record<string, unknown>) { inserted = row; return { error: null }; } };
    }
  } as unknown as Parameters<typeof storeAgentUsageEvents>[0];
  const agent = { id: "agent-1", store_id: "store-1", bay_id: "bay-1" } as Parameters<typeof storeAgentUsageEvents>[1];
  const result = await storeAgentUsageEvents(supabase, agent, [event]);
  assert.deepEqual(result.acknowledgedIds, [event.eventId]);
  assert.equal(inserted?.end_reason, "duration_elapsed");
  assert.equal(event.endReason, "lobby_idle");
});
