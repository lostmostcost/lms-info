import { z } from "zod";
import { snapshotSchema } from "./campus.mjs";

export const canvasOrigin = "https://khcanvas.khu.ac.kr";
export const canvasScopes = [
  "url:GET|/api/v1/users/:user_id/profile",
  "url:GET|/api/v1/courses/:id",
  "url:GET|/api/v1/courses/:course_id/assignments",
];
const canvasId = z.union([z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String), z.string().regex(/^[1-9]\d{0,19}$/)]);
const title = z.string().trim().min(1).transform((value) => value.slice(0, 180));
const optionalDate = z.iso.datetime({ offset: true }).nullish();
const courseSchema = z.object({ id: canvasId, name: title, enrollment_term_id: canvasId });
const assignmentSchema = z.object({
  id: canvasId,
  name: title,
  due_at: optionalDate,
  unlock_at: optionalDate,
  lock_at: optionalDate,
  submission_types: z.array(z.string()).optional(),
  submission: z.object({ submitted_at: optionalDate, workflow_state: z.string().optional(), missing: z.boolean().optional() }).nullish(),
});
const assignmentsPage = z.array(assignmentSchema).max(160);
const tokenSchema = z.object({
  access_token: z.string().min(1).max(4096),
  refresh_token: z.string().min(1).max(4096).optional(),
  expires_in: z.number().int().positive().max(86400),
});

export function canvasConfig(env) {
  if (env.CAMPUS_SOURCE !== "canvas") return null;
  const candidate = z.object({
    CANVAS_CLIENT_ID: canvasId, CANVAS_CLIENT_SECRET: z.string().min(1).max(4096),
    CANVAS_USER_ID: canvasId, CANVAS_COURSE_ID: canvasId, CANVAS_TERM_ID: canvasId,
    CANVAS_VAULT_KEY: z.string().regex(/^[a-f0-9]{64}$/),
    PUBLIC_ORIGIN: z.url().refine((url) => url.startsWith("https://") && new URL(url).origin === url),
  }).safeParse(env);
  if (!candidate.success) throw new CanvasError("CANVAS_CONFIG", "Canvas 연결 설정을 확인하세요.");
  return candidate.data;
}

export class CanvasError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const invalid = () => new CanvasError("CANVAS_RESPONSE", "Canvas 응답을 확인할 수 없습니다.");
const unauthorized = () => new CanvasError("CANVAS_AUTH", "Canvas 연결이 필요합니다. 관리 화면에서 학교 계정을 다시 연결하세요.");

function validated(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw invalid();
  return result.data;
}

async function canvasRequest(url, init, fetcher) {
  let response;
  try { response = await fetcher(url.toString(), { ...init, redirect: "manual", signal: AbortSignal.timeout(4500) }); }
  catch { throw new CanvasError("CANVAS_UNAVAILABLE", "Canvas에 연결할 수 없습니다. 잠시 뒤 다시 시도하세요."); }
  if (response.status === 401 || (response.status >= 300 && response.status < 400)) throw unauthorized();
  if (response.status === 403) throw new CanvasError("CANVAS_SCOPE", "Canvas에서 과목 또는 읽기 권한을 허용하지 않았습니다.");
  if (response.status === 429) throw new CanvasError("CANVAS_RATE_LIMIT", "Canvas 요청이 제한됐습니다. 잠시 뒤 다시 시도하세요.");
  if (!response.ok) throw new CanvasError("CANVAS_UNAVAILABLE", "Canvas 조회가 완료되지 않았습니다.");
  let data;
  try { data = JSON.parse((await response.text()).replace(/^while\(1\);/, "")); }
  catch { throw invalid(); }
  return { data, link: response.headers.get("Link") };
}

export function canvasAuthorization(config, state) {
  const url = new URL("/login/oauth2/auth", canvasOrigin);
  url.search = new URLSearchParams({
    client_id: config.CANVAS_CLIENT_ID, response_type: "code", state,
    redirect_uri: config.PUBLIC_ORIGIN + "/canvas/callback", scope: canvasScopes.join(" "),
  }).toString();
  return url.href;
}

export async function exchangeCanvasToken(config, credentials, fetcher = fetch) {
  const body = new URLSearchParams({ client_id: config.CANVAS_CLIENT_ID, client_secret: config.CANVAS_CLIENT_SECRET, ...credentials });
  if (credentials.grant_type === "authorization_code") body.set("redirect_uri", config.PUBLIC_ORIGIN + "/canvas/callback");
  const url = new URL("/login/oauth2/token", canvasOrigin);
  const network = async (target, init) => {
    const response = await fetcher(target, init);
    if (response.status === 400 || response.status === 401) return new Response(null, { status: 401 });
    return response;
  };
  const { data } = await canvasRequest(url, { method: "POST", body }, network);
  const { access_token, refresh_token, expires_in } = validated(tokenSchema, data);
  return { access: access_token, refresh: refresh_token ?? credentials.refresh_token, expiresAt: Date.now() + expires_in * 1000 };
}

function getCanvas(url, access, fetcher) {
  return canvasRequest(url, { method: "GET", headers: { Accept: "application/json", Authorization: "Bearer " + access } }, fetcher);
}

export async function assertCanvasOwner(config, access, fetcher = fetch) {
  const { data } = await getCanvas(new URL("/api/v1/users/self/profile", canvasOrigin), access, fetcher);
  if (validated(canvasId, data?.id) !== config.CANVAS_USER_ID) throw new CanvasError("CANVAS_ACCOUNT", "설정된 학교 계정과 일치하지 않습니다.");
}

const loginId = (value) => typeof value === "string" ? value.trim().toLowerCase().replace(/@khu\.ac\.kr$/, "") : "";
const loginIdMismatch = () => new CanvasError("CANVAS_ACCOUNT", "Canvas 계정의 로그인 ID(login_id·sis_user_id)가 저장한 학교 로그인 아이디와 일치하지 않습니다.");
const emailMismatch = () => new CanvasError("CANVAS_ACCOUNT", "이캠퍼스(Canvas) 계정 설정의 연락 방법(이메일)에 확인 완료된 경희대 이메일(@khu.ac.kr)이 등록되어 있지 않습니다.");

function sessionMatchesProfile(claims, canvasUserId, profile) {
  if (!claims || typeof claims !== "object") return false;
  const nested = claims.user && typeof claims.user === "object" ? claims.user : {};
  const numericCandidates = [
    claims.user_id, claims.lms_user_id, claims.canvas_user_id, claims.custom_canvas_user_id, claims.uid, claims.sub,
    nested.id, nested.user_id, nested.lms_user_id,
  ];
  if (numericCandidates.some((value) => canvasId.safeParse(value).data === canvasUserId)) return true;
  const profileLogins = [profile.login_id, profile.sis_user_id].map(loginId).filter(Boolean);
  if (!profileLogins.length) return false;
  const loginCandidates = [
    claims.user_login, claims.login_id, claims.sis_user_id, claims.user_code, claims.custom_canvas_user_login_id,
    nested.login_id, nested.user_login, nested.sis_user_id,
  ].map(loginId).filter(Boolean);
  return loginCandidates.some((value) => profileLogins.includes(value));
}

export async function verifyCanvasIdentity(access, { schoolId, email, sessionClaims }, fetcher = fetch) {
  const { data: profile } = await getCanvas(new URL("/api/v1/users/self/profile", canvasOrigin), access, fetcher);
  const canvasUserId = validated(canvasId, profile?.id);
  const owner = loginId(schoolId);
  const directMatch = Boolean(owner && [profile.login_id, profile.sis_user_id].some((value) => loginId(value) === owner));
  if (!directMatch && !sessionMatchesProfile(sessionClaims, canvasUserId, profile)) throw loginIdMismatch();

  const first = new URL("/api/v1/users/self/communication_channels?per_page=100", canvasOrigin);
  const seen = new Set();
  for (let url = first; url;) {
    if (seen.size >= 6 || seen.has(url.href)) throw invalid();
    seen.add(url.href);
    const result = await getCanvas(url, access, fetcher);
    if (!Array.isArray(result.data)) throw invalid();
    const found = result.data.some((entry) => entry?.type === "email" && entry.workflow_state === "active"
      && typeof entry.address === "string" && entry.address.trim().toLowerCase() === email
      && (entry.user_id == null || canvasId.safeParse(entry.user_id).data === canvasUserId));
    if (found) return canvasUserId;
    url = nextPage(result.link, first);
  }
  throw emailMismatch();
}

function nextPage(link, initial) {
  const matches = [...(link ?? "").matchAll(/<([^>]+)>\s*;\s*rel="?next"?(?=\s*(?:;|,|$))/gi)];
  if (!matches.length) return null;
  let url;
  try { url = new URL(matches[0][1], initial); }
  catch { throw invalid(); }
  if (matches.length !== 1 || url.origin !== canvasOrigin || url.pathname !== initial.pathname
      || url.username || url.password || url.hash || url.searchParams.has("access_token")) throw invalid();
  return url;
}

function submissionStatus(assignment) {
  if (!assignment.submission_types?.some((type) => type !== "none" && type !== "on_paper")) return "unknown";
  const entry = assignment.submission;
  if (!entry) return "unknown";
  if (entry.submitted_at) return "yes";
  if (entry.workflow_state === "unsubmitted" || entry.missing === true) return "no";
  return ["submitted", "pending_review"].includes(entry.workflow_state) ? "yes" : "unknown";
}

export async function loadCanvasAssignments(config, access, fetcher = fetch) {
  await assertCanvasOwner(config, access, fetcher);
  const base = new URL("/api/v1/courses/" + config.CANVAS_COURSE_ID, canvasOrigin);
  const { data } = await getCanvas(base, access, fetcher);
  const course = validated(courseSchema, data);
  if (course.id !== config.CANVAS_COURSE_ID || course.enrollment_term_id !== config.CANVAS_TERM_ID) {
    throw new CanvasError("CANVAS_COURSE", "Canvas 과목 또는 학기가 설정과 일치하지 않습니다.");
  }
  const first = new URL(base.href + "/assignments?include[]=submission&per_page=100");
  const assignments = [];
  const seen = new Set();
  for (let url = first; url;) {
    if (seen.size === 6 || seen.has(url.href)) throw invalid();
    seen.add(url.href);
    const page = await getCanvas(url, access, fetcher);
    for (const item of validated(assignmentsPage, page.data)) {
      assignments.push({
        sourceId: item.id, title: item.name, dueAt: item.due_at ?? null,
        unlockAt: item.unlock_at ?? null, lockAt: item.lock_at ?? null,
        submitted: submissionStatus(item),
        sourceUrl: canvasOrigin + "/courses/" + course.id + "/assignments/" + item.id,
      });
    }
    if (assignments.length > 160) throw invalid();
    url = nextPage(page.link, first);
  }
  return {
    revision: null,
    source: "canvas",
    snapshot: validated(snapshotSchema, {
      schemaVersion: 1, observedAt: new Date().toISOString(), termId: course.enrollment_term_id,
      course: { sourceId: course.id, title: course.name }, coverage: "partial",
      events: [], assignments, personalTasks: [],
    }),
  };
}
