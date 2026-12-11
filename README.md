# lms-info

경희대 이캠퍼스의 과제, 퀴즈, 과목 공지, 주차학습과 출석을 ChatGPT나 Claude에서 확인하는 개인용 읽기 전용 MCP 서버입니다. 학생마다 자기 Cloudflare 계정에 Worker 하나를 배포합니다.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Flostmostcost%2Flms-info)

## 브라우저에서 설치하기

GitHub 계정, Cloudflare 계정, 경희대 웹메일과 통합 로그인 계정이 필요합니다. 아래 설치는 GitHub와 Cloudflare 웹 대시보드에서 진행합니다.

1. **Deploy to Cloudflare** 버튼을 누르고 GitHub와 Cloudflare에 로그인합니다. 새 저장소와 Worker를 만들고 이 Worker 전용 D1 데이터베이스와 KV 네임스페이스를 선택합니다. 배포 과정에서 테이블을 만듭니다.
2. Worker의 `https://….workers.dev` 주소에서 **OIDC 콜백 주소**를 복사합니다. Cloudflare Zero Trust에서 [One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/) 로그인 방식을 추가합니다. [Generic OIDC SaaS 앱](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/saas-apps/generic-oidc-saas/)을 새로 만들고 다음을 설정합니다.

   - Redirect URL에 복사한 `https://…/login/callback`을 넣습니다. Scopes는 `openid`와 `email`을 선택하고 PKCE를 활성화합니다.
   - Allow 정책에는 **본인의 경희대 웹메일 주소 한 개**를 추가합니다. 로그인 방식으로 **One-time PIN**만 허용합니다. Worker 전체에 Cloudflare Access를 적용하면 MCP 클라이언트의 요청도 PIN 화면으로 이동합니다. Access 앱은 SaaS OIDC 방식으로 설정하세요.
   - 앱에서 제공하는 **Issuer**와 **Client secret**을 복사해 다음 단계에 사용합니다.

3. Worker의 **Settings → Variables and Secrets**에서 아래 값을 등록하고 변경사항을 배포합니다.

   | 변수 | 값 |
   | --- | --- |
   | `LMS_INFO_OWNER_KEY` | 비밀번호 관리자로 생성한 공백 없는 무작위 문자열 32~128자. **Secret**으로 등록합니다. |
   | `LMS_INFO_OWNER_EMAIL` | Access 정책에 등록한 본인의 `아이디@khu.ac.kr`. **Secret**으로 등록해 저장소에 노출되지 않게 합니다. |
   | `LMS_INFO_ACCESS_ISSUER` | Access 앱이 표시하는 Issuer URL |
   | `LMS_INFO_ACCESS_SECRET` | Access 앱의 Client secret. **Secret**으로 등록합니다. |

4. Worker 홈에서 **학교 이메일로 인증하기**를 눌러 메일에 도착한 코드를 Cloudflare Access 화면에 입력합니다. Worker에 돌아오면 경희대 통합 로그인 아이디와 비밀번호를 등록합니다.
5. **이캠퍼스 계정 설정**에서 같은 경희대 이메일이 확인된 상태인지 확인한 뒤 **승인된 통합 → 새 액세스 토큰**에서 발급해 Worker에 등록합니다. Worker는 토큰의 Canvas 프로필에서 학교 로그인 ID 또는 SIS ID를 대조하고, 해당 계정의 확인된 이메일 주소도 확인합니다. 두 값이 맞으면 **MCP 서버 주소**가 표시됩니다.

이미 저장소가 있다면 Cloudflare의 **Import a repository**로 연결하고 **Deploy command**에 `pnpm run deploy`를 입력합니다. 첫 배포에서 D1·KV를 만들고 이어서 데이터베이스 마이그레이션을 적용합니다.

## ChatGPT 또는 Claude에 연결하기

- **Claude**에서 **Customize → Connectors**의 커스텀 커넥터 추가 기능을 열고 이름에 `lms-info`, 주소에 복사한 `https://…/mcp`를 넣습니다. 무료 계정은 커스텀 커넥터 하나를 연결할 수 있습니다. [Claude 연결 안내](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- **ChatGPT 웹**의 **Plugins → Add custom MCP server**에서 같은 주소를 OAuth로 등록합니다. 이 메뉴를 이용하려면 Business·Enterprise·Edu 워크스페이스에서 해당 권한이 필요합니다. [ChatGPT 연결 안내](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)

권한 요청 화면에서 본인의 Worker 주소를 확인하세요. 브라우저 세션이 만료된 경우 경희대 이메일 인증을 한 번 진행하고 읽기 권한을 허용합니다. 새 대화에서 `lms-info`를 선택하고 “이번 주 과제 마감과 아직 듣지 않은 강의를 알려 줘”라고 요청합니다. [요청 예시](HAL.md)

| MCP 도구 | 조회 내용 |
| --- | --- |
| `get_campus_briefing` | 기간 내 과제·퀴즈·주차학습 마감과 상태. 날짜를 생략하면 서울 기준 오늘부터 7일 |
| `list_lms_courses` | 수강 과목과 과목 ID |
| `get_lms_learning_status` | 영상·자료의 완료·출석, 과제·퀴즈 제출. 과목 ID와 `includeProgress`를 지정하면 영상 시청 시간도 조회 |
| `get_lms_announcements` | 최근 공지, 읽음 상태와 첨부 파일 이름. 과목과 공지 ID를 지정하면 공지 본문 조회 |

## 연결 관리

- Worker 홈의 **연결 관리**에서 학교 계정이나 토큰을 교체하거나 지울 수 있습니다. 학교 계정이나 토큰을 교체하면 이전 MCP 승인이 만료되므로 ChatGPT나 Claude에서 다시 연결하세요.
- Canvas 기본 프로필에 경희대 이메일을 적는 것만으로는 확인이 끝나지 않습니다. 등록된 이메일을 Canvas 계정 설정에서 확인 완료하고, 통합 로그인 계정과 같은 Canvas 계정에서 발급한 토큰을 사용하세요. Canvas가 두 계정의 일치를 증명할 정보를 제공하지 않으면 Worker가 연결을 거부합니다.
- 학교 비밀번호와 Canvas 토큰은 Worker의 D1에 암호화해 저장합니다. Worker와 비밀키를 관리할 수 있는 사람에게만 Cloudflare 계정 접근을 허용하세요. 학교 비밀번호, 토큰, 관리 키는 채팅이나 GitHub 이슈에 붙여넣지 마세요.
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

개발용 JSON 공유본의 형식은 [합성 예시](examples/demo.json)를 참고하세요. `pnpm dev:lms`에서 브라우저 설치와 같은 설정을 확인하려면 `.dev.vars.example`을 참고해 로컬 `.dev.vars`를 설정하고, Access 앱에 로컬 콜백도 등록하세요. 별도 키와 Canvas Developer Key를 사용하는 구성은 개발 및 테스트에서도 사용할 수 있습니다.

[MIT 라이선스](LICENSE)
