import assert from "node:assert/strict";
import { test } from "node:test";
import { accessConfig, setupChecks } from "../src/email-auth.mjs";
import { dashboard, emailLoginPage, loginPage, workerSetupPage } from "../src/web.mjs";

test("browser forms keep the same-origin POST header and suppress cross-origin referrers", () => {
  const consent = loginPage({ consent: {
    clientName: "Test client", redirectHost: "client.example", redirectOrigin: "https://client.example",
    handle: "fixture", cookie: "test-cookie=fixture",
  } });
  const emailLogin = emailLoginPage({ accessOrigin: "https://team.cloudflareaccess.com" });
  for (const response of [loginPage(), consent, emailLogin, dashboard({ status: "empty", from: "2026-11-26", to: "2026-12-02" })]) {
    assert.equal(response.headers.get("Referrer-Policy"), "same-origin");
    assert.match(response.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  }
  assert.match(consent.headers.get("Content-Security-Policy"), /form-action 'self' https:\/\/client\.example;/);
  assert.match(emailLogin.headers.get("Content-Security-Policy"), /form-action 'self' https:\/\/team\.cloudflareaccess\.com;/);
  assert.equal(consent.headers.get("Set-Cookie"), "test-cookie=fixture");
});

test("accessConfig trims surrounding spaces and trailing slashes while setupChecks reports status without leaking values", async () => {
  const issuer = "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/client_id_123456";
  const parsed = accessConfig({
    LMS_INFO_OWNER_EMAIL: "  Student@KHU.ac.kr ",
    LMS_INFO_ACCESS_ISSUER: " " + issuer + "/ ",
    LMS_INFO_ACCESS_SECRET: " secret-value-1234567890 ",
  });
  assert.deepEqual(parsed, {
    email: "student@khu.ac.kr",
    issuer,
    origin: "https://team.cloudflareaccess.com",
    clientId: "client_id_123456",
    secret: "secret-value-1234567890",
  });
  const checks = setupChecks({
    LMS_INFO_OWNER_KEY: "short",
    LMS_INFO_OWNER_EMAIL: "user@gmail.com",
    LMS_INFO_ACCESS_ISSUER: issuer + "/",
  });
  assert.deepEqual(checks.map((c) => [c.name, c.ok]), [
    ["LMS_INFO_OWNER_KEY", false],
    ["LMS_INFO_OWNER_EMAIL", false],
    ["LMS_INFO_ACCESS_ISSUER", true],
    ["LMS_INFO_ACCESS_SECRET", false],
  ]);
  const html = await workerSetupPage("https://lms-info.example.workers.dev/login/callback", checks).text();
  assert.match(html, /LMS_INFO_OWNER_KEY[\s\S]*형식 확인 필요/);
  assert.match(html, /LMS_INFO_ACCESS_ISSUER[\s\S]*설정됨/);
  assert.match(html, /LMS_INFO_ACCESS_SECRET[\s\S]*미설정/);
  assert.doesNotMatch(html, /user@gmail\.com|client_id_123456|short/);
});
