import { z } from "zod";

export const timeZone = "Asia/Seoul";
const maxResults = 60;
const instant = z.iso.datetime({ offset: true });
const optionalInstant = instant.nullable();
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/);
const title = z.string().trim().min(1).max(180);
const sourceUrl = z.url().refine((value) => {
  const url = new URL(value);
  return ["khcanvas.khu.ac.kr", "e-campus.khu.ac.kr", "sugang.khu.ac.kr"].includes(url.hostname)
    && url.protocol === "https:" && !url.username && !url.password && !url.port && !url.search && !url.hash;
}, "Use a KHU course link without query or fragment");
const taskState = z.enum(["todo", "done"]);

export const snapshotSchema = z.strictObject({
  schemaVersion: z.literal(1),
  observedAt: instant,
  termId: id,
  course: z.strictObject({ sourceId: id, title }),
  coverage: z.enum(["complete", "partial"]),
  events: z.array(z.strictObject({
    id, title,
    kind: z.enum(["class", "exam", "academic", "study"]),
    startAt: instant,
    endAt: instant,
    source: z.enum(["lms", "syllabus", "university", "personal"]),
    confirmed: z.boolean(),
  })).max(240),
  assignments: z.array(z.strictObject({
    sourceId: id, title,
    dueAt: optionalInstant,
    unlockAt: optionalInstant.optional(),
    lockAt: optionalInstant.optional(),
    submitted: z.enum(["yes", "no", "unknown"]),
    sourceUrl: sourceUrl.optional(),
  })).max(160),
  personalTasks: z.array(z.strictObject({
    id, title, dueAt: optionalInstant, state: taskState,
    assignmentSourceId: id.optional(),
  })).max(160),
}).superRefine((snapshot, ctx) => {
  const identify = { events: "id", assignments: "sourceId", personalTasks: "id" };
  for (const [key, field] of Object.entries(identify)) {
    const ids = new Set();
    for (const [index, item] of snapshot[key].entries()) {
      if (ids.has(item[field])) ctx.addIssue({ code: "custom", path: [key, index, field], message: "Duplicate ID" });
      ids.add(item[field]);
    }
  }
  for (const [index, event] of snapshot.events.entries()) {
    if (millis(event.startAt) >= millis(event.endAt)) {
      ctx.addIssue({ code: "custom", path: ["events", index, "endAt"], message: "End must be after start" });
    }
  }
  const assignments = new Set(snapshot.assignments.map((assignment) => assignment.sourceId));
  for (const [index, task] of snapshot.personalTasks.entries()) {
    if (task.assignmentSourceId && !assignments.has(task.assignmentSourceId)) {
      ctx.addIssue({ code: "custom", path: ["personalTasks", index, "assignmentSourceId"], message: "Unknown assignment" });
    }
  }
});

const day = z.iso.date();
export const rangeFields = { from: day.optional(), to: day.optional() };
const millis = (value) => Date.parse(value);
const days = 24 * 60 * 60 * 1000;
const seoulDate = (time) => new Date(time + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

export function range(input = {}, now = Date.now()) {
  const from = day.parse(input.from ?? seoulDate(now));
  const start = millis(from + "T00:00:00+09:00");
  const to = day.parse(input.to ?? seoulDate(start + 6 * days));
  const end = millis(to + "T00:00:00+09:00") + days;
  if (end <= start || end - start > 31 * days) throw new Error("Choose a range of 1 to 31 days");
  return { from, to, start, end };
}

const inRange = (value, period) => value != null && millis(value) >= period.start && millis(value) < period.end;
const byDate = (a, b) => (a.dueAt === null ? Infinity : millis(a.dueAt)) - (b.dueAt === null ? Infinity : millis(b.dueAt));

export function briefing(record, period, now = Date.now()) {
  if (!record) return { status: "empty", from: period.from, to: period.to, timeZone };
  const { snapshot, revision, source } = record;
  const events = snapshot.events
    .filter((event) => millis(event.startAt) < period.end && millis(event.endAt) > period.start)
    .sort((a, b) => millis(a.startAt) - millis(b.startAt));
  const upcoming = snapshot.assignments.filter((task) => inRange(task.dueAt, period)).sort(byDate);
  const sameTerm = snapshot.assignments.filter((task) => task.submitted === "no" && task.dueAt !== null && millis(task.dueAt) < now).sort(byDate);
  const needsCheck = snapshot.assignments.filter((task) => task.submitted === "unknown" || (task.submitted === "no" && task.dueAt === null)).sort(byDate);
  const personal = snapshot.personalTasks.filter((task) =>
    inRange(task.dueAt, period) || (task.state === "todo" && (task.dueAt === null || millis(task.dueAt) < now)),
  ).sort(byDate);

  const conflicts = [];
  const confirmed = events.filter((event) => event.confirmed);
  for (let left = 0; left < confirmed.length && conflicts.length <= maxResults; left++) {
    for (let right = left + 1; right < confirmed.length && conflicts.length <= maxResults; right++) {
      const a = confirmed[left];
      const b = confirmed[right];
      if (millis(b.startAt) >= millis(a.endAt)) break;
      if (Math.max(millis(a.startAt), millis(b.startAt)) < period.end
        && Math.min(millis(a.endAt), millis(b.endAt)) > period.start) conflicts.push({ first: a, second: b });
    }
  }
  const groups = { events, upcoming, overdueUnsubmitted: sameTerm, needsCheck, personalTasks: personal, conflicts };
  return {
    status: "available",
    observedAt: snapshot.observedAt,
    stale: now - millis(snapshot.observedAt) >= days,
    coverage: snapshot.coverage,
    revision,
    ...(source === "canvas" ? { source, availableSections: ["assignments"] } : {}),
    ...(source === "lms" ? { source, availableSections: ["assignments", "learning"] } : {}),
    ...(record.warnings?.length ? { warnings: record.warnings } : {}),
    course: snapshot.course,
    termId: snapshot.termId,
    from: period.from,
    to: period.to,
    timeZone,
    ...Object.fromEntries(Object.entries(groups).map(([key, items]) => [key, items.slice(0, maxResults)])),
    truncated: Object.keys(groups).filter((key) => groups[key].length > maxResults),
  };
}
