import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

const origin = "http://127.0.0.1:8787";
const secrets = Object.fromEntries((await readFile(new URL("../.dev.vars", import.meta.url), "utf8"))
  .split("\n").filter(Boolean).map((line) => line.split("=")));
const { READ_KEY, IMPORT_KEY } = secrets;
const fixture = JSON.parse(await readFile(new URL("../examples/demo.json", import.meta.url), "utf8"));
const request = (path, init = {}) => fetch(origin + path, { redirect: "manual", signal: AbortSignal.timeout(20_000), ...init });
const encode = (fields) => new URLSearchParams(fields);
const postForm = (path, fields, cookie) => request(path, {
  method: "POST", headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}) }, body: encode(fields),
});
const jsonHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

assert.equal((await request("/v1/briefing")).status, 401);
assert.equal((await request("/mcp")).status, 401);
assert.equal((await request("/")).status, 303);
const protectedResource = await (await request("/.well-known/oauth-protected-resource/mcp")).json();
assert.equal(protectedResource.resource, origin + "/mcp");
assert.deepEqual(protectedResource.scopes_supported, ["campus:read"]);

const importHeaders = { ...jsonHeaders, Authorization: "Bearer " + IMPORT_KEY, "If-Match": '"0"' };
const { revision } = await (await request("/v1/snapshot", { headers: importHeaders })).json();
assert.equal(revision, 0, "The smoke test only seeds an empty local D1 database.");
const seed = { method: "POST", headers: importHeaders, body: JSON.stringify(fixture) };
assert.equal((await request("/v1/snapshot", seed)).status, 201);
assert.equal((await request("/v1/snapshot", seed)).status, 412);
assert.equal((await request("/v1/snapshot", { ...seed, headers: { ...importHeaders, "If-Match": '"1"' } })).status, 200);
assert.equal((await request("/v1/snapshot", { ...seed, headers: { ...importHeaders, Authorization: "Bearer " + READ_KEY } })).status, 401);
console.log("PASS revision validation and publishing permission");

const login = await postForm("/login", { key: READ_KEY });
assert.equal(login.status, 303);
const webCookie = login.headers.get("Set-Cookie").split(";")[0];
const lookup = "?from=2026-11-26&to=2026-12-02";
const dashboard = await request("/" + lookup, { headers: { Cookie: webCookie } });
assert.match(await dashboard.text(), /확정 일정 충돌[\s\S]*세미나 수업/);
const result = await (await request("/v1/briefing" + lookup, { headers: { Cookie: webCookie } })).json();
assert.equal(result.revision, 1);
assert.equal(result.conflicts.length, 1);
assert.equal(result.needsCheck[0].submitted, "unknown");
console.log("PASS browser login and briefing");

const callback = "http://127.0.0.1:6199/oauth/callback";
const register = await request("/oauth/register", {
  method: "POST", headers: jsonHeaders,
  body: JSON.stringify({ client_name: "HAL synthetic smoke", redirect_uris: [callback], grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none" }),
});
assert.equal(register.status, 201);
const { client_id } = await register.json();
const verifier = randomBytes(32).toString("base64url");
const params = encode({
  client_id, redirect_uri: callback, response_type: "code", state: "hal-local-smoke",
  scope: "campus:read offline_access", resource: origin + "/mcp",
  code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
});
const consent = await request("/authorize?" + params);
assert.equal(consent.status, 200);
const consentCookie = consent.headers.get("Set-Cookie").split(";")[0];
const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())?.[1];
assert.ok(handle);
const approve = { action: "allow", key: READ_KEY, handle };
assert.equal((await postForm("/authorize", approve)).status, 400);
const accepted = await postForm("/authorize", approve, consentCookie);
assert.equal(accepted.status, 303);
assert.equal((await postForm("/authorize", approve, consentCookie)).status, 400);
const location = new URL(accepted.headers.get("Location"));
assert.equal(location.searchParams.get("state"), "hal-local-smoke");
const code = location.searchParams.get("code");
assert.ok(code);
const exchange = await request("/oauth/token", {
  method: "POST", body: encode({ grant_type: "authorization_code", client_id, code, code_verifier: verifier, redirect_uri: callback, resource: origin + "/mcp" }),
});
assert.equal(exchange.status, 200, "OAuth code exchange failed.");
const { access_token, refresh_token } = await exchange.json();
assert.ok(access_token && refresh_token);

const rpc = (method, params, id) => request("/mcp", {
  method: "POST", headers: { ...jsonHeaders, Authorization: "Bearer " + access_token, "MCP-Protocol-Version": "2025-11-25" },
  body: JSON.stringify({ jsonrpc: "2.0", method, params, id }),
});
const initialization = await rpc("initialize", {
  protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "hal-smoke", version: "0.1.0" },
}, 1);
assert.equal(initialization.status, 200);
assert.equal((await initialization.json()).result.serverInfo.name, "lms-info");
assert.equal((await rpc("notifications/initialized")).status, 202);
const tools = (await (await rpc("tools/list", {}, 2)).json()).result.tools;
assert.deepEqual(tools.map((tool) => tool.name), ["get_campus_briefing"]);
assert.equal(tools[0].annotations.readOnlyHint, true);
const response = await rpc("tools/call", {
  name: "get_campus_briefing", arguments: { from: "2026-11-26", to: "2026-12-02" },
}, 3);
assert.equal(response.status, 200);
assert.deepEqual((await response.json()).result.structuredContent, result);
assert.equal((await request("/v1/snapshot", { ...seed, headers: { ...importHeaders, Authorization: "Bearer " + access_token } })).status, 401);
console.log("PASS OAuth PKCE, one-time consent, read-only MCP and web/MCP parity");
