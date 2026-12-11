import type { Metadata } from "next";
import { cookies } from "next/headers";
import { findResidentByLinkKey, verifyResidentCookie, type ResidentBay } from "@/lib/resident-status";
import { getResidentBays } from "@/lib/supabase/resident-bays";
import { RESIDENT_COOKIE, residentConfig } from "./session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "타석 이용현황", robots: { index: false, follow: false }, referrer: "no-referrer" };

const badge: Record<ResidentBay["state"], { label: string; className: string }> = {
  empty: { label: "비어 있음", className: "bg-emerald-100 text-emerald-800 ring-emerald-300" },
  in_use: { label: "이용 중", className: "bg-amber-100 text-amber-900 ring-amber-300" },
  closed: { label: "운영 종료", className: "bg-gray-100 text-gray-500 ring-gray-300" },
  checking: { label: "확인 중", className: "bg-gray-100 text-gray-500 ring-gray-300" },
  maintenance: { label: "점검 중", className: "bg-rose-50 text-rose-700 ring-rose-200" }
};

function LoginForm({ error }: { error: boolean }) {
  return (
    <form method="post" action="/status/login" className="mx-auto mt-16 grid max-w-sm gap-3 rounded-md bg-white p-6 shadow-soft-line">
      <h1 className="text-xl font-extrabold">타석 이용현황</h1>
      <p className="text-sm text-[#697468]">관리사무소에서 안내받은 아이디와 비밀번호를 입력하세요.</p>
      <input name="login" autoComplete="username" placeholder="아이디" required className="rounded-md border border-[#cad8c6] px-3 py-3 text-base" />
      <input name="password" type="password" autoComplete="current-password" placeholder="비밀번호" required className="rounded-md border border-[#cad8c6] px-3 py-3 text-base" />
      {error ? <p className="text-sm font-bold text-rose-700">아이디 또는 비밀번호가 올바르지 않습니다.</p> : null}
      <button type="submit" className="rounded-md bg-vista-leaf px-4 py-3 text-base font-extrabold text-white">보기</button>
    </form>
  );
}

export default async function ResidentStatusPage({ searchParams }: { searchParams: Promise<{ error?: string; k?: string }> }) {
  const { accounts, secret } = residentConfig();
  const params = await searchParams;
  // 공유 링크(?k=)로 오면 로그인 없이 연다. 주소에 키가 남아 1분 자동 새로고침·즐겨찾기도 그대로 된다.
  const viaLink = findResidentByLinkKey(accounts, params.k);
  const account = viaLink ?? verifyResidentCookie(accounts, secret, (await cookies()).get(RESIDENT_COOKIE)?.value, Date.now());
  if (!account) {
    return <main className="min-h-screen bg-[#f4f7f2] px-4"><LoginForm error={params.error === "1"} /></main>;
  }

  let bays: ResidentBay[] = [];
  let at = Date.now();
  let failed = false;
  try {
    ({ bays, at } = await getResidentBays(account));
  } catch (error) {
    console.error("resident status load failed", error instanceof Error ? error.message : error);
    failed = true;
  }
  const empty = bays.filter((b) => b.state === "empty").length;
  const open = bays.filter((b) => b.state !== "closed" && b.state !== "maintenance").length;
  const time = new Date(at).toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit" });

  return (
    <main className="min-h-screen bg-[#f4f7f2] px-4 py-6">
      <meta httpEquiv="refresh" content="60" />
      <div className="mx-auto max-w-md">
        <h1 className="text-2xl font-extrabold">{account.title}</h1>
        <p className="mt-1 text-sm text-[#697468]">{time} 기준 · 1분마다 자동으로 새로고침됩니다</p>
        {failed ? (
          <p className="mt-6 rounded-md bg-amber-50 p-4 text-sm font-bold text-amber-900">지금 현황을 불러오지 못했습니다. 잠시 후 다시 확인해 주세요.</p>
        ) : (
          <>
            <p className="mt-5 rounded-md bg-white p-4 text-lg font-extrabold shadow-soft-line">
              {open === 0 ? "지금은 운영 시간이 아닙니다" : `빈 타석 ${empty}개 / 운영 중 ${open}개`}
            </p>
            <ul className="mt-4 grid gap-2">
              {bays.map((bay) => (
                <li key={bay.code} className="flex items-center justify-between rounded-md bg-white px-4 py-4 shadow-soft-line">
                  <span className="text-lg font-extrabold">{bay.name}</span>
                  <span className={`rounded-md px-3 py-1.5 text-sm font-extrabold ring-1 ${badge[bay.state].className}`}>
                    {badge[bay.state].label}
                    {bay.state === "in_use" && bay.remainingMinutes ? ` · 약 ${bay.remainingMinutes}분 남음` : ""}
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-4 text-xs leading-5 text-[#697468]">
              남은 시간은 시작 후 60분 기준 예상입니다. 이어서 이용하시면 달라질 수 있습니다.
            </p>
          </>
        )}
        {viaLink ? null : (
          <form method="post" action="/status/logout" className="mt-6">
            <button type="submit" className="text-xs font-bold text-[#697468] underline">로그아웃</button>
          </form>
        )}
      </div>
    </main>
  );
}
