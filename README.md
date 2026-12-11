# lms-info

경희대 이캠퍼스의 과제, 퀴즈, 과목 공지, 주차학습과 출석을 ChatGPT나 Claude에서 확인하는 개인용 읽기 전용 MCP 서버입니다. 학생마다 자기 Cloudflare 계정에 Worker 하나를 배포합니다.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Flostmostcost%2Flms-info)

## AI에게 설치 맡기기

코딩을 모르더라도 Claude Code, Cursor, Codex, Antigravity 같은 AI 코딩 에이전트에게 이 저장소 주소를 넘기고 **"이 저장소의 `AGENTS.md` 순서대로 내 Cloudflare 계정에 `lms-info`를 배포하고 MCP 연결 직전까지 설정해 줘"**라고 요청할 수 있습니다.

AI가 터미널로 직접 처리할 수 있는 단계(Cloudflare 배포, D1·KV 생성, 마이그레이션, `LMS_INFO_OWNER_KEY` 생성·등록, 라이브 OAuth 엔드포인트 검증)를 자동으로 진행하고, 브라우저 클릭이 필요한 단계(Cloudflare Zero Trust OIDC 앱 생성, 학교 계정·Canvas 토큰 저장)만 정확한 값과 함께 안내합니다. 상세 절차는 [AGENTS.md](AGENTS.md)를 참고하세요.

## 브라우저에서 직접 설치하기

GitHub 계정, Cloudflare 계정, 경희대 웹메일(`@khu.ac.kr`)과 통합 로그인 계정이 필요합니다. 아래 설치는 GitHub와 Cloudflare 웹 대시보드에서 진행합니다.

1. **Worker 배포하기**
   - 위 **Deploy to Cloudflare** 버튼을 누르고 GitHub와 Cloudflare에 로그인합니다.
   - 새 저장소와 Worker를 만들고 이 Worker 전용 D1 데이터베이스와 KV 네임스페이스를 생성·선택해 배포를 완료합니다. 배포 과정에서 데이터베이스 테이블이 자동으로 만들어집니다.
   - *(참고: 배포 화면에서 `LMS_INFO_*` 시크릿 입력 칸이 보이면, `LMS_INFO_ACCESS_ISSUER`와 `LMS_INFO_ACCESS_SECRET`은 배포 후 Worker 주소가 나온 뒤에 만드는 값이므로 3단계에서 등록해도 됩니다.)*

2. **Cloudflare Zero Trust에서 Generic OIDC SaaS 앱 만들기**
   - 배포가 끝나면 Worker의 `https://….workers.dev` 주소로 접속해 화면에 표시되는 **OIDC 콜백 주소**(`https://….workers.dev/login/callback`)를 복사합니다.
   - Cloudflare 대시보드 왼쪽 메뉴에서 **Zero Trust**를 엽니다. 처음 사용하는 경우 팀 이름(Team name)을 정하고 **Zero Trust Free** 플랜을 선택해 활성화합니다.
   - **Settings → Authentication → Login methods**에서 [One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/) 로그인 방식이 켜져 있는지 확인합니다(없으면 추가).
   - **Access → Applications → Add an application → SaaS**에서 [Generic OIDC SaaS 앱](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/saas-apps/generic-oidc-saas/)을 새로 만들고 아래를 설정합니다.
     - **Redirect URLs**: 복사한 `https://….workers.dev/login/callback`
     - **Scopes**: `openid`, `email` 선택
     - **PKCE**: 활성화
     - **Allow 정책**: **본인의 경희대 웹메일 주소(`아이디@khu.ac.kr`) 한 개**만 허용하고, 로그인 방식으로 **One-time PIN**만 허용합니다.
     - *(주의: Worker 주소 전체에 일반 Self-hosted Access 앱을 걸면 ChatGPT·Claude의 OAuth 요청도 차단됩니다. 반드시 **SaaS Generic OIDC** 방식으로만 설정하세요.)*
   - 앱 생성 후 표시되는 **Issuer** URL과 **Client secret**을 복사해 둡니다.

3. **Worker에 시크릿 4종 등록하기**
   - Cloudflare 대시보드의 **Workers & Pages → `lms-info` → Settings → Variables and Secrets**에서 아래 4개를 등록하고 **Deploy**합니다.

   | 변수 | 넣을 값 | 권장 타입 |
   | --- | --- | --- |
   | `LMS_INFO_OWNER_KEY` | 공백 없는 무작위 영문·숫자·기호 32~128자 (비밀번호 관리자 또는 터미널 `openssl rand -hex 32`로 생성) | Secret |
   | `LMS_INFO_OWNER_EMAIL` | Access 정책에 등록한 본인의 `아이디@khu.ac.kr` | Secret |
   | `LMS_INFO_ACCESS_ISSUER` | Access OIDC 앱의 **Issuer** (`https://<팀명>.cloudflareaccess.com/cdn-cgi/access/sso/oidc/<ClientID>`) | Text 또는 Secret |
   | `LMS_INFO_ACCESS_SECRET` | Access OIDC 앱의 **Client secret** (Client ID가 아님) | Secret |

   - 등록 후 `https://….workers.dev/`를 새로고침합니다. 아직 빠지거나 형식이 틀린 항목이 있으면 **초기 설정 상태** 체크리스트에 항목별로 표시됩니다. 4개 모두 정상이면 **경희대 이메일 인증** 화면으로 이동합니다.

4. **학교 이메일 인증 및 통합 로그인 저장**
   - **학교 이메일로 인증하기**를 누르고 경희대 웹메일로 도착한 일회용 PIN 코드를 입력합니다.
   - Worker로 돌아오면 `/lms/connect`에서 **경희대 통합 로그인 아이디와 비밀번호**를 입력해 저장합니다.

5. **이캠퍼스 이메일 확인 및 Canvas 액세스 토큰 저장**
   - [이캠퍼스 계정 설정](https://khcanvas.khu.ac.kr/profile/settings)을 열고 오른쪽 **연락 방법 → 이메일 주소**에 3단계에서 등록한 `@khu.ac.kr` 주소가 **확인 완료** 상태로 있는지 확인합니다. 개인 이메일만 있다면 **`+ 이메일 주소`**로 `@khu.ac.kr`을 추가하고 메일함의 인증 링크를 눌러 확인을 완료하세요.
   - 같은 페이지 아래의 **승인된 통합 → `+ 새 액세스 토큰`**에서 토큰을 발급해 Worker의 `/lms/connect`에 붙여넣고 저장합니다.
   - Worker는 토큰의 Canvas 계정과 학교 로그인 세션(포털 ID·학번 포함) 및 확인된 `@khu.ac.kr` 이메일을 대조합니다. 모두 일치하면 화면에 **MCP 서버 주소**(`https://….workers.dev/mcp`)가 표시됩니다.

이미 포크한 저장소가 있다면 Cloudflare의 **Import a repository**로 연결하고 **Deploy command**에 `pnpm run deploy`를 입력합니다. 첫 배포에서 D1·KV를 만들고 이어서 데이터베이스 마이그레이션을 적용합니다.

## ChatGPT 또는 Claude에 연결하기

> **중요**: 반드시 위 **5단계까지 완료해 `/lms/connect` 화면에 `MCP 서버 주소`가 표시된 뒤**에 아래 연결을 진행하세요. 시크릿 4종이나 LMS 연결이 끝나지 않은 상태에서 먼저 등록하면 `503` 응답으로 인해 *"로그인 서비스에 등록하지 못했습니다"* 오류가 발생합니다.

- **Claude**: **Customize → Connectors**의 커스텀 커넥터 추가에서 이름에 `lms-info`, 주소에 복사한 `https://….workers.dev/mcp`를 입력합니다(OAuth Client ID 칸은 비워 둡니다). 무료 계정은 커스텀 커넥터 하나를 연결할 수 있습니다. [Claude 연결 안내](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- **ChatGPT 웹**: **Plugins → Add custom MCP server**에서 같은 주소를 OAuth로 등록합니다. 이 메뉴는 Business·Enterprise·Edu 워크스페이스에서 해당 권한이 필요합니다. [ChatGPT 연결 안내](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

권한 요청 화면에서 본인의 Worker 주소를 확인하고 **읽기 허용**을 누릅니다. 브라우저 세션이 만료된 경우 경희대 이메일 인증을 한 번 거친 뒤 허용 화면으로 돌아옵니다. 새 대화에서 `lms-info`를 선택하고 “이번 주 과제 마감과 아직 듣지 않은 강의를 알려 줘”라고 요청해 보세요. [요청 예시](HAL.md)

| MCP 도구 | 조회 내용 |
| --- | --- |
| `get_campus_briefing` | 기간 내 과제·퀴즈·주차학습 마감과 상태. 날짜를 생략하면 서울 기준 오늘부터 7일 |
| `list_lms_courses` | 수강 과목과 과목 ID |
| `get_lms_learning_status` | 영상·자료의 완료·출석, 과제·퀴즈 제출. 과목 ID와 `includeProgress`를 지정하면 영상 시청 시간도 조회 |
| `get_lms_announcements` | 최근 공지, 읽음 상태와 첨부 파일 이름. 과목과 공지 ID를 지정하면 공지 본문 조회 |

## 자주 겪는 문제 해결

| 증상 | 원인 | 해결 방법 |
| --- | --- | --- |
| Claude에서 *"로그인 서비스에 등록하지 못했습니다 / OAuth 클라이언트 ID를..."* 오류 | Worker의 시크릿 4종이 아직 설정되지 않아 `503`을 반환 중 | `https://….workers.dev/`에 접속해 **초기 설정 상태** 체크리스트에서 미설정·형식 오류 항목을 먼저 해결한 뒤, 실패한 커넥터를 삭제하고 다시 추가 |
| Canvas 토큰 저장 시 *"확인 완료된 경희대 이메일(@khu.ac.kr)이 등록되어 있지 않습니다"* | 이캠퍼스 계정 설정에 개인 메일만 있거나 `@khu.ac.kr`이 미인증 상태 | [이캠퍼스 계정 설정](https://khcanvas.khu.ac.kr/profile/settings) → **연락 방법 → `+ 이메일 주소`**에 `@khu.ac.kr` 추가 후 메일 인증 완료하고 다시 저장 |
| Cloudflare Access 로그인에서 오류 또는 차단 | Redirect URL, PKCE, Allow 정책 불일치 | Generic OIDC SaaS 앱의 Redirect URL이 `https://….workers.dev/login/callback`과 정확히 일치하는지, PKCE가 켜져 있는지, Allow 정책에 본인 `@khu.ac.kr` + One-time PIN이 허용돼 있는지 확인 |
| 권한 허용 시 *"학교 계정과 토큰을 먼저 연결하세요"* | `/lms/connect`에서 학교 계정 또는 Canvas 토큰 중 하나가 미저장 | `/lms/connect`에서 두 항목을 모두 저장해 **MCP 서버 주소**가 표시되는지 확인 후 클라이언트에서 재연결 |

## 연결 관리

- Worker 홈의 **연결 관리**에서 학교 계정이나 토큰을 교체하거나 지울 수 있습니다. 학교 계정이나 토큰을 교체하면 이전 MCP 승인이 만료되므로 ChatGPT나 Claude에서 다시 연결하세요.
- Canvas 기본 프로필에 경희대 이메일을 적는 것만으로는 확인이 끝나지 않습니다. 등록된 이메일을 Canvas 계정 설정에서 확인 완료하고, 통합 로그인 계정과 같은 Canvas 계정에서 발급한 토큰을 사용하세요. Canvas가 두 계정의 일치를 증명할 정보를 제공하지 않으면 Worker가 연결을 거부합니다.
- 학교 비밀번호와 Canvas 토큰은 Worker의 D1에 암호화해 저장합니다. Worker와 비밀키를 관리할 수 있는 사람에게만 Cloudflare 계정 접근을 허용하세요. 학교 비밀번호, 토큰, 관리 키, Access Client secret은 채팅이나 GitHub 이슈에 붙여넣지 마세요.
- 학교가 저장된 비밀번호를 거부하면 계정 잠김을 막기 위해 자동 로그인을 중단합니다. 먼저 학교 로그인 화면에서 비밀번호를 확인한 다음 Worker에서 다시 연결하세요. 접속 장애와 조회할 수 없는 데이터는 브리핑에 표시됩니다.
- 사용을 종료할 때는 Worker에서 연결을 해제하고 이캠퍼스 계정 설정에서 토큰도 폐기하세요.

## 개발 및 검증

Node 24 이상과 pnpm 11.25.0을 사용합니다. 아래 명령은 합성 데이터로 로컬 Worker를 시작합니다.

```sh
pnpm install --frozen-lockfile
pnpm demo:setup
pnpm db:local
pnpm dev
```

비어 있는 로컬 DB와 실행 중인 Worker에 대해 다른 터미널에서 `node scripts/smoke-local.mjs`를 실행하면 합성 데이터 게시, 웹 로그인, OAuth와 MCP 조회를 확인할 수 있습니다. `pnpm test`는 단위 테스트, `pnpm check:worker`는 배포 없는 번들 검사를 실행합니다.

개발용 JSON 공유본의 형식은 [합성 예시](examples/demo.json)를 참고하세요. `pnpm dev:lms`에서 브라우저 설치와 같은 설정을 확인하려면 `.dev.vars.example`을 참고해 로컬 `.dev.vars`를 설정하고, Access 앱에 로컬 콜백(`http://127.0.0.1:8787/login/callback`)도 등록하세요. 별도 키와 Canvas Developer Key를 사용하는 구성은 개발 및 테스트에서도 사용할 수 있습니다.

[MIT 라이선스](LICENSE)
