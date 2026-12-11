import { z } from "zod";
import { form, sameSecret, sign } from "./form-auth.mjs";
import { assertCanvasOwner, canvasAuthorization, canvasConfig, canvasOrigin, CanvasError, exchangeCanvasToken, loadCanvasAssignments } from "./canvas.mjs";
import { redirect, text } from "./http.mjs";
import { lmsBriefingRecord } from "./lms.mjs";
import { lmsClient, lmsConfig } from "./lms-connection.mjs";
import { readSnapshot } from "./storage.mjs";
import { canvasSetupPage } from "./web.mjs";

const tokensSchema = z.strictObject({
  access: z.string().min(1).max(4096),
  refresh: z.string().min(1).max(4096),
  expiresAt: z.number().int().positive(),
});
const stateCookie = "__Host-hal_canvas_state";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encode = (bytes) => Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
const decode = (value) => Uint8Array.from(value.match(/../g), (pair) => Number.parseInt(pair, 16));

const authError = () => new CanvasError("CANVAS_AUTH", "Canvas 연결이 필요합니다. 관리 화면에서 학교 계정을 다시 연결하세요.");
const busy = () => new CanvasError("CANVAS_BUSY", "Canvas 인증을 갱신 중입니다. 잠시 뒤 다시 시도하세요.");
const cookie = (value, lifetime) => stateCookie + "=" + value + "; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=" + lifetime;

async function vault(config, uses) {
  return crypto.subtle.importKey("raw", decode(config.CANVAS_VAULT_KEY), { name: "AES-GCM" }, false, uses);
}

function cipher(config, iv) {
  return { name: "AES-GCM", iv, additionalData: encoder.encode([config.CANVAS_CLIENT_ID, config.CANVAS_USER_ID].join(":")) };
}

async function seal(config, tokens) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(cipher(config, iv), await vault(config, ["encrypt"]), encoder.encode(JSON.stringify(tokens)));
  return encode(iv) + "." + encode(encrypted);
}

async function unseal(config, value) {
  if (!/^[a-f0-9]{24}\.(?:[a-f0-9]{2})+$/.test(value)) throw authError();
  const [iv, body] = value.split(".");
  try {
    const plaintext = await crypto.subtle.decrypt(cipher(config, decode(iv)), await vault(config, ["decrypt"]), decode(body));
    return tokensSchema.parse(JSON.parse(decoder.decode(plaintext)));
  } catch { throw authError(); }
}

async function readAccess(db, config, fetcher) {
  const row = await db.prepare("SELECT sealed_tokens, generation, lease_until FROM canvas_connection WHERE slot = 1").first();
  if (!row) throw authError();
  const tokens = await unseal(config, row.sealed_tokens);
  const now = Date.now();
  if (tokens.expiresAt > now + 60_000) return tokens.access;
  if (row.lease_until > now) throw busy();
  const until = now + 15_000;
  const claim = await db.prepare("UPDATE canvas_connection SET lease_until = ? WHERE slot = 1 AND generation = ? AND lease_until = ?")
    .bind(until, row.generation, row.lease_until).run();
  if (claim.meta.changes !== 1) throw busy();
  try {
    const refreshed = await exchangeCanvasToken(config, { grant_type: "refresh_token", refresh_token: tokens.refresh }, fetcher);
    const encrypted = await seal(config, tokensSchema.parse(refreshed));
    const updated = await db.prepare("UPDATE canvas_connection SET sealed_tokens = ?, generation = ?, lease_until = 0 WHERE slot = 1 AND generation = ? AND lease_until = ?")
      .bind(encrypted, crypto.randomUUID(), row.generation, until).run();
    if (updated.meta.changes !== 1) throw authError();
    return refreshed.access;
  } finally {
    await db.prepare("UPDATE canvas_connection SET lease_until = 0 WHERE slot = 1 AND generation = ? AND lease_until = ?")
      .bind(row.generation, until).run().catch(() => {});
  }
}

export async function campusRecord(env, fetcher = fetch) {
  const lms = lmsConfig(env);
  if (lms) return lmsBriefingRecord(await lmsClient(env, lms, fetcher));
  const config = canvasConfig(env);
  if (!config) return readSnapshot(env.HAL_DB);
  return loadCanvasAssignments(config, await readAccess(env.HAL_DB, config, fetcher), fetcher);
}

function readState(request) {
  const value = request.headers.get("Cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(stateCookie + "="))?.slice(stateCookie.length + 1);
  return /^([a-f0-9]{64})\.(\d{10})\.([a-f0-9]{64})$/.exec(value ?? "");
}

export async function canvasConnection(request, env, fetcher = fetch) {
  const config = canvasConfig(env);
  if (!config) return text("Not found.", 404);
  const url = new URL(request.url);
  const db = env.HAL_DB;
  if (url.pathname === "/canvas/connect" && request.method === "GET") return canvasSetupPage(canvasOrigin);
  if (url.pathname === "/canvas/callback" && request.method === "GET") {
    const state = readState(request);
    const code = url.searchParams.get("code");
    const fresh = state && Number(state[2]) > Math.floor(Date.now() / 1000)
      && state[1] === url.searchParams.get("state")
      && await sameSecret(await sign(env.IMPORT_KEY, "canvas-connect:" + state[1] + ":" + state[2]), state[3]);
    if (!fresh || !code || code.length > 4096) return text("Canvas 연결을 다시 시작하세요.", 400);
    const tokens = await exchangeCanvasToken(config, { grant_type: "authorization_code", code }, fetcher);
    await assertCanvasOwner(config, tokens.access, fetcher);
    const checked = tokensSchema.safeParse(tokens);
    if (!checked.success) throw authError();
    await db.prepare("INSERT INTO canvas_connection (slot, sealed_tokens, generation) VALUES (1, ?, ?) ON CONFLICT(slot) DO UPDATE SET sealed_tokens = excluded.sealed_tokens, generation = excluded.generation, lease_until = 0")
      .bind(await seal(config, checked.data), crypto.randomUUID()).run();
    return redirect("/canvas/connect?connected=1", { "Set-Cookie": cookie("", 0) });
  }
  if (!["/canvas/connect", "/canvas/disconnect"].includes(url.pathname) || request.method !== "POST") return text("Not found.", 404);
  const input = await form(request);
  if (!input || !(await sameSecret(env.IMPORT_KEY, input.get("key")))) return text("Forbidden.", 403);
  if (url.pathname === "/canvas/disconnect") {
    await db.prepare("DELETE FROM canvas_connection WHERE slot = 1").run();
    return redirect("/canvas/connect", { "Set-Cookie": cookie("", 0) });
  }
  const state = encode(crypto.getRandomValues(new Uint8Array(32)));
  const expires = Math.floor(Date.now() / 1000) + 600;
  const mac = await sign(env.IMPORT_KEY, "canvas-connect:" + state + ":" + expires);
  return redirect(canvasAuthorization(config, state), { "Set-Cookie": cookie([state, expires, mac].join("."), 600) });
}
