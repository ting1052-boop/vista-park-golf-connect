import assert from "node:assert/strict";
import test from "node:test";
import { agentApiBaseHint } from "./agent-api-base-url.ts";

test("agent base hint is omitted unless a safe HTTPS origin is configured", () => {
  assert.deepEqual(agentApiBaseHint(""), {});
  assert.deepEqual(agentApiBaseHint("http://example.com"), {});
  assert.deepEqual(agentApiBaseHint("https://example.com/api"), {});
  assert.deepEqual(agentApiBaseHint("https://user:secret@example.com"), {});
  assert.deepEqual(agentApiBaseHint("https://example.com/"), { apiBaseUrl: "https://example.com" });
});
