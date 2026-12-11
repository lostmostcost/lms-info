import { canvasOrigin } from "./canvas.mjs";

/**
 * KHU school sign-in, ported from LearningXXX (apps/desktop/host/src/school-login.ts).
 * The SSO entry returns through LearningX, so one sign-in sets the LearningX
 * API token (`xn_api_token`, about two hours). A Worker has no cookie store,
 * so this file keeps one per sign-in and follows redirects itself.
 */
export const ssoOrigin = "https://e-campus.khu.ac.kr";
export const loginUrl = ssoOrigin + "/xn-sso/login.php?auto_login=&sso_only=&cvs_lgn=true&return_url="
  + encodeURIComponent(ssoOrigin + "/xn-sso/gw-cb.php?from=web_redirect&login_type=standalone&return_url="
    + encodeURIComponent(canvasOrigin + "/learningx/login"));
const submitUrl = ssoOrigin + "/xn-sso/gw-cb.php";
const schoolRejected = /로그인 오류|인증에 실패/;
const csrfCookie = "xn_sso_csrf_token_for_this_login";
export const learningxCookie = "xn_api_token";
const userAgent = "Mozilla/5.0 (compatible; lms-info/0.3)";
const maxHops = 8;
/** When the token is not a JWT we can read, assume less than its usual two hours. */
const fallbackLifetime = 90 * 60_000;

export const schoolHost = (hostname) => hostname === "khu.ac.kr" || hostname.endsWith(".khu.ac.kr");

const domainMatch = (host, domain) => host === domain || host.endsWith("." + domain);
const pathMatch = (path, cookiePath) => path === cookiePath
  || (path.startsWith(cookiePath) && (cookiePath.endsWith("/") || path[cookiePath.length] === "/"));
const defaultPath = (path) => path.lastIndexOf("/") > 0 ? path.slice(0, path.lastIndexOf("/")) : "/";

/** Cookies of one school sign-in. Only khu.ac.kr hosts can set or receive them. */
export class CookieJar {
  #cookies;

  constructor(cookies = []) {
    this.#cookies = (Array.isArray(cookies) ? cookies : []).filter((c) => c && typeof c.name === "string"
      && typeof c.value === "string" && typeof c.domain === "string" && schoolHost(c.domain) && typeof c.path === "string");
  }

  toJSON() {
    const now = Date.now();
    return this.#cookies.filter((c) => c.expires === null || c.expires > now).map((c) => ({ ...c }));
  }

  store(url, headers) {
    const target = new URL(url);
    const lines = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
    for (const line of lines) this.#set(target, line);
  }

  #set(url, line) {
    const [pair, ...attributes] = line.split(";");
    const split = pair.indexOf("=");
    if (split < 1) return;
    const name = pair.slice(0, split).trim();
    const value = pair.slice(split + 1).trim();
    let domain = url.hostname;
    let hostOnly = true;
    let path = defaultPath(url.pathname);
    let expires = null;
    let maxAge = null;
    for (const attribute of attributes) {
      const at = attribute.indexOf("=");
      const key = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
      const raw = at < 0 ? "" : attribute.slice(at + 1).trim();
      if (key === "domain" && raw) {
        const candidate = raw.replace(/^\./, "").toLowerCase();
        if (!domainMatch(url.hostname, candidate) || !schoolHost(candidate)) return;
        domain = candidate;
        hostOnly = false;
      } else if (key === "path" && raw.startsWith("/")) path = raw;
      else if (key === "max-age" && /^-?\d+$/.test(raw)) maxAge = Number(raw);
      else if (key === "expires" && !Number.isNaN(Date.parse(raw))) expires = Date.parse(raw);
    }
    if (maxAge !== null) expires = Date.now() + maxAge * 1000;
    this.#cookies = this.#cookies.filter((c) => !(c.name === name && c.domain === domain && c.path === path));
    if (expires !== null && expires <= Date.now()) return;
    this.#cookies.push({ name, value, domain, hostOnly, path, expires });
  }

  #matching(url) {
    const target = new URL(url);
    const now = Date.now();
    return this.#cookies
      .filter((c) => (c.expires === null || c.expires > now)
        && (c.hostOnly ? target.hostname === c.domain : domainMatch(target.hostname, c.domain))
        && pathMatch(target.pathname, c.path))
      .sort((a, b) => b.path.length - a.path.length);
  }

  header(url) {
    return this.#matching(url).map((c) => c.name + "=" + c.value).join("; ");
  }

  get(url, name) {
    return this.#matching(url).find((c) => c.name === name)?.value;
  }
}

/**
 * One request in the sign-in session: cookies go with it, every hop's cookies
 * are kept, and redirects are followed only to https khu.ac.kr pages.
 */
export async function schoolFetch(jar, target, init = {}, fetcher = fetch) {
  let url = new URL(target);
  let method = init.method ?? "GET";
  let body = init.body;
  const headers = new Headers(init.headers);
  headers.set("User-Agent", userAgent);
  for (let hop = 0; ; hop += 1) {
    if (url.protocol !== "https:" || !schoolHost(url.hostname)) throw new Error("left school hosts");
    const cookie = jar.header(url);
    if (cookie) headers.set("Cookie", cookie);
    else headers.delete("Cookie");
    const response = await fetcher(url.href, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(8000) });
    jar.store(url, response.headers);
    const location = response.headers.get("Location");
    if (response.status < 300 || response.status >= 400 || !location) return { response, url };
    await response.body?.cancel();
    if (hop === maxHops) throw new Error("too many redirects");
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      headers.delete("Content-Type");
    }
    url = new URL(location, url);
  }
}

/** Decoded JWT payload object, or null when the token is not a readable JWT. */
export function tokenPayload(token) {
  if (typeof token !== "string") return null;
  try {
    const part = token.split(".")[1]?.replace(/-/g, "+").replace(/_/g, "/");
    if (!part) return null;
    const binary = atob(part + "=".repeat((4 - (part.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const decoded = JSON.parse(new TextDecoder().decode(bytes));
    return decoded && typeof decoded === "object" && !Array.isArray(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

/** The token's own expiry, in milliseconds. */
export function tokenExpiry(token, now = Date.now()) {
  const exp = tokenPayload(token)?.exp;
  if (typeof exp === "number" && Number.isFinite(exp)) return exp * 1000;
  return now + fallbackLifetime;
}

/**
 * Replays the school sign-in form as LearningXXX does: open the login page
 * for its CSRF cookie, post the ID and password to the school, then open the
 * LearningX callback the result page names. Exactly one attempt: a refusal is
 * reported, never retried, so a wrong saved password cannot lock the account.
 * Returns `step` on failure for diagnostics; never an ID, password or cookie.
 */
export async function schoolLogin({ schoolId, password }, fetcher = fetch) {
  const jar = new CookieJar();
  try {
    const entry = await schoolFetch(jar, loginUrl, {}, fetcher);
    await entry.response.text();
    const csrf = jar.get(ssoOrigin + "/xn-sso/", csrfCookie);
    if (!csrf) return { result: "failed", step: "csrf" };
    const submitted = await schoolFetch(jar, submitUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: loginUrl },
      body: new URLSearchParams({ csrf_token: csrf, login_user_id: schoolId, login_user_password: password }).toString(),
    }, fetcher);
    const page = await submitted.response.text();
    if (schoolRejected.test(page)) return { result: "rejected" };
    const callback = /https:\/\/khcanvas\.khu\.ac\.kr\/learningx\/login\/from_cc\?result=[^"'\s<>]+/.exec(page)?.[0];
    if (callback) {
      const back = await schoolFetch(jar, callback.replaceAll("&amp;", "&"), { headers: { Referer: ssoOrigin + "/" } }, fetcher);
      await back.response.text();
    }
    const token = jar.get(canvasOrigin + "/learningx/", learningxCookie);
    if (!token) return { result: "failed", step: callback ? "token" : "callback" };
    const expiresAt = tokenExpiry(token);
    if (expiresAt <= Date.now() + 60_000) return { result: "failed", step: "expired token" };
    return { result: "signed_in", jar, token, expiresAt };
  } catch {
    return { result: "failed", step: "network" };
  }
}
