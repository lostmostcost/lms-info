import { z } from "zod";
import { browserInstall, webAuthorized } from "./owner-auth.mjs";
import { assertCanvasOwner, CanvasError, canvasOrigin, verifyCanvasIdentity } from "./canvas.mjs";
import { emailLoginLocation } from "./email-auth.mjs";
import { form, sameSecret } from "./form-auth.mjs";
import { redirect, text } from "./http.mjs";
import { CookieJar, schoolLogin, tokenPayload } from "./khu-login.mjs";
import { LmsClient, LmsError } from "./lms.mjs";
import { lmsSetupPage } from "./web.mjs";

/**
 * `CAMPUS_SOURCE=lms`: the KHU LMS read the way LearningXXX reads it
 * (credential-service.ts). The school ID and password and a Canvas access
 * token are entered by the owner on /lms/connect, checked with the school
 * before they are kept, and stored sealed with LMS_VAULT_KEY. The sign-in
 * session is kept sealed too and reused until its LearningX token expires.
 */
const hex64 = /^[a-f0-9]{64}$/;
const courseIdPattern = /^[1-9]\d{0,19}$/;
const loginLease = 30_000;
const failedPause = 2 * 60_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encode = (bytes) => Array.from(new Uint8Array(bytes), (n) => n.toString(16).padStart(2, "0")).join("");
const decode = (value) => Uint8Array.from(value.match(/../g), (pair) => Number.parseInt(pair, 16));

const notConnected = () => new LmsError("LMS_NOT_CONNECTED", "LMS 연결이 필요합니다. 관리 화면(/lms/connect)에서 학교 계정 또는 Canvas 액세스 토큰을 등록하세요.");
const bothRequired = () => new LmsError("LMS_SETUP_REQUIRED", "경희대 학교 계정과 Canvas 액세스 토큰을 모두 등록하세요. 서버의 /lms/connect에서 설정할 수 있습니다.");
const rejectedError = () => new LmsError("LMS_SCHOOL_REJECTED", "학교가 저장된 아이디 또는 비밀번호를 거부했습니다. 계정 잠김을 막기 위해 다시 시도하지 않습니다. 관리 화면에서 다시 저장하세요.");
const pausedError = () => new LmsError("LMS_LOGIN_FAILED", "학교 로그인 서버에 연결하지 못했습니다. 몇 분 뒤 다시 시도하세요.");
const busyError = () => new LmsError("LMS_BUSY", "학교 로그인을 진행 중입니다. 잠시 뒤 다시 시도하세요.");

/** Courses as `95899=논리회로,12345`; titles are optional and Canvas names win when available. */
export function parseCourseList(value) {
  if (!value?.trim()) return [];
  const courses = value.split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [id, ...title] = part.split("=");
    if (!courseIdPattern.test(id.trim())) throw new LmsError("LMS_CONFIG", "LMS_COURSE_IDS에는 숫자 과목 ID를 쉼표로 구분해 넣으세요.");
    const name = title.join("=").trim().slice(0, 120);
    return { id: id.trim(), ...(name ? { title: name } : {}) };
  });
  if (courses.length > 20 || new Set(courses.map((c) => c.id)).size !== courses.length) throw new LmsError("LMS_CONFIG", "LMS_COURSE_IDS는 중복 없이 20개까지 넣을 수 있습니다.");
  return courses;
}

export function lmsConfig(env) {
  if (env.CAMPUS_SOURCE !== "lms") return null;
  if (!hex64.test(env.LMS_VAULT_KEY ?? "")) throw new LmsError("LMS_CONFIG", "LMS 연결 설정(LMS_VAULT_KEY)을 확인하세요.");
  return { vaultKey: env.LMS_VAULT_KEY, courses: parseCourseList(env.LMS_COURSE_IDS) };
}

async function vault(config, uses) {
  return crypto.subtle.importKey("raw", decode(config.vaultKey), { name: "AES-GCM" }, false, uses);
}

const sealing = (purpose, iv) => ({ name: "AES-GCM", iv, additionalData: encoder.encode("hal-lms-v1:" + purpose) });

async function seal(config, purpose, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(sealing(purpose, iv), await vault(config, ["encrypt"]), encoder.encode(JSON.stringify(value)));
  return encode(iv) + "." + encode(encrypted);
}

async function unseal(config, purpose, value) {
  if (!/^[a-f0-9]{24}\.(?:[a-f0-9]{2})+$/.test(value ?? "")) throw notConnected();
  const [iv, body] = value.split(".");
  try {
    const plain = await crypto.subtle.decrypt(sealing(purpose, decode(iv)), await vault(config, ["decrypt"]), decode(body));
    return JSON.parse(decoder.decode(plain));
  } catch { throw notConnected(); }
}

const schoolSchema = z.strictObject({ schoolId: z.string().min(1).max(64), password: z.string().min(1).max(256) });
const sessionSchema = z.strictObject({ token: z.string().min(1).max(8192), cookies: z.array(z.unknown()).max(64) });
const linkSchema = z.object({
  token: z.string(), schoolId: z.string(), email: z.email(), canvasUserId: z.string().regex(courseIdPattern), version: z.uuid(),
});

const readRow = (db) => db.prepare("SELECT * FROM lms_connection WHERE slot = 1").first();

async function ensureRow(db) {
  await db.prepare("INSERT INTO lms_connection (slot, generation) VALUES (1, ?) ON CONFLICT(slot) DO NOTHING").bind(crypto.randomUUID()).run();
}

const sessionOf = (value, sealed, cached) => ({ token: value.token, jar: new CookieJar(value.cookies), sealed, cached });

/**
 * The school sign-in session: the stored one while its token is good, else one
 * new sign-in under a lease so two requests never sign in at once. A refusal
 * is remembered and never retried; a failure pauses sign-in for two minutes.
 */
export async function schoolSession(db, config, fetcher = fetch, { stale = null, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const row = await readRow(db);
    if (!row?.sealed_school) throw notConnected();
    const now = Date.now();
    if (row.sealed_session && row.sealed_session !== stale && row.session_expires > now + 60_000) {
      try { return sessionOf(sessionSchema.parse(await unseal(config, "session:" + row.generation, row.sealed_session)), row.sealed_session, true); }
      catch { /* sealed under another key or generation: sign in again */ }
    }
    if (row.school_rejected) throw rejectedError();
    if (row.retry_after > now) throw pausedError();
    if (row.lease_until > now) {
      if (attempt >= 8) throw busyError();
      await wait(1500);
      continue;
    }
    const until = now + loginLease;
    const claim = await db.prepare("UPDATE lms_connection SET lease_until = ? WHERE slot = 1 AND generation = ? AND lease_until = ?")
      .bind(until, row.generation, row.lease_until).run();
    if (claim.meta.changes !== 1) {
      if (attempt >= 8) throw busyError();
      continue;
    }
    try {
      const login = await schoolLogin(schoolSchema.parse(await unseal(config, "school", row.sealed_school)), fetcher);
      if (login.result === "rejected") {
        await db.prepare("UPDATE lms_connection SET school_rejected = 1, sealed_session = NULL, session_expires = 0 WHERE slot = 1 AND generation = ?").bind(row.generation).run();
        throw rejectedError();
      }
      if (login.result !== "signed_in") {
        await db.prepare("UPDATE lms_connection SET retry_after = ? WHERE slot = 1 AND generation = ?").bind(Date.now() + failedPause, row.generation).run();
        throw pausedError();
      }
      const value = { token: login.token, cookies: login.jar.toJSON() };
      const sealed = await seal(config, "session:" + row.generation, value);
      await db.prepare("UPDATE lms_connection SET sealed_session = ?, session_expires = ?, retry_after = 0 WHERE slot = 1 AND generation = ?")
        .bind(sealed, login.expiresAt, row.generation).run();
      return sessionOf(value, sealed, false);
    } finally {
      await db.prepare("UPDATE lms_connection SET lease_until = 0 WHERE slot = 1 AND generation = ? AND lease_until = ?")
        .bind(row.generation, until).run().catch(() => {});
    }
  }
}

/** A read-only LMS client for this request, from what the owner connected. */
export async function lmsClient(env, config, fetcher = fetch) {
  const db = env.HAL_DB;
  const row = await readRow(db);
  const owner = browserInstall(env);
  const link = owner ? await verifiedCanvasLink(env, config, row) : null;
  if (owner && !link) throw bothRequired();
  if (!row || (!row.sealed_school && !row.sealed_canvas_token)) throw notConnected();
  const canvasToken = link?.token ?? (row.sealed_canvas_token ? (await unseal(config, "canvas-token", row.sealed_canvas_token)).token : null);
  if (link) {
    try { await assertCanvasOwner({ CANVAS_USER_ID: link.canvasUserId }, canvasToken, fetcher); }
    catch (error) {
      if (error instanceof CanvasError) throw new LmsError(error.code, error.message);
      throw error;
    }
  }
  return new LmsClient({
    getSession: row.sealed_school ? (options) => schoolSession(db, config, fetcher, options) : null,
    canvasToken, courses: config.courses, fetcher,
  });
}

/** Asks Canvas whether this access token works. */
export async function checkCanvasToken(token, fetcher = fetch) {
  try {
    const response = await fetcher(canvasOrigin + "/api/v1/users/self", {
      method: "GET", headers: { Accept: "application/json", Authorization: "Bearer " + token }, redirect: "manual", signal: AbortSignal.timeout(8000),
    });
    await response.body?.cancel();
    if (response.status === 200) return "ok";
    return response.status === 401 || (response.status >= 300 && response.status < 400) ? "rejected" : "failed";
  } catch {
    return "failed";
  }
}

const seoul = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

async function storedValue(config, purpose, value) {
  if (!value) return null;
  try {
    return await unseal(config, purpose, value);
  } catch (error) {
    if (error.code !== "LMS_NOT_CONNECTED") throw error;
    return null;
  }
}

async function verifiedCanvasLink(env, config, row) {
  if (!row?.sealed_school || !row.sealed_canvas_token || row.school_rejected) return null;
  const [school, canvas] = await Promise.all([
    storedValue(config, "school", row.sealed_school), storedValue(config, "canvas-token", row.sealed_canvas_token),
  ]);
  const result = linkSchema.safeParse(canvas);
  if (!result.success || !school || result.data.schoolId !== school.schoolId || result.data.email !== env.VERIFIED_OWNER_EMAIL) return null;
  return result.data;
}

/** Reports valid stored values without returning them to the caller. */
async function connectionStatus(env, config) {
  const row = await readRow(env.HAL_DB);
  const [school, token] = await Promise.all([
    storedValue(config, "school", row?.sealed_school),
    browserInstall(env) ? verifiedCanvasLink(env, config, row) : storedValue(config, "canvas-token", row?.sealed_canvas_token),
  ]);
  return {
    school: Boolean(school), schoolRejected: Boolean(school && row.school_rejected), canvasToken: Boolean(token),
    ready: Boolean(school && !row.school_rejected && token),
    session: school && row.sealed_session && row.session_expires > Date.now() ? seoul.format(new Date(row.session_expires)) : null,
  };
}

export async function lmsReady(env) {
  return (await connectionStatus(env, lmsConfig(env))).ready;
}

export async function lmsGrant(env) {
  const row = await readRow(env.HAL_DB);
  const link = await verifiedCanvasLink(env, lmsConfig(env), row);
  return link ? row.generation + ":" + link.version : null;
}

export async function lmsConnection(request, env, fetcher = fetch) {
  let config;
  try { config = lmsConfig(env); }
  catch (error) { return text(error.message, 503); }
  if (!config) return text("Not found.", 404);
  const url = new URL(request.url);
  if (url.pathname !== "/lms/connect") return text("Not found.", 404);
  const owner = browserInstall(env);
  if (owner && !(await webAuthorized(request, env))) {
    return request.method === "GET" ? redirect(emailLoginLocation("/lms/connect")) : text("다시 로그인한 뒤 설정을 저장하세요.", 403);
  }
  const db = env.HAL_DB;
  const done = async (message, code = 200) => lmsSetupPage({
    message, status: await connectionStatus(env, config), mcpUrl: owner ? url.origin + "/mcp" : undefined, canvasOrigin,
  }, code);
  if (request.method === "GET") return owner ? done() : lmsSetupPage({ canvasOrigin });
  if (request.method !== "POST") return text("Method not allowed.", 405);
  const input = await form(request);
  if (!input || (!owner && !(await sameSecret(env.IMPORT_KEY, input.get("key"))))) return text("Forbidden.", 403);
  const action = input.get("action");
  if (action === "status") return done("현재 연결 상태입니다.");
  if (action === "school") {
    const credentials = schoolSchema.safeParse({ schoolId: input.get("school_id")?.trim(), password: input.get("password") });
    if (!credentials.success || !/^[A-Za-z0-9._@-]+$/.test(credentials.data.schoolId)) return done("학교 아이디와 비밀번호를 입력하세요.", 400);
    const login = await schoolLogin(credentials.data, fetcher);
    if (login.result === "rejected") return done("학교가 아이디 또는 비밀번호를 거부했습니다. 저장하지 않았습니다. 여러 번 틀리면 계정이 잠길 수 있으니 확인 후 다시 입력하세요.", 400);
    if (login.result !== "signed_in") return done("학교 로그인 서버와 연결하지 못해 확인하지 못했습니다. 저장하지 않았습니다. 잠시 뒤 다시 시도하세요.", 502);
    const generation = crypto.randomUUID();
    await ensureRow(db);
    const existing = owner ? await readRow(db) : null;
    const previous = await storedValue(config, "school", existing?.sealed_school);
    const invalidateToken = owner && previous?.schoolId !== credentials.data.schoolId;
    await db.prepare("UPDATE lms_connection SET sealed_school = ?, sealed_canvas_token = CASE WHEN ? THEN NULL ELSE sealed_canvas_token END, school_rejected = 0, sealed_session = ?, session_expires = ?, generation = ?, lease_until = 0, retry_after = 0 WHERE slot = 1")
      .bind(await seal(config, "school", credentials.data), Number(invalidateToken), await seal(config, "session:" + generation, { token: login.token, cookies: login.jar.toJSON() }), login.expiresAt, generation).run();
    return done("학교 로그인을 확인하고 저장했습니다.");
  }
  if (action === "token") {
    const token = input.get("canvas_token")?.trim() ?? "";
    if (!/^[A-Za-z0-9~._-]{16,512}$/.test(token)) return done("Canvas 액세스 토큰을 붙여 넣으세요.", 400);
    if (owner) {
      const row = await readRow(db);
      const school = await storedValue(config, "school", row?.sealed_school);
      if (!school || row.school_rejected) return done("학교 계정을 먼저 확인하고 저장하세요.", 409);
      const session = await storedValue(config, "session:" + row.generation, row?.sealed_session);
      const sessionClaims = tokenPayload(session?.token);
      let canvasUserId;
      try { canvasUserId = await verifyCanvasIdentity(token, { schoolId: school.schoolId, email: env.VERIFIED_OWNER_EMAIL, sessionClaims }, fetcher); }
      catch (error) {
        if (!(error instanceof CanvasError)) throw error;
        if (error.code === "CANVAS_ACCOUNT") return done(error.message + " 일치하지 않은 토큰은 저장하지 않았습니다.", 403);
        if (error.code === "CANVAS_AUTH") return done("Canvas가 이 액세스 토큰을 받지 않았습니다.", 400);
        return done("Canvas에서 계정 소유자를 확인하지 못했습니다. 토큰 권한을 확인하고 다시 시도하세요.", 502);
      }
      const sealed = await seal(config, "canvas-token", {
        token, canvasUserId, schoolId: school.schoolId, email: env.VERIFIED_OWNER_EMAIL, version: crypto.randomUUID(),
      });
      const update = await db.prepare("UPDATE lms_connection SET sealed_canvas_token = ? WHERE slot = 1 AND generation = ? AND school_rejected = 0")
        .bind(sealed, row.generation).run();
      if (update.meta.changes !== 1) return done("학교 연결이 바뀌었습니다. 토큰을 다시 확인하세요.", 409);
      return done("학교 이메일과 Canvas 토큰이 같은 학교 계정에 속하는지 확인하고 저장했습니다.");
    }
    const checked = await checkCanvasToken(token, fetcher);
    if (checked === "rejected") return done("Canvas가 이 액세스 토큰을 받지 않았습니다. 저장하지 않았습니다. 이캠퍼스 설정에서 새 토큰을 발급해 붙여 넣으세요.", 400);
    if (checked !== "ok") return done("Canvas에 연결하지 못해 토큰을 확인하지 못했습니다. 저장하지 않았습니다.", 502);
    await ensureRow(db);
    await db.prepare("UPDATE lms_connection SET sealed_canvas_token = ? WHERE slot = 1").bind(await seal(config, "canvas-token", { token })).run();
    return done("Canvas 액세스 토큰을 확인하고 저장했습니다.");
  }
  if (action === "clear_school") {
    await db.prepare("UPDATE lms_connection SET sealed_school = NULL, sealed_canvas_token = CASE WHEN ? THEN NULL ELSE sealed_canvas_token END, school_rejected = 0, sealed_session = NULL, session_expires = 0, generation = ?, lease_until = 0, retry_after = 0 WHERE slot = 1")
      .bind(Number(owner), crypto.randomUUID()).run();
    return done(owner ? "학교 계정과 연결된 토큰을 지웠습니다." : "저장된 학교 계정과 로그인 세션을 지웠습니다.");
  }
  if (action === "clear_token") {
    await db.prepare("UPDATE lms_connection SET sealed_canvas_token = NULL WHERE slot = 1").run();
    return done("저장된 Canvas 액세스 토큰을 지웠습니다. 학교 쪽 토큰은 Canvas 사용자 설정에서 삭제하세요.");
  }
  return done("알 수 없는 요청입니다.", 400);
}
