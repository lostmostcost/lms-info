import { headers } from "./http.mjs";

const escape = (value) => String(value).replace(/[&<>"']/g, (character) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character],
);

function page(title, content, status = 200, extra = {}) {
  return new Response('<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'
    + escape(title) + ' · lms-info</title><style>'
    + 'body{margin:0;background:#f5f7fa;color:#14253a;font:16px/1.65 system-ui,sans-serif}main{max-width:900px;margin:auto;padding:2.5rem 1.25rem}h1,h2{line-height:1.25}h1{letter-spacing:-.04em;font-size:2rem}section{background:white;border:1px solid #dce4ed;border-radius:12px;margin:1rem 0;padding:1.1rem 1.4rem}label{display:inline-flex;flex-direction:column;margin-right:.6rem}input,button{font:inherit;border:1px solid #8295ab;border-radius:6px;padding:.38rem .65rem}button{background:#204e80;color:white;cursor:pointer}button[value=deny]{background:white;color:#204e80}strong{color:#152b46}.muted{color:#526275}.notice{background:#fff6de;padding:.65rem .85rem;border-radius:6px}li{margin:.35em 0}header{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap}'
    + 'a{color:#174f82}input{box-sizing:border-box;max-width:100%}.setup{max-width:38rem}.setup label{display:flex;margin:0 0 .85rem}.setup .actions{display:flex;flex-wrap:wrap;align-items:center;gap:.6rem}.setup .secondary{background:white;color:#204e80}.setup input[readonly]{width:100%;font-family:ui-monospace,monospace}.setup footer{margin-top:1.5rem}'
    + '</style></head><body><main>' + content + '</main></body></html>',
  // Same-origin form posts need a real Origin. Cross-origin referrers stay suppressed.
  { status, headers: { ...headers, "Referrer-Policy": "same-origin", "Content-Type": "text/html; charset=utf-8", ...extra } });
}

export function loginPage({ consent, invalid = false, owner = false } = {}) {
  const title = consent ? "lms-info 학사 조회 허용" : "lms-info 학사 일정";
  const keyName = "조회 키";
  const description = consent
    ? '<p><strong>' + escape(consent.clientName) + '</strong>에 ' + (owner ? '수강 과목, 과제, 공지, 주차학습과 출석' : '일정, 과제와 개인 할 일') + '을 읽도록 허용합니다.</p>'
      + (consent.clientDomain ? '<p>클라이언트 도메인 ' + escape(consent.clientDomain) + '</p>' : '<p>클라이언트 이름은 등록자가 입력한 값입니다.</p>')
      + '<p>권한을 받을 주소 ' + escape(consent.redirectHost) + '</p>'
      + (consent.redirectIsLoopback ? '<p>방금 이 컴퓨터의 앱에서 연결을 시작했다면 계속하세요.</p>' : '')
      + (consent.offline ? '<p>연결을 갱신할 수 있는 권한도 요청했습니다.</p>' : '')
    : '<p>조회 키를 입력해 일정과 마감을 확인하세요.</p>';
  const actions = consent
    ? '<button name="action" value="allow">읽기 허용</button> <button name="action" value="deny" formnovalidate>거부</button>'
    : '<button>로그인</button>';
  const field = consent ? '<input type="hidden" name="handle" value="' + escape(consent.handle) + '">' : '';
  const extra = consent ? {
    "Set-Cookie": consent.cookie,
    "Content-Security-Policy": headers["Content-Security-Policy"].replace("form-action 'self';", "form-action 'self' " + consent.redirectOrigin + ";"),
    "X-Frame-Options": "DENY",
  } : {};
  return page(title, '<h1>' + escape(title) + '</h1>' + description
    + (invalid ? '<p class="notice" role="alert">' + keyName + '를 확인하세요.</p>' : '')
    + '<form method="post">' + field + (owner ? '<p>등록한 경희대 이메일로 인증했습니다.</p>' : '<label>' + keyName + '<input name="key" type="password" required maxlength="64" autocomplete="off"></label>')
    + actions + '</form>', invalid ? 403 : 200, extra);
}

export function emailLoginPage({ next = "/", message, cookie, status = 200, accessOrigin } = {}) {
  const extra = {
    ...(cookie ? { "Set-Cookie": cookie } : {}),
    ...(accessOrigin ? { "Content-Security-Policy": headers["Content-Security-Policy"].replace("form-action 'self';", "form-action 'self' " + accessOrigin + ";") } : {}),
  };
  return page("경희대 이메일 인증", '<h1>경희대 이메일 인증</h1>'
    + (message ? '<p class="notice" role="alert">' + escape(message) + '</p>' : '')
    + '<p>Cloudflare Access에 등록한 경희대 이메일 주소(@khu.ac.kr)를 입력하면 인증 코드를 받을 수 있습니다.</p>'
    + '<form method="post" action="/login/start"><input type="hidden" name="next" value="' + escape(next)
    + '"><button>학교 이메일로 인증하기</button></form>', status, extra);
}

const times = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const date = (value) => value ? times.format(new Date(value)) : "날짜 미정";
const kind = { class: "수업", exam: "시험", academic: "학사", study: "학습" };
const states = { yes: "제출 완료", no: "미제출", unknown: "확인 필요" };

function section(title, items, row) {
  const body = items.length ? '<ul>' + items.map((item) => '<li>' + row(item) + '</li>').join("") + '</ul>' : '<p class="muted">표시할 항목이 없습니다.</p>';
  return '<section><h2>' + title + '</h2>' + body + '</section>';
}

export function dashboard(answer, { owner = false } = {}) {
  const header = '<header><h1>lms-info 학사 일정</h1>' + (owner ? '<a href="/lms/connect">연결 관리</a>' : '')
    + '<form method="post" action="/logout"><button>로그아웃</button></form></header>';
  const filter = '<form method="get"><label>시작일<input type="date" name="from" required value="' + escape(answer.from)
    + '"></label><label>종료일<input type="date" name="to" required value="' + escape(answer.to)
    + '"></label><button>조회</button></form>';
  if (answer.status === "empty") return page("학사 일정", header + '<p>공유된 학사 데이터가 없습니다.</p>' + filter);
  const partial = { canvas: "Canvas에서 과제만 조회했습니다.", lms: "LMS에서 과제·퀴즈와 주차학습만 조회했습니다." }[answer.source] ?? "일부 데이터만 확인됐습니다.";
  const alerts = [answer.stale && "24시간 이상 지난 데이터입니다.", answer.coverage === "partial" && partial,
    answer.truncated.length > 0 && "일부 목록은 60건까지만 표시합니다.", ...(answer.warnings ?? [])].filter(Boolean).map(escape);
  const assignment = (item) => '<strong>' + escape(item.title) + '</strong> · ' + date(item.dueAt) + ' · ' + states[item.submitted];
  return page("학사 일정", header + '<p><strong>' + escape(answer.course.title) + '</strong> <span class="muted">· 기준 ' + date(answer.observedAt)
    + ' · 서울 시간</span></p>' + (alerts.length ? '<p class="notice">' + alerts.join(" ") + '</p>' : '') + filter
    + section("수업·시험·일정", answer.events, (item) => '<strong>' + escape(item.title) + '</strong> · ' + kind[item.kind] + ' · '
      + date(item.startAt) + ' ~ ' + date(item.endAt) + (item.confirmed ? '' : ' · 미확정'))
    + section("기간 내 과제 마감", answer.upcoming, assignment)
    + section("마감이 지난 미제출 과제", answer.overdueUnsubmitted, assignment)
    + section("과제 상태 확인 필요", answer.needsCheck, assignment)
    + section("개인 할 일", answer.personalTasks, (item) => '<strong>' + escape(item.title) + '</strong> · ' + date(item.dueAt)
      + (item.state === "done" ? ' · 완료' : ' · 할 일'))
    + section("확정 일정 충돌", answer.conflicts, ({ first, second }) => escape(first.title) + ' / ' + escape(second.title)));
}

export function canvasSetupPage(canvasOrigin) {
  return page("Canvas 연결", '<h1>Canvas 연결</h1><p>학교 로그인 화면에서 읽기 권한을 승인하세요.</p>'
    + '<form method="post"><label>관리 키<input name="key" type="password" required maxlength="64" autocomplete="off"></label>'
    + '<button>학교 계정 연결</button> <button formaction="/canvas/disconnect">연결 해제</button></form>'
    + '<p><a href="/">학사 일정으로 돌아가기</a></p>', 200, {
      "Content-Security-Policy": headers["Content-Security-Policy"].replace("form-action 'self';", "form-action 'self' " + canvasOrigin + ";"),
    });
}

/** /lms/connect: the owner saves the school sign-in and a Canvas access token. Values are never shown back. */
export function lmsSetupPage({ message, status, mcpUrl, canvasOrigin } = {}, code = 200) {
  if (mcpUrl) return browserSetupPage({ message, status, mcpUrl, canvasOrigin }, code);
  const yes = (value) => value ? "저장됨" : "없음";
  const state = status ? '<section><h2>연결 상태</h2><ul>'
    + '<li>학교 계정: ' + yes(status.school) + (status.schoolRejected ? ' · <strong>학교가 거부함 — 다시 저장하세요</strong>' : '') + '</li>'
    + '<li>로그인 세션: ' + (status.session ? escape(status.session) + '까지 유효' : '없음 (다음 조회 때 로그인)') + '</li>'
    + '<li>Canvas 액세스 토큰: ' + yes(status.canvasToken) + '</li></ul></section>' : '';
  return page("LMS 연결", '<h1>경희대 LMS 연결</h1>'
    + (message ? '<p class="notice" role="status">' + escape(message) + '</p>' : '') + state
    + '<p>저장 전에 학교와 Canvas에 한 번 확인합니다. 값은 암호화해 이 서버에만 보관하고 화면에 다시 표시하지 않습니다.</p>'
    + '<form method="post"><p><label>관리 키<input name="key" type="password" required maxlength="64" autocomplete="off"></label></p>'
    + '<section><h2>학교 계정 (주차학습·출석)</h2><p class="muted">경희대 통합 로그인 아이디와 비밀번호입니다. 학교가 거부하면 저장하지 않으며, 저장된 비밀번호가 거부되면 다시 시도하지 않습니다.</p>'
    + '<label>아이디<input name="school_id" maxlength="64" autocomplete="off"></label>'
    + '<label>비밀번호<input name="password" type="password" maxlength="256" autocomplete="off"></label>'
    + '<button name="action" value="school">확인 후 저장</button> <button name="action" value="clear_school" formnovalidate>지우기</button></section>'
    + '<section><h2>Canvas 액세스 토큰 (과제·퀴즈 제출 상태)</h2><p class="muted">이캠퍼스(khcanvas) 계정 설정의 승인된 통합에서 새 액세스 토큰을 발급해 붙여 넣으세요.</p>'
    + '<label>액세스 토큰<input name="canvas_token" type="password" maxlength="512" autocomplete="off"></label>'
    + '<button name="action" value="token">확인 후 저장</button> <button name="action" value="clear_token" formnovalidate>지우기</button></section>'
    + '<p><button name="action" value="status">상태 보기</button></p></form>'
    + '<p><a href="/">학사 일정으로 돌아가기</a></p>', code);
}

function browserSetupPage({ message, status, mcpUrl, canvasOrigin }, code) {
  const notice = message ? '<p class="notice" role="' + (code >= 400 ? 'alert' : 'status') + '">' + escape(message) + '</p>' : '';
  const remove = (action) => '<button class="secondary" name="action" value="' + action + '" formnovalidate>연결 해제</button>';
  const school = '<section><h2>학교 계정</h2><p>주차학습·출석 · <strong>'
    + (status.schoolRejected ? '학교가 거부함. 다시 연결하세요.' : status.school ? '저장됨' : '연결 필요') + '</strong></p>'
    + '<form method="post"><label>경희대 통합 로그인 아이디<input name="school_id" required maxlength="64" autocomplete="off"></label>'
    + '<label>학교 비밀번호<input name="password" type="password" required maxlength="256" autocomplete="off"></label>'
    + '<div class="actions"><button name="action" value="school">' + (status.school ? '학교 계정 변경' : '학교 계정 확인 후 저장') + '</button>'
    + (status.school ? remove('clear_school') : '') + '</div></form></section>';
  const token = '<section><h2>Canvas 액세스 토큰</h2><p>과제·제출 상태·공지 · <strong>'
    + (status.canvasToken ? '저장됨' : '연결 필요') + '</strong></p>'
    + '<p><a href="' + escape(canvasOrigin + '/profile/settings') + '" target="_blank" rel="noopener noreferrer">이캠퍼스 계정 설정</a>에서 경희대 이메일을 확인하고, 승인된 통합에서 같은 계정의 토큰을 발급하세요.</p>'
    + '<form method="post"><label>Canvas 액세스 토큰<input name="canvas_token" type="password" required maxlength="512" autocomplete="off"></label>'
    + '<div class="actions"><button name="action" value="token">' + (status.canvasToken ? '토큰 교체' : '토큰 확인 후 저장') + '</button>'
    + (status.canvasToken ? remove('clear_token') : '') + '</div></form></section>';
  const connect = status.ready ? '<section><h2>ChatGPT 또는 Claude 연결</h2>'
    + '<label>MCP 서버 주소<input id="mcp-url" type="url" readonly value="' + escape(mcpUrl) + '"></label>'
    + '<div class="actions"><button id="copy-mcp" hidden>주소 복사</button><span id="copy-result" role="status"></span></div>'
    + '<p>클라이언트의 커스텀 커넥터에 주소를 추가하세요. 권한 요청 화면이 열리면 경희대 이메일로 인증하고 조회를 허용하세요.</p>'
    + '<a href="https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp">Claude 연결 안내</a> · '
    + '<a href="https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt">ChatGPT 연결 안내</a>'
    + '<script src="/assets/copy-mcp.js" defer></script></section>' : '';
  return page("경희대 LMS 연결", '<div class="setup"><header><h1>경희대 LMS 연결</h1>'
    + '<form method="post" action="/logout"><button class="secondary">로그아웃</button></form></header>' + notice
    + '<p>' + (status.ready ? '두 인증을 저장했습니다. MCP를 연결하거나 아래에서 인증을 관리하세요.'
      : '학교 계정과 Canvas 액세스 토큰을 모두 확인하면 MCP 서버를 연결할 수 있습니다.') + '</p>'
    + (status.ready ? connect : '') + school + token
    + '<footer>학교 계정과 토큰은 이 Worker의 데이터베이스에 암호화해 보관합니다.'
    + (status.ready ? ' <a href="/">학사 브리핑 보기</a>' : '') + '</footer></div>', code, status.ready ? {
    "Content-Security-Policy": headers["Content-Security-Policy"] + "; script-src 'self'",
  } : {});
}

export function lmsSetupRequiredPage() {
  return page("LMS 연결 필요", '<h1>학교 계정과 토큰을 먼저 연결하세요</h1>'
    + '<p><a href="/lms/connect" target="_blank" rel="noopener">LMS 설정 열기</a></p>'
    + '<p>두 인증을 저장한 뒤 클라이언트에서 다시 연결하세요.</p>', 409);
}

export function workerSetupPage(callback, checks = []) {
  const checklist = checks.length ? '<section><h2>초기 설정 상태</h2><ul>'
    + checks.map((item) => '<li><code>' + escape(item.name) + '</code>: <strong>' + escape(item.detail) + '</strong></li>').join("")
    + '</ul><p class="muted">4개 항목이 모두 설정되면 이 페이지를 새로고침했을 때 경희대 이메일 로그인 화면으로 이동합니다. 그전까지는 ChatGPT·Claude에 연결할 수 없습니다.</p></section>' : '';
  return page("Worker 설정 확인", '<h1>lms-info 배포 설정</h1>'
    + '<p>Cloudflare Zero Trust에 이메일 일회용 PIN을 사용하는 Generic OIDC SaaS 앱을 만든 뒤 Worker의 Variables and Secrets에서 초기 설정을 완료하세요.</p>'
    + '<label>OIDC 콜백 주소<input type="url" readonly value="' + escape(callback) + '"></label>'
    + checklist
    + '<p><a href="https://github.com/lostmostcost/lms-info#브라우저에서-설치하기">브라우저 설치 안내</a></p>', 503);
}

export const copyMcpScript = `const field = document.querySelector("#mcp-url");
const button = document.querySelector("#copy-mcp");
const result = document.querySelector("#copy-result");
button.hidden = false;
button.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(field.value);
    result.textContent = "주소를 복사했습니다.";
  } catch {
    field.focus();
    field.select();
    result.textContent = "선택된 주소를 복사하세요.";
  }
});`;

export function invalidRange() {
  return page("기간 확인", '<h1>기간을 다시 선택하세요</h1><p>최대 31일까지 조회할 수 있습니다.</p><p><a href="/">학사 일정으로 돌아가기</a></p>', 400);
}
