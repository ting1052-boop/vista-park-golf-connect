// 입주민용 조회 전용 이용현황 (송도 요청, 2026-12-09).
// 공용 아이디 1개를 서버 환경변수로만 관리한다: DB 역할/Supabase 계정을 쓰지 않으므로 관리자 화면·API 에는 들어갈 수 없다.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export type ResidentAccount = {
  login: string;
  passwordSha256: string;
  storeId: string;
  bayCodePrefix: string;
  title: string;
  /** 있으면 타석 이름을 "<bayLabel> N번" 으로 보여준다 (예: "골프" → "골프 1번"). 없으면 DB 표시 이름. */
  bayLabel?: string;
  /** 한 타석에 PC 가 여럿인 경우 묶을 bay_code 목록 (예: [["A-06","A-07"]]). 묶인 칸은 하나로 센다. */
  mergeBays?: string[][];
  /** 있으면 /status?k=<키> 링크만으로 열린다(아파트 전용 게시판 공유용). 키를 바꾸면 기존 링크는 막힌다. */
  linkKeySha256?: string;
};

export type ResidentBayState = "in_use" | "empty" | "closed" | "checking" | "maintenance";
export type ResidentBay = { code: string; name: string; state: ResidentBayState; remainingMinutes?: number };

export type ResidentBayInput = { id: string; bay_code: string; display_name: string | null; status: string | null };
export type ResidentAgentInput = {
  bayId: string;
  online: boolean;
  telemetry?: { observedAt: string; gameRunning?: boolean | null; usage?: { state: string; endsAt?: string | null } } | null;
};

// RESIDENT_VIEW_ACCOUNTS = [{"login":"songdo","passwordSha256":"<hex>","storeId":"<uuid>","bayCodePrefix":"A-","title":"송도 골프 이용현황","bayLabel":"골프","mergeBays":[["A-06","A-07"]]}]
export function parseResidentAccounts(raw: string | undefined): ResidentAccount[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((a): a is ResidentAccount =>
      !!a && typeof a.login === "string" && a.login.length > 0 &&
      typeof a.passwordSha256 === "string" && /^[0-9a-f]{64}$/i.test(a.passwordSha256) &&
      typeof a.storeId === "string" && typeof a.bayCodePrefix === "string" && typeof a.title === "string" &&
      (a.bayLabel === undefined || typeof a.bayLabel === "string") &&
      (a.linkKeySha256 === undefined || (typeof a.linkKeySha256 === "string" && /^[0-9a-f]{64}$/i.test(a.linkKeySha256))) &&
      (a.mergeBays === undefined || (Array.isArray(a.mergeBays) &&
        a.mergeBays.every((g: unknown) => Array.isArray(g) && g.every((c) => typeof c === "string")))));
  } catch {
    return [];
  }
}

function sameText(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function checkResidentLogin(accounts: ResidentAccount[], login: string, password: string) {
  const hash = createHash("sha256").update(password).digest("hex");
  return accounts.find((a) => a.login === login.trim() && sameText(a.passwordSha256.toLowerCase(), hash)) ?? null;
}

export function findResidentByLinkKey(accounts: ResidentAccount[], key: string | undefined) {
  if (!key) return null;
  const hash = createHash("sha256").update(key).digest("hex");
  return accounts.find((a) => a.linkKeySha256 && sameText(a.linkKeySha256.toLowerCase(), hash)) ?? null;
}

// 쿠키 = login.만료ms.서명. 서명에 비밀번호 해시를 섞어 비밀번호를 바꾸면 기존 접속이 모두 끊긴다.
export function signResidentCookie(account: ResidentAccount, secret: string, expiresMs: number) {
  const body = `${account.login}.${expiresMs}`;
  const mac = createHmac("sha256", secret).update(`${body}.${account.passwordSha256.toLowerCase()}`).digest("hex");
  return `${body}.${mac}`;
}

export function verifyResidentCookie(accounts: ResidentAccount[], secret: string, value: string | undefined, nowMs: number) {
  if (!value || !secret) return null;
  const [login, expires, mac] = value.split(".");
  const account = accounts.find((a) => a.login === login);
  const expiresMs = Number(expires);
  if (!account || !mac || !Number.isFinite(expiresMs) || expiresMs <= nowMs) return null;
  return sameText(signResidentCookie(account, secret, expiresMs), value) ? account : null;
}

export function buildResidentBays(
  bays: ResidentBayInput[], agents: ResidentAgentInput[], bayCodePrefix: string, nowMs: number, telemetryMaxAgeMs: number,
  bayLabel?: string, mergeBays: string[][] = []
): ResidentBay[] {
  const list: ResidentBay[] = bays
    .filter((bay) => bay.bay_code.startsWith(bayCodePrefix))
    .sort((a, b) => a.bay_code.localeCompare(b.bay_code))
    .map((bay) => {
      const number = Number(bay.bay_code.slice(bayCodePrefix.length));
      const name = bayLabel && Number.isInteger(number) ? `${bayLabel} ${number}번` : bay.display_name || bay.bay_code;
      const base = { code: bay.bay_code, name };
      if (bay.status === "maintenance") return { ...base, state: "maintenance" as const };
      const mine = agents.filter((a) => a.bayId === bay.id);
      if (!mine.some((a) => a.online)) return { ...base, state: "closed" as const };
      const fresh = mine
        .map((a) => a.telemetry)
        .filter((t): t is NonNullable<typeof t> => !!t && nowMs - Date.parse(t.observedAt) <= telemetryMaxAgeMs)
        .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))[0];
      if (!fresh) return { ...base, state: "checking" as const };
      const endsMs = fresh.usage?.state === "active" && fresh.usage.endsAt ? Date.parse(fresh.usage.endsAt) : NaN;
      if (Number.isFinite(endsMs) && endsMs > nowMs) {
        return { ...base, state: "in_use" as const, remainingMinutes: Math.max(1, Math.ceil((endsMs - nowMs) / 60_000)) };
      }
      return { ...base, state: "empty" as const };
    });
  // 묶인 PC 들은 첫 칸 자리에 한 칸으로: 하나라도 이용 중이면 이용 중(남은 시간은 긴 쪽).
  const rank: Record<ResidentBayState, number> = { in_use: 0, empty: 1, checking: 2, maintenance: 3, closed: 4 };
  for (const group of mergeBays) {
    const members = list.filter((b) => group.includes(b.code));
    if (members.length < 2) continue;
    const best = members.reduce((a, b) => (rank[b.state] < rank[a.state] ? b : a));
    const remaining = Math.max(...members.map((b) => b.remainingMinutes ?? 0));
    const numbers = members.map((b) => Number(b.code.slice(bayCodePrefix.length)));
    const name = bayLabel && numbers.every(Number.isInteger) ? `${bayLabel} ${numbers.join("·")}번` : members.map((b) => b.name).join(" · ");
    const merged: ResidentBay = { code: members[0].code, name, state: best.state, ...(best.state === "in_use" ? { remainingMinutes: remaining } : {}) };
    list.splice(list.indexOf(members[0]), 1, merged);
    for (const extra of members.slice(1)) list.splice(list.indexOf(extra), 1);
  }
  return list;
}
