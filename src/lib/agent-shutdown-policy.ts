import { SONGDO_STORE_ID } from "@/lib/automation/device-map";

export function getAgentShutdownPolicy(storeId: string) {
  return storeId === SONGDO_STORE_ID
    ? { onlineMaxAgeMs: 660_000, commandMaxAgeMs: 720_000 }
    : { onlineMaxAgeMs: 120_000, commandMaxAgeMs: 300_000 };
}
