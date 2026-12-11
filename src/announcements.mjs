import { canvasOrigin } from "./canvas.mjs";
import { LmsError } from "./lms.mjs";

/**
 * Course announcements (공지), read the way LearningXXX collects them
 * (packages/collector/src/resources.ts): each course's Canvas
 * `discussion_topics?only_announcements=true` list. The list read leaves the
 * LMS's read marks as they are; one announcement in full is taken from the
 * same list. Needs Canvas access (the saved token).
 */
const maxListed = 50;
const excerptLength = 500;
const fullLength = 20_000;

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined);
const numericId = (v) => { const s = str(v); return s && /^[1-9]\d{0,19}$/.test(s) ? s : undefined; };
const utc = (v) => { const t = typeof v === "string" ? Date.parse(v) : Number.NaN; return Number.isNaN(t) ? null : new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z"); };

const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", hellip: "…", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”" };

function entity(match, body) {
  if (body[0] === "#") {
    const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
    const allowed = code === 9 || code === 10 || (code >= 32 && code <= 0x10ffff && !(code >= 0x7f && code < 0xa0) && !(code >= 0xd800 && code < 0xe000));
    return allowed ? String.fromCodePoint(code) : "";
  }
  return named[body.toLowerCase()] ?? match;
}

const decode = (text) => text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, entity);

/** The LMS's announcement HTML as plain text: paragraphs and list items kept, links shown with their address. */
export function htmlToText(html) {
  if (typeof html !== "string") return "";
  return decode(html
    .replace(/<(script|style|noscript|iframe)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<a\b[^>]*\bhref\s*=\s*(["'])(https?:\/\/[^"']+)\1[^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, _q, href, inner) => {
      const label = inner.replace(/<[^>]*>/g, "").trim();
      const address = decode(href);
      return label && decode(label) !== address ? label + " (" + address + ")" : address;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre|table|ul|ol|section)\s*>/gi, "\n")
    .replace(/<\/t[dh]\s*>/gi, " | ")
    .replace(/<[^>]*>/g, ""))
    .replace(/\r/g, "")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** One Canvas announcement; undefined when it is not published yet or not readable. */
export function mapAnnouncement(raw, course) {
  const a = obj(raw);
  const id = numericId(a.id);
  const title = str(a.title);
  const postedAt = utc(a.posted_at ?? a.delayed_post_at ?? null) ?? (a.published === false ? null : utc(a.created_at));
  if (!id || !title || !postedAt) return undefined;
  const page = str(a.html_url);
  let url = canvasOrigin + "/courses/" + course.id + "/discussion_topics/" + id;
  try { if (page && new URL(page).origin === canvasOrigin) url = new URL(page).origin + new URL(page).pathname; } catch { /* keep the built address */ }
  const readState = str(a.read_state);
  const attachments = (Array.isArray(a.attachments) ? a.attachments : [])
    .map((file) => str(obj(file).display_name) ?? str(obj(file).filename))
    .filter(Boolean).slice(0, 10).map((name) => name.slice(0, 200));
  return {
    id, courseId: course.id, courseTitle: course.title, title: title.slice(0, 300), postedAt,
    author: (str(a.user_name) ?? str(obj(a.author).display_name) ?? null)?.slice(0, 100) ?? null,
    read: readState === "read" ? true : readState === "unread" ? false : null,
    url, attachments, text: htmlToText(a.message),
  };
}

async function mapLimit(values, limit, work) {
  const results = new Array(values.length);
  let next = 0;
  const worker = async () => { for (let i = next++; i < values.length; i = next++) results[i] = await work(values[i]); };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  return results;
}

/**
 * Recent announcements across courses, newest first, with a text excerpt; or,
 * with courseId and announcementId, that one announcement in full.
 */
export async function lmsAnnouncements(client, { courseId, announcementId, days = 30, unreadOnly = false } = {}, now = Date.now()) {
  if (announcementId && !courseId) throw new LmsError("LMS_COURSE", "공지 전문을 읽으려면 courseId도 함께 지정하세요.");
  const courses = await client.courses();
  const chosen = courseId ? courses.filter((c) => c.id === courseId) : courses;
  if (courseId && !chosen.length) throw new LmsError("LMS_COURSE", "수강 과목 목록에 없는 과목입니다. list_lms_courses로 과목 ID를 확인하세요.");
  if (!(await client.canvasReadable)) throw new LmsError("CANVAS_UNAVAILABLE", "LMS 공지를 읽으려면 관리 화면에서 Canvas 액세스 토큰을 등록하세요.");
  const errors = [];
  const lists = await mapLimit(chosen, 3, async (course) => {
    try {
      const rows = await client.canvasList("/api/v1/courses/" + course.id + "/discussion_topics?only_announcements=true&per_page=100");
      return rows.map((row) => mapAnnouncement(row, course)).filter(Boolean);
    } catch (error) {
      errors.push({ courseId: course.id, courseTitle: course.title, message: error instanceof LmsError ? error.message : "공지를 읽지 못했습니다." });
      return [];
    }
  });
  const all = lists.flat();
  if (!all.length && errors.length === chosen.length && errors.length) throw new LmsError("LMS_UNAVAILABLE", errors[0].message);
  const base = { observedAt: new Date(now).toISOString(), timeZone: "Asia/Seoul", errors };
  if (announcementId) {
    const found = all.find((a) => a.id === announcementId);
    if (!found) throw new LmsError("LMS_NOT_FOUND", "이 과목에서 해당 공지를 찾지 못했습니다. 공지 목록의 id를 확인하세요.");
    return { ...base, announcement: { ...found, text: found.text.slice(0, fullLength), truncated: found.text.length > fullLength } };
  }
  const since = now - days * 86_400_000;
  const recent = all
    .filter((a) => Date.parse(a.postedAt) >= since && Date.parse(a.postedAt) <= now + 60_000 && (!unreadOnly || a.read === false))
    .sort((a, b) => Date.parse(b.postedAt) - Date.parse(a.postedAt));
  return {
    ...base,
    since: new Date(since).toISOString(),
    count: recent.length,
    announcements: recent.slice(0, maxListed).map((a) => ({
      ...a, text: a.text.slice(0, excerptLength), truncated: a.text.length > excerptLength,
    })),
    ...(recent.length > maxListed ? { omitted: recent.length - maxListed } : {}),
  };
}
