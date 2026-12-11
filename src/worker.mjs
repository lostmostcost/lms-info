import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { authorizeMcp, readScope } from "./auth.mjs";
import { sameSecret } from "./form-auth.mjs";
import { browserInstall, configured, grantVersion, logout, webAuthorized, webLogin, withOwnerKeys } from "./owner-auth.mjs";
import { CanvasError } from "./canvas.mjs";
import { campusRecord, canvasConnection } from "./canvas-connection.mjs";
import { briefing, range, snapshotSchema } from "./campus.mjs";
import { accessConfig, emailLogin, setupChecks } from "./email-auth.mjs";
import { headers, json, readBody, redirect, RequestError, text } from "./http.mjs";
import { LmsError } from "./lms.mjs";
import { lmsConnection, lmsGrant, lmsReady } from "./lms-connection.mjs";
import { serveMcp } from "./mcp.mjs";
import { publishSnapshot, readSnapshot } from "./storage.mjs";
import { copyMcpScript, dashboard, invalidRange, workerSetupPage } from "./web.mjs";

const maxSnapshotBytes = 256 * 1024;

async function snapshots(request, env) {
  if (!["GET", "POST"].includes(request.method)) return text("Method not allowed.", 405);
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!(await sameSecret(env.IMPORT_KEY, token))) return json({ error: "Unauthorized" }, 401);
  if (request.method === "GET") {
    const current = await readSnapshot(env.HAL_DB);
    return json({ revision: current?.revision ?? 0 }, 200, { ETag: '"' + (current?.revision ?? 0) + '"' });
  }
  const match = /^"(0|[1-9]\d*)"$/.exec(request.headers.get("If-Match") ?? "");
  if (!match || !Number.isSafeInteger(Number(match[1]))) return json({ error: "A valid snapshot If-Match revision is required." }, 428);
  const raw = await readBody(request, "application/json", maxSnapshotBytes);
  let parsed;
  try { parsed = snapshotSchema.safeParse(JSON.parse(raw)); }
  catch { return json({ error: "Invalid JSON." }, 400); }
  if (!parsed.success) return json({ error: "Snapshot failed validation.", fields: parsed.error.issues.slice(0, 16).map((issue) => issue.path.join(".")) }, 422);
  if (Date.parse(parsed.data.observedAt) > Date.now() + 5 * 60_000) return json({ error: "observedAt is in the future." }, 422);
  const revision = Number(match[1]);
  const result = await publishSnapshot(env.HAL_DB, parsed.data, revision);
  if (result === "conflict") return json({ error: "Snapshot revision changed. Review current data before trying again." }, 412);
  if (result === "older") return json({ error: "An older observation cannot replace the current snapshot." }, 409);
  if (result === "incomplete") return json({ error: "A partial snapshot cannot overwrite the current snapshot." }, 409);
  return json({ status: result, revision: result === "published" ? revision + 1 : revision }, result === "published" ? 201 : 200);
}

const web = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const owner = browserInstall(env);
    if (owner && url.pathname === "/assets/copy-mcp.js" && request.method === "GET") {
      return new Response(copyMcpScript, { headers: { ...headers, "Content-Type": "text/javascript; charset=utf-8" } });
    }
    if (url.pathname.startsWith("/canvas/")) return canvasConnection(request, env);
    if (url.pathname.startsWith("/lms/")) return lmsConnection(request, env);
    if (url.pathname === "/authorize") return authorizeMcp(request, env, () => lmsGrant(env));
    if (url.pathname === "/v1/snapshot" && !owner) return snapshots(request, env);
    if (owner && ["/login", "/login/start", "/login/callback"].includes(url.pathname)) return emailLogin(request, env, accessConfig(env));
    if (url.pathname === "/login") return webLogin(request, env);
    if (url.pathname === "/logout") return logout(request);
    if (url.pathname !== "/" && url.pathname !== "/v1/briefing") return text("Not found.", 404);
    if (request.method !== "GET") return text("Method not allowed.", 405);
    const api = url.pathname === "/v1/briefing";
    if (!(await webAuthorized(request, env))) return api ? json({ error: "Unauthorized" }, 401) : redirect("/login");
    if (owner && !(await lmsReady(env))) {
      return api ? json({ error: "LMS_SETUP_REQUIRED", setup: "/lms/connect" }, 409) : redirect("/lms/connect");
    }
    let period;
    try { period = range({ from: url.searchParams.get("from") ?? undefined, to: url.searchParams.get("to") ?? undefined }); }
    catch { return api ? json({ error: "Choose a valid range of 1 to 31 days." }, 400) : invalidRange(); }
    const result = briefing(await campusRecord(env), period);
    return api ? json(result) : dashboard(result, { owner });
  },
};

const mcp = {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname !== "/mcp") return text("Not found.", 404);
    const owner = browserInstall(env);
    const connection = owner ? await lmsGrant(env) : null;
    if (ctx.auth.userId !== "owner" || !ctx.auth.scope.includes(readScope) || (owner && !connection)
        || !(await sameSecret(await grantVersion(env, connection), ctx.props?.version))) {
      return json({ error: "Reconnect to authorize this client." }, 401, {
        "WWW-Authenticate": 'Bearer error="invalid_token", resource_metadata="' + env.PUBLIC_ORIGIN + '/.well-known/oauth-protected-resource/mcp", scope="' + readScope + '"',
      });
    }
    const response = await serveMcp(request, env);
    const responseHeaders = new Headers(response.headers);
    responseHeaders.set("Cache-Control", "no-store");
    responseHeaders.set("X-Content-Type-Options", "nosniff");
    return new Response(response.body, { status: response.status, headers: responseHeaders });
  },
};

export default {
  async fetch(request, bindings, ctx) {
    const url = new URL(request.url);
    const origin = url.origin;
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    const workerSubdomain = url.hostname.endsWith(".workers.dev") && !url.port && url.protocol === "https:";
    const publicOrigin = bindings.PUBLIC_ORIGIN ?? (workerSubdomain ? origin : undefined);
    if (origin !== publicOrigin || (url.protocol !== "https:" && !loopback)) return text("Wrong service origin.", 421);
    const owner = browserInstall(bindings);
    const identity = owner ? accessConfig(bindings) : null;
    if (!configured(bindings) || (owner && !identity)) {
      return request.method === "GET" && url.pathname === "/" && bindings.CAMPUS_SOURCE === "lms"
        ? workerSetupPage(origin + "/login/callback", setupChecks(bindings)) : text("Service setup is incomplete.", 503);
    }
    try {
      const env = await withOwnerKeys({
        ...bindings, PUBLIC_ORIGIN: publicOrigin, VERIFIED_OWNER_EMAIL: identity?.email,
        ...(identity ? { LMS_INFO_ACCESS_ISSUER: identity.issuer } : {}),
      });
      const oauth = new OAuthProvider({
        apiRoute: "/mcp",
        apiHandler: mcp,
        defaultHandler: web,
        authorizeEndpoint: "/authorize",
        tokenEndpoint: "/oauth/token",
        clientRegistrationEndpoint: "/oauth/register",
        clientIdMetadataDocumentEnabled: true,
        resourceMetadata: { resource: origin + "/mcp", authorization_servers: [origin], resource_name: "lms-info" },
        requiredScopes: [readScope],
        scopesSupported: [readScope, "offline_access"],
        accessTokenTTL: 3600,
        refreshTokenTTL: 30 * 24 * 60 * 60,
      });
      return await oauth.fetch(request, env, ctx);
    } catch (error) {
      if (error instanceof CanvasError || error instanceof LmsError) return json({ error: error.code, message: error.message }, 503);
      if (error instanceof RequestError) return json({ error: error.message }, error.status);
      return text("Campus service is currently unavailable.", 503);
    }
  },
};
