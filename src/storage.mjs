import { snapshotSchema } from "./campus.mjs";

export async function readSnapshot(db) {
  const row = await db.prepare("SELECT revision, payload FROM campus_snapshot WHERE slot = 1").first();
  return row ? { revision: row.revision, snapshot: snapshotSchema.parse(JSON.parse(row.payload)) } : null;
}

export async function publishSnapshot(db, snapshot, expected) {
  const payload = JSON.stringify(snapshot);
  const current = await readSnapshot(db);
  if ((current?.revision ?? 0) !== expected) return "conflict";
  if (current && JSON.stringify(current.snapshot) === payload) return "unchanged";
  if (current && Date.parse(snapshot.observedAt) < Date.parse(current.snapshot.observedAt)) return "older";
  if (current && snapshot.coverage === "partial") return "incomplete";
  const result = current
    ? await db.prepare("UPDATE campus_snapshot SET revision = revision + 1, payload = ? WHERE slot = 1 AND revision = ?")
      .bind(payload, expected).run()
    : await db.prepare("INSERT OR IGNORE INTO campus_snapshot VALUES (1, 1, ?)").bind(payload).run();
  return result.meta.changes === 1 ? "published" : "conflict";
}
