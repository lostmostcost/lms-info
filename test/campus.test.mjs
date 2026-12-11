import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { briefing, range, snapshotSchema } from "../src/campus.mjs";
import { publishSnapshot, readSnapshot } from "../src/storage.mjs";

const fixture = JSON.parse(readFileSync(new URL("../examples/demo.json", import.meta.url), "utf8"));
const now = Date.parse("2026-11-26T01:00:00+09:00");

function localDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../migrations/0001_snapshot.sql", import.meta.url), "utf8"));
  return {
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      return {
        first: async () => stmt.get(),
        bind: (...args) => ({ run: async () => ({ meta: stmt.run(...args) }) }),
      };
    },
  };
}

test("supports inclusive Seoul dates and detects invalid ranges", () => {
  assert.equal(range({}, now).from, "2026-11-26");
  assert.equal(range({ from: "2026-11-26", to: "2026-11-26" }).end - range({}, now).start, 86400000);
  assert.throws(() => range({ from: "2026-02-30" }));
  assert.throws(() => range({ from: "2026-11-26", to: "2027-01-01" }));
});

test("keeps unknown submission separate and lists confirmed overlaps", () => {
  const result = briefing({ snapshot: fixture, revision: 1 }, range({}, now), now);
  assert.deepEqual(result.overdueUnsubmitted.map((item) => item.sourceId), ["a-22"]);
  assert.deepEqual(result.needsCheck.map((item) => item.sourceId), ["a-34"]);
  assert.equal(result.upcoming[0].sourceId, "a-31");
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.events[2].confirmed, false);
  assert.equal(result.stale, false);
  assert.equal(briefing({ snapshot: fixture, revision: 1 }, range({}, now), now + 86400000).stale, true);
  assert.equal(briefing(null, range({}, now), now).status, "empty");
});

test("validates scope, IDs, dates, and source URLs before publication", () => {
  assert.equal(snapshotSchema.safeParse(fixture).success, true);
  assert.equal(snapshotSchema.safeParse({ ...fixture, token: "synthetic-secret" }).success, false);
  assert.equal(snapshotSchema.safeParse({ ...fixture, events: [...fixture.events, fixture.events[0]] }).success, false);
  assert.equal(snapshotSchema.safeParse({ ...fixture, events: [{ ...fixture.events[0], endAt: fixture.events[0].startAt }] }).success, false);
  for (const sourceUrl of ["https://khu.ac.kr.evil.test/", "https://khcanvas.khu.ac.kr/?token=demo"]) {
    assert.equal(snapshotSchema.safeParse({ ...fixture, assignments: [{ ...fixture.assignments[0], sourceUrl }] }).success, false);
  }
});

test("uses revision preconditions, prevents duplicate commits and preserves complete data", async () => {
  const db = localDb();
  assert.equal(await readSnapshot(db), null);
  const snapshot = snapshotSchema.parse(fixture);
  const insertions = await Promise.all([publishSnapshot(db, snapshot, 0), publishSnapshot(db, snapshot, 0)]);
  assert.deepEqual(insertions.sort(), ["conflict", "published"]);
  assert.equal(await publishSnapshot(db, snapshot, 1), "unchanged");
  assert.equal(await publishSnapshot(db, { ...snapshot, observedAt: "2026-11-25T00:00:00+09:00" }, 1), "older");
  assert.equal(await publishSnapshot(db, { ...snapshot, coverage: "partial", assignments: [] }, 1), "incomplete");
  assert.equal((await readSnapshot(db)).revision, 1);
  assert.deepEqual((await readSnapshot(db)).snapshot.assignments, fixture.assignments);
});
