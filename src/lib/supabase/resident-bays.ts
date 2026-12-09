import { normalizeGameTelemetry } from "@/lib/game-telemetry";
import { buildResidentBays, type ResidentAccount, type ResidentBay } from "@/lib/resident-status";
import { getStoreObservationPolicy } from "@/lib/store-observation-policy";
import { createSupabaseAdminClient } from "@/lib/supabase/server";

// 입주민 수와 상관없이 매장당 1분에 DB 조회 2번만 한다(Supabase 무료 사용량 보호).
// ponytail: 서버 프로세스 메모리 캐시라 서버가 여러 대면 대수만큼 조회한다. 그때 공용 캐시로.
const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; bays: ResidentBay[] }>();

export async function getResidentBays(account: ResidentAccount): Promise<{ bays: ResidentBay[]; at: number }> {
  const key = `${account.storeId}|${account.bayCodePrefix}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;

  const admin = createSupabaseAdminClient();
  const [bayResult, agentResult] = await Promise.all([
    admin.from("bays").select("id, bay_code, display_name, status").eq("store_id", account.storeId),
    admin.from("agent_devices").select("bay_id, last_seen_at, is_active, game_telemetry").eq("store_id", account.storeId)
  ]);
  if (bayResult.error) throw new Error(bayResult.error.message);
  if (agentResult.error) throw new Error(agentResult.error.message);

  const now = new Date();
  const policy = getStoreObservationPolicy(account.storeId);
  const agents = (agentResult.data ?? [])
    .filter((row) => row.bay_id)
    .map((row) => {
      const seenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
      return {
        bayId: row.bay_id as string,
        online: row.is_active !== false && seenMs > 0 && now.getTime() - seenMs <= policy.pcSignalMaxAgeMs,
        telemetry: normalizeGameTelemetry(row.game_telemetry, now)
      };
    });
  const entry = {
    at: now.getTime(),
    bays: buildResidentBays(bayResult.data ?? [], agents, account.bayCodePrefix, now.getTime(), policy.telemetryMaxAgeMs,
      account.bayLabel, account.mergeBays)
  };
  cache.set(key, entry);
  return entry;
}
