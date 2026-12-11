import assert from "node:assert/strict";
import { test } from "node:test";
import { dashboard, loginPage } from "../src/web.mjs";

test("browser forms keep the same-origin POST header and suppress cross-origin referrers", () => {
  const consent = loginPage({ consent: {
    clientName: "Test client", redirectHost: "client.example", redirectOrigin: "https://client.example",
    handle: "fixture", cookie: "test-cookie=fixture",
  } });
  for (const response of [loginPage(), consent, dashboard({ status: "empty", from: "2026-11-26", to: "2026-12-02" })]) {
    assert.equal(response.headers.get("Referrer-Policy"), "same-origin");
    assert.match(response.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  }
  assert.match(consent.headers.get("Content-Security-Policy"), /form-action 'self' https:\/\/client\.example;/);
  assert.equal(consent.headers.get("Set-Cookie"), "test-cookie=fixture");
});
