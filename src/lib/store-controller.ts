import type { SupabaseClient } from "@supabase/supabase-js";
import { getAgentShutdownPolicy } from "@/lib/agent-shutdown-policy";
import {
  commonAutomationScripts,
  getBayAutomationByCode,
  getStoreAutomationGroup,
  getWakeOnlyScript,
  type StoreAutomationGroup
} from "@/lib/automation/device-map";

export type StoreControllerCommandStatus = "pending" | "processing" | "succeeded" | "failed" | "cancelled";

export type StoreControllerScript = {
  name: string;
  script: string;
};

export type StoreControllerCommandPayload = {
  scripts: StoreControllerScript[];
  variables: Record<string, unknown>;
};

type AgentForShutdown = {
  bay_id: string | null;
  last_seen_at: string | null;
};

type BayForController = {
  id: string;
  store_id: string;
  bay_code: string | null;
};

async function getStoreBayIdsByGroup(
  supabase: SupabaseClient,
  storeId: string,
  group?: StoreAutomationGroup | string[]
) {
  if (!group) return null;
  const { data, error } = await supabase.from("bays").select("id, bay_code").eq("store_id", storeId);
  if (error) throw new Error(error.message);
  return ((data ?? []) as Array<{ id: string; bay_code: string | null }>)
    .filter((bay) => Array.isArray(group) ? group.includes(bay.id) : getStoreAutomationGroup(bay.bay_code) === group)
    .map((bay) => bay.id);
}

export function isStoreControllerEnabled() {
  return process.env.STORE_CONTROLLER_ENABLED === "true";
}

export async function enqueueBayPreparation(
  supabase: SupabaseClient,
  args: { bayId: string; accessSessionId: string; reservationId?: string | null }
) {
  const { data: bayData, error: bayError } = await supabase
    .from("bays")
    .select("id, store_id, bay_code")
    .eq("id", args.bayId)
    .maybeSingle();

  if (bayError) throw new Error(bayError.message);
  if (!bayData) throw new Error("타석 정보를 찾을 수 없습니다.");

  const bay = bayData as BayForController;
  const mapping = getBayAutomationByCode(bay.bay_code, bay.store_id);
  if (!mapping) throw new Error("이 타석의 장비 제어 연결 정보가 없습니다.");

  const { count, error: countError } = await supabase
    .from("access_sessions")
    .select("id", { count: "exact", head: true })
    .eq("store_id", bay.store_id)
    .in("status", ["active", "extended"]);

  if (countError) throw new Error(countError.message);

  const variables = {
    bayId: bay.id,
    bayCode: bay.bay_code,
    bayLabel: mapping.label,
    action: "enter",
    accessSessionId: args.accessSessionId,
    reservationId: args.reservationId ?? null,
    activeSessionCount: count ?? 0
  };
  const scripts: StoreControllerScript[] = [];

  if ((count ?? 0) <= 1) {
    scripts.push({ name: "공용 장비 준비", script: commonAutomationScripts.on });
  }
  scripts.push({ name: `${mapping.label} 준비`, script: mapping.enterScript });

  const payload: StoreControllerCommandPayload = { scripts, variables };
  const { data, error } = await supabase
    .from("store_controller_commands")
    .insert({
      store_id: bay.store_id,
      bay_id: bay.id,
      access_session_id: args.accessSessionId,
      reservation_id: args.reservationId ?? null,
      command_type: "prepare_bay",
      payload
    })
    .select("id, status")
    .single();

  if (!error && data) {
    return { id: data.id as string, status: data.status as StoreControllerCommandStatus, reused: false };
  }
  if (error?.code !== "23505") throw new Error(error?.message ?? "장비 준비 명령을 저장하지 못했습니다.");

  const { data: existing, error: existingError } = await supabase
    .from("store_controller_commands")
    .select("id, status")
    .eq("access_session_id", args.accessSessionId)
    .eq("command_type", "prepare_bay")
    .maybeSingle();

  if (existingError || !existing) {
    throw new Error(existingError?.message ?? "기존 장비 준비 명령을 찾지 못했습니다.");
  }

  return { id: existing.id as string, status: existing.status as StoreControllerCommandStatus, reused: true };
}

async function enqueueScripts(
  supabase: SupabaseClient,
  args: {
    storeId: string;
    bayId?: string | null;
    accessSessionId?: string | null;
    reservationId?: string | null;
    commandType: "release_bay" | "run_scripts";
    scripts: StoreControllerScript[];
    variables: Record<string, unknown>;
  }
) {
  const { data, error } = await supabase
    .from("store_controller_commands")
    .insert({
      store_id: args.storeId,
      bay_id: args.bayId ?? null,
      access_session_id: args.accessSessionId ?? null,
      reservation_id: args.reservationId ?? null,
      command_type: args.commandType,
      payload: { scripts: args.scripts, variables: args.variables } satisfies StoreControllerCommandPayload
    })
    .select("id, status")
    .single();

  if (error) throw new Error(error.message);

  return { id: data.id as string, status: data.status as StoreControllerCommandStatus };
}

export async function enqueueBayRelease(
  supabase: SupabaseClient,
  args: { bayId: string; accessSessionId: string; reservationId?: string | null }
) {
  const { data: bayData, error: bayError } = await supabase
    .from("bays")
    .select("id, store_id, bay_code")
    .eq("id", args.bayId)
    .maybeSingle();

  if (bayError) throw new Error(bayError.message);
  if (!bayData) throw new Error("타석 정보를 찾을 수 없습니다.");

  const bay = bayData as BayForController;
  const mapping = getBayAutomationByCode(bay.bay_code, bay.store_id);
  if (!mapping) throw new Error("이 타석의 장비 제어 연결 정보가 없습니다.");

  const { count, error: countError } = await supabase
    .from("access_sessions")
    .select("id", { count: "exact", head: true })
    .eq("store_id", bay.store_id)
    .in("status", ["active", "extended"]);

  if (countError) throw new Error(countError.message);

  const scripts: StoreControllerScript[] = [{ name: `${mapping.label} 이용 종료`, script: mapping.exitScript }];
  if ((count ?? 0) === 0) {
    scripts.push({ name: "공용 장비 OFF", script: commonAutomationScripts.off });
  }

  return enqueueScripts(supabase, {
    storeId: bay.store_id,
    bayId: bay.id,
    accessSessionId: args.accessSessionId,
    reservationId: args.reservationId ?? null,
    commandType: "release_bay",
    scripts,
    variables: {
      bayId: bay.id,
      bayCode: bay.bay_code,
      bayLabel: mapping.label,
      action: "exit",
      accessSessionId: args.accessSessionId,
      reservationId: args.reservationId ?? null,
      activeSessionCount: count ?? 0
    }
  });
}

export async function enqueueManualAutomation(
  supabase: SupabaseClient,
  args: { storeId: string; scripts: StoreControllerScript[]; action: string }
) {
  return enqueueScripts(supabase, {
    storeId: args.storeId,
    commandType: "run_scripts",
    scripts: args.scripts,
    variables: { action: args.action, requestedFrom: "admin_automation" }
  });
}

async function getStoreBayScripts(
  supabase: SupabaseClient,
  storeId: string,
  action: "on" | "off",
  group?: StoreAutomationGroup | string[]
) {
  const { data, error } = await supabase
    .from("bays")
    .select("id, bay_code")
    .eq("store_id", storeId)
    .order("bay_code", { ascending: true });

  if (error) throw new Error(error.message);

  return ((data ?? []) as Array<{ id: string; bay_code: string | null }>)
    .filter((row) => !group || (Array.isArray(group) ? group.includes(row.id) : getStoreAutomationGroup(row.bay_code) === group))
    .map((row) => getBayAutomationByCode(row.bay_code, storeId))
    .filter((mapping, index, mappings) => mapping && mappings.findIndex((candidate) => candidate?.key === mapping.key) === index)
    .map((mapping) => ({
      name: `${mapping!.label} 장비 ${action === "on" ? "ON" : "OFF"}`,
      script: action === "on" ? mapping!.enterScript : mapping!.exitScript
    }));
}

// 장비표가 없는 매장(송도)의 켜기: 타석별 Wake-on-LAN 스크립트만. 공용 장비는 없다.
async function getStoreWakeOnlyScripts(supabase: SupabaseClient, storeId: string, group?: StoreAutomationGroup | string[]) {
  const { data, error } = await supabase
    .from("bays")
    .select("id, bay_code")
    .eq("store_id", storeId)
    .order("bay_code", { ascending: true });

  if (error) throw new Error(error.message);

  return ((data ?? []) as Array<{ id: string; bay_code: string | null }>)
    .filter((row) => !group || (Array.isArray(group) ? group.includes(row.id) : getStoreAutomationGroup(row.bay_code) === group))
    .map((row) => ({ code: row.bay_code, script: getWakeOnlyScript(row.bay_code, storeId) }))
    .filter((row): row is { code: string; script: string } => Boolean(row.code && row.script))
    .map((row) => ({ name: `${row.code} PC 켜기`, script: row.script }));
}

export async function enqueueStorePreparation(
  supabase: SupabaseClient,
  storeId: string,
  requestedFrom: string,
  group?: StoreAutomationGroup | string[]
) {
  const bayScripts = await getStoreBayScripts(supabase, storeId, "on", group);

  if (bayScripts.length === 0) {
    // 장비표가 없으면 켜기 전용 스크립트(PC 만)를 본다. 그것도 없으면 아무 명령도 넣지 않는다.
    // 공용 조명·냉난방 명령을 단독으로 넣으면 가져갈 제어기가 없어 대기열에 쌓이기만 한다.
    const wakeScripts = await getStoreWakeOnlyScripts(supabase, storeId, group);
    if (wakeScripts.length === 0) return { command: null, bayCount: 0, sharedEquipment: false };
    const command = await enqueueManualAutomation(supabase, { storeId, scripts: wakeScripts, action: requestedFrom });
    return { command, bayCount: wakeScripts.length, sharedEquipment: false };
  }

  const command = await enqueueManualAutomation(supabase, {
    storeId,
    scripts: [{ name: "공용 조명·냉난방 ON", script: commonAutomationScripts.on }, ...bayScripts],
    action: requestedFrom
  });
  return { command, bayCount: bayScripts.length, sharedEquipment: true };
}

export async function enqueueStoreClosure(
  supabase: SupabaseClient,
  storeId: string,
  requestedFrom: string,
  options: { includeEquipment?: boolean; group?: StoreAutomationGroup | string[] } = {}
) {
  const groupBayIds = await getStoreBayIdsByGroup(supabase, storeId, options.group);
  const sessionQuery = supabase
    .from("access_sessions")
    .select("id", { count: "exact", head: true })
    .eq("store_id", storeId)
    .in("status", ["active", "extended", "overdue"]);
  if (groupBayIds) sessionQuery.in("bay_id", groupBayIds);
  const { count, error } = await sessionQuery;

  if (error) throw new Error(error.message);
  if ((count ?? 0) > 0) return { blocked: true as const, activeSessionCount: count ?? 0 };

  const agentShutdown = await enqueueStoreAgentShutdowns(supabase, storeId, options.group, requestedFrom);
  if (options.includeEquipment === false) {
    return {
      blocked: false as const,
      activeSessionCount: 0,
      agentShutdown,
      command: null,
      bayCount: 0
    };
  }

  const bayScripts = await getStoreBayScripts(supabase, storeId, "off", options.group);
  // 위 enqueueStorePreparation 과 같은 이유로, 장비 연결이 없는 매장은 PC 종료만 한다.
  if (bayScripts.length === 0) {
    return { blocked: false as const, activeSessionCount: 0, agentShutdown, command: null, bayCount: 0 };
  }
  const command = await enqueueManualAutomation(supabase, {
    storeId,
    scripts: [...bayScripts, ...(!options.group ? [{ name: "공용 조명·냉난방 OFF", script: commonAutomationScripts.off }] : [])],
    action: requestedFrom
  });
  return { blocked: false as const, activeSessionCount: 0, agentShutdown, command, bayCount: bayScripts.length };
}

async function enqueueAgentShutdownCommands(
  supabase: SupabaseClient,
  args: { storeId: string; bayIds: string[]; requestedFrom: string }
) {
  if (args.bayIds.length === 0) return { queued: 0, reused: 0 };

  const scheduled = args.requestedFrom.startsWith("ha_scheduled_close:");
  const activeCommandCutoff = new Date(Date.now() - getAgentShutdownPolicy(args.storeId).commandMaxAgeMs).toISOString();
  const { data: existing, error: existingError } = await supabase
    .from("store_controller_commands")
    .select("bay_id,status,payload")
    .eq("store_id", args.storeId)
    .eq("command_type", "shutdown_pc")
    .in("status", scheduled ? ["pending", "processing", "succeeded"] : ["pending", "processing"])
    .gte("created_at", activeCommandCutoff)
    .in("bay_id", args.bayIds);

  if (existingError) throw new Error(existingError.message);

  const existingBayIds = new Set(
    ((existing ?? []) as Array<AgentForShutdown & { status?: string; payload?: StoreControllerCommandPayload }>)
      .filter((row) => row.status !== "succeeded" || row.payload?.variables?.requestedFrom === args.requestedFrom)
      .map((row) => row.bay_id).filter((id): id is string => Boolean(id))
  );
  const newBayIds = args.bayIds.filter((bayId) => !existingBayIds.has(bayId));

  if (newBayIds.length > 0) {
    const { error: insertError } = await supabase.from("store_controller_commands").insert(
      newBayIds.map((bayId) => ({
        store_id: args.storeId,
        bay_id: bayId,
        command_type: "shutdown_pc",
        payload: {
          scripts: [],
          variables: { action: "shutdown_pc", requestedFrom: args.requestedFrom }
        } satisfies StoreControllerCommandPayload
      }))
    );

    if (insertError) throw new Error(insertError.message);
  }

  return { queued: newBayIds.length, reused: existingBayIds.size };
}

export async function enqueueBayAgentShutdown(supabase: SupabaseClient, storeId: string, bayId: string) {
  const onlineMaxAgeMs = getAgentShutdownPolicy(storeId).onlineMaxAgeMs;
  const { data: agents, error } = await supabase
    .from("agent_devices")
    .select("bay_id, last_seen_at")
    .eq("store_id", storeId)
    .eq("bay_id", bayId)
    .eq("is_active", true);

  if (error) throw new Error(error.message);

  const agentOnline = ((agents ?? []) as AgentForShutdown[]).some((agent) => {
    const lastSeenMs = agent.last_seen_at ? new Date(agent.last_seen_at).getTime() : 0;
    return lastSeenMs > 0 && Date.now() - lastSeenMs <= onlineMaxAgeMs;
  });

  if (!agentOnline) return { queued: 0, reused: 0, agentOnline: false };

  const result = await enqueueAgentShutdownCommands(supabase, {
    storeId,
    bayIds: [bayId],
    requestedFrom: "admin_bay_control"
  });
  return { ...result, agentOnline: true };
}

export async function enqueueStoreAgentShutdowns(
  supabase: SupabaseClient,
  storeId: string,
  group?: StoreAutomationGroup | string[],
  requestedFrom = "admin_store_close"
) {
  const onlineMaxAgeMs = getAgentShutdownPolicy(storeId).onlineMaxAgeMs;
  const { data: agents, error: agentsError } = await supabase
    .from("agent_devices")
    .select("bay_id, last_seen_at")
    .eq("store_id", storeId)
    .eq("is_active", true)
    .not("bay_id", "is", null);

  if (agentsError) throw new Error(agentsError.message);

  const groupBayIds = await getStoreBayIdsByGroup(supabase, storeId, group);
  const allowedBayIds = groupBayIds ? new Set(groupBayIds) : null;
  const bayIds = Array.from(
    new Set(
      ((agents ?? []) as AgentForShutdown[])
        .filter((agent) => {
          if (allowedBayIds && (!agent.bay_id || !allowedBayIds.has(agent.bay_id))) return false;
          const lastSeenMs = agent.last_seen_at ? new Date(agent.last_seen_at).getTime() : 0;
          return lastSeenMs > 0 && Date.now() - lastSeenMs <= onlineMaxAgeMs;
        })
        .map((agent) => agent.bay_id)
        .filter((id): id is string => Boolean(id))
    )
  );

  const result = await enqueueAgentShutdownCommands(supabase, {
    storeId,
    bayIds,
    requestedFrom
  });
  return { ...result, eligibleBayIds: bayIds };
}
