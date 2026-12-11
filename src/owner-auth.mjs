import { form, sameSecret, sign } from "./form-auth.mjs";
import { redirect, text } from "./http.mjs";
import { loginPage } from "./web.mjs";

const browserLifetime = 60 * 60 * 8;
const cookieName = "lms_info_session";

export const browserInstall = (env) => env.CAMPUS_SOURCE === "lms" && env.LMS_INFO_OWNER_KEY !== undefined;
const ownerKeyPattern = /^[!-~]{32,128}$/;
export const ownerKey = (env) => typeof env.LMS_INFO_OWNER_KEY === "string" ? env.LMS_INFO_OWNER_KEY.trim() : "";

export async function loginKeyMatches(env, received) {
  return !browserInstall(env) && sameSecret(env.READ_KEY, received);
}

export async function withOwnerKeys(env) {
  const key = ownerKey(env);
  if (!browserInstall(env) || !ownerKeyPattern.test(key)) return env;
  const [readKey, vaultKey] = await Promise.all([
    sign(key, JSON.stringify(["lms-info:web-and-oauth:v2", env.VERIFIED_OWNER_EMAIL, env.LMS_INFO_ACCESS_ISSUER])),
    sign(key, "lms-info:credential-encryption:v1"),
  ]);
  return { ...env, LMS_INFO_OWNER_KEY: key, READ_KEY: readKey, LMS_VAULT_KEY: vaultKey };
}

export function configured(env) {
  if (browserInstall(env)) return ownerKeyPattern.test(ownerKey(env));
  return /^[a-f0-9]{64}$/.test(env.READ_KEY ?? "") && /^[a-f0-9]{64}$/.test(env.IMPORT_KEY ?? "") && env.READ_KEY !== env.IMPORT_KEY;
}

export const grantVersion = (env, connection) => sign(env.READ_KEY, "lms-info:mcp-grant:v2:" + (connection ?? ""));

const cookie = (value, maxAge, secure) =>
  cookieName + "=" + value + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAge + (secure ? "; Secure" : "");

export async function webAuthorized(request, env) {
  const value = request.headers.get("Cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  const [expires, proof, extra] = value?.split(".") ?? [];
  const now = Math.floor(Date.now() / 1000);
  if (extra !== undefined || !/^\d{10}$/.test(expires ?? "") || Number(expires) <= now || Number(expires) > now + browserLifetime) return false;
  return sameSecret(await sign(env.READ_KEY, "hal-web-v1:" + expires), proof);
}

export async function webLogin(request, env) {
  if (request.method === "GET") return loginPage();
  if (request.method !== "POST") return text("Method not allowed.", 405);
  const input = await form(request);
  if (!input || !(await loginKeyMatches(env, input.get("key")))) return loginPage({ invalid: true });
  return startWebSession(request, env);
}

export async function startWebSession(request, env, next = "/") {
  const expires = Math.floor(Date.now() / 1000) + browserLifetime;
  const proof = await sign(env.READ_KEY, "hal-web-v1:" + expires);
  return redirect(next, { "Set-Cookie": cookie(expires + "." + proof, browserLifetime, new URL(request.url).protocol === "https:") });
}

export async function logout(request) {
  if (request.method !== "POST") return text("Method not allowed.", 405);
  if (!(await form(request))) return text("Forbidden.", 403);
  return redirect("/login", { "Set-Cookie": cookie("", 0, new URL(request.url).protocol === "https:") });
}
