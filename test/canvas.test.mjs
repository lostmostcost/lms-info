import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { canvasOrigin, canvasScopes, loadCanvasAssignments } from "../src/canvas.mjs";
import { campusRecord, canvasConnection } from "../src/canvas-connection.mjs";

const origin = "https://hal.example";
const env = {
  PUBLIC_ORIGIN: origin, CAMPUS_SOURCE: "canvas",
  CANVAS_CLIENT_ID: "80", CANVAS_CLIENT_SECRET: "fixture", CANVAS_USER_ID: "17", CANVAS_COURSE_ID: "36", CANVAS_TERM_ID: "9",
  CANVAS_VAULT_KEY: "a".repeat(64), READ_KEY: "b".repeat(64), IMPORT_KEY: "c".repeat(64),
};
const basePath = "/api/v1/courses/36";
const simple = (id, submission) => ({ id, name: "과제 " + id, due_at: "2026-11-26T17:00:00+09:00", submission_types: ["online_upload"], submission });

function fakeCanvas({ user = 17, next = canvasOrigin + basePath + "/assignments?page=2", expires = 3600, failRefresh = false } = {}) {
  const calls = [];
  const fetcher = async (target, init) => {
    const url = new URL(target);
    calls.push({ path: url.pathname, method: init.method, grant: init.body?.get("grant_type") });
    assert.equal(url.origin, canvasOrigin);
    assert.equal(init.redirect, "manual");
    if (url.pathname === "/login/oauth2/token") {
      assert.equal(init.method, "POST");
      assert.equal(init.body.get("client_secret"), "fixture");
      if (init.body.get("grant_type") === "refresh_token") {
        assert.equal(init.body.get("refresh_token"), "test-refresh");
        if (failRefresh) return new Response(null, { status: 400 });
        return Response.json({ access_token: "test-access", expires_in: 3600 });
      }
      return Response.json({ access_token: "test-access", refresh_token: "test-refresh", expires_in: expires });
    }
    assert.equal(init.method, "GET");
    assert.equal(init.headers.Authorization, "Bearer test-access");
    if (url.pathname === "/api/v1/users/self/profile") return new Response("while(1);" + JSON.stringify({ id: user }));
    if (url.pathname === basePath) return Response.json({ id: 36, name: "캠퍼스 실습", enrollment_term_id: 9 });
    assert.equal(url.pathname, basePath + "/assignments");
    if (url.searchParams.get("page")) return Response.json([
      simple(4, { workflow_state: "graded", missing: true }),
      simple(5, { workflow_state: "graded" }),
      simple(6, { workflow_state: "submitted", submitted_at: "2026-11-25T01:00:00Z" }),
    ]);
    assert.equal(url.searchParams.get("include[]"), "submission");
    return Response.json([
      simple(1, undefined), simple(2, { workflow_state: "unsubmitted" }),
      { ...simple(3, { workflow_state: "unsubmitted" }), submission_types: ["on_paper"] },
    ], { headers: next ? { Link: '<' + next + '>; rel="next"' } : {} });
  };
  return { fetcher, calls };
}

function localDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0002_canvas_connection.sql", import.meta.url), "utf8"));
  const db = {
    prepare(sql) {
      const query = sqlite.prepare(sql);
      return {
        first: async () => query.get(),
        run: async () => ({ meta: query.run() }),
        bind: (...args) => ({ run: async () => ({ meta: query.run(...args) }) }),
      };
    },
  };
  return { db, sqlite };
}

const post = (path, key, source = origin) => new Request(origin + path, {
  method: "POST", headers: { Origin: source }, body: new URLSearchParams({ key }),
});

test("direct Canvas briefing matches IDs, handles pagination and keeps ambiguous submissions unknown", async () => {
  const { fetcher } = fakeCanvas();
  const result = await loadCanvasAssignments(env, "test-access", fetcher);
  assert.equal(result.source, "canvas");
  assert.equal(result.snapshot.coverage, "partial");
  assert.deepEqual(result.snapshot.assignments.map((row) => row.submitted), ["unknown", "no", "unknown", "no", "unknown", "yes"]);
  assert.equal(result.snapshot.assignments[0].sourceUrl, canvasOrigin + "/courses/36/assignments/1");
});

test("fails closed on unexpected accounts and outbound pagination links", async () => {
  const wrong = fakeCanvas({ user: 999 });
  await assert.rejects(loadCanvasAssignments(env, "test-access", wrong.fetcher), { code: "CANVAS_ACCOUNT" });
  assert.equal(wrong.calls.length, 1);
  const offsite = fakeCanvas({ next: "https://other.example/api/v1/courses/36/assignments?page=2" });
  await assert.rejects(loadCanvasAssignments(env, "test-access", offsite.fetcher), { code: "CANVAS_RESPONSE" });
  assert.equal(offsite.calls.length, 3);
});

test("only the import owner can connect, valid state is required, tokens are sealed and refresh is used", async () => {
  const { sqlite, db } = localDb();
  const config = { ...env, HAL_DB: db };
  const { fetcher, calls } = fakeCanvas({ expires: 30 });
  const page = await canvasConnection(new Request(origin + "/canvas/connect"), config, fetcher);
  assert.match(page.headers.get("Content-Security-Policy"), /form-action 'self' https:\/\/khcanvas\.khu\.ac\.kr;/);
  assert.equal((await canvasConnection(post("/canvas/connect", env.READ_KEY), config, fetcher)).status, 403);
  assert.equal((await canvasConnection(post("/canvas/connect", env.IMPORT_KEY, "https://other.example"), config, fetcher)).status, 403);
  await assert.rejects(campusRecord(config, fetcher), { code: "CANVAS_AUTH" });
  const begin = await canvasConnection(post("/canvas/connect", env.IMPORT_KEY), config, fetcher);
  const redirect = new URL(begin.headers.get("Location"));
  assert.equal(redirect.origin, canvasOrigin);
  assert.deepEqual(redirect.searchParams.get("scope").split(" "), canvasScopes);
  const state = redirect.searchParams.get("state");
  const callback = origin + "/canvas/callback?code=fixture-code&state=" + state;
  assert.equal((await canvasConnection(new Request(callback), config, fetcher)).status, 400);
  assert.equal(calls.length, 0);

  const connect = await canvasConnection(new Request(callback, { headers: { Cookie: begin.headers.get("Set-Cookie").split(";")[0] } }), config, fetcher);
  assert.equal(connect.status, 303);
  assert.match(connect.headers.get("Set-Cookie"), /Max-Age=0/);
  assert.doesNotMatch(sqlite.prepare("SELECT sealed_tokens FROM canvas_connection").get().sealed_tokens, /test-access|test-refresh/);
  assert.equal((await campusRecord(config, fetcher)).snapshot.course.sourceId, "36");
  await campusRecord(config, fetcher);
  await assert.rejects(campusRecord({ ...config, CANVAS_VAULT_KEY: "d".repeat(64) }, fetcher), { code: "CANVAS_AUTH" });
  assert.equal(calls.filter((call) => call.grant === "refresh_token").length, 1);
  assert.equal((await canvasConnection(post("/canvas/disconnect", env.IMPORT_KEY), config, fetcher)).status, 303);
  await assert.rejects(campusRecord(config, fetcher), { code: "CANVAS_AUTH" });
});

test("disabled direct mode does not offer a Canvas connection", async () => {
  assert.equal((await canvasConnection(new Request(origin + "/canvas/connect"), { ...env, CAMPUS_SOURCE: undefined })).status, 404);
});
