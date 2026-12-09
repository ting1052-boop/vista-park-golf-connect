import { NextResponse } from "next/server";
import { RESIDENT_COOKIE } from "../session";

export async function POST() {
  const response = new NextResponse(null, { status: 303, headers: { Location: "/status" } });
  response.cookies.set(RESIDENT_COOKIE, "", { path: "/status", maxAge: 0 });
  return response;
}
