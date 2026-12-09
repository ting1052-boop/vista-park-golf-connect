import { NextResponse } from "next/server";
import { checkResidentLogin, signResidentCookie } from "@/lib/resident-status";
import { RESIDENT_COOKIE, RESIDENT_COOKIE_DAYS, residentConfig } from "../session";

// 상대 경로로 돌려보낸다: Oracle 리버스 프록시 뒤에서 request.url 은 내부 주소일 수 있다.
function back(location: string) {
  return new NextResponse(null, { status: 303, headers: { Location: location } });
}

export async function POST(request: Request) {
  const form = await request.formData();
  const { accounts, secret } = residentConfig();
  const account = secret
    ? checkResidentLogin(accounts, String(form.get("login") ?? ""), String(form.get("password") ?? ""))
    : null;
  if (!account) {
    // ponytail: 공용 비밀번호라 잠금 대신 실패 시 1초 지연만. 무차별 대입이 보이면 IP별 제한 추가.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return back("/status?error=1");
  }
  const maxAge = RESIDENT_COOKIE_DAYS * 24 * 60 * 60;
  const response = back("/status");
  response.cookies.set(RESIDENT_COOKIE, signResidentCookie(account, secret, Date.now() + maxAge * 1000), {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/status", maxAge
  });
  return response;
}
