/* eslint-disable @typescript-eslint/no-require-imports */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createApiBaseSwitch, validApiBaseUrl } = require("./api-base-switch");

test("only a bare HTTPS origin can be a server hint", () => {
  for (const value of ["http://a.test", "https://a.test/path", "https://a.test/?x=1",
    "https://a.test/#x", "https://user:pass@a.test", " https://a.test", "https://a.test\\evil"]) {
    assert.equal(validApiBaseUrl(value), null, value);
  }
  assert.equal(validApiBaseUrl("https://a.test/"), "https://a.test");
});

test("authenticated hint persists, wins over local config, and reverts after failed polls", (t) => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "vista-api-base-"));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  let time = 0;
  const reverted = [];
  const make = (configuredBaseUrl) => createApiBaseSwitch({ userDataPath, configuredBaseUrl,
    now: () => time, onRevert: (event) => reverted.push(event) });
  const first = make("https://local.test");
  assert.equal(first.current(), "https://local.test");
  first.acceptHint("http://unsafe.test");
  first.pollSucceeded();
  assert.equal(first.current(), "https://local.test");
  first.acceptHint("https://oracle.test/");
  first.pollSucceeded();
  assert.equal(first.current(), "https://oracle.test");
  const restarted = make("https://new-local.test");
  assert.equal(restarted.current(), "https://oracle.test");
  restarted.pollFailed();
  time = 599_999;
  restarted.pollFailed();
  assert.equal(restarted.current(), "https://oracle.test");
  time = 600_000;
  restarted.pollFailed();
  assert.equal(restarted.current(), "https://local.test");
  assert.deepEqual(reverted, [{ failed: "https://oracle.test", restored: "https://local.test" }]);
  assert.equal(make("https://new-local.test").current(), "https://local.test");
  // The server keeps sending the hint: the failed base is not retried for six hours.
  restarted.acceptHint("https://oracle.test"); restarted.pollSucceeded();
  assert.equal(restarted.current(), "https://local.test");
  time = 600_000 + 6 * 60 * 60_000;
  restarted.acceptHint("https://oracle.test"); restarted.pollSucceeded();
  assert.equal(restarted.current(), "https://oracle.test");
});

test("a successful poll resets the continuous failure window", (t) => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "vista-api-base-"));
  t.after(() => fs.rmSync(userDataPath, { recursive: true, force: true }));
  let time = 0;
  const base = createApiBaseSwitch({ userDataPath, configuredBaseUrl: "https://old.test", now: () => time });
  base.acceptHint("https://new.test"); base.pollSucceeded();
  base.pollFailed();
  time = 500_000; base.pollSucceeded();
  time = 600_000; base.pollFailed();
  time = 1_100_000; base.pollFailed();
  assert.equal(base.current(), "https://new.test");
});
