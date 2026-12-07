import type { LiveBay } from "@/lib/dashboard-data";
import { normalizeGameTelemetry, type GameTelemetry } from "@/lib/game-telemetry";
import { getBays } from "@/lib/supabase/bays";
import { createSupabaseAdminClient } from "@/lib/supabase/server";
import { closeSingleSession } from "@/lib/session-cleanup";
import { getPcConnectionState, getUsageState } from "@/lib/bay-operating-state";
import { getRecentShutdowns } from "@/lib/supabase/automation-status";
import { getStoreObservationPolicy } from "@/lib/store-observation-policy";
import { countTodayUsageVisits } from "@/lib/usage-visit-count";

// 종료시각이 지난 뒤 이 시간이 더 지나도록 방치된(에이전트/크론이 못 닫은) 세션만
// 대시보드 조회 시 자동 정리한다. 정상 종료 흐름(에이전트 5분 대기)과 겹치지 않게 여유를 둔다.
const SELF_HEAL_GRACE_MS = 10 * 60_000;

type AgentDeviceRow = {
  bay_id: string | null;
  last_seen_at: string | null;
  is_active: boolean | null;
  game_telemetry?: unknown;
  game_telemetry_received_at?: string | null;
  agent_version?: string | null;
};

type RoundEventRow = {
  event_id: string;
  bay_id: string;
  course_id: string | null;
  occurred_at: string;
  received_at: string;
  last_known_hole: number | null;
};

type UsageEventRow = {
  event_id: string;
  bay_id: string;
  usage_id: string;
  event_type: "usage_started" | "usage_ended";
  occurred_at: string;
  started_at: string;
  ends_at: string;
  end_reason: string | null;
  source: "foreground_input" | "park_log";
};

type ActiveSessionRow = {
  id: string;
  bay_id: string | null;
  reservation_id: string | null;
  guest_name: string | null;
  party_size: number | null;
  started_at: string | null;
  ends_at: string | null;
  status: string;
  entry_method: string | null;
  reservations?: { guest_name: string | null; guest_phone_last4: string | null } | { guest_name: string | null; guest_phone_last4: string | null }[] | null;
};

const ACTIVE_SESSION_STATUSES = ["active", "extended", "overdue"];

function formatKstTime(value: string | null) {
  if (!value) {
    return "-";
  }

  return new Intl.DateTimeFormat("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Seoul"
  }).format(new Date(value));
}

function minutesBetween(start: Date, end: Date) {
  return Math.max(0, Math.ceil((end.getTime() - start.getTime()) / 60000));
}

function getSessionCustomerLabel(session: ActiveSessionRow) {
  const reservation = Array.isArray(session.reservations) ? session.reservations[0] : session.reservations;
  const reservationName = reservation?.guest_name;
  const guestName = session.guest_name;

  return reservationName || guestName || "현장 고객";
}

function applySessionToBay(bay: LiveBay, session: ActiveSessionRow, now: Date): LiveBay {
  const startedAt = session.started_at ? new Date(session.started_at) : null;
  const endsAt = session.ends_at ? new Date(session.ends_at) : null;
  const totalMinutes = startedAt && endsAt ? minutesBetween(startedAt, endsAt) : undefined;
  const remainingMinutes = endsAt ? Math.ceil((endsAt.getTime() - now.getTime()) / 60000) : undefined;
  const normalizedSessionStatus =
    session.status === "overdue" || (remainingMinutes ?? 1) <= 0
      ? "overdue"
      : session.status === "extended"
        ? "extended"
        : "active";

  return {
    ...bay,
    status: "in_use",
    accessSessionId: session.id,
    reservationId: session.reservation_id ?? undefined,
    sessionStatus: normalizedSessionStatus,
    entryMethod: session.entry_method ?? undefined,
    mode: session.status === "overdue" || (remainingMinutes ?? 1) <= 0 ? "종료 확인 필요" : "이용 중",
    customer: getSessionCustomerLabel(session),
    people: session.party_size ?? undefined,
    totalMinutes,
    remainingMinutes,
    startedAt: formatKstTime(session.started_at),
    endsAt: formatKstTime(session.ends_at),
    startedAtIso: session.started_at ?? undefined,
    endsAtIso: session.ends_at ?? undefined,
    note:
      session.status === "overdue" || (remainingMinutes ?? 1) <= 0
        ? "종료 시간이 지났지만 종료되지 않은 세션입니다."
        : "타석 이용 세션 진행 중"
  };
}

function clearStaleInUseBay(bay: LiveBay): LiveBay {
  if (bay.status !== "in_use") {
    return bay;
  }

  return {
    ...bay,
    status: "available",
    accessSessionId: undefined,
    reservationId: undefined,
    sessionStatus: undefined,
    entryMethod: undefined,
    customer: undefined,
    people: undefined,
    totalMinutes: undefined,
    remainingMinutes: undefined,
    startedAt: undefined,
    endsAt: undefined,
    startedAtIso: undefined,
    endsAtIso: undefined,
    nextReservation: bay.nextReservation ?? "예약 배정 가능",
    mode: "즉시 배정 가능",
    note: "활성 입장 세션이 없어 사용 가능 상태로 표시합니다."
  };
}

export async function getDashboardBays(storeId: string): Promise<LiveBay[]> {
  const signalPolicy = getStoreObservationPolicy(storeId);
  const admin = createSupabaseAdminClient();
  const now = new Date();
  const kstNow = new Date(now.getTime() + 9 * 60 * 60_000);
  const kstStartAsUtc = Date.UTC(kstNow.getUTCFullYear(), kstNow.getUTCMonth(), kstNow.getUTCDate()) - 9 * 60 * 60_000;
  const [bays, sessionResult, initialAgentResult, activityResult, usageResult, shutdowns] = await Promise.all([
    getBays(storeId),
    admin
      .from("access_sessions")
      .select(
        "id, bay_id, reservation_id, guest_name, party_size, started_at, ends_at, status, entry_method, reservations(guest_name, guest_phone_last4)"
      )
      .eq("store_id", storeId)
      .in("status", ACTIVE_SESSION_STATUSES)
      .not("bay_id", "is", null)
      .order("started_at", { ascending: false }),
    admin
      .from("agent_devices")
      .select("bay_id, last_seen_at, is_active, agent_version, game_telemetry, game_telemetry_received_at")
      .eq("store_id", storeId),
    admin
      .from("agent_round_events")
      .select("event_id, bay_id, course_id, occurred_at, received_at, last_known_hole")
      .eq("store_id", storeId)
      .gte("occurred_at", new Date(kstStartAsUtc).toISOString())
      .order("occurred_at", { ascending: false })
      .limit(100),
    admin
      .from("agent_usage_events")
      .select("event_id, bay_id, usage_id, event_type, occurred_at, started_at, ends_at, end_reason, source")
      .eq("store_id", storeId)
      .eq("event_type", "usage_started")
      .gte("started_at", new Date(kstStartAsUtc - 70 * 60_000).toISOString())
      .order("occurred_at", { ascending: false })
      .limit(500),
    getRecentShutdowns(admin, storeId, now.getTime())
  ]);

  if (sessionResult.error) {
    throw new Error(sessionResult.error.message);
  }

  let agentRows: AgentDeviceRow[] = [];
  if (initialAgentResult.error?.message.includes("game_telemetry")) {
    const fallbackAgentResult = await admin
      .from("agent_devices")
      .select("bay_id, last_seen_at, is_active")
      .eq("store_id", storeId);
    if (fallbackAgentResult.error) throw new Error(fallbackAgentResult.error.message);
    agentRows = (fallbackAgentResult.data ?? []) as AgentDeviceRow[];
  } else if (initialAgentResult.error) {
    throw new Error(initialAgentResult.error.message);
  } else {
    agentRows = (initialAgentResult.data ?? []) as AgentDeviceRow[];
  }

  const activitySupported = !activityResult.error;
  const usageSupported = !usageResult.error;
  const activityByBayId = new Map<string, RoundEventRow[]>();
  if (activitySupported) {
    for (const event of (activityResult.data ?? []) as RoundEventRow[]) {
      const current = activityByBayId.get(event.bay_id) ?? [];
      current.push(event);
      activityByBayId.set(event.bay_id, current);
    }
  }

  const usageStartsByBayId = new Map<string, UsageEventRow[]>();
  if (usageSupported) {
    for (const event of (usageResult.data ?? []) as UsageEventRow[]) {
      const current = usageStartsByBayId.get(event.bay_id) ?? [];
      current.push(event);
      usageStartsByBayId.set(event.bay_id, current);
    }
  }
  const todayVisitsByBayId = countTodayUsageVisits(
    [...usageStartsByBayId.values()].flat(), kstStartAsUtc
  );

  // 각 타석 PC 온라인 여부 (agent_devices.last_seen_at 기준). 같은 타석에 여러 기기면 하나라도 켜져 있으면 온라인.
  const pcByBayId = new Map<
    string,
    { online: boolean; lastSeenIso?: string; gameTelemetry?: GameTelemetry; gameTelemetryReceivedAt?: string; agentVersion?: string }
  >();
  for (const dev of agentRows) {
    if (!dev.bay_id) continue;
    const lastMs = dev.last_seen_at ? new Date(dev.last_seen_at).getTime() : 0;
    const online = dev.is_active !== false && lastMs > 0 && now.getTime() - lastMs <= signalPolicy.pcSignalMaxAgeMs;
    const prev = pcByBayId.get(dev.bay_id);
    const isNewerAgent = !prev?.lastSeenIso || lastMs >= new Date(prev.lastSeenIso).getTime();
    pcByBayId.set(dev.bay_id, {
      online: (prev?.online ?? false) || online,
      lastSeenIso: isNewerAgent ? dev.last_seen_at ?? prev?.lastSeenIso : prev?.lastSeenIso,
      gameTelemetry: isNewerAgent ? normalizeGameTelemetry(dev.game_telemetry) ?? undefined : prev?.gameTelemetry,
      gameTelemetryReceivedAt: isNewerAgent
        ? dev.game_telemetry_received_at ?? undefined
        : prev?.gameTelemetryReceivedAt,
      agentVersion: isNewerAgent ? dev.agent_version ?? undefined : prev?.agentVersion
    });
  }

  const sessionsByBayId = new Map<string, ActiveSessionRow>();
  for (const session of (sessionResult.data ?? []) as unknown as ActiveSessionRow[]) {
    if (session.bay_id && !sessionsByBayId.has(session.bay_id)) {
      sessionsByBayId.set(session.bay_id, session);
    }
  }

  // 오래 방치된 만료 세션(미퇴장) 자동 정리: 종료시각 + 여유시간이 지났는데도 안 닫힌 세션만
  // DB 상으로 종료 처리(장비 OFF 자동화는 크론/에이전트가 담당하도록 runAutomation:false).
  const stuckSessions = [...sessionsByBayId.values()].filter(
    (s) => s.ends_at && now.getTime() - new Date(s.ends_at).getTime() >= SELF_HEAL_GRACE_MS
  );
  if (stuckSessions.length > 0) {
    await Promise.all(
      stuckSessions.map(async (s) => {
        try {
          await closeSingleSession(
            admin,
            { id: s.id, store_id: storeId, reservation_id: s.reservation_id, bay_id: s.bay_id, ends_at: s.ends_at },
            now.toISOString(),
            { runAutomation: false }
          );
          if (s.bay_id) sessionsByBayId.delete(s.bay_id);
        } catch {
          // 자동 정리 실패는 화면 표시를 막지 않는다(다음 조회/크론에서 재시도).
        }
      })
    );
  }

  return bays.map((bay) => {
    const session = sessionsByBayId.get(bay.id);
    const base = session ? applySessionToBay(bay, session, now) : clearStaleInUseBay(bay);
    const pc = pcByBayId.get(bay.id);
    const activity = activityByBayId.get(bay.id) ?? [];
    const usage = pc?.gameTelemetry?.usage;
    const usageActive = Boolean(
      pc?.online && usage?.state === "active" &&
      usage.endsAt &&
      Date.parse(usage.endsAt) > now.getTime() &&
      pc?.gameTelemetry &&
      now.getTime() - Date.parse(pc.gameTelemetry.observedAt) <= signalPolicy.telemetryMaxAgeMs
    );
    const activeUsage = usageActive ? usage : null;
    const observedBase = activeUsage && !session
      ? {
          ...base,
          status: "in_use" as const,
          mode: "이용 중",
          totalMinutes: 60,
          remainingMinutes: Math.max(0, Math.ceil((Date.parse(activeUsage.endsAt!) - now.getTime()) / 60000)),
          startedAt: formatKstTime(activeUsage.startedAt),
          endsAt: formatKstTime(activeUsage.endsAt),
          startedAtIso: activeUsage.startedAt ?? undefined,
          endsAtIso: activeUsage.endsAt ?? undefined,
          note: "Agent 사용 신호 기준 · 예약 세션과 별개"
        }
      : base;
    return {
      ...observedBase,
      pcOnline: pc?.online ?? false,
      pcConnectionState: getPcConnectionState(pc?.online ?? false, pc?.lastSeenIso, shutdowns.get(bay.id), now.getTime()),
      usageState: getUsageState(Boolean(session), pc?.online ?? false, pc?.gameTelemetry, now.getTime(), signalPolicy.telemetryMaxAgeMs),
      pcLastSeenIso: pc?.lastSeenIso,
      gameTelemetry: pc?.gameTelemetry,
      gameTelemetryReceivedAt: pc?.gameTelemetryReceivedAt,
      gameTelemetryStale: pc?.gameTelemetry
        ? now.getTime() - Date.parse(pc.gameTelemetry.observedAt) > signalPolicy.telemetryMaxAgeMs
        : undefined,
      agentVersion: pc?.agentVersion,
      gameActivity: {
        supported: activitySupported || usageSupported,
        todayReturnedToLobby: activitySupported ? activity.length : undefined,
        todayUsageStarts: usageSupported ? todayVisitsByBayId.get(bay.id) ?? 0 : undefined,
        recentEvents: activity.slice(0, 10).map((event) => ({
          eventId: event.event_id,
          occurredAt: event.occurred_at,
          courseId: event.course_id ?? undefined,
          lastKnownHole: event.last_known_hole ?? undefined,
          receivedAt: event.received_at,
          delayed: Date.parse(event.received_at) - Date.parse(event.occurred_at) > 5 * 60_000
        }))
      },
      observedUsage: usageActive
    };
  });
}
