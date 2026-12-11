import { snapshotSchema } from "./campus.mjs";
import { canvasOrigin } from "./canvas.mjs";

/**
 * KHU LMS reads, as LearningXXX does them (apps/desktop/host/src/lms-session.ts
 * createLearningSources): weekly learning from LearningX with the school
 * sign-in's token, assignments and quizzes from Canvas with the saved Canvas
 * access token (or the sign-in's cookies when Canvas accepts them). GET only.
 */
export class LmsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const maxPages = 10;
const maxDetails = 30;
const courseId = /^[1-9]\d{0,19}$/;

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const bool = (v) => (typeof v === "boolean" ? v : undefined);
const numericId = (v) => { const s = str(v); return s && courseId.test(s) ? s : undefined; };

/** LMS dates come with an offset; kept as UTC without milliseconds. */
export function utc(v) {
  if (typeof v !== "string" || !v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
}

const kindOfContent = { movie: "video", video: "video", mp4: "video", zoom: "video", pdf: "material", file: "file" };
const attendanceStates = new Set(["attendance", "none", "absent"]);
const periods = new Set(["open", "not_open", "late_after"]);

/** Weekly-learning items from LearningX modules; `detailIds` are videos whose watched seconds need the item detail. */
export function mapLearningX(modules, sourceCourseId) {
  const items = [];
  const detailIds = new Map();
  for (const module of Array.isArray(modules) ? modules : []) {
    const m = obj(module);
    const week = str(m.title)?.slice(0, 200);
    for (const raw of Array.isArray(m.module_items) ? m.module_items : []) {
      const it = obj(raw);
      const type = str(it.content_type);
      if (!type || type === "sub_header") continue;
      const data = obj(it.content_data);
      const icd = obj(data.item_content_data);
      const kind = type === "attendance_item" ? (kindOfContent[String(icd.content_type).toLowerCase()] ?? "other")
        : type === "assignment" ? "assignment" : type === "quiz" ? "quiz" : "other";
      const contentId = numericId(it.content_id);
      const moduleItemId = numericId(it.module_item_id);
      const usesAttendance = bool(data.use_attendance) ?? false;
      const attendance = str(it.attendance_status);
      const period = str(data.lecture_period_status);
      const duration = num(icd.duration);
      const item = {
        kind,
        title: (str(it.title) ?? str(icd.title) ?? "제목 없음").slice(0, 300),
        ...(week ? { week } : {}),
        ...(moduleItemId ? { moduleItemId } : {}),
        ...((type === "assignment" || type === "quiz") && contentId ? { sourceRef: type + ":" + contentId } : {}),
        completed: bool(it.completion_determinable) === false ? null : (bool(it.completed) ?? null),
        attendance: usesAttendance && attendance && attendanceStates.has(attendance) ? attendance : null,
        usesAttendance,
        period: period && periods.has(period) ? period : null,
        unlockAt: utc(data.unlock_at),
        dueAt: utc(data.due_at),
        lockAt: utc(data.lock_at),
        ...(kind === "video" && duration > 0 ? { durationSec: duration } : {}),
        ...(moduleItemId ? { url: canvasOrigin + "/courses/" + sourceCourseId + "/modules/items/" + moduleItemId } : {}),
      };
      if (kind === "video" && type === "attendance_item" && contentId && bool(icd.progress_support) !== false) detailIds.set(items.length, contentId);
      items.push(item);
    }
  }
  return { items, detailIds };
}

/** Seconds watched, from `attendance_items/:id` → attendance_data. */
export function watchedSeconds(detail) {
  const progress = num(obj(obj(detail).attendance_data).progress);
  return progress !== undefined && progress >= 0 ? progress : undefined;
}

function submissionOf(a) {
  const s = obj(a.submission);
  const state = str(s.workflow_state);
  return {
    state: ["submitted", "pending_review", "graded", "unsubmitted"].includes(state) ? state : null,
    submittedAt: utc(s.submitted_at),
    late: bool(s.late) ?? false,
    missing: bool(s.missing) ?? false,
    types: (Array.isArray(a.submission_types) ? a.submission_types : []).map(String).slice(0, 10),
  };
}

/**
 * Adds Canvas submission state to assignment items and quiz rules to quizzes.
 * Canvas assignments or quizzes the weekly page does not list are added too,
 * so a deadline is never missing.
 */
export function mergeCanvas(items, assignments, quizzes, sourceCourseId) {
  const out = items.map((i) => ({ ...i }));
  const byRef = new Map(out.flatMap((i, n) => (i.sourceRef ? [[i.sourceRef, n]] : [])));
  const quizById = new Map(quizzes.map((q) => [numericId(obj(q).id), obj(q)]).filter(([id]) => id !== undefined));
  const quizInfo = (q) => ({ quizId: numericId(q.id), lockdownBrowser: bool(q.require_lockdown_browser) ?? false, allowedAttempts: num(q.allowed_attempts) ?? null });
  const used = new Set();
  const link = (path) => canvasOrigin + "/courses/" + sourceCourseId + "/" + path;
  for (const raw of assignments) {
    const a = obj(raw);
    const id = numericId(a.id);
    if (!id) continue;
    const quizId = numericId(a.quiz_id);
    const quiz = quizId ? quizById.get(quizId) : undefined;
    if (quizId) used.add(quizId);
    const n = byRef.get("assignment:" + id) ?? (quizId ? byRef.get("quiz:" + quizId) : undefined);
    const extra = { submission: submissionOf(a), ...(quiz ? { quiz: quizInfo(quiz) } : {}) };
    if (n !== undefined) {
      const it = out[n];
      out[n] = { ...it, ...extra, dueAt: it.dueAt ?? utc(a.due_at), lockAt: it.lockAt ?? utc(a.lock_at), unlockAt: it.unlockAt ?? utc(a.unlock_at) };
      continue;
    }
    out.push({
      kind: quizId ? "quiz" : "assignment", title: (str(a.name) ?? "과제").slice(0, 300), sourceRef: "assignment:" + id,
      completed: null, attendance: null, usesAttendance: false, period: null,
      unlockAt: utc(a.unlock_at), dueAt: utc(a.due_at), lockAt: utc(a.lock_at), ...extra, url: link("assignments/" + id),
    });
  }
  for (const [id, q] of quizById) {
    if (used.has(id)) continue;
    const n = byRef.get("quiz:" + id);
    if (n !== undefined) { out[n] = { ...out[n], quiz: quizInfo(q) }; continue; }
    out.push({
      kind: "quiz", title: (str(q.title) ?? "퀴즈").slice(0, 300), sourceRef: "quiz:" + id,
      completed: null, attendance: null, usesAttendance: false, period: null,
      unlockAt: utc(q.unlock_at), dueAt: utc(q.due_at), lockAt: utc(q.lock_at), quiz: quizInfo(q), url: link("quizzes/" + id),
    });
  }
  return out;
}

/**
 * Done or not, as the LMS itself shows it. Canvas submission rules follow
 * canvas.mjs: paper or no-submission work and graded work without a
 * submission time stay unknown. Learning items use the LMS's 완료·출석 badges.
 */
export function doneState(item) {
  const s = item.submission;
  if (s) {
    if (!s.types.some((type) => type !== "none" && type !== "on_paper")) return item.completed === true ? "yes" : "unknown";
    if (s.submittedAt) return "yes";
    if (s.state === "unsubmitted" || s.missing) return "no";
    return s.state === "submitted" || s.state === "pending_review" ? "yes" : "unknown";
  }
  if (item.attendance === "attendance" || item.completed === true) return "yes";
  if (item.kind === "assignment" || item.kind === "quiz") return "unknown";
  if (item.completed === false || item.attendance === "absent" || item.attendance === "none") return "no";
  return "unknown";
}

/** Not done yet and still open or coming up soon: what a student still has to do. */
export function pending(item, now = Date.now()) {
  if (doneState(item) === "yes") return false;
  const deadline = item.lockAt ?? item.dueAt;
  if (deadline === null) return item.kind === "assignment" || item.kind === "quiz";
  if (Date.parse(deadline) <= now) return false;
  return item.unlockAt === null || Date.parse(item.unlockAt) <= now + 14 * 86_400_000;
}

async function mapLimit(values, limit, work) {
  const results = new Array(values.length);
  let next = 0;
  const worker = async () => { for (let i = next++; i < values.length; i = next++) results[i] = await work(values[i], i); };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  return results;
}

function parseJson(text) {
  try { return JSON.parse(text.replace(/^while\(1\);/, "")); }
  catch { throw new LmsError("LMS_RESPONSE", "LMS 응답을 읽지 못했습니다. 로그인 상태를 확인하세요."); }
}

const authStatus = (response) => response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400);

/**
 * One MCP or web request's view of the LMS. `getSession` signs in to the school
 * only when LearningX is needed; `{ stale }` asks for a new sign-in after the
 * cached one was refused. Nothing here stores a credential.
 */
export class LmsClient {
  #getSession;
  #canvasToken;
  #configured;
  #fetch;
  #session;
  #canvasCookies;

  constructor({ getSession = null, canvasToken = null, courses = [], fetcher = fetch }) {
    this.#getSession = getSession;
    this.#canvasToken = canvasToken;
    this.#configured = courses;
    this.#fetch = fetcher;
  }

  get hasSchool() { return this.#getSession !== null; }
  get hasCanvasToken() { return Boolean(this.#canvasToken); }

  #sessionPromise() {
    if (!this.#getSession) return Promise.resolve(null);
    this.#session ??= this.#getSession({});
    return this.#session;
  }

  async #send(url, headers) {
    // Called unbound: the Workers runtime's fetch throws "Illegal invocation" when called as a method of another object.
    const fetcher = this.#fetch;
    try {
      return await fetcher(url, { method: "GET", headers: { Accept: "application/json", ...headers }, redirect: "manual", signal: AbortSignal.timeout(8000) });
    } catch {
      throw new LmsError("LMS_UNAVAILABLE", "LMS에 연결하지 못했습니다. 잠시 뒤 다시 시도하세요.");
    }
  }

  static #failure(response, part) {
    if (response.status === 429) return new LmsError("LMS_RATE_LIMIT", "LMS 요청이 많아 잠시 제한됐습니다.");
    if (response.status >= 500) return new LmsError("LMS_UNAVAILABLE", part + " 서버가 일시적으로 응답하지 못했습니다.");
    return new LmsError("LMS_NOT_FOUND", part + "에서 이 항목을 찾을 수 없거나 접근할 수 없습니다.");
  }

  /** LearningX API with the sign-in token; a refused cached token is renewed once. */
  async learningx(path) {
    const used = this.#sessionPromise();
    let session = await used;
    if (!session) throw new LmsError("LMS_SCHOOL", "주차학습·출석은 학교 로그인이 필요합니다. 관리 화면에서 학교 계정을 등록하세요.");
    const call = (s) => this.#send(canvasOrigin + "/learningx/api/v1/" + path, { Authorization: "Bearer " + s.token, Cookie: s.jar.header(canvasOrigin + "/learningx/") });
    let response = await call(session);
    if (authStatus(response) && session.cached) {
      await response.body?.cancel();
      if (this.#session === used) this.#session = this.#getSession({ stale: session.sealed });
      session = await this.#session;
      response = await call(session);
    }
    if (authStatus(response)) {
      await response.body?.cancel();
      throw new LmsError("LMS_AUTH", "학교 로그인이 만료됐습니다. 잠시 뒤 다시 시도하세요.");
    }
    if (response.status !== 200) { await response.body?.cancel(); throw LmsClient.#failure(response, "LearningX"); }
    return parseJson(await response.text());
  }

  /** Canvas can be read with the saved token, or with the sign-in's cookies when Canvas accepts them. */
  async #canvasHeaders() {
    if (this.#canvasToken) return { Authorization: "Bearer " + this.#canvasToken };
    this.#canvasCookies ??= (async () => {
      const session = await this.#sessionPromise().catch(() => null);
      if (!session) return null;
      const headers = { Cookie: session.jar.header(canvasOrigin + "/api/v1/") };
      const probe = await this.#send(canvasOrigin + "/api/v1/users/self", headers).catch(() => null);
      await probe?.body?.cancel();
      return probe?.status === 200 ? headers : null;
    })();
    const headers = await this.#canvasCookies;
    if (!headers) throw new LmsError("CANVAS_UNAVAILABLE", "Canvas 과제·제출 상태를 읽으려면 Canvas 액세스 토큰을 등록하세요.");
    return headers;
  }

  get canvasReadable() {
    return this.#canvasHeaders().then(() => true, () => false);
  }

  /** Follows rel="next" on the same Canvas path, one page at a time. */
  async canvasList(path) {
    const headers = await this.#canvasHeaders();
    const first = new URL(path, canvasOrigin);
    const items = [];
    for (let url = first, page = 0; url; page += 1) {
      if (page === maxPages) throw new LmsError("LMS_RESPONSE", "Canvas 목록의 페이지 수가 예상보다 많습니다.");
      const response = await this.#send(url.href, headers);
      if (response.status === 401 || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel();
        throw new LmsError("CANVAS_TOKEN", this.#canvasToken
          ? "Canvas가 저장된 액세스 토큰을 거부했습니다. 관리 화면에서 새 토큰을 등록하세요."
          : "Canvas 로그인이 만료됐습니다.");
      }
      if (response.status !== 200) { await response.body?.cancel(); throw LmsClient.#failure(response, "Canvas"); }
      const body = parseJson(await response.text());
      if (!Array.isArray(body)) throw new LmsError("LMS_RESPONSE", "Canvas 응답 형식이 예상과 다릅니다.");
      items.push(...body);
      url = nextLink(response.headers.get("Link"), first);
    }
    return items;
  }

  /**
   * Courses: those set in LMS_COURSE_IDS, else the active student enrolments
   * Canvas lists. Canvas names fill in titles when Canvas can be read.
   */
  async courses() {
    const listed = await this.canvasList("/api/v1/courses?enrollment_state=active&enrollment_type=student&per_page=100").then(
      (rows) => rows.map(obj).flatMap((c) => {
        const id = numericId(c.id);
        const title = str(c.name);
        return id && title && !c.access_restricted_by_date ? [{ id, title: title.slice(0, 120) }] : [];
      }),
      (error) => {
        if (this.#configured.length) return [];
        if (error.code === "CANVAS_UNAVAILABLE") throw new LmsError("LMS_COURSES", "과목 목록을 읽으려면 Canvas 액세스 토큰을 등록하거나 LMS_COURSE_IDS에 과목 ID를 설정하세요.");
        throw error;
      },
    );
    if (!this.#configured.length) {
      if (!listed.length) throw new LmsError("LMS_COURSES", "Canvas에 수강 중인 과목이 없습니다.");
      return listed.map((c) => ({ ...c, url: canvasOrigin + "/courses/" + c.id }));
    }
    const names = new Map(listed.map((c) => [c.id, c.title]));
    return this.#configured.map((c) => ({ id: c.id, title: names.get(c.id) ?? c.title ?? "과목 " + c.id, url: canvasOrigin + "/courses/" + c.id }));
  }

  /** One course's learning status, read part by part; a part that fails is reported, not fatal. */
  async courseStatus(course, { progress = false } = {}) {
    const errors = [];
    const note = (part, error) => errors.push({ part, code: error?.code ?? "LMS_UNAVAILABLE", message: error instanceof LmsError ? error.message : part + "을(를) 읽지 못했습니다." });
    let items = [];
    if (this.hasSchool) {
      try {
        const mapped = mapLearningX(await this.learningx("courses/" + course.id + "/modules?include_detail=true"), course.id);
        items = mapped.items;
        if (progress) {
          const details = [...mapped.detailIds].slice(0, maxDetails);
          await mapLimit(details, 4, async ([index, id]) => {
            const seconds = watchedSeconds(await this.learningx("courses/" + course.id + "/attendance_items/" + id).catch(() => null));
            if (seconds !== undefined) items[index] = { ...items[index], progressSec: seconds };
          });
        }
      } catch (error) { note("주차학습", error); }
    }
    let assignments = [];
    let quizzes = [];
    if (await this.canvasReadable) {
      assignments = await this.canvasList("/api/v1/courses/" + course.id + "/assignments?include[]=submission&per_page=100")
        .catch((error) => (note("과제 제출 상태", error), []));
      // Some courses turn quizzes off; their list is refused.
      quizzes = await this.canvasList("/api/v1/courses/" + course.id + "/quizzes?per_page=100").catch(() => []);
    }
    return { courseId: course.id, title: course.title, url: course.url, items: mergeCanvas(items, assignments, quizzes, course.id), errors };
  }
}

export function nextLink(header, first) {
  for (const part of (header ?? "").split(",")) {
    const match = /^\s*<([^>]+)>\s*;(.*)$/.exec(part);
    if (!match || !/\brel="?next"?/.test(match[2])) continue;
    let url;
    try { url = new URL(match[1], first); }
    catch { throw new LmsError("LMS_RESPONSE", "Canvas 응답 형식이 예상과 다릅니다."); }
    if (url.origin !== canvasOrigin || url.pathname !== first.pathname || url.username || url.password || url.searchParams.has("access_token")) {
      throw new LmsError("LMS_RESPONSE", "Canvas가 다른 주소로 안내해 요청을 중단했습니다.");
    }
    return url;
  }
  return null;
}

const kindLabel = { video: "강의영상", material: "강의자료", file: "파일", assignment: "과제", quiz: "퀴즈", other: "학습" };

/** Counts for one course: what the LMS badges say. */
export function summarize(items, now = Date.now()) {
  const tally = (pick) => items.reduce((acc, item) => { const key = String(pick(item)); acc[key] = (acc[key] ?? 0) + 1; return acc; }, {});
  return { items: items.length, kinds: tally((i) => i.kind), done: tally(doneState), attendance: tally((i) => i.attendance), pending: items.filter((i) => pending(i, now)).length };
}

/** What this connection cannot read, said once rather than for every course. */
async function accessNotes(client) {
  const notes = [];
  if (!client.hasSchool) notes.push("학교 계정이 등록되지 않아 주차학습·강의 출석·완료 표시는 읽지 않았습니다.");
  if (!(await client.canvasReadable)) notes.push("Canvas 액세스 토큰이 없어 과제 제출 상태는 LearningX 완료 표시만 반영했습니다.");
  return notes;
}

/** One course in full, or every course's summary and what is still to do. */
export async function learningStatus(client, { courseId: wanted, includeProgress = false } = {}, now = Date.now()) {
  const courses = await client.courses();
  const chosen = wanted ? courses.filter((c) => c.id === wanted) : courses;
  if (wanted && !chosen.length) throw new LmsError("LMS_COURSE", "수강 과목 목록에 없는 과목입니다. list_lms_courses로 과목 ID를 확인하세요.");
  const statuses = await mapLimit(chosen, 3, (course) => client.courseStatus(course, { progress: Boolean(wanted && includeProgress) }));
  return {
    observedAt: new Date(now).toISOString(),
    timeZone: "Asia/Seoul",
    access: { schoolSignIn: client.hasSchool, canvasToken: client.hasCanvasToken, notes: await accessNotes(client) },
    courses: statuses.map((s) => ({
      courseId: s.courseId, title: s.title, url: s.url,
      summary: summarize(s.items, now),
      ...(wanted ? { items: s.items.map((i) => ({ ...i, done: doneState(i) })) } : { pendingItems: s.items.filter((i) => pending(i, now)).map((i) => ({ ...i, done: doneState(i) })) }),
      errors: s.errors,
    })),
  };
}

const briefingWindow = 45 * 86_400_000;

/**
 * The briefing record for HAL: every course's assignments and quizzes, and
 * learning items whose deadline is within 45 days, as briefing assignments.
 */
export async function lmsBriefingRecord(client, now = Date.now()) {
  const courses = await client.courses();
  const statuses = await mapLimit(courses, 3, (course) => client.courseStatus(course));
  const failed = statuses.filter((s) => !s.items.length && s.errors.length);
  if (failed.length && failed.length === statuses.length) {
    const first = failed[0].errors[0];
    throw new LmsError(first.code, first.message);
  }
  const seen = new Set();
  const assignments = statuses.flatMap((s) => s.items
    .filter((i) => i.kind === "assignment" || i.kind === "quiz" || (i.dueAt !== null && Math.abs(Date.parse(i.dueAt) - now) <= briefingWindow))
    .map((i) => ({
      sourceId: (s.courseId + ":" + (i.sourceRef ?? "item:" + (i.moduleItemId ?? i.title))).replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 80),
      title: ("[" + s.title + " · " + kindLabel[i.kind] + "] " + i.title).slice(0, 180),
      dueAt: i.dueAt, unlockAt: i.unlockAt, lockAt: i.lockAt, submitted: doneState(i),
      ...(i.url ? { sourceUrl: i.url } : {}),
    }))
    .filter((row) => !seen.has(row.sourceId) && seen.add(row.sourceId)));
  // Over the limit, the deadlines nearest to now are kept.
  const distance = (row) => (row.dueAt === null ? Infinity : Math.abs(Date.parse(row.dueAt) - now));
  const kept = assignments.toSorted((a, b) => distance(a) - distance(b)).slice(0, 160)
    .sort((a, b) => (a.dueAt === null ? Infinity : Date.parse(a.dueAt)) - (b.dueAt === null ? Infinity : Date.parse(b.dueAt)));
  const warnings = [...await accessNotes(client), ...statuses.flatMap((s) => s.errors.map((e) => s.title + ": " + e.message))];
  const parsed = snapshotSchema.safeParse({
    schemaVersion: 1, observedAt: new Date(now).toISOString(), termId: "khu-lms",
    course: { sourceId: "khu-lms", title: ("경희대 LMS · " + courses.map((c) => c.title).join(", ")).slice(0, 180) },
    coverage: "partial", events: [], assignments: kept, personalTasks: [],
  });
  if (!parsed.success) throw new LmsError("LMS_RESPONSE", "LMS 응답을 확인할 수 없습니다.");
  if (assignments.length > 160) warnings.push("항목이 많아 오늘과 마감이 가까운 160건만 브리핑에 넣었습니다.");
  return { revision: null, source: "lms", snapshot: parsed.data, warnings: [...new Set(warnings)].slice(0, 20) };
}
