import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { buildResidentBays, checkResidentLogin, findResidentByLinkKey, parseResidentAccounts, signResidentCookie, verifyResidentCookie } from "./resident-status.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const accounts = parseResidentAccounts(JSON.stringify([
  { login: "songdo", passwordSha256: sha("pw1"), storeId: "s", bayCodePrefix: "A-", title: "t" },
  { login: "broken", passwordSha256: "nothex", storeId: "s", bayCodePrefix: "", title: "t" }
]));

test("only well-formed accounts load; login checks the password", () => {
  assert.equal(accounts.length, 1);
  assert.equal(checkResidentLogin(accounts, " songdo ", "pw1")?.login, "songdo");
  assert.equal(checkResidentLogin(accounts, "songdo", "wrong"), null);
  assert.deepEqual(parseResidentAccounts("not json"), []);
});

test("cookie expires and dies when the password changes", () => {
  const now = 1_000_000;
  const cookie = signResidentCookie(accounts[0], "secret", now + 60_000);
  assert.equal(verifyResidentCookie(accounts, "secret", cookie, now)?.login, "songdo");
  assert.equal(verifyResidentCookie(accounts, "secret", cookie, now + 60_001), null);
  assert.equal(verifyResidentCookie(accounts, "other", cookie, now), null);
  const changed = [{ ...accounts[0], passwordSha256: sha("pw2") }];
  assert.equal(verifyResidentCookie(changed, "secret", cookie, now), null);
  assert.equal(verifyResidentCookie(accounts, "secret", cookie.replace("songdo", "songdx"), now), null);
});

test("bay states: in use with minutes left, empty, PC off, stale, maintenance, park excluded", () => {
  const now = Date.parse("2026-12-09T05:00:00Z");
  const fresh = "2026-12-09T04:58:00Z";
  const bays = [
    { id: "1", bay_code: "A-01", display_name: "골프 1번", status: "available" },
    { id: "2", bay_code: "A-02", display_name: "골프 2번", status: "available" },
    { id: "3", bay_code: "A-03", display_name: null, status: "available" },
    { id: "4", bay_code: "A-04", display_name: "골프 4번", status: "available" },
    { id: "5", bay_code: "A-05", display_name: "골프 5번", status: "maintenance" },
    { id: "9", bay_code: "P-01", display_name: "파크 1번", status: "available" }
  ];
  const agents = [
    { bayId: "1", online: true, telemetry: { observedAt: fresh, usage: { state: "active", endsAt: "2026-12-09T05:14:30Z" } } },
    { bayId: "2", online: true, telemetry: { observedAt: fresh, usage: { state: "awaiting_input", endsAt: null } } },
    { bayId: "3", online: false, telemetry: { observedAt: fresh, usage: { state: "active", endsAt: "2026-12-09T05:30:00Z" } } },
    { bayId: "4", online: true, telemetry: { observedAt: "2026-12-09T04:40:00Z", usage: { state: "active", endsAt: "2026-12-09T05:30:00Z" } } },
    { bayId: "9", online: true, telemetry: { observedAt: fresh, usage: { state: "active", endsAt: "2026-12-09T06:00:00Z" } } }
  ];
  assert.equal(buildResidentBays(bays, agents, "A-", now, 630_000, "골프")[2].name, "골프 3번");
  assert.deepEqual(buildResidentBays(bays, agents, "A-", now, 630_000), [
    { code: "A-01", name: "골프 1번", state: "in_use", remainingMinutes: 15 },
    { code: "A-02", name: "골프 2번", state: "empty" },
    { code: "A-03", name: "A-03", state: "closed" },
    { code: "A-04", name: "골프 4번", state: "checking" },
    { code: "A-05", name: "골프 5번", state: "maintenance" }
  ]);
  // 한 타석의 PC 2대(2번 비어 있음 + 1번 이용 중) → 한 칸, 이용 중
  const merged = buildResidentBays(bays, agents, "A-", now, 630_000, "골프", [["A-01", "A-02"]]);
  assert.equal(merged.length, 4);
  assert.deepEqual(merged[0], { code: "A-01", name: "골프 1·2번", state: "in_use", remainingMinutes: 15 });
  assert.deepEqual(buildResidentBays(bays, agents, "A-", now, 630_000, "골프", [["A-02", "A-03"]])[1],
    { code: "A-02", name: "골프 2·3번", state: "empty" });
});

test("mergeBays in account config", () => {
  const base = { login: "s", passwordSha256: "a".repeat(64), storeId: "x", bayCodePrefix: "A-", title: "t" };
  assert.equal(parseResidentAccounts(JSON.stringify([{ ...base, mergeBays: [["A-06", "A-07"]] }])).length, 1);
  assert.equal(parseResidentAccounts(JSON.stringify([{ ...base, mergeBays: "A-06" }])).length, 0);
});

test("share link key opens the account; wrong, empty or malformed keys do not", () => {
  const base = { login: "s", passwordSha256: "a".repeat(64), storeId: "x", bayCodePrefix: "A-", title: "t" };
  const list = parseResidentAccounts(JSON.stringify([{ ...base, linkKeySha256: sha("k1") }]));
  assert.equal(findResidentByLinkKey(list, "k1")?.login, "s");
  assert.equal(findResidentByLinkKey(list, "k2"), null);
  assert.equal(findResidentByLinkKey(list, ""), null);
  assert.equal(findResidentByLinkKey(list, undefined), null);
  assert.equal(findResidentByLinkKey(accounts, "k1"), null);
  assert.equal(parseResidentAccounts(JSON.stringify([{ ...base, linkKeySha256: "short" }])).length, 0);
});