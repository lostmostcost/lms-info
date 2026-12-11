import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { briefing, range } from "../src/campus.mjs";
import { campusRecord } from "../src/canvas-connection.mjs";
import { CookieJar, schoolLogin, tokenExpiry } from "../src/khu-login.mjs";
import { doneState, mapLearningX, mergeCanvas, pending } from "../src/lms.mjs";
import { lmsClient, lmsConfig, lmsConnection, lmsReady, parseCourseList } from "../src/lms-connection.mjs";
import { serveMcp } from "../src/mcp.mjs";
import { htmlToText } from "../src/announcements.mjs";
import { loginKeyMatches, startWebSession, withOwnerKeys } from "../src/owner-auth.mjs";

const origin = "https://hal.example";
const env = { PUBLIC_ORIGIN: origin, CAMPUS_SOURCE: "lms", LMS_VAULT_KEY: "e".repeat(64), READ_KEY: "b".repeat(64), IMPORT_KEY: "c".repeat(64) };
const now = Date.now();
const iso = (offsetDays) => new Date(now + offsetDays * 86_400_000).toISOString();
const jwt = (exp, extra = {}) => ["e30", Buffer.from(JSON.stringify({ exp, ...extra })).toString("base64url"), "sig"].join(".");

const modules = [{
  title: "3주차",
  module_items: [
    { content_type: "sub_header", title: "안내" },
    { module_item_id: 701, content_id: 801, content_type: "attendance_item", title: "3주차 강의", completed: false, completion_determinable: true, attendance_status: "none",
      content_data: { use_attendance: true, lecture_period_status: "open", unlock_at: iso(-3), due_at: iso(2), lock_at: iso(9),
        item_content_data: { content_type: "movie", content_id: "commons-a", duration: 1800, progress_support: true } } },
    { module_item_id: 702, content_id: 802, content_type: "attendance_item", title: "3주차 자료", completed: true, completion_determinable: true,
      content_data: { use_attendance: false, lecture_period_status: "open", due_at: iso(1), item_content_data: { content_type: "pdf", content_id: "commons-b" } } },
    { module_item_id: 703, content_id: 41, content_type: "assignment", title: "과제 1", completed: false, completion_determinable: true,
      content_data: { due_at: iso(3) } },
  ],
}];
const assignments = [
  { id: 41, name: "과제 1", due_at: iso(3), submission_types: ["online_upload"], submission: { workflow_state: "unsubmitted", missing: false } },
  { id: 42, name: "과제 2", due_at: iso(-2), submission_types: ["online_upload"], submission: { workflow_state: "submitted", submitted_at: iso(-3) } },
  { id: 43, name: "퀴즈 과제", quiz_id: 9, due_at: iso(5), submission_types: ["online_quiz"], submission: { workflow_state: "unsubmitted" } },
];
const quizzes = [{ id: 9, title: "퀴즈 1", due_at: iso(5), require_lockdown_browser: true, allowed_attempts: 1 }];
const notices = [
  { id: 501, title: "기말고사 안내", posted_at: iso(-2), user_name: "교수", read_state: "unread", html_url: "https://khcanvas.khu.ac.kr/courses/95899/discussion_topics/501?x=1",
    message: '<p>시험은 <b>12/16</b>입니다.<br>범위: 7~14주차</p><ul><li>계산기 지참</li></ul><a href="https://khcanvas.khu.ac.kr/files/1">자료</a><script>alert(1)</script>&lt;주의&gt; &#44277;&#xC9C0;',
    attachments: [{ display_name: "범위.pdf", url: "https://khcanvas.khu.ac.kr/files/9/download?verifier=secret" }] },
  { id: 502, title: "지난 공지", posted_at: iso(-40), user_name: "교수", read_state: "read", message: "<p>오래됨</p>" },
  { id: 503, title: "예약 공지", posted_at: null, published: false, message: "<p>미게시</p>" },
  { id: 504, title: "긴 공지", posted_at: iso(-1), read_state: "read", message: "<p>" + "가".repeat(900) + "</p>" },
];

/** The school SSO, LearningX and Canvas as far as the Worker sees them. */
function fakeKhu({
  schoolId = "2026000001", password = "pw-correct", canvasToken = "1234~fixture-token-abcdef", lifetime = 7200, learningxRefuses = 0,
  tokenClaims = {},
  canvasProfile = { id: 17, login_id: "2026000001" },
  canvasChannels = [{ type: "email", address: "student@khu.ac.kr", workflow_state: "active", user_id: 17 }],
} = {}) {
  const calls = [];
  let issued = 0;
  let refusals = learningxRefuses;
  // A plain function, like the Workers runtime's fetch, which refuses to be called as another object's method.
  const fetcher = async function (target, init) {
    if (this !== undefined) throw new TypeError("Illegal invocation");
    const url = new URL(target);
    const headers = new Headers(init.headers);
    const cookie = headers.get("Cookie") ?? "";
    calls.push({ host: url.host, path: url.pathname, method: init.method, body: init.body ? String(init.body) : undefined });
    assert.equal(url.protocol, "https:");
    assert.equal(init.redirect, "manual");
    if (url.host === "e-campus.khu.ac.kr" && url.pathname === "/xn-sso/login.php") {
      return new Response("<form id=form1>", { headers: { "Set-Cookie": "xn_sso_csrf_token_for_this_login=csrf-1; Max-Age=600; path=/; secure" } });
    }
    if (url.host === "e-campus.khu.ac.kr" && url.pathname === "/xn-sso/gw-cb.php") {
      assert.equal(init.method, "POST");
      assert.match(cookie, /xn_sso_csrf_token_for_this_login=csrf-1/);
      const body = new URLSearchParams(String(init.body));
      assert.equal(body.get("csrf_token"), "csrf-1");
      if (body.get("login_user_id") !== schoolId || body.get("login_user_password") !== password) return new Response("<script>alert('로그인 오류')</script>");
      return new Response('<iframe src="https://khcanvas.khu.ac.kr/learningx/login/from_cc?result=ok-1&amp;n=2"></iframe>');
    }
    if (url.host === "khcanvas.khu.ac.kr" && url.pathname === "/learningx/login/from_cc") {
      assert.equal(url.searchParams.get("n"), "2");
      issued += 1;
      const token = jwt(Math.floor(Date.now() / 1000) + lifetime, tokenClaims) + issued;
      return new Response(null, { status: 302, headers: [["Location", "/learningx/"], ["Set-Cookie", "xn_api_token=" + token + "; path=/; secure"], ["Set-Cookie", "evil=1; Domain=example.com; path=/"]] });
    }
    if (url.host === "khcanvas.khu.ac.kr" && url.pathname === "/learningx/") return new Response("ok");
    if (url.host === "khcanvas.khu.ac.kr" && url.pathname.startsWith("/learningx/api/v1/")) {
      assert.doesNotMatch(cookie, /evil=/);
      const bearer = /^Bearer (.+)$/.exec(headers.get("Authorization") ?? "")?.[1];
      assert.ok(bearer && cookie.includes("xn_api_token=" + bearer));
      if (refusals > 0) { refusals -= 1; return new Response(null, { status: 401 }); }
      if (url.pathname === "/learningx/api/v1/courses/95899/modules") return Response.json(modules);
      if (url.pathname === "/learningx/api/v1/courses/95899/attendance_items/801") return Response.json({ attendance_data: { progress: 600 } });
      return new Response(null, { status: 404 });
    }
    if (url.host === "khcanvas.khu.ac.kr" && url.pathname.startsWith("/api/v1/")) {
      assert.equal(init.method, "GET");
      if (headers.get("Authorization") !== "Bearer " + canvasToken) return new Response(null, { status: headers.get("Authorization") ? 401 : 404 });
      const json = (value) => new Response("while(1);" + JSON.stringify(value));
      if (url.pathname === "/api/v1/users/self") return json({ id: 17 });
      if (url.pathname === "/api/v1/users/self/profile") return json(canvasProfile);
      if (url.pathname === "/api/v1/users/self/communication_channels") return json(canvasChannels);
      if (url.pathname === "/api/v1/courses") return json([{ id: 95899, name: "논리회로" }, { id: 5, access_restricted_by_date: true }]);
      if (url.pathname === "/api/v1/courses/95899/assignments") return json(assignments);
      if (url.pathname === "/api/v1/courses/95899/quizzes") return json(quizzes);
      if (url.pathname === "/api/v1/courses/95899/discussion_topics") {
        assert.equal(url.searchParams.get("only_announcements"), "true");
        return json(notices);
      }
    }
    throw new Error("unexpected " + url.href);
  };
  return { fetcher, calls, logins: () => calls.filter((c) => c.path === "/xn-sso/gw-cb.php").length };
}

function localDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0003_lms_connection.sql", import.meta.url), "utf8"));
  const statement = (query, args = []) => ({
    first: async () => query.get(...args),
    run: async () => ({ meta: query.run(...args) }),
  });
  return { sqlite, db: { prepare: (sql) => { const query = sqlite.prepare(sql); return { ...statement(query), bind: (...args) => statement(query, args) }; } } };
}

const admin = (fields, key = env.IMPORT_KEY, source = origin) => new Request(origin + "/lms/connect", {
  method: "POST", headers: { Origin: source }, body: new URLSearchParams({ key, ...fields }),
});

async function connected(options) {
  const khu = fakeKhu(options);
  const { sqlite, db } = localDb();
  const config = { ...env, HAL_DB: db };
  assert.equal((await lmsConnection(admin({ action: "school", school_id: "2026000001", password: "pw-correct" }), config, khu.fetcher)).status, 200);
  assert.equal((await lmsConnection(admin({ action: "token", canvas_token: "1234~fixture-token-abcdef" }), config, khu.fetcher)).status, 200);
  return { khu, sqlite, db, config };
}

test("browser install requires a verified Canvas owner and protects connection changes", async () => {
  const { sqlite, db } = localDb();
  const { fetcher } = fakeKhu();
  const key = "local-browser-install-test-owner-key!";
  const settings = { ...env, HAL_DB: db, LMS_INFO_OWNER_KEY: key, VERIFIED_OWNER_EMAIL: "student@khu.ac.kr" };
  const config = await withOwnerKeys(settings);
  const setup = (fields, cookie, source = origin, upstream = fetcher) => lmsConnection(new Request(origin + "/lms/connect", {
    method: fields ? "POST" : "GET",
    headers: { Origin: source, ...(cookie ? { Cookie: cookie } : {}) },
    body: fields ? new URLSearchParams(fields) : undefined,
  }), config, upstream);

  try {
    assert.equal((await setup()).headers.get("Location"), "/login?next=%2Flms%2Fconnect");
    assert.equal((await setup({ action: "clear_school", key: env.IMPORT_KEY })).status, 403);
    assert.equal(await loginKeyMatches(config, key), false);
    const login = await startWebSession(new Request(origin + "/login/callback"), config, "/lms/connect");
    assert.equal(login.headers.get("Location"), "/lms/connect");
    const cookie = login.headers.get("Set-Cookie").split(";")[0];
    assert.equal(await lmsReady(config), false);
    assert.doesNotMatch(await (await setup(null, cookie)).text(), /id="mcp-url"/);
    assert.equal((await setup({ action: "clear_school" }, cookie, "https://other.example")).status, 403);

    assert.equal((await setup({ action: "school", school_id: "2026000001", password: "pw-correct" }, cookie)).status, 200);
    const rejected = await setup({ action: "token", canvas_token: "invalid-fixture-token" }, cookie);
    assert.equal(rejected.status, 400);
    assert.equal(await lmsReady(config), false);
    await assert.rejects(lmsClient(config, lmsConfig(config), fetcher), { code: "LMS_SETUP_REQUIRED" });

    const token = "1234~fixture-token-abcdef";
    for (const upstream of [
      fakeKhu({ canvasProfile: { id: 17, login_id: "someone-else", email: "student@khu.ac.kr" } }),
      fakeKhu({ canvasChannels: [{ type: "email", address: "someone-else@khu.ac.kr", workflow_state: "active", user_id: 17 }] }),
      fakeKhu({ canvasChannels: [{ type: "email", address: "student@khu.ac.kr", workflow_state: "unconfirmed", user_id: 17 }] }),
    ]) {
      const mismatch = await setup({ action: "token", canvas_token: token }, cookie, origin, upstream.fetcher);
      assert.equal(mismatch.status, 403);
      assert.equal(await lmsReady(config), false);
    }
    const success = await setup({ action: "token", canvas_token: token }, cookie);
    assert.equal(success.status, 200);
    const markup = await success.text();
    assert.match(markup, /id="mcp-url"[^>]+value="https:\/\/hal\.example\/mcp"/);
    assert.doesNotMatch(markup, /pw-correct|1234~fixture-token-abcdef|local-browser-install-test-owner-key!/);
    assert.equal(await lmsReady(config), true);
    await assert.rejects(lmsClient(config, lmsConfig(config), fakeKhu({ canvasProfile: { id: 18 } }).fetcher), { code: "CANVAS_ACCOUNT" });
    const changed = await withOwnerKeys({ ...settings, LMS_INFO_OWNER_KEY: "replacement-browser-test-owner-key!" });
    assert.equal(await lmsReady(changed), false);

    assert.equal((await setup({ action: "clear_token" }, cookie)).status, 200);
    assert.equal(await lmsReady(config), false);
  } finally {
    sqlite.close();
  }
});

test("browser install matches KHU portal SSO login against Canvas student number via LearningX JWT", async () => {
  const { sqlite, db } = localDb();
  const khu = fakeKhu({
    schoolId: "portal-id",
    tokenClaims: { user_id: "17", user_login: "2026000001", user_name: "홍길동" },
    canvasProfile: { id: 17, login_id: "2026000001", sis_user_id: "2026000001" },
  });
  const config = await withOwnerKeys({
    ...env, HAL_DB: db, LMS_INFO_OWNER_KEY: "local-browser-install-test-owner-key!", VERIFIED_OWNER_EMAIL: "student@khu.ac.kr",
  });
  const setup = (fields, cookie, upstream = khu.fetcher) => lmsConnection(new Request(origin + "/lms/connect", {
    method: "POST", headers: { Origin: origin, Cookie: cookie }, body: new URLSearchParams(fields),
  }), config, upstream);
  try {
    const cookie = (await startWebSession(new Request(origin + "/login/callback"), config, "/lms/connect")).headers.get("Set-Cookie").split(";")[0];
    assert.equal((await setup({ action: "school", school_id: "portal-id", password: "pw-correct" }, cookie)).status, 200);
    const otherUser = fakeKhu({
      canvasProfile: { id: 18, login_id: "2026000002" },
      canvasChannels: [{ type: "email", address: "student@khu.ac.kr", workflow_state: "active", user_id: 18 }],
    });
    assert.equal((await setup({ action: "token", canvas_token: "1234~fixture-token-abcdef" }, cookie, otherUser.fetcher)).status, 403);
    assert.equal((await setup({ action: "token", canvas_token: "1234~fixture-token-abcdef" }, cookie)).status, 200);
    assert.equal(await lmsReady(config), true);
  } finally {
    sqlite.close();
  }
});

test("the cookie jar keeps school cookies by domain, path and lifetime only", () => {
  const jar = new CookieJar();
  jar.store("https://e-campus.khu.ac.kr/xn-sso/login.php", new Headers([
    ["Set-Cookie", "a=1; path=/; Max-Age=600"], ["Set-Cookie", "b=2; Domain=.khu.ac.kr; path=/xn-sso"],
    ["Set-Cookie", "c=3; Domain=evil.example"], ["Set-Cookie", "d=4; Max-Age=0"],
  ]));
  assert.equal(jar.header("https://e-campus.khu.ac.kr/xn-sso/gw-cb.php"), "b=2; a=1");
  assert.equal(jar.header("https://khcanvas.khu.ac.kr/xn-sso/x"), "b=2");
  assert.equal(jar.header("https://khcanvas.khu.ac.kr/learningx/"), "");
  assert.deepEqual(new CookieJar(jar.toJSON()).header("https://e-campus.khu.ac.kr/"), "a=1");
  assert.equal(tokenExpiry(jwt(2_000_000_000)), 2_000_000_000_000);
});

test("the school sign-in replays the SSO form once and reports a refusal without retrying", async () => {
  const khu = fakeKhu();
  const ok = await schoolLogin({ schoolId: "2026000001", password: "pw-correct" }, khu.fetcher);
  assert.equal(ok.result, "signed_in");
  assert.ok(ok.expiresAt > Date.now() + 3600_000);
  assert.equal(ok.jar.get("https://khcanvas.khu.ac.kr/learningx/api/v1/", "xn_api_token"), ok.token);
  assert.deepEqual(khu.calls.map((c) => c.path), ["/xn-sso/login.php", "/xn-sso/gw-cb.php", "/learningx/login/from_cc", "/learningx/"]);
  // The password goes to the school's form only.
  assert.deepEqual(khu.calls.filter((c) => c.body?.includes("pw-correct")).map((c) => c.host + c.path), ["e-campus.khu.ac.kr/xn-sso/gw-cb.php"]);
  const refused = fakeKhu();
  assert.equal((await schoolLogin({ schoolId: "2026000001", password: "wrong" }, refused.fetcher)).result, "rejected");
  assert.equal(refused.logins(), 1);
  assert.equal((await schoolLogin({ schoolId: "x", password: "y" }, async () => new Response("down", { status: 503 }))).result, "failed");
});

test("LearningX badges and Canvas submissions merge into one learning status", () => {
  const { items, detailIds } = mapLearningX(modules, "95899");
  assert.deepEqual(items.map((i) => i.kind), ["video", "material", "assignment"]);
  assert.deepEqual([...detailIds], [[0, "801"]]);
  assert.equal(items[0].url, "https://khcanvas.khu.ac.kr/courses/95899/modules/items/701");
  const merged = mergeCanvas(items, assignments, quizzes, "95899");
  assert.deepEqual(merged.map((i) => [i.kind, i.title, doneState(i)]), [
    ["video", "3주차 강의", "no"], ["material", "3주차 자료", "yes"], ["assignment", "과제 1", "no"],
    ["assignment", "과제 2", "yes"], ["quiz", "퀴즈 과제", "no"],
  ]);
  assert.equal(merged[4].quiz.lockdownBrowser, true);
  assert.deepEqual(merged.map((i) => pending(i)), [true, false, true, false, true]);
  assert.equal(doneState({ kind: "assignment", completed: false, attendance: null }), "unknown");
  assert.deepEqual(parseCourseList("95899=논리회로, 12345"), [{ id: "95899", title: "논리회로" }, { id: "12345" }]);
  assert.throws(() => parseCourseList("abc"), { code: "LMS_CONFIG" });
});

test("only the owner saves sign-in details, refused ones are never stored, and values are sealed", async () => {
  const khu = fakeKhu();
  const { sqlite, db } = localDb();
  const config = { ...env, HAL_DB: db };
  assert.equal((await lmsConnection(new Request(origin + "/lms/connect"), config, khu.fetcher)).status, 200);
  assert.equal((await lmsConnection(admin({ action: "status" }, env.READ_KEY), config, khu.fetcher)).status, 403);
  assert.equal((await lmsConnection(admin({ action: "status" }, env.IMPORT_KEY, "https://other.example"), config, khu.fetcher)).status, 403);
  await assert.rejects(campusRecord(config, khu.fetcher), { code: "LMS_NOT_CONNECTED" });
  const refused = await lmsConnection(admin({ action: "school", school_id: "2026000001", password: "wrong" }), config, khu.fetcher);
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /거부했습니다/);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM lms_connection WHERE sealed_school IS NOT NULL").get().n, 0);
  assert.equal((await lmsConnection(admin({ action: "token", canvas_token: "1234~not-the-right-token" }), config, khu.fetcher)).status, 400);

  const saved = await lmsConnection(admin({ action: "school", school_id: "2026000001", password: "pw-correct" }), config, khu.fetcher);
  assert.equal(saved.status, 200);
  const page = await saved.text();
  assert.match(page, /학교 계정: 저장됨/);
  assert.doesNotMatch(page, /pw-correct|2026000001/);
  assert.equal((await lmsConnection(admin({ action: "token", canvas_token: "1234~fixture-token-abcdef" }), config, khu.fetcher)).status, 200);
  const row = JSON.stringify(sqlite.prepare("SELECT * FROM lms_connection").get());
  assert.doesNotMatch(row, /pw-correct|2026000001|fixture-token|xn_api_token|csrf-1/);
  await assert.rejects(campusRecord({ ...config, LMS_VAULT_KEY: "f".repeat(64) }, khu.fetcher), { code: "LMS_NOT_CONNECTED" });

  assert.equal((await lmsConnection(admin({ action: "clear_token" }), config, khu.fetcher)).status, 200);
  assert.equal((await lmsConnection(admin({ action: "clear_school" }), config, khu.fetcher)).status, 200);
  assert.equal(sqlite.prepare("SELECT sealed_school, sealed_canvas_token, sealed_session FROM lms_connection").get().sealed_school, null);
  await assert.rejects(campusRecord(config, khu.fetcher), { code: "LMS_NOT_CONNECTED" });
});

test("the briefing reads every course through both sign-ins and reuses the session", async () => {
  const { khu, config } = await connected();
  const record = await campusRecord(config, khu.fetcher);
  assert.equal(record.source, "lms");
  const answer = briefing(record, range({}, now), now);
  assert.deepEqual(answer.availableSections, ["assignments", "learning"]);
  assert.deepEqual(answer.upcoming.map((row) => [row.title, row.submitted]), [
    ["[논리회로 · 강의자료] 3주차 자료", "yes"], ["[논리회로 · 강의영상] 3주차 강의", "no"],
    ["[논리회로 · 과제] 과제 1", "no"], ["[논리회로 · 퀴즈] 퀴즈 과제", "no"],
  ]);
  assert.equal(answer.warnings, undefined);
  await campusRecord(config, khu.fetcher);
  // One sign-in when saving; both reads reused it.
  assert.equal(khu.logins(), 1);
});

test("an expired or refused session signs in again once; a refused password stops sign-in", async () => {
  const expire = (sqlite) => sqlite.prepare("UPDATE lms_connection SET session_expires = ?").run(Date.now() + 1000);
  const short = await connected();
  expire(short.sqlite);
  await campusRecord(short.config, short.khu.fetcher);
  assert.equal(short.khu.logins(), 2);

  const refused = await connected({ learningxRefuses: 1 });
  await campusRecord(refused.config, refused.khu.fetcher);
  assert.equal(refused.khu.logins(), 2);

  const changed = await connected();
  expire(changed.sqlite);
  const later = fakeKhu({ password: "changed-at-school" });
  // Canvas still answers, so the briefing keeps its assignments and says why weekly learning is missing.
  for (let run = 0; run < 2; run += 1) {
    const record = await campusRecord(changed.config, later.fetcher);
    assert.equal(record.snapshot.assignments.length, 3);
    assert.match(record.warnings.join(" "), /거부했습니다/);
  }
  assert.equal(later.logins(), 1);
  assert.equal(changed.sqlite.prepare("SELECT school_rejected FROM lms_connection").get().school_rejected, 1);
});

test("a Canvas token alone still lists courses and assignments, and says what it cannot read", async () => {
  const khu = fakeKhu();
  const { db } = localDb();
  const config = { ...env, HAL_DB: db };
  await lmsConnection(admin({ action: "token", canvas_token: "1234~fixture-token-abcdef" }), config, khu.fetcher);
  const record = await campusRecord(config, khu.fetcher);
  assert.deepEqual(record.snapshot.assignments.map((row) => row.sourceId), ["95899:assignment:42", "95899:assignment:41", "95899:assignment:43"]);
  assert.match(record.warnings[0], /학교 계정이 등록되지 않아/);
  assert.equal(khu.logins(), 0);
});

test("MCP offers course and learning-status tools in LMS mode", async () => {
  const { khu, config } = await connected();
  const call = async (name, args, target = config) => {
    const response = await serveMcp(new Request(origin + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list", params: name ? { name, arguments: args } : {} }),
    }), target, khu.fetcher);
    return (await response.json()).result;
  };
  assert.deepEqual((await call()).tools.map((tool) => tool.name), ["get_campus_briefing", "list_lms_courses", "get_lms_learning_status", "get_lms_announcements"]);
  const courses = (await call("list_lms_courses", {})).structuredContent;
  assert.deepEqual(courses.courses, [{ id: "95899", title: "논리회로", url: "https://khcanvas.khu.ac.kr/courses/95899" }]);
  const overview = (await call("get_lms_learning_status", {})).structuredContent;
  assert.equal(overview.courses[0].summary.pending, 3);
  assert.deepEqual(overview.courses[0].pendingItems.map((i) => i.title), ["3주차 강의", "과제 1", "퀴즈 과제"]);
  const detail = (await call("get_lms_learning_status", { courseId: "95899", includeProgress: true })).structuredContent;
  assert.equal(detail.courses[0].items[0].progressSec, 600);
  assert.equal(detail.courses[0].items.length, 5);
  const missing = await call("get_lms_learning_status", { courseId: "1" });
  assert.equal(missing.isError, true);
  assert.deepEqual((await call(undefined, undefined, { ...config, CAMPUS_SOURCE: undefined })).tools.map((tool) => tool.name), ["get_campus_briefing"]);
});

test("a school sign-in alone reads LearningX for the configured courses and leaves Canvas-only states unknown", async () => {
  const khu = fakeKhu();
  const { db } = localDb();
  const config = { ...env, HAL_DB: db, LMS_COURSE_IDS: "95899=논리회로" };
  await lmsConnection(admin({ action: "school", school_id: "2026000001", password: "pw-correct" }), config, khu.fetcher);
  const record = await campusRecord(config, khu.fetcher);
  assert.deepEqual(record.snapshot.assignments.map((row) => [row.title, row.submitted]), [
    ["[논리회로 · 강의자료] 3주차 자료", "yes"], ["[논리회로 · 강의영상] 3주차 강의", "no"], ["[논리회로 · 과제] 과제 1", "unknown"],
  ]);
  assert.match(record.warnings.join(" "), /Canvas 액세스 토큰이 없어/);
  // Canvas refused the sign-in cookies once (as measured in LearningXXX), and was not asked again.
  assert.equal(khu.calls.filter((c) => c.path === "/api/v1/users/self").length, 1);
  await assert.rejects(campusRecord({ ...config, LMS_COURSE_IDS: undefined }, khu.fetcher), { code: "LMS_COURSES" });
});

test("announcement HTML becomes plain text without scripts, with links and entities kept readable", () => {
  assert.equal(htmlToText(notices[0].message), "시험은 12/16입니다.\n범위: 7~14주차\n\n- 계산기 지참\n\n자료 (https://khcanvas.khu.ac.kr/files/1)<주의> 공지");
  assert.equal(htmlToText("a&nbsp;&nbsp;b&#0;&#xD800;c<!-- x -->"), "a bc");
  assert.equal(htmlToText(null), "");
});

test("MCP lists recent announcements and reads one in full, through the Canvas token only", async () => {
  const { khu, config } = await connected();
  const call = async (args, target = config) => {
    const response = await serveMcp(new Request(origin + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_lms_announcements", arguments: args } }),
    }), target, khu.fetcher);
    return (await response.json()).result;
  };
  const before = khu.calls.length;
  const listed = (await call({})).structuredContent;
  assert.deepEqual(listed.announcements.map((a) => [a.id, a.title, a.read, a.truncated]), [["504", "긴 공지", true, true], ["501", "기말고사 안내", false, false]]);
  assert.equal(listed.count, 2);
  const first = listed.announcements[1];
  assert.equal(first.url, "https://khcanvas.khu.ac.kr/courses/95899/discussion_topics/501");
  assert.deepEqual(first.attachments, ["범위.pdf"]);
  assert.doesNotMatch(JSON.stringify(listed), /verifier|<script|alert/);
  assert.equal(listed.announcements[0].text.length, 500);
  // The announcement list is Canvas only: no school sign-in or LearningX call.
  assert.deepEqual([...new Set(khu.calls.slice(before).map((c) => c.path))], ["/api/v1/courses", "/api/v1/courses/95899/discussion_topics"]);
  assert.deepEqual((await call({ unreadOnly: true })).structuredContent.announcements.map((a) => a.id), ["501"]);
  assert.deepEqual((await call({ days: 60 })).structuredContent.announcements.map((a) => a.id), ["504", "501", "502"]);
  const full = (await call({ courseId: "95899", announcementId: "504" })).structuredContent.announcement;
  assert.equal(full.text.length, 900);
  assert.equal((await call({ announcementId: "504" })).isError, true);
  assert.equal((await call({ courseId: "95899", announcementId: "503" })).isError, true);
});

test("announcements need the Canvas token and say so", async () => {
  const khu = fakeKhu();
  const { db } = localDb();
  const config = { ...env, HAL_DB: db, LMS_COURSE_IDS: "95899" };
  await lmsConnection(admin({ action: "school", school_id: "2026000001", password: "pw-correct" }), config, khu.fetcher);
  const response = await serveMcp(new Request(origin + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_lms_announcements", arguments: {} } }),
  }), config, khu.fetcher);
  const result = (await response.json()).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Canvas 액세스 토큰을 등록/);
});
