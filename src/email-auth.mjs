import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { form, sign } from "./form-auth.mjs";
import { redirect, text } from "./http.mjs";
import { startWebSession } from "./owner-auth.mjs";
import { emailLoginPage } from "./web.mjs";

const cookieName = "lms_info_email_login";
const lifetime = 300;
const randomPattern = /^[a-f0-9]{64}$/;
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const pendingCookie = (value, age, secure) =>
  cookieName + "=" + value + "; Path=/login/callback; HttpOnly; SameSite=Lax; Max-Age=" + age + (secure ? "; Secure" : "");

export function schoolEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{0,63}@khu\.ac\.kr$/.test(email) ? email : null;
}

const issuerPattern = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com\/cdn-cgi\/access\/sso\/oidc\/([A-Za-z0-9_-]{12,160})$/;
const secretPattern = /^[!-~]{16,512}$/;
const normalizeIssuer = (value) => typeof value === "string" ? value.trim().replace(/\/+$/, "") : "";

export function accessConfig(env) {
  const email = schoolEmail(env.LMS_INFO_OWNER_EMAIL);
  const issuer = normalizeIssuer(env.LMS_INFO_ACCESS_ISSUER);
  const clientId = issuerPattern.exec(issuer)?.[1];
  const secret = typeof env.LMS_INFO_ACCESS_SECRET === "string" ? env.LMS_INFO_ACCESS_SECRET.trim() : "";
  if (!email || !clientId || !secretPattern.test(secret)) return null;
  return { email, issuer, origin: new URL(issuer).origin, clientId, secret };
}

/** Non-secret diagnostic checklist for the 503 setup page. Never includes actual values. */
export function setupChecks(env) {
  const raw = (value) => typeof value === "string" ? value.trim() : "";
  const ownerKey = raw(env.LMS_INFO_OWNER_KEY);
  const email = raw(env.LMS_INFO_OWNER_EMAIL);
  const issuer = normalizeIssuer(env.LMS_INFO_ACCESS_ISSUER);
  const secret = raw(env.LMS_INFO_ACCESS_SECRET);
  return [
    { name: "LMS_INFO_OWNER_KEY", ok: /^[!-~]{32,128}$/.test(ownerKey), detail: !ownerKey ? "미설정" : /^[!-~]{32,128}$/.test(ownerKey) ? "설정됨" : "형식 확인 필요 (공백 없는 32~128자)" },
    { name: "LMS_INFO_OWNER_EMAIL", ok: Boolean(schoolEmail(email)), detail: !email ? "미설정" : schoolEmail(email) ? "설정됨" : "형식 확인 필요 (@khu.ac.kr 주소)" },
    { name: "LMS_INFO_ACCESS_ISSUER", ok: issuerPattern.test(issuer), detail: !issuer ? "미설정" : issuerPattern.test(issuer) ? "설정됨" : "형식 확인 필요 (https://<팀명>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<ClientID>)" },
    { name: "LMS_INFO_ACCESS_SECRET", ok: secretPattern.test(secret), detail: !secret ? "미설정" : secretPattern.test(secret) ? "설정됨" : "형식 확인 필요 (공백 없는 16~512자)" },
  ];
}

export function loginDestination(value, origin) {
  if (typeof value !== "string" || !value.startsWith("/") || value.length > 3400) return "/";
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin || url.hash) return "/";
    if (url.pathname === "/lms/connect") return url.pathname;
    if (url.pathname === "/authorize" && url.search) return url.pathname + url.search;
  } catch {
    // There is no return destination for an invalid URL.
  }
  return "/";
}

export const emailLoginLocation = (next) => "/login?" + new URLSearchParams({ next });

async function start(request, env, config) {
  const input = await form(request, 8192);
  if (!input) return text("Forbidden.", 403);
  const origin = new URL(request.url).origin;
  const next = loginDestination(input.get("next"), origin);
  const state = random();
  const browser = random();
  const verifier = random();
  const expires = Math.floor(Date.now() / 1000) + lifetime;
  const browserProof = await sign(env.READ_KEY, "email-login:" + browser);
  const challengeBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...challengeBytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  await env.HAL_DB.batch([
    env.HAL_DB.prepare("DELETE FROM email_login WHERE expires_at <= ?").bind(expires - lifetime),
    env.HAL_DB.prepare("INSERT INTO email_login (state, browser_proof, verifier, destination, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(state, browserProof, verifier, next, expires),
  ]);
  const authorize = new URL(config.issuer + "/authorization");
  authorize.search = new URLSearchParams({
    client_id: config.clientId, response_type: "code", scope: "openid email", redirect_uri: origin + "/login/callback",
    state, code_challenge: challenge, code_challenge_method: "S256",
  }).toString();
  return redirect(authorize.href, { "Set-Cookie": pendingCookie(browser, lifetime, request.url.startsWith("https:")) });
}

async function complete(request, env, config, fetcher) {
  const url = new URL(request.url);
  const { searchParams } = url;
  const state = searchParams.get("state");
  const code = searchParams.get("code");
  const browser = request.headers.get("Cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  const clearCookie = pendingCookie("", 0, url.protocol === "https:");
  const fail = (message, status) => emailLoginPage({ message, cookie: clearCookie, status, accessOrigin: config.origin });
  if (!randomPattern.test(state ?? "") || !randomPattern.test(browser ?? "") || !code || code.length > 4096) {
    return fail("이메일 인증을 완료하지 못했습니다. 다시 시작하세요.", 400);
  }
  const browserProof = await sign(env.READ_KEY, "email-login:" + browser);
  const pending = await env.HAL_DB.prepare(
    "DELETE FROM email_login WHERE state = ? AND browser_proof = ? AND expires_at > ? RETURNING verifier, destination",
  ).bind(state, browserProof, Math.floor(Date.now() / 1000)).first();
  if (!pending) return fail("이메일 인증이 만료되었거나 이미 사용됐습니다. 다시 시작하세요.", 400);
  const next = loginDestination(pending.destination, url.origin);
  try {
    const token = await fetcher(config.issuer + "/token", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({
        grant_type: "authorization_code", code, redirect_uri: url.origin + "/login/callback",
        client_id: config.clientId, client_secret: config.secret, code_verifier: pending.verifier,
      }),
    });
    if (!token.ok) {
      await token.body?.cancel();
      throw new Error("Access token exchange failed");
    }
    const { id_token: idToken } = await token.json();
    if (typeof idToken !== "string" || idToken.length > 16384) throw new Error("Invalid ID token");
    const keys = createRemoteJWKSet(new URL(config.issuer + "/jwks"), {
      [customFetch]: (input, init) => fetcher(input, { ...init, redirect: "manual" }), timeoutDuration: 5000,
    });
    const { payload } = await jwtVerify(idToken, keys, {
      issuer: config.issuer, audience: config.clientId, algorithms: ["RS256"],
      maxTokenAge: "5 minutes", requiredClaims: ["sub", "exp", "email"],
    });
    if (schoolEmail(payload.email) !== config.email || payload.email_verified === false) {
      return emailLoginPage({ next, message: "이 Worker에 등록된 경희대 이메일로 다시 인증하세요.", cookie: clearCookie, status: 403, accessOrigin: config.origin });
    }
    const response = await startWebSession(request, env, next);
    response.headers.append("Set-Cookie", clearCookie);
    return response;
  } catch {
    return emailLoginPage({ next, message: "Cloudflare Access 인증을 완료하지 못했습니다. 다시 시도하세요.", cookie: clearCookie, status: 502, accessOrigin: config.origin });
  }
}

export function emailLogin(request, env, config, fetcher = fetch) {
  const url = new URL(request.url);
  if (url.pathname === "/login" && request.method === "GET") {
    return emailLoginPage({ next: loginDestination(url.searchParams.get("next"), url.origin), accessOrigin: config.origin });
  }
  if (url.pathname === "/login/start" && request.method === "POST") return start(request, env, config);
  if (url.pathname === "/login/callback" && request.method === "GET") return complete(request, env, config, fetcher);
  return text("Method not allowed.", 405);
}
