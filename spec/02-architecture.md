# 02. 시스템 아키텍처 및 기술 스택

이 문서는 구성 요소, 기술 선택, 디렉터리 배치, 프로세스 모델, 설정 계층을 확정한다. 용어와 ID(`C1`~`C10`, `INH-xx`, `KPI-x`)는 `spec/01-overview.md`를 따른다. 실행·판정 규칙(Step 8), 데이터 필드(Step 7), API(Step 12), 인증(Step 11), 설치 절차(Step 15)는 각 담당 문서가 정의한다.

## 1. 아키텍처 원칙

| ID | 원칙 |
|---|---|
| AP-1 | 단일 호스트, 단일 Node.js 서버 프로세스. 웹/API, 작업 큐, 워커는 한 프로세스 안의 모듈이며 Redis 같은 별도 브로커를 두지 않는다. |
| AP-2 | 상태의 원본은 DB다. 메모리의 상태는 프로세스를 다시 시작해 DB에서 복원할 수 있어야 한다. |
| AP-3 | 프로젝트 소스·spec·가이드의 원본은 프로젝트 폴더의 Git 저장소다(C6). DB에는 경로와 commit 해시를 저장한다. |
| AP-4 | 외부 시스템(`claude`, GitHub, Google Play, Slack, 푸시)은 어댑터 인터페이스 뒤에 두어 모의 구현으로 교체할 수 있게 한다(INH-38, X3). |
| AP-5 | 사람이나 한도를 기다리는 작업은 프로세스와 실행 슬롯을 점유하지 않는다. |

## 2. 컨텍스트 다이어그램

```mermaid
flowchart LR
    admin["관리자<br/>PC·스마트폰·태블릿 브라우저"]
    sys["개발 자동화 서버<br/>dev.devcarrot26.com"]
    anthropic["Anthropic 서비스"]
    github["GitHub"]
    play["Google Play Console<br/>(Developer API)"]
    slack["Slack (선택)"]
    push["브라우저 푸시 서비스"]

    admin -->|HTTPS| sys
    sys -->|"claude CLI 경유"| anthropic
    sys -->|"git push / gh"| github
    sys -->|"HTTPS API, 서비스 계정"| play
    sys -->|"HTTPS API, 답글 폴링"| slack
    sys -->|Web Push| push
    push -->|알림| admin
```

## 3. 컨테이너 다이어그램

```mermaid
flowchart TB
    browser["브라우저 (React PWA)"]

    subgraph host["Ubuntu 호스트"]
        proxy["리버스 프록시 (Caddy)<br/>:443 TLS"]
        subgraph server["devserver 프로세스 (127.0.0.1:8720)"]
            web["웹/API 서버<br/>REST·SSE·정적 파일"]
            queue["작업 큐·스케줄러"]
            worker["워커 (실행 엔진)"]
            notify["알림 모듈"]
        end
        claude["claude CLI<br/>(자식 프로세스)"]
        tools["git·gh·Flutter·Gradle<br/>(자식 프로세스)"]
        db[("SQLite")]
        fs[("파일시스템<br/>프로젝트·worktree·로그·첨부")]
    end

    github["GitHub"]
    play["Google Play"]
    slack["Slack"]
    push["푸시 서비스"]

    browser -->|"HTTPS (REST, SSE)"| proxy
    proxy -->|HTTP| web
    web -->|함수 호출| queue
    web <-->|SQL| db
    queue <-->|SQL| db
    queue -->|함수 호출| worker
    worker -->|"spawn, stdin/stdout(stream-json)"| claude
    worker -->|"spawn, 종료 코드·출력"| tools
    worker <-->|SQL| db
    worker <-->|파일 I/O| fs
    claude <-->|파일 I/O| fs
    tools <-->|파일 I/O| fs
    worker -->|"인프로세스 이벤트"| web
    worker -->|"인프로세스 이벤트"| notify
    tools -->|"HTTPS/SSH"| github
    worker -->|HTTPS| play
    notify <-->|HTTPS| slack
    notify -->|Web Push| push
```

## 4. 구성 요소의 책임과 통신

| 구성 요소 | 책임 | 받는 통신 | 보내는 통신 |
|---|---|---|---|
| 브라우저(PWA) | 화면 표시, 티켓·코멘트·승인 입력, 푸시 수신 | SSE 이벤트, Web Push | HTTPS REST → 프록시 |
| 리버스 프록시(Caddy) | TLS 종료, 인증서 갱신, `127.0.0.1:8720` 전달, SSE 비버퍼링 전달 | HTTPS(443) | HTTP → 웹/API |
| 웹/API 서버 | 인증, 입력 검증, REST, SSE, PWA 정적 파일 제공 | 프록시의 HTTP, 워커의 인프로세스 이벤트 | SQL → DB, 작업 등록·중지 → 큐 |
| 작업 큐·스케줄러 | 작업 저장, 프로젝트별 FIFO, 동시 실행 제한, 한도 해제·답변 후 재투입 | 웹/API·워커의 함수 호출 | SQL → DB, 작업 배정 → 워커 |
| 워커(실행 엔진) | `claude`·빌드·검증 실행, 성공 판정, 상태 전이, 코멘트·로그 기록, GitHub·Play 작업 | 큐의 작업 배정 | 자식 프로세스 spawn, SQL, 파일 I/O, 이벤트, Google Play API |
| `claude` CLI | 계획·구현·문서 작성 | 워커의 인자·stdin | stdout의 stream-json → 워커, 작업 폴더 파일 수정, Anthropic HTTPS |
| `git`·`gh`·빌드 도구 | 브랜치·머지·push, 저장소 생성, 테스트·빌드 | 워커의 인자 | 종료 코드·출력 → 워커, GitHub HTTPS/SSH |
| DB(SQLite) | 프로젝트·티켓·코멘트·작업·run·설정·감사 기록 보관 | 서버 모듈의 SQL(파일 접근) | — |
| 파일시스템 | 프로젝트 저장소, worktree, run 원본 로그, 첨부, 백업 보관 | 파일 I/O | — |
| 알림 모듈 | Web Push·Slack 발송, Slack 답글 수신. 전송 실패는 작업을 실패시키지 않는다(INH-26) | 인프로세스 이벤트 | HTTPS → 푸시 서비스·Slack |
| GitHub | 원격 저장소 | `git`·`gh` 요청 | 응답만 한다(webhook 미사용) |
| Google Play | AAB 업로드, 트랙 배포 | 워커의 API 요청 | 응답만 한다. API 범위는 **확인 필요**(C10) |
| Slack | 선택 알림 채널(INH-26, INH-27) | 알림 모듈의 API 요청 | 응답만 한다. 답글은 10초 간격 폴링으로 가져온다 |
| 푸시 서비스 | 브라우저 제조사의 Web Push 중계 | 알림 모듈의 요청 | 알림 → 브라우저 |

- 외부에서 호스트로 들어오는 경로는 리버스 프록시 하나뿐이다. 서버는 `127.0.0.1`에만 바인딩한다.
- DNS·포트 개방이 불가능한 네트워크에서의 접속 가능 여부는 설치 환경에서 **확인 필요**(C9)하며, 터널 방식의 조건은 `spec/operations/11-security.md` 4절, 설치 절차는 `spec/operations/15-deployment-migration.md` 6절을 따른다.
- iOS의 Web Push 조건(홈 화면 설치 등)은 `spec/design/13-ui-ux.md` 7절을 따른다.

## 5. 기술 스택

| 영역 | 선택 | 선정 이유 |
|---|---|---|
| 런타임·언어 | Node.js 22 + TypeScript(`strict`, ESM) | 호스트에 설치됨(22.22.1). 자식 프로세스·스트림 처리가 기본 제공되고 프론트와 타입을 공유한다. |
| HTTP 서버 | Fastify | 스키마 기반 입력 검증, 낮은 구성 비용 |
| 스키마 | Zod | 요청·설정·계획 결과(INH-11)를 서버와 웹이 같은 정의로 검증 |
| DB | SQLite(WAL 모드), `better-sqlite3` + Drizzle ORM | 관리자 1명·단일 호스트에 충분, 별도 DB 서버 불필요, 파일 단위 백업. Drizzle로 마이그레이션 관리 |
| 작업 큐 | SQLite 테이블 + 인프로세스 스케줄러 | AP-1, AP-2. 재시작 후에도 대기·예약 작업이 남는다. |
| 프론트엔드 | React + Vite + React Router + TanStack Query | 반응형 SPA, 서버 상태 캐시 |
| PWA·칸반 | `vite-plugin-pwa`, `dnd-kit` | 설치·푸시용 서비스 워커, 터치 지원 드래그 |
| 실시간 통신 | SSE(Server-Sent Events) | 서버→브라우저 단방향이면 충분하고 쓰기는 REST로 한다. `Last-Event-ID`로 끊긴 구간을 이어받고 25초마다 heartbeat를 보낸다. WebSocket은 쓰지 않는다. |
| 푸시 | Web Push(VAPID, `web-push`) | 브라우저를 닫은 상태에서도 알림(KPI-4, UC-3) |
| AI 실행 | 호스트의 `claude -p --output-format stream-json --verbose` | C2·C3. `--session-id`·`--resume`로 세션을 지정할 수 있다(2.1.341 도움말로 확인). 상세 인자와 동작은 Step 8 |
| Git·GitHub | `git`, `gh` CLI | 호스트 로그인 재사용(C3) |
| 로깅 | `pino`(JSON Lines) | 구조화 로그(항목은 Step 14) |
| 프로세스 관리 | systemd 시스템 서비스(`User=` 관리 계정) | 부팅 시 자동 시작, 장애 재시작, cgroup 단위 자식 정리 |
| 리버스 프록시 | Caddy | 인증서 자동 발급·갱신. 호스트에 미설치이므로 Step 15에서 설치 |
| 패키지 관리 | npm workspaces | 호스트에 설치됨(9.2.0) |
| 테스트 | Vitest, Playwright | 단위·통합, 모바일 화면 시험(범위는 Step 17) |

라이브러리의 정확한 버전은 구현 착수 시점의 안정 버전으로 정해 `package-lock.json`으로 고정한다.

## 6. 서버 저장소 디렉터리 구조와 코드 컨벤션

### 6.1 구조

서버 코드는 현재 저장소에 추가한다. 기존 Bash 스크립트 3개는 루트에 그대로 둔다(X9).

```text
/home/hennylim/project/dev-agent-claude/
├── run_plan.bash  generate_spec.bash  loop_task.bash  install.bash
├── package.json                  # npm workspaces 루트
├── apps/
│   ├── server/
│   │   └── src/
│   │       ├── main.ts           # 기동·종료·복구 순서
│   │       ├── http/             # 라우트, 인증, SSE
│   │       ├── queue/            # 스케줄러, 동시성 제한
│   │       ├── engine/           # 실행, 판정, 한도 대기, 의사결정
│   │       ├── workflows/        # 4개 워크플로우와 상태 전이
│   │       ├── adapters/         # ai/ git/ deploy/ notify/ (실제·모의 구현)
│   │       ├── db/               # 스키마, 마이그레이션, 저장소 함수
│   │       ├── config/           # 설정 로드·병합
│   │       └── prompts/          # 한국어 프롬프트 템플릿
│   └── web/
│       └── src/                  # pages/ components/ api/ messages/ko.ts
├── packages/
│   └── shared/src/               # Zod 스키마, 상태 값, API 타입
├── deploy/                       # devserver.service, Caddyfile 예시
└── spec/
```

운영하는 실행본은 개발 저장소와 분리해 `/home/hennylim/apps/devserver/{releases,current}`에 둔다(`spec/operations/15-deployment-migration.md`). 시험 폴더와 주입 인터페이스는 `spec/quality/17-test-roadmap.md`를 따른다.

### 6.2 컨벤션

| 항목 | 규칙 |
|---|---|
| 의존 방향 | `http` → `workflows` → `queue`·`engine` → `adapters`·`db`. 역방향 import 금지(워커→웹 전달은 이벤트 버스). `packages/shared`는 앱을 import하지 않는다. |
| 외부 호출 | 자식 프로세스 spawn과 외부 HTTP는 `adapters/`에서만 한다. 셸 문자열을 조립하지 않고 인자 배열로 실행한다. 예외: 관리자가 설정한 검증 명령(INH-07)은 `bash -c`로 실행한다. |
| 이름 | 파일 `kebab-case.ts`, 변수·함수 `camelCase`, 타입·React 컴포넌트 `PascalCase`, DB 테이블·열 `snake_case` |
| 형식·검사 | ESLint + Prettier, `tsc --noEmit` 오류 0건, Vitest 통과가 머지 조건 |
| 언어 | 사용자에게 보이는 문자열과 프롬프트는 한국어(C7), UI 문자열은 `messages/ko.ts`에 모은다. 식별자는 영어(`spec/01-overview.md` 5절) |
| 시간 | DB에는 UTC, 화면에는 브라우저 시간대 |
| 커밋 | Conventional Commits(`feat:`, `fix:`, `docs(spec):`) |

## 7. 관리 대상 프로젝트와 서버 데이터의 배치

| 구분 | 기본 경로 | 설정 키 |
|---|---|---|
| 새 프로젝트 루트 | `/home/hennylim/project/<slug>/` | `projectsRoot` |
| 서버 데이터 루트 | `/home/hennylim/.local/share/devserver/` | `dataRoot` |
| 작업용 worktree | `<dataRoot>/worktrees/<slug>/<티켓키>/` | `worktreeRoot` |
| 서버 설정 파일(비밀값 포함, 권한 600) | `/home/hennylim/.config/devserver/server.env` | — |
| `claude` 토큰, 암호화 마스터 키, 서명 키(11) | `/home/hennylim/.config/devserver/`의 `claude.env`, `master.key`, `keys/` | — |

`<slug>`는 `^[a-z0-9][a-z0-9-]{1,39}$` 형식이며 프로젝트 간에 중복될 수 없다. 티켓키 형식은 Step 4에서 정한다(아래의 `SHOP-12`는 예시).

```text
/home/hennylim/project/
├── shop-app/                         # 프로젝트 폴더(별도 Git 저장소, 기본 브랜치 checkout)
│   ├── CLAUDE.md
│   ├── decisions.md                  # INH-25
│   ├── spec/
│   ├── docs/                         # 설치·사용 가이드
│   └── (소스)
└── nadurun/                          # import한 기존 폴더: 옮기지 않고 그 자리에서 사용

/home/hennylim/.local/share/devserver/
├── db/devserver.sqlite
├── worktrees/shop-app/SHOP-12/       # 티켓 브랜치 checkout
├── logs/server/                      # server-·access-·client-YYYYMMDD.jsonl
├── logs/runs/<run-id>/               # 프롬프트, 원본 출력, 검증 출력
├── attachments/<project-slug>/
├── artifacts/<slug>/<티켓키>/<attempt_no>/   # 릴리즈 산출물 보관(10)
├── cache/<slug>/                     # 샌드박스의 Gradle·pub·npm 캐시(11)
├── claude-config/<slug>/             # claude 세션 기록(11)
├── trash/                            # 30일 휴지통(03)
└── backups/
```

- import 대상은 `allowedRoots`(기본 `["/home/hennylim/project"]`) 아래의 폴더만 허용한다. 심볼릭 링크를 해석한 실제 경로로 검사한다.
- `dataRoot`는 `allowedRoots` 밖에 둔다.
- 티켓 작업의 `claude` 작업 디렉터리는 해당 티켓의 worktree다. worktree는 프로젝트 저장소의 작업 사본이므로 INH-01의 "프로젝트 폴더에서 호출"에 해당한다. 산출물은 commit·머지를 거쳐 프로젝트 폴더에 반영한다(C6).
- 티켓 브랜치가 없는 작업(온보딩의 `claude` 초기화, import 분석)만 프로젝트 폴더에서 직접 실행한다.
- Git에 없는 파일(`.env`, `android/local.properties` 등)은 프로젝트 설정 `worktreeCopyFiles`(기본: 빈 목록)에 적은 것만 worktree 생성 시 복사한다. 비밀 파일의 취급은 Step 10·11에서 정한다.
- worktree의 생성·머지·삭제 시점은 Step 9에서 정한다.

## 8. 프로세스 모델

### 8.1 구성

```text
systemd: devserver.service
└─ node (웹/API + 큐 + 워커)
   ├─ bwrap ─ claude  (작업마다 별도 프로세스 그룹) ─ 하위 도구 프로세스
   └─ bwrap ─ 빌드·검증 명령 (작업마다 별도 프로세스 그룹)
```

`bwrap` 샌드박스의 접근 범위는 `spec/operations/11-security.md` 5절을 따른다.

**작업(`job`)** 은 큐에 들어가는 실행 단위다. 작업 1개는 `run`(`spec/01-overview.md` 5절)을 1회 이상 만든다. 워커는 프로세스를 띄울 때 PID, 프로세스 그룹 ID, 프로세스 시작 시각, 세션 ID를 DB에 기록한다. 세션 ID는 서버가 미리 만들어 `--session-id`로 전달하므로 spawn 전에 기록한다.

### 8.2 동시 실행 제한

| 제한 | 기본값 | 범위 | 비고 |
|---|---|---|---|
| 전체 동시 `claude` run (`maxConcurrentRuns`) | 2 | 1~8, 전역 설정 | 사용량 한도를 공유한다(C4) |
| 프로젝트당 동시 작업 | 1 | 고정 | C5. worktree가 달라도 같은 프로젝트는 1개 |
| 전체 동시 빌드(`maxConcurrentBuilds`) | 1 | 1~4, 전역 설정 | Flutter·Gradle의 메모리 사용 제한 |

- 대기 작업은 중단 복구 작업, 티켓 우선순위, 대기 시각(FIFO) 순으로 배정한다(`spec/design/08-agent-engine.md` 3.3절).
- 사용량 한도에 도달하면 모든 프로젝트의 `claude` 작업 배정을 해제 예정 시각까지 멈춘다. 빌드 작업은 계속 배정한다.
- 답변·승인·한도 해제를 기다리는 작업은 프로세스를 종료한 상태로 DB에 남고 슬롯을 반납한다(AP-5). 같은 프로젝트의 다른 티켓은 자기 worktree에서 실행할 수 있다.
- 같은 폴더에서 수동 실행 중인 스크립트(`.claude-plan-logs/run_plan.lock`, `.claude-spec-logs/generate_spec.lock`, `.claude-loop-task-logs/loop_task.lock`)가 락을 잡고 있으면 그 프로젝트의 작업을 배정하지 않는다(INH-29, 처리 상세는 Step 8).

### 8.3 서버 종료·재시작 시 실행 중 작업

**결정: AI·빌드 프로세스는 서버와 수명을 같이한다.** 서버가 멈추면 실행 중 프로세스도 종료하고, 재시작 후 서버가 이어서 실행한다. 분리 실행(서버가 죽어도 계속 실행)은 하지 않는다. 출력 파이프를 잃은 프로세스를 다시 연결할 수 없고 중복 실행 위험(KPI-5)이 생기기 때문이다.

systemd 설정은 `KillMode=control-group`, `Restart=always`, `RestartSec=5`, `TimeoutStopSec=30`, `Type=notify`, `NotifyAccess=all`, `WatchdogSec=60`이다.

| 상황 | 실행 중 작업의 처리 |
|---|---|
| 정상 종료·재시작(SIGTERM) | ① 새 작업 배정 중단 ② 각 프로세스 그룹에 SIGTERM ③ 20초 후 남은 그룹에 SIGKILL ④ run을 "중단됨"으로 기록하고 작업을 재개 대상으로 저장 |
| 비정상 종료(crash, OOM, `kill -9`, 전원 차단) | systemd가 남은 cgroup 프로세스를 종료한다. 기록은 다음 기동의 복구 절차에서 "중단됨"으로 바꾼다. |
| 배포·업데이트 | 관리자는 먼저 "배정 일시정지"를 켜고 실행 중 작업이 0개가 된 뒤 재시작할 수 있다. 일시정지 없이 재시작하면 SIGTERM 절차를 따른다. |

기동 시 복구 절차(순서 고정, 새 작업 배정 전에 완료):

1. DB에서 "실행 중"으로 남은 run을 찾는다.
2. 기록된 PID가 살아 있고 시작 시각이 일치하면 해당 프로세스 그룹을 종료하고, 종료를 확인한다(서비스 밖에서 개발 모드로 띄운 경우 대비, INH-31).
3. run을 "중단됨"으로 확정하고 티켓에 시스템 코멘트를 남긴다.
4. worktree의 미커밋 변경은 지우지 않는다.
5. 해당 작업을 그 프로젝트 대기열의 맨 앞에 넣고, 저장된 세션 ID로 이어서 실행한다. 세션을 이어갈 수 없으면 같은 worktree에서 새 세션으로 시작한다.
6. 한도 대기·답변 대기 작업은 상태와 예정 시각을 그대로 복원한다.

- 서버 중단에 의한 중단은 재시도 횟수(INH-08)를 소모하지 않는다. 단, 같은 작업이 연속 3회 중단되면 자동 재개를 멈추고 관리자의 재시도를 기다린다.
- 외부에 영향을 주는 단계(push, 태그, Google Play 업로드·배포)는 자동으로 다시 실행하기 전에 원격 상태를 조회해 이미 반영되었는지 확인한다. 확인할 수 없으면 관리자에게 묻는다(상세는 Step 9·10).

## 9. 설정 계층

### 9.1 우선순위

뒤의 계층이 앞의 값을 덮어쓴다. "전역 → 프로젝트 → 티켓"이 C8의 "서버 기본값 + 프로젝트별 재정의"를 이루며, 티켓 계층은 9.2절의 허용 키만 덮어쓴다.

1. 코드에 내장된 기본값
2. **전역**: 관리자가 웹에서 바꾼 서버 기본값(DB)
3. **프로젝트**: 프로젝트 설정(DB)
4. **티켓**: 티켓별 재정의(DB). 하위 티켓은 상위 티켓의 값을 상속한다.

- 값이 없으면(`null`) 상위 계층 값을 상속한다. 화면에는 유효 값과 출처 계층을 함께 표시한다.
- 유효 설정은 run 시작 시 계산해 run에 스냅샷으로 저장한다. 실행 중 설정 변경은 다음 run부터 적용한다.
- 기동 설정(포트, `dataRoot`, 공개 주소, 비밀값 등. 키 목록은 `spec/operations/15-deployment-migration.md` 4절)은 `server.env`에서만 읽으며 위 계층에 포함하지 않는다. 비밀값은 `claude` 자식 프로세스의 환경 변수에 전달하지 않는다. 파일 접근 차단은 `spec/operations/11-security.md` 5절을 따른다.

### 9.2 설정 키

설정 키의 타입·기본값·허용 계층·적용 시점은 `spec/requirements/03-projects.md` 7절이 단일 출처이며, 저장 구조는 `spec/design/07-data-model.md`에서 정의한다. 티켓에서 재정의할 수 있는 키는 그 표의 계층에 `T`가 있는 키다.

예: 전역 `maxTurns.step=25`, 프로젝트 `shop-app`이 40, 티켓 `SHOP-12`가 미지정이면 `SHOP-12`의 유효 값은 40(출처: 프로젝트)이다.
