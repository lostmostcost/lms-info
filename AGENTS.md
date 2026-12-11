# AGENTS.md — `lms-info` 설치·배포 플레이북

이 문서는 비개발자가 이 저장소를 AI 코딩 에이전트(Claude Code, Cursor, Codex, Antigravity 등)에게 맡겨 **개인 Cloudflare 계정에 `lms-info`를 배포하고 Claude/ChatGPT MCP 연결 직전까지 완료**할 때 에이전트가 따라야 할 표준 절차입니다.

---

## 절대 규칙

1. **비밀값을 채팅으로 받지 마세요.**
   - 학교 비밀번호, Canvas 액세스 토큰, `LMS_INFO_ACCESS_SECRET`, `LMS_INFO_OWNER_KEY`를 채팅창에 붙여넣게 하지 마세요.
   - `LMS_INFO_OWNER_KEY`는 에이전트가 터미널에서 생성해 표준 출력 없이 `wrangler secret put`으로 바로 올립니다.
   - 나머지 시크릿은 사용자가 Cloudflare 대시보드 또는 본인 터미널의 `wrangler secret put`으로 직접 입력하고, 학교 비밀번호와 Canvas 토큰은 배포된 Worker의 브라우저 화면(`/lms/connect`)에서만 입력합니다.
2. **일반 사용자 배포에는 반드시 `LMS_INFO_*` 브라우저 설치 모드를 사용하세요.**
   - 코드에 개발·테스트용 레거시 모드(`READ_KEY`/`IMPORT_KEY`, `CAMPUS_SOURCE=snapshot`, `CAMPUS_SOURCE=canvas`, `scripts/setup-demo.mjs`)가 남아 있습니다. 사용자가 명시적으로 요청하지 않는 한 레거시 모드로 배포하지 마세요.
   - 표준 프로덕션 구성은 `CAMPUS_SOURCE = "lms"` + 시크릿 4종(`LMS_INFO_OWNER_KEY`, `LMS_INFO_OWNER_EMAIL`, `LMS_INFO_ACCESS_ISSUER`, `LMS_INFO_ACCESS_SECRET`)입니다.
3. **`wrangler.toml`에 사용자 개인 D1/KV ID를 커밋하지 마세요.**
   - 저장소의 `wrangler.toml`은 Deploy to Cloudflare 버튼용 템플릿입니다.
   - CLI로 배포할 때는 `.gitignore`에 등록된 `wrangler.local.toml`을 만들어 그 파일에 `database_id`와 KV `id`를 넣고 `-c wrangler.local.toml` 옵션으로 배포하세요.
4. **Cloudflare Zero Trust OIDC 앱 생성은 `wrangler`로 불가능합니다.**
   - Wrangler CLI는 Zero Trust Access SaaS OIDC 앱을 만들거나 읽을 수 없습니다. 이 단계는 반드시 사용자에게 정확한 콜백 주소와 설정 항목을 안내해 브라우저에서 완료하도록 요청하세요.

---

## Phase 1. AI가 터미널에서 자동 수행

사용자에게 *"터미널에서 할 수 있는 배포·DB·KV·암호화 키 설정까지 먼저 완료하겠다"*고 알리고 아래를 순서대로 실행합니다.

1. **환경 및 의존성 준비**
   - `node -v` (Node 24 이상 필요)
   - 의존성 설치:
     ```sh
     pnpm install --frozen-lockfile
     # pnpm이 PATH에 없으면:
     npx --yes pnpm@11.25.0 install --frozen-lockfile
     ```
   - 단위 테스트 확인: `node --test`

2. **Cloudflare 로그인 확인**
   - `./node_modules/.bin/wrangler whoami` 실행
   - 로그인되어 있지 않으면 `./node_modules/.bin/wrangler login`으로 브라우저 로그인을 안내합니다.

3. **D1 · KV · Worker 배포 및 마이그레이션**
   - 먼저 기존에 생성된 `lms-info` 리소스가 있는지 확인합니다:
     ```sh
     ./node_modules/.bin/wrangler d1 list
     ./node_modules/.bin/wrangler kv namespace list
     ```
   - 없으면 새로 생성합니다:
     ```sh
     ./node_modules/.bin/wrangler d1 create lms-info
     ./node_modules/.bin/wrangler kv namespace create lms-info-oauth-kv
     ```
   - 확인/생성된 D1 UUID와 KV ID로 로컬 전용 `wrangler.local.toml`(gitignored)을 작성합니다:
     ```toml
     name = "lms-info"
     main = "src/worker.mjs"
     compatibility_date = "2026-11-01"
     compatibility_flags = ["global_fetch_strictly_public"]
     workers_dev = true
     preview_urls = false
     send_metrics = false
     keep_vars = true

     [vars]
     CAMPUS_SOURCE = "lms"

     [[d1_databases]]
     binding = "HAL_DB"
     database_name = "lms-info"
     database_id = "<D1_UUID>"

     [[kv_namespaces]]
     binding = "OAUTH_KV"
     id = "<KV_ID>"
     ```
   - Worker 배포 및 원격 D1 마이그레이션 적용:
     ```sh
     ./node_modules/.bin/wrangler deploy -c wrangler.local.toml
     ./node_modules/.bin/wrangler d1 migrations apply HAL_DB -c wrangler.local.toml --remote
     ```
   - 배포 출력에서 실제 Worker 주소 `https://lms-info.<subdomain>.workers.dev`를 기록합니다.

4. **`LMS_INFO_OWNER_KEY` 자동 생성 및 등록**
   - 시크릿 값을 화면에 출력하지 않고 파이프로 바로 등록합니다:
     ```sh
     openssl rand -hex 32 | tr -d '\n' | ./node_modules/.bin/wrangler secret put LMS_INFO_OWNER_KEY -c wrangler.local.toml
     ```
   - `./node_modules/.bin/wrangler secret list -c wrangler.local.toml`로 등록을 확인합니다.

---

## Phase 2. 사용자에게 브라우저 설정 안내 (OIDC 앱 + 시크릿 3종)

사용자에게 아래 **정확한 콜백 주소**를 제공하며 안내합니다.

1. **Cloudflare Zero Trust Generic OIDC SaaS 앱 생성**
   - Cloudflare 대시보드 → **Zero Trust** (처음이면 팀 도메인 생성 후 **Free** 플랜 선택)
   - **Settings → Authentication → Login methods**에서 **One-time PIN** 활성화 확인
   - **Access → Applications → Add an application → SaaS → Generic OIDC** 생성:
     - **Redirect URLs**: `https://lms-info.<subdomain>.workers.dev/login/callback`
     - **Scopes**: `openid`, `email`
     - **PKCE**: 활성화
     - **Allow 정책**: 사용자 본인의 `@khu.ac.kr` 이메일 1개 + **One-time PIN**만 허용
     - *(경고: Worker 도메인 전체에 일반 Self-hosted Access 정책을 걸면 MCP 클라이언트의 OAuth 요청이 차단됨)*
   - *(기존에 쓰던 Generic OIDC SaaS 앱이 있고 PKCE·`openid`·`email`·본인 `@khu.ac.kr` 정책이 맞다면 Redirect URL만 추가해서 재사용 가능)*

2. **남은 시크릿 3종 등록**
   - Cloudflare 대시보드(**Workers & Pages → `lms-info` → Settings → Variables and Secrets → Add → Deploy**) 또는 사용자 로컬 터미널:
     ```sh
     ./node_modules/.bin/wrangler secret put LMS_INFO_OWNER_EMAIL -c wrangler.local.toml
     ./node_modules/.bin/wrangler secret put LMS_INFO_ACCESS_ISSUER -c wrangler.local.toml
     ./node_modules/.bin/wrangler secret put LMS_INFO_ACCESS_SECRET -c wrangler.local.toml
     ```
   - `LMS_INFO_OWNER_EMAIL`: 본인의 `아이디@khu.ac.kr`
   - `LMS_INFO_ACCESS_ISSUER`: OIDC 앱의 **Issuer** (`https://<팀명>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<ClientID>`)
   - `LMS_INFO_ACCESS_SECRET`: OIDC 앱의 **Client secret** (Client ID 아님)

---

## Phase 3. AI가 라이브 OAuth / MCP 엔드포인트 검증

사용자가 3개 시크릿 등록을 마쳤다고 하면, 에이전트가 아래 명령으로 라이브 상태를 검증합니다.

```sh
./node_modules/.bin/wrangler secret list -c wrangler.local.toml
curl -i -sS https://lms-info.<subdomain>.workers.dev/.well-known/oauth-protected-resource/mcp
curl -i -sS https://lms-info.<subdomain>.workers.dev/.well-known/oauth-authorization-server
curl -i -sS https://lms-info.<subdomain>.workers.dev/mcp
curl -i -sS -X OPTIONS https://lms-info.<subdomain>.workers.dev/oauth/register
curl -i -sS https://lms-info.<subdomain>.workers.dev/login | head -n 15
```

통과 기준:
- 시크릿 4종 모두 존재 (`LMS_INFO_OWNER_KEY`, `LMS_INFO_OWNER_EMAIL`, `LMS_INFO_ACCESS_ISSUER`, `LMS_INFO_ACCESS_SECRET`)
- `/.well-known/oauth-protected-resource/mcp` → **`200 OK`** (`resource_name: "lms-info"`)
- `/.well-known/oauth-authorization-server` → **`200 OK`**
- `/mcp` → **`401`** + `WWW-Authenticate` 헤더에 `resource_metadata` 포함
- `OPTIONS /oauth/register` → **`204`**
- `/login` → **`200 OK`** + `Content-Security-Policy`의 `form-action`에 `https://<팀명>.cloudflareaccess.com` 포함

만약 `503`이 반환되면 `curl -sS https://lms-info.<subdomain>.workers.dev/`의 **초기 설정 상태** 체크리스트를 확인해 어느 시크릿이 미설정·형식 오류인지 사용자에게 정확히 알려 줍니다.

---

## Phase 4. 브라우저 LMS 연결 확인 → MCP 연결 안내

1. 사용자에게 브라우저에서 **`https://lms-info.<subdomain>.workers.dev/`** 에 접속해 아래 두 가지를 완료하도록 안내합니다:
   - **학교 이메일로 인증하기** → 경희대 웹메일 PIN 입력
   - `/lms/connect`에서 **경희대 통합 로그인** 저장
   - [이캠퍼스 계정 설정](https://khcanvas.khu.ac.kr/profile/settings) 오른쪽 **연락 방법 → 이메일 주소**에 `@khu.ac.kr`이 **확인 완료** 상태인지 확인(없으면 추가 후 인증 메일 클릭) → **승인된 통합 → 새 액세스 토큰** 발급해 `/lms/connect`에 저장
2. 사용자가 둘 다 저장했다고 하면, 에이전트가 비밀값 없이 저장 상태만 확인합니다:
   ```sh
   ./node_modules/.bin/wrangler d1 execute HAL_DB -c wrangler.local.toml --remote \
     --command "SELECT count(*) AS rows, count(sealed_school) AS has_school, count(sealed_canvas_token) AS has_token, school_rejected FROM lms_connection"
   ```
   - `rows: 1`, `has_school: 1`, `has_token: 1`, `school_rejected: 0`이면 완료입니다.
3. 마지막으로 사용자에게 MCP 연결 정보를 안내합니다:
   - **MCP 서버 주소**: `https://lms-info.<subdomain>.workers.dev/mcp`
   - **Claude**: **Customize → Connectors → Add custom connector** (이름 `lms-info`, OAuth Client ID/Secret 비워 둠) → 권한 요청 화면에서 **읽기 허용**
   - **ChatGPT 웹**: **Plugins → Add custom MCP server** (OAuth, 같은 주소)
