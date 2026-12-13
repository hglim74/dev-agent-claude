# 개발 자동화 웹서버 구현 계획 (plan.md)

## 요구사항 요약

`spec/`(시작 문서 `spec/README.md`)에 정의된 **티켓 중심 개발 자동화 웹서버**(`dev.devcarrot26.com`)를 이 저장소에 구현한다. 기존 Bash 스크립트 3개(`run_plan.bash`·`generate_spec.bash`·`loop_task.bash`)의 동작 계약을 승계한 Node.js 단일 프로세스 서버와 React PWA로, 프로젝트 생성·온보딩·import, 티켓·코멘트·질문·승인, 리스트·칸반·대시보드, `claude` CLI 실행 엔진(판정·재시도·한도 대기·의사결정), Git worktree·머지·push, spec 문서 관리, 4개 워크플로우(신규 개발·이슈·추가 개발·릴리즈), Google Play 배포, 역할 페르소나, 티켓 병렬 실행과 자원 일시정지·재개, 디스크 정리, 자가 장애 티켓과 운영 자동 반영을 제공한다.

## 코드베이스 현황

- 저장소에는 Bash 스크립트 3개, `install.bash`, `README.md`, `CLAUDE.md`, `spec/`(23개 문서), `decisions.md`만 있다. **서버 코드·`package.json`·시험 환경은 아직 없다.**
- 호스트: Node.js 22.22.1, npm 9.2.0, `bwrap`·`gh`·`claude` 설치됨. Caddy는 미설치(설치는 사람이 15 5절로 수행).
- 기존 컨벤션: 사용자 문자열·프롬프트는 한국어, Conventional Commits(`feat:`, `fix:`, `docs(spec):`).

## 핵심 아키텍처·설계 결정 (spec 기준, 상세는 각 문서)

| 항목 | 결정 | 근거 |
|---|---|---|
| 구조 | npm workspaces: `apps/server`, `apps/web`, `packages/shared`, `deploy/`. Bash 스크립트는 루트에 그대로 둔다 | 02 6.1절, X9 |
| 서버 | Node 22 + TypeScript(strict, ESM), Fastify, Zod, SQLite(WAL) + `better-sqlite3` + Drizzle, `pino` | 02 5절 |
| 프로세스 | 단일 프로세스(웹/API+큐+워커+자원 감시+정리기+오류 감지기). 분리 프로세스는 updater·monitor·rootd만 | 02 AP-1, 4.2절 |
| 의존 방향 | `http`→`workflows`→`queue`·`engine`→`adapters`·`db`. 외부 spawn·HTTP는 `adapters/`에서만, 인자 배열 실행 | 02 6.2절 |
| 프론트 | React + Vite + React Router + TanStack Query, `vite-plugin-pwa`, `dnd-kit`, UI 문자열은 `messages/ko.ts` | 02 5절, 13 |
| 실시간 | SSE(`Last-Event-ID`, 25초 heartbeat), 쓰기는 REST `/api/v1` | 02 5절, 12 |
| AI 실행 | `claude -p --output-format stream-json --verbose`, `--session-id`/`--resume`, `--continue` 미사용, `bwrap` 샌드박스 필수 | 08 4절, 11 5절 |
| 시험 | Vitest(단위·통합), Playwright(E2E), 가짜 `claude`·`gh` 실행 파일 + bare 저장소 + 가짜 HTTP 서버. `Clock`·`ResourceProbe`·`DiskProbe`·`IdGen` 주입. 실제 외부 호출·호스트 파일 삭제 0건(NB-1~8) | 17 1~3절 |
| 검증 명령 | `npm run verify` = lint + typecheck + test:unit + test:int(+커버리지 기준). **모든 Step의 완료 조건에 포함** | 17 2.1절 |
| 진행 순서 | 17 9절 작업 분해(W0-1~W4-4) 순서. 마일스톤 M0→M1→M2→M3→M4. 미지원 티켓 유형은 생성 거부 | 17 8·9절 |
| 제외 | W3-6 `devserver-rootd`(권한 도우미)는 DM-8 미해결이므로 구현하지 않고 "도우미 없음" 경로(ERR-CLN-5)만 구현 | 17 W3-6, RK-16 |
| 사람 작업 | DNS·TLS·systemd 실제 설치, TOTP 실기기, Play 계정, `test:live`, 시험 호스트 연습(RT-8·10)은 에이전트가 수행하지 않는다. 각 마일스톤 게이트 Step이 `docs/acceptance/M*.md`에 자동 판정 결과와 사람 확인 목록을 남긴다 | decisions.md |

### 모든 Step 공통 규칙

- 시작 전에 해당 Step의 담당 spec 문서·절을 먼저 읽는다. 값이 다르게 보이면 `spec/README.md`의 "주제별 단일 출처"가 우선한다.
- 대상 코드 옆에 `*.test.ts` 단위 시험, `apps/server/test/int/`에 통합 시험을 함께 작성한다. 모의는 `apps/server/test/fakes/`, 시험 진입점은 `test/harness/`, 고정 샘플은 `test/fixtures/`.
- 완료 조건: `npm run verify` 통과(오류·실패 0건) + Step별 검증 기준 충족. 시험 안에서 실제 `sleep` 대기 금지(`Clock` 사용).
- `spec/`과 Bash 스크립트는 수정하지 않는다. 스펙과 다르게 판단한 사항은 `decisions.md`에 한 줄 남긴다.

## 단계별 작업 체크리스트

### M0 선행 확인·시험 골격
- [x] Step 1: npm workspaces와 린트·타입·Vitest·verify 골격
- [x] Step 2: 주입 인터페이스와 시험 공통 setup(NB-1·2·5)
- [x] Step 3: 가짜 claude·gh 실행 파일과 bare 저장소 도우미
- [x] Step 4: claude CLI 계약 시험과 bwrap 확인

### M1 MVP
- [x] Step 5: shared 패키지의 Zod 스키마·상태 값·상수
- [x] Step 6: DB 스키마 1부(사용자·프로젝트·티켓·설정)
- [x] Step 7: DB 스키마 2부(코멘트·작업·Git·알림·정리·장애)
- [x] Step 8: 설정 계층 병합과 server.env 로드
- [x] Step 9: 서버 로그·마스킹·비밀값 암호화
- [x] Step 10: Fastify 기동·종료 골격과 API 공통 규칙
- [x] Step 11: 인증·TOTP·세션·CSRF·감사와 devserver admin
- [x] Step 12: 워크플로우 상태 머신
- [x] Step 13: 티켓·코멘트·질문·승인 API
- [x] Step 14: SSE 상태 이벤트와 실행 로그 스트림
- [x] Step 15: 작업 큐·스케줄러와 기동 복구
- [x] Step 16: claude 어댑터와 인자 조립·프로세스 관리
- [x] Step 17: 프롬프트 템플릿·출력 계약·판정·재시도
- [x] Step 18: 사용량 한도 감지·대기·재개와 비용 기록
- [x] Step 19: 의사결정 질문과 스크립트 락 상호 배제
- [x] Step 20: bwrap 샌드박스 실행과 변경 범위 검사
- [x] Step 21: Git worktree·브랜치·commit
- [x] Step 22: 머지·push·브랜치 삭제와 GitHub 연동
- [x] Step 23: 역할 페르소나 카탈로그와 배정
- [x] Step 24: 자원 측정과 일시정지·재개 판정
- [x] Step 25: 병렬 배정·의존성 판정·시험 포트
- [x] Step 26: 프로젝트 CRUD·설정·삭제와 기본 프로젝트
- [x] Step 27: 온보딩 마법사 백엔드
- [x] Step 28: 기존 프로젝트 import 백엔드
- [x] Step 29: 디스크 정리 엔진과 API
- [x] Step 30: 알림 모듈(앱·웹 푸시·Slack 발송 전용)
- [x] Step 31: 이슈 처리 흐름(no_change·no_action) 연결
- [x] Step 32: 로그·대시보드·응답 대기·시스템 API
- [x] Step 33: 웹 PWA 골격·API 클라이언트·로그인 화면
- [x] Step 34: 리스트·칸반·티켓 생성·티켓 상세 화면
- [x] Step 35: 대시보드·응답 대기·실행 로그·로그 화면
- [x] Step 36: 프로젝트·온보딩·import·설정 화면
- [x] Step 37: 자원·디스크 정리·알림·계정·시스템 화면과 푸시
- [x] Step 38: 백업·복원과 devserver CLI·deploy 파일
- [x] Step 39: Playwright E2E와 M1 수용 시험
- [x] Step 40: M1 게이트 판정과 인수 문서
- [x] Step 40a: M1 커버리지 분기 기준 충족과 추적 보완 (M1 게이트 선행)

### M2 spec 관리·신규 개발
- [x] Step 41: spec 색인·트리·렌더링·버전·diff
- [x] Step 42: spec 생성 4단계와 승인·반려
- [x] Step 43: spec 편집·복원·외부 수정과 spec·승인 화면
- [x] Step 44: 신규 개발 흐름과 설치·사용 가이드
- [x] Step 45: 구현 계획 역할·하위 티켓 병렬·merge_sub
- [x] Step 46: M2 게이트 판정과 test:live 준비

### M3 워크플로우 확장·자가 수정
- [ ] Step 47: 이슈의 spec 변경과 추가 개발 흐름
- [ ] Step 48: 되돌리기와 PR 방식 머지
- [ ] Step 49: 기존 스크립트 방식 전환 지원
- [ ] Step 50: 오류 감지·지문·자가 장애 티켓·등급 알림
- [ ] Step 51: 운영 반영 판정·승인과 업데이트 요청 처리
- [ ] Step 52: devserver-updater·monitor와 자가 장애 화면
- [ ] Step 53: M3 게이트 판정과 인수 문서

### M4 릴리즈·배포·인수
- [ ] Step 54: 버전·태그·릴리즈 빌드·산출물 검사
- [ ] Step 55: Google Play 어댑터·배포 승인·중복 방지
- [ ] Step 56: 수동 단계 가이드·단계적 출시·승격·릴리즈 화면
- [ ] Step 57: 전체 회귀·부하·빌드 검증과 최종 인수

---

## 단계별 상세

### Step 1
- 담당 문서: 02 5·6절, 17 2.1절. (W0-1)
- 대상: 루트 `package.json`(workspaces, scripts: `lint`·`typecheck`·`test:unit`·`test:int`·`verify`·`build`·`dev`·`test:e2e`·`test:sandbox`·`test:contract`·`test:load` 자리), `tsconfig.base.json`, `apps/server`·`apps/web`·`packages/shared`의 `package.json`·`tsconfig.json`·빈 `src/index.ts`, `eslint.config.js`(Prettier 연동, `import/no-restricted-paths` 등으로 02 6.2절 의존 방향 강제), `.prettierrc`, `vitest.config.ts`(unit/int 프로젝트 분리, v8 커버리지: 전체 라인 75%, `engine/`·`workflows/`·인증·마스킹 분기 90%, `resources/`·`cleanup/`·`selfheal/`·`update/` 판정 코드 분기 95%), `.gitignore`(`node_modules/`, `dist/`, `coverage/`, 로그 폴더).
- 구현: 라이브러리는 현재 안정 버전으로 설치하고 `package-lock.json` 고정. 의존 방향 위반 예제를 넣으면 lint가 실패하는지 확인 후 제거.
- 검증: `npm ci && npm run verify` 통과. `bash -n run_plan.bash generate_spec.bash loop_task.bash` 여전히 통과(스크립트 미변경 확인).

### Step 2
- 담당 문서: 17 1절(TP-2~4·7), 3.3절(NB-1·2), 3.4절(NB-5~7). (W0-2 일부)
- 대상: `apps/server/src/adapters/host/`(또는 `shared` 타입)의 `Clock`, `IdGen`(ULID), `ResourceProbe`, `DiskProbe`, `FsRoot` 인터페이스와 실제·메모리 구현(`FakeClock`은 시각을 앞으로 돌리기, 타이머 실행), `apps/server/test/harness/setup.ts`.
- 구현: Vitest 공통 setup에서 ① loopback 외 소켓 연결 예외(NB-1) ② `HOME`을 임시 폴더로, `ANTHROPIC_*`·`CLAUDE_*`(`CLAUDE_FAKE_SCENARIO` 제외)·`GH_TOKEN`·`SLACK_*` 삭제(NB-2) ③ `fs` 삭제·이동 계열 감싸기: `realpath`가 `/tmp/devserver-test-<난수>/` 밖이면 예외(NB-5) ④ `SYSTEM_REPO_PATH`를 임시 Git 저장소로 두고 운영 저장소·실행본 경로면 중단(NB-7). 운영 `main.ts`에는 모의 전환 환경 변수를 두지 않는다(TP-2).
- 검증: 외부 주소 요청 시험 실패, 홈 경로 삭제 시도 예외 시험 1건, `FakeClock` 시험, `npm run verify` 통과.

### Step 3
- 담당 문서: 17 3.1·3.2·3.3절(NB-3·4·8). (W0-2)
- 대상: `apps/server/test/fakes/bin/claude`, `test/fakes/bin/gh`, `test/fakes/bin/systemctl`(호출 기록만), `test/harness/bare-repo.ts`, `test/fixtures/`의 기본 `stream.jsonl` 샘플.
- 구현: 가짜 `claude`는 `--version`, `--help`(08 4.1절 확정 옵션), 로그인 상태 검사, `-p` 호출에 응답하고, `CLAUDE_FAKE_SCENARIO` JSON의 `calls[]`(match.jobKind, result, writeFiles, exitCode, stderr, 지연, 무응답)를 순서대로 처리, 불일치 시 종료 코드 99, 받은 인자·stdin을 호출 기록 파일에 남김. 가짜 `gh`는 `auth status`, `repo create`(bare 생성)·`delete`, `pr create`·`view`·`merge`. bare 저장소 도우미는 `/tmp`에 origin 생성, `pre-receive` hook으로 push 거부 주입. 시험 진입점에서 `PATH`의 `claude`·`gh`가 `test/fakes/bin/`이 아니면 중단(NB-3).
- 검증: 가짜 `claude` 시나리오 1건 실행 시 `stream.jsonl`·호출 기록 생성 시험, 알 수 없는 옵션 오류 종료 시험, 가짜 `gh` repo create→bare push 시험, `npm run verify` 통과.

### Step 4
- 담당 문서: 17 3.2절(계약 시험), 08 4.1절, 11 10절(V-1·V-2), 15 5.2절(DM-2). (W0-3)
- 대상: `apps/server/test/contract/*.test.ts`, `npm run test:contract`(verify 미포함), `scripts/check-bwrap.sh`(또는 `.ts`), `test/fixtures/claude/<버전>/`, `docs/dev/contract-and-host-check.md`.
- 구현: 임시 저장소에서 실제 `claude`를 짧은 프롬프트로 `--max-budget-usd 1`로 호출해 출력 원본을 저장하고 확인 항목(`--max-turns`, 결과·구조화 출력·한도·비용·토큰 필드명, `--resume` 비용 누적, `claude auth` 출력)을 검사하는 시험 작성. `bwrap` 최소 실행 점검 스크립트 작성. 실제 `claude` 호출이 가능하면 1회 실행해 고정 샘플을 저장하고, 불가하면 기존 스크립트 로그 문구로 샘플을 만들어 "추정"으로 표시하고 문서에 사람 실행 항목으로 남긴다. 결과(DM-2 포함)를 문서에 기록.
- 검증: `npm run verify` 통과(계약 시험은 verify 밖), 고정 샘플 파일 존재, 문서에 DM-2 결과 기록.

### Step 5
- 담당 문서: 01 5절(용어), 04 2절, 05 2·3절, 07 3.12절, 12 1.3·2절, 18 2절.
- 대상: `packages/shared/src/`의 `status.ts`(티켓 상태·`waitingFor`·`holdReason`·칸반 열 매핑), `ticket-types.ts`(유형·우선순위·마일스톤별 지원 여부 상수), `personas.ts`(12개 식별자·표시 이름), `api/`(공통 오류 코드·오류 응답·페이지네이션·주요 스키마 Zod), `ai-output.ts`(08 6절 공통 구조·유형별 `data` 스키마).
- 구현: 서버·웹이 같은 정의를 import. `packages/shared`는 앱을 import하지 않음.
- 검증: 스키마 단위 시험(정상·필드 누락·범위 밖), `npm run verify` 통과.

### Step 6
- 담당 문서: 07 1·2절, 3.1~3.4절, 5절. (W1-1)
- 대상: `apps/server/src/db/schema/`(users, server_state, projects, project settings, secrets, tickets, ticket relations, ticket history, plans, settings), `db/migrations/`, `db/client.ts`(WAL, foreign_keys, STRICT 테이블), `db/migrate.ts`(적용 전 백업 훅 자리), 저장소 함수 `db/repos/*.ts`.
- 구현: ULID 키, UTC 밀리초 정수, 07의 제약·인덱스·외래키 삭제 동작(3.13절) 그대로. Drizzle 전진 마이그레이션.
- 검증: 임시 SQLite에서 마이그레이션 적용·재적용 멱등 시험, 제약 위반 시험, `npm run verify` 통과.

### Step 7
- (Step 6에서 이월) `ticket_events.run_id`·`plans.source_run_id`에 `runs(id) ON DELETE SET NULL` FK를 이 단계 마이그레이션에서 테이블 재작성(07 5절 4번)으로 추가하고 `schema/tickets.ts`에 `references`를 반영.
- 담당 문서: 07 3.5~3.13절, 6절. (W1-1)
- 대상: comments, attachments, questions, approvals, jobs, runs, ai sessions, branches, commits, spec revisions, releases(테이블만), notifications, push subscriptions, events, audit log(수정·삭제 금지 트리거), idempotency_keys, cleanup_runs·cleanup_items, incidents, self_updates 스키마·마이그레이션·저장소 함수.
- 구현: `ux_jobs_running_merge` 등 07의 부분 고유 인덱스, 보존 정책(알림 90일·이벤트 24시간·incidents 90일)용 정리 함수.
- 검증: 감사 행 UPDATE/DELETE 실패 시험, 티켓당 running 작업 1개 제약 시험, 보존 정리 시험, `npm run verify` 통과.

### Step 8
- 담당 문서: 02 9절, 03 7절(7.2 설정 항목표·7.3 스택별 기본값), 15 4절(`server.env` 키), 19 6.1절·20 2절·21 8.5절(전역 키). (W1-1)
- 대상: `apps/server/src/config/`(`defaults.ts`, `schema.ts`, `merge.ts`, `server-env.ts`, `effective.ts`).
- 구현: 내장 기본값→전역→프로젝트→티켓 병합, `null` 상속, 티켓 재정의는 계층 T 키만, 출처 계층 표시, run 시작 시 스냅샷. `server.env`는 파일 권한 600 아니면 기동 거부. `allowedRoots` 실제 경로 검사(심볼릭 링크 해석), `dataRoot`가 `allowedRoots` 안이면 거부.
- 검증: 우선순위·상속·허용 키 단위 시험(17 2.2절 "설정 병합·입력 검증"), `npm run verify` 통과.

### Step 9
- 담당 문서: 14 1·2절, 11 6절(SEC-28~33), 07 3.2절(secrets). (W1-1)
- 대상: `apps/server/src/logging/`(또는 `config/` 내), `config/secrets/`(`mask.ts`, `crypto.ts`), 로그 파일 `<dataRoot>/logs/server/server-YYYYMMDD.jsonl`·`access-`·`client-`.
- 구현: `pino` JSON Lines, 상관관계 ID(요청·티켓·작업·run) 전파(AsyncLocalStorage), 레벨 기준, SEC-32 마스킹(청크 경계에 걸친 토큰 포함 스트림 마스커), `master.key` 기반 AES-256-GCM 암복호화, 키 파일 권한 확대 시 기동 거부.
- 검증: 마스킹 대상 각각·청크 경계 단위 시험, 암복호화 시험, 권한 검사 시험, `npm run verify` 통과.

### Step 10
- 담당 문서: 02 8.3절, 12 1절, 11 4절, 14 5.1절.
- 대상: `apps/server/src/main.ts`, `http/app.ts`, `http/security/`(보안 헤더, `Host`·`Origin` 검사), `http/errors.ts`, `http/pagination.ts`, `http/idempotency.ts`, `http/if-match.ts`, `/healthz`, 내부 이벤트 버스 `events/bus.ts`.
- 구현: `127.0.0.1` 바인딩(시험은 `PORT=0`), 기동 순서(설정→DB 마이그레이션→복구 자리→배정 시작), SIGTERM 정상 종료 순서(배정 중단→SIGTERM→20초 후 SIGKILL), systemd `sd_notify`·watchdog(가능하면 소켓 직접 구현), `/api/v1` 오류 형식, 커서 페이지네이션, `If-Match`, `Idempotency-Key`.
- 검증: `Host`·`Origin` 위조 거부, 오류 형식, 멱등 재요청 동일 응답 시험, `/healthz` 시험, `npm run verify` 통과.

### Step 11
- 담당 문서: 11 3절·7절·8절, 12 3절, 15 5.9절. (W1-2)
- 대상: `http/auth/`(로그인·TOTP·세션·재인증·잠금), `http/security/csrf.ts`, 감사 기록 함수, `apps/server/src/cli/`의 `devserver admin create-account`·`reset-totp`·`revoke-sessions`(15의 명령 이름 따름).
- 구현: TOTP 필수, 코드 재사용 거부, 실패 5회 잠금·10회 IP 차단, 세션 만료·폐기, 재인증 10분 유효, CSRF 토큰, 계정이 없으면 로그인 포함 API 503, SEC-34 대상 동작의 재인증 미들웨어, SEC-36 감사 행.
- 검증: ST-1 해당분(TOTP 없이 세션 없음, 재사용 거부, 잠금, 401·403), ST-2의 CSRF, ST-7 해당분 통합 시험, `npm run verify` 통과.

### Step 12
- 담당 문서: 05 전체(2~11절의 `T-*` 전이표, `holdReason`, 8절 하위·설정 티켓, 10절 반려·취소·재개). (W1-3)
- 대상: `apps/server/src/workflows/state-machine.ts`, `workflows/transitions/*.ts`(유형별), `workflows/events.ts`.
- 구현: (상태, 사건)→(새 상태, `waitingFor`, `holdReason`, 부수 작업) 순수 함수. 표에 없는 조합은 거부. `done`·`canceled` 재개 불가. 마일스톤 미지원 유형(M1: `new_dev`·`enhancement`·`release`)은 생성 거부, M3 전 `issue`의 `change_needed`는 `waitingFor=action`+안내 코멘트.
- 검증: 05의 모든 `T-*` 행 1건 이상 + 비허용 조합 전부 거부 단위 시험, 분기 커버리지 90%, `npm run verify` 통과.

### Step 13
- 담당 문서: 04 1~7·10절, 12 5~7절, 16 2.8절. (W1-3)
- 대상: `http/routes/tickets.ts`, `comments.ts`, `questions.ts`, `approvals.ts`, `attachments.ts`, `workflows/ticket-service.ts`.
- 구현: 티켓 생성(키 `<접두어>-N` 번호 체계, 유형 게이트), 조회(필터·검색·정렬·커서), 변경(`If-Match`), 관계, 동작(일시정지·중지·재개·재시도·취소), 코멘트(작성자 종류, `note`만 편집·삭제), 첨부(20MB·10개, 경로 검사), 질문 답변(선택지 번호·자유 입력, 만료·중복 답변 처리)→재개 사건, 승인·반려(웹 버튼만).
- 검증: TS-API 해당 경로(성공·401·403·주요 오류 코드), ERR-DUP 해당분, `npm run verify` 통과.

### Step 14
- 담당 문서: 12 10절, 02 5절(SSE), 07 3.9절(events 24시간). (W1-3)
- 대상: `http/sse/events.ts`(`GET /api/v1/events`), `http/sse/run-log.ts`(실행 로그 스트림, 바이트 위치 재개), 이벤트 저장·재생.
- 구현: 이벤트 버스→DB events 기록→SSE 전송, `Last-Event-ID` 재연결, 25초 heartbeat, 24시간 지난 ID는 전체 재조회 신호, 프록시 비버퍼링 헤더.
- 검증: 재연결 시 누락 없는 재생 시험, heartbeat(FakeClock) 시험, 로그 스트림 위치 재개 시험, `npm run verify` 통과.

### Step 15
- 담당 문서: 08 2·3절(3.1~3.4, 3.7), 02 8절, 19 6.3절(배정 순서). (W1-4)
- 대상: `apps/server/src/queue/scheduler.ts`, `queue/dispatch-order.ts`, `queue/limits.ts`, `engine/recovery.ts`, `engine/job-runner.ts`(작업 실행 틀).
- 구현: 작업 종류·상태, 티켓당 running 1개, `maxConcurrentRuns`(기본 2)·`maxConcurrentBuilds`(기본 1), 프로젝트당 머지 1개, 배정 순서(중단 복구→머지→자원 일시정지 작업→우선순위→대기 시각, 24시간 승격), 배정 일시정지(`dispatch pause/resume`). 기동 복구 1~7단계(살아 있는 PID+시작 시각 일치 시 그룹 종료, run "중단됨", `queue_rank=0`, 연속 3회 중단 시 자동 재개 중지, 재시도 횟수 미소모). 시스템 작업(08 3.7절) 틀.
- 검증: 17 2.2절 "스케줄러" 단위 시험, TS-RST 일부(중단 run 복구·3회 연속 중단), `npm run verify` 통과.

### Step 16
- 담당 문서: 08 4절, 02 8.1절, 14 1절(run 원본 로그). (W1-4)
- 대상: `apps/server/src/adapters/ai/claude-adapter.ts`, `adapters/ai/build-claude-args.ts`, `adapters/ai/stream-parser.ts`, `adapters/process/spawn.ts`(프로세스 그룹, 시작 시각 기록), `<dataRoot>/logs/runs/<run-id>/`(`prompt.md`, `args.json`, `stream.jsonl`).
- 구현: `buildClaudeArgs()`(권한 전략 4종, root면 `bypass`→`auto`, `--session-id` 새 세션/`--resume`, `--max-turns`, 모델·예산, `--continue` 미사용), 08 4.3절 환경 변수 허용 목록(비밀값 미전달), stdin 프롬프트, stream-json 파싱, 무출력 30분·run 120분 제한과 SIGTERM→SIGKILL, PID·PGID·세션 ID spawn 전 기록. `AiAdapter` 인터페이스와 메모리 구현.
- 검증: `buildClaudeArgs()` 단위 시험(17 2.2절), 가짜 `claude`로 spawn·로그 저장·타임아웃(FakeClock) 통합 시험, `npm run verify` 통과.

### Step 17
- 담당 문서: 08 5~7절, 18 6절(`[역할]` 블록 자리), 11 5.5절. (W1-4)
- 대상: `apps/server/src/prompts/`(작업 유형별 한국어 템플릿, 조립 순서, 이어하기 프롬프트), `engine/output-contract.ts`, `engine/judge.ts`, `engine/retry.ts`, `engine/env-errors.ts`.
- 구현: 08 5.1절 조립 순서(입력 자료 위치 고정), `--json-schema` 구조화 출력 검증(필드 누락·선택지 0개·`spec/` 밖 경로·`..` 거부, 형식 재요청), 판정 순서(종료 코드→출력 계약→유형별 검사→검증 명령), 재시도(INH-08 상한)와 에스컬레이션(`action`/`failed`), 최대 턴 1.5배, 실행 환경 오류는 재시도 미소모·AI 배정 중단, 같은 작업 환경 오류 연속 3회면 `action`/`failed`.
- 검증: AI 출력 검증 단위 시험, TS-ENG(ERR-RTY-1~5, ERR-AUTH-1~3) 통합 시험, `npm run verify` 통과.

### Step 18
- 담당 문서: 08 8·9절, 01 6.3절(INH-19~21), 16 2.2절. (W1-4)
- 대상: `engine/limit-detect.ts`, `engine/limit-reset.ts`, `engine/limit-wait.ts`, 비용·토큰 기록(`runs.result_json.usage`).
- 구현: 한도 감지(stream의 오류 이벤트 기반, 정상 본문의 "rate limit" 문구는 한도 아님), 해제 시각 계산(epoch, retry-after, "resets 3pm (Asia/Seoul)", 날짜 넘김, 해석 불가 15분, 여유 60초), 한도 중 전체 `claude` 배정 중지·빌드는 계속, 해제 후 같은 세션 `--resume`, 상한 24회, 예산 초과 처리, 대기 중 일시정지.
- 검증: 해제 시각·한도 감지 단위 시험, TS-LIM(ERR-LIM-1~5) 통합 시험(FakeClock), `npm run verify` 통과.

### Step 19
- 담당 문서: 08 10·11절, 3.5절, 04 5절, 16 2.8절.
- 대상: `engine/decision.ts`, `engine/script-lock.ts`, `engine/plan-md-compat.ts`.
- 구현: 구조화 출력의 질문→`questions` 행·코멘트·`waitingFor=answer`·프로세스 종료(슬롯 반납), 답변→같은 세션 이어하기 프롬프트, `decisions.md` 기록(union 머지 전제). 프로젝트 폴더의 `.claude-plan-logs/run_plan.lock`·`.claude-spec-logs/generate_spec.lock`·`.claude-loop-task-logs/loop_task.lock`을 `flock -n` 방식으로 검사(어댑터에서 실행)해 잡혀 있으면 배정 보류·락 대기 코멘트. `plan.md`는 읽기 전용 호환.
- 검증: TS-DEC(두 탭 동시 답변, 만료 질문, 선택지 밖 번호), 스크립트 락 보유 시 배정 0건 시험, `npm run verify` 통과.

### Step 20
- 담당 문서: 11 5절(SEC-16~27), 17 5절 ST-4~6, 15 5.2절. (W1-5)
- 대상: `adapters/sandbox/bwrap-runner.ts`, `adapters/sandbox/direct-runner.ts`(통합·E2E 주입용, 운영 빌드에서 선택 불가), `adapters/sandbox/self-check.ts`, `engine/change-scope.ts`, `apps/server/test/sandbox/`(`npm run test:sandbox`).
- 구현: 11 5.2절 접근 범위(worktree 쓰기, `.git` 읽기 전용, `server.env`·`master.key`·`~/.ssh`·다른 프로젝트·DB 차단, 캐시·`claude-config/<slug>` 분리, hook·MCP 설정 무시), 자가 점검 실패 시 AI 배정 0건(ERR-AUTH-4), 변경 범위 검사(`.claude/**`, `.mcp.json`, workflow 파일, 토큰 문자열 → 불합격).
- 검증: 변경 범위 단위 시험, TS-AUTHSB 통합 시험, `npm run test:sandbox`를 호스트에서 1회 실행(ST-4~6, 실패 시 11 10절 조치를 `docs/dev/`에 기록), `npm run verify` 통과.

### Step 21
- 담당 문서: 09 2~4절(4.1·4.2), 02 7절. (W1-6)
- 대상: `adapters/git/git-cli.ts`(인자 배열 실행), `engine/git/worktree.ts`, `engine/git/commit.ts`, 프로젝트별 Git 뮤텍스.
- 구현: 브랜치 `ticket/<키>`, `<dataRoot>/worktrees/<slug>/<티켓키>/` 생성·재생성, `worktreeCopyFiles` 복사, 서버만 commit(메시지 규약 09 3.2절, 변경 없는 구현 항목은 빈 commit), 일시정지 작업의 worktree 보존, 공용 Git 변경 명령 직렬화.
- 검증: 로컬 bare 저장소로 worktree 생성·commit·재생성 통합 시험, 메시지 형식 단위 시험, `npm run verify` 통과.

### Step 22
- 담당 문서: 09 5~7·9·10·12절, 16 2.5·2.10절. (W1-6)
- 대상: `engine/git/merge.ts`, `engine/git/push.ts`, `engine/git/branch-cleanup.ts`, `engine/git/recovery.ts`, `adapters/git/gh-cli.ts`.
- 구현: 머지 전 조건, worktree의 detached HEAD에서 `--no-ff` 머지→시험·빌드(`verifyCommand`)→기본 브랜치 반영, 충돌·시험 실패 시 해결 run, 외부 변경 감지(미커밋·외부 commit·태그 중복), push와 `push_failed`, 원격 반영 확인 후 브랜치 삭제(취소·미머지 보존), 중단 복구 시 원격 조회 후 재실행, `gh` 저장소 생성·연결·인증 확인.
- 검증: TS-GIT(PR 방식 제외: `--no-ff`, 충돌, push 거부, 외부 commit·미커밋, 스크립트 락), `npm run verify` 통과.

### Step 23
- 담당 문서: 18 전체, 08 5·6절. (W1-11)
- 대상: `apps/server/src/prompts/personas/<식별자>.md` 12개, `engine/persona/catalog.ts`, `engine/persona/assign.ts`, 프롬프트 `[역할]` 블록 조립, 프로젝트 추가 지침(`personas.<식별자>.instructions`, 4,000자 상한).
- 구현: 작업 유형·상태→기본 역할(18 4.1절), 틀린·없는 `role`은 `impl_general`+코멘트, 관리자 변경 후 새 세션, 검토 run 세션 분리 틀, 페르소나는 `--allowedTools`·샌드박스 인자를 바꾸지 않음, 작업·run에 `persona` 기록.
- 검증: 17 2.2절 "페르소나 배정" 단위 시험, TS-AGT(인자 스냅샷 비교, `persona` 빈 값 0건), `npm run verify` 통과.

### Step 24
- 담당 문서: 19 5~8·10절, 08 3.6절, 14 2.5·6.4절, 16 2.12절. (W1-12)
- 대상: `apps/server/src/resources/probe-linux.ts`(`/proc/meminfo`·`/proc/loadavg`·`fs.statfs`·`os.availableParallelism()`), `resources/judge.ts`, `resources/pause-select.ts`, `resources/monitor.ts`(5초 표본), `http/routes/system-resources.ts`(12 11.4절).
- 구현: 임계값(배정: M≥3.0GiB·L<0.75·D≥5GB, 정지: M<1.5GiB 15초·L>1.5 60초·D<2GB), 연속 횟수, 정지 대상 선정 순서, 정지 금지 작업(`merge`·`deploy`·릴리즈 `build`·`test`), `waitingFor=resource`·재시도 미소모, 30초에 1개 재개, 최소 1개 진행 보장, 측정 실패 시 연속 횟수 0, OOM은 `memory.events` 대조. 자원 감시→정리기 전달은 이벤트 버스.
- 검증: 17 2.2절 "자원 판정" 경계값 단위 시험(분기 95%), 가짜 `meminfo`·`loadavg`·`EACCES` 주입 시험, `npm run verify` 통과.

### Step 25
- 담당 문서: 19 2·3·9절, 08 3.2·3.3절, 16 2.11절. (W1-12)
- 대상: `queue/dependency.ts`, `queue/parallel-gate.ts`, `queue/test-ports.ts`, 스케줄러에 자원 판정 통합.
- 구현: `dependsOn`·상위·하위 상호 배제·`changeFiles` 겹침(없으면 직렬) 판정, 순환 추가 `422 dependency_cycle`, 빌드 슬롯, 시험 포트 범위 `20000~21599` 할당·이어하기 프롬프트 재전달, `exclusiveTests`, 새 AI run 5초에 1개, 대기 사유 표시(19 10절).
- 검증: 17 2.2절 "의존성 판정" 단위 시험, TS-PAR(티켓 단위: 의존 없는 2건 동시 `running`, 중복 배정 거부, 포트 분리), TS-RES(ACC-RES-1·2: 메모리 저하→1건 정지→회복 후 재개, `retry_count` 불변), `npm run verify` 통과.

### Step 26
- 담당 문서: 03 1~3·7·8절, 12 4.1·4.4절, 16 2.9절. (W1-7)
- 대상: `workflows/project-service.ts`, `http/routes/projects.ts`, `http/routes/settings.ts`, `http/routes/secrets.ts`, `engine/system-project.ts`.
- 구현: 프로젝트 목록·조회·수정(`slug`·폴더 경로 변경 불가), 설정 조회·수정(유효 값·출처 표시, 적용 시점), 비밀값 등록(암호화, 응답에 값 미포함), 삭제(기본 등록만 삭제, 폴더는 30일 휴지통, GitHub 삭제는 별도 선택·재인증, 실행 중 차단), 기본 프로젝트 자동 등록(`SYSTEM_REPO_PATH`, 접두어 `DEV`, 삭제·보관 `409 system_project`).
- 검증: TS-PRJ 해당분(삭제·보관, 폴더 소실), 기본 프로젝트 `409` 시험, `npm run verify` 통과.

### Step 27
- 담당 문서: 03 4·5절, 12 4.2절, 05 8.2절(setup 티켓). (W1-7)
- 대상: `workflows/onboarding.ts`, `apps/server/src/templates/standard-project/`(지침·문서 골격만, 소스 골격 없음), `http/routes/onboarding.ts`.
- 구현: 단계별 마법사 상태 저장·중단·재개, 표준 폴더 생성, `claude` 초기화(`setup` 티켓의 run, 프로젝트 폴더에서 직접 실행), GitHub 저장소 생성(`gh`), 기타 설정, 취소 시 되돌리기(03 4.3절).
- 검증: TS-PRJ의 온보딩 중단·재개·취소 통합 시험(가짜 `claude`·`gh`), `npm run verify` 통과.

### Step 28
- 담당 문서: 03 6절, 12 4.3절, 11 SEC-11·24.
- 대상: `workflows/import.ts`, `engine/import-detect.ts`, `http/routes/import.ts`.
- 구현: `allowedRoots` 안 실제 경로만, 비파괴 원칙(파일 변경 없음), 자동 감지 항목(Git 원격·기본 브랜치·스택·명령·spec 유무 등 03 6.3절), 선택적 보완 입력, Git 저장소 필수, import 분석 run은 `setup` 티켓.
- 검증: TS-PRJ의 import 비파괴(전후 파일 해시 동일), 경로 탈출·심볼릭 링크 거부 시험, `npm run verify` 통과.

### Step 29
- 담당 문서: 20 전체, 11 11.1절(SEC-37), 12 11.5절, 14 3.2·4.8절, 16 2.13절. (W1-13 백엔드)
- 대상: `apps/server/src/cleanup/`(`protect.ts`, `allowlist.ts`(A1~A8), `scan.ts`, `safe-delete.ts`, `runner.ts`, `recovery.ts`), `adapters/host/delete.ts`(`ionice`·`nice`·`rm`, 한 번에 1개), `adapters/host/rootd-client.ts`(도우미 없음 → ERR-CLN-5 경로만), `http/routes/cleanup.ts`.
- 구현: 15GB 미만 시작·20GB 종료, `cleanup-reserve` 200MB, 보호 대상(진행 중 프로젝트·worktree·데이터 루트 등), 허용 목록만 자동 삭제, 그 외는 후보만, 후보 승인(재인증, 하나라도 검사 실패면 전체 `409`), 삭제 직전 재검사(크기·수정 시각·inode), `.devserver-del-*` 이름 바꾼 뒤 삭제와 중단 복구, 미리보기, 감사 로그, 확보 실패 알림, 정리 경로에서 AI 호출 0건, `cleanup.autoDelete` 설정.
- 검증: 17 2.2절 "정리 대상 판정"(분기 95%), TS-CLN·ST-9(`FsRoot` 임시 루트, NB-5·6, 5GB 파일 후보만), `npm run verify` 통과.

### Step 30
- 담당 문서: 04 6.1·11절, 11 4.3절, 13 7절, 12 11.2절, 16 2.7절(ERR-EXT-8). (W1-9)
- 대상: `apps/server/src/notify/`(사건→알림 규칙), `adapters/notify/web-push.ts`(VAPID, `web-push`), `adapters/notify/slack.ts`(`chat.postMessage` 또는 Webhook, 발송 전용), `http/routes/notifications.ts`, 시험용 가짜 Slack HTTP 서버(읽기 API는 404+시험 실패).
- 구현: 앱 내 알림, 푸시 구독 저장·410 시 삭제·재전송 3회, Slack 메시지 요약 500자 이하·웹 링크 1개·선택지·버튼 없음, 전송 실패가 작업을 실패시키지 않음, 미해결 요청 24시간 후 1회 재알림, SEC-15 허용 호스트.
- 검증: TS-NTF(60초 이내 발송 기록), ACC-SLK-1·2(읽기 호출 0건), `npm run verify` 통과.

### Step 31
- 담당 문서: 05 5절, 04 3절(하위 티켓 생성), 08 5·7절, 09 9.1절. (W1-9)
- 대상: `workflows/issue-flow.ts`, `workflows/subtask.ts`, 작업 종류 연결(분석→계획→하위 티켓→구현→머지→완료).
- 구현: `issue` 티켓 생성→분석 run(`no_change`·`no_action` 판정, `change_needed`는 M3 전 `waitingFor=action`+안내 코멘트)→구현 계획→하위 티켓 생성→구현(검증 명령)→머지→브랜치 삭제→`done`, 진행 코멘트(04 7절), 질문·답변 재개.
- 검증: 가짜 `claude`·bare 저장소로 이슈 1건 `done`까지 통합 시험(ACC-WF-2, ACC-TKT-4 백엔드 부분, `--no-ff` 머지·브랜치 삭제 확인), `npm run verify` 통과.

### Step 32
- 담당 문서: 12 11.1~11.3절, 14 3절(3.3·3.4 진단 묶음), 04 9·10절.
- 대상: `http/routes/runs.ts`, `logs.ts`, `dashboard.ts`, `waiting.ts`, `system.ts`, 로그 보존·로테이션 작업(run 90일·서버 30일·합계 10GB, 여유 5GB 미만 배정 중단 `disk_blocked`).
- 구현: run 목록·상세·원본 로그 다운로드(마스킹), 서버 로그 조회·필터, 진단 묶음, 대시보드 집계, 내 응답 대기 목록, 시스템 상태(배정 일시정지·재개 `409 update_in_progress` 자리 포함), 클라이언트 오류 수집.
- 검증: TS-API 해당 경로, TS-DSK(`DiskProbe` 15GB·5GB·6GB 경계, `ENOSPC`, 로그 상한), ACC-LOG 백엔드 부분, `npm run verify` 통과.

### Step 33
- 담당 문서: 13 2~4·7·9~11절, 5.1절(S-01). (W1-8)
- 대상: `apps/web/`(Vite·React Router·TanStack Query 설정, `vite-plugin-pwa` 앱 셸 캐시), `src/api/`(CSRF·`If-Match`·`Idempotency-Key` 처리 클라이언트), `src/api/sse.ts`, `src/messages/ko.ts`, 앱 골격(데스크톱 사이드바·모바일 하단 탭), 공통 컴포넌트(13 8.1절), 로그인·재인증 화면, 빈·로딩·오류 상태.
- 구현: 브레이크포인트 360~767/768~1199/1200+, OS 테마, 접근성 기본, 서버가 빌드된 웹 정적 파일 제공.
- 검증: 컴포넌트 단위 시험(Vitest+Testing Library), `npm run build` 성공, `npm run verify` 통과.

### Step 34
- 담당 문서: 13 5.4~5.7·6.3·8.2절, 04 8절. (W1-8)
- 대상: `apps/web/src/pages/` 칸반(S-04, `dnd-kit`, 드래그는 취소만, 모바일 1열·메뉴로 취소), 리스트(S-05, 필터·검색·정렬, 기본 보기), 티켓 생성(S-06, 미지원 유형 비활성화), 티켓 상세(S-07, 코멘트 타임라인·질문 답변·승인 버튼·역할 배지·첨부).
- 구현: SSE로 실시간 갱신, 동시 수정 충돌 안내.
- 검증: 화면 단위 시험, `npm run build`, `npm run verify` 통과.

### Step 35
- 담당 문서: 13 5.2·5.3·5.8·5.16절. (W1-8)
- 대상: 대시보드(S-02), 내 응답 대기(S-03), 실행 로그(S-08, 로그 SSE 바이트 위치 재개), 로그(S-19·S-20, 진단 묶음 다운로드).
- 검증: 화면 단위 시험, `npm run build`, `npm run verify` 통과.

### Step 36
- 담당 문서: 13 5.10~5.13절. (W1-7·W1-8)
- 대상: 프로젝트 목록·상세(S-10, 삭제 대화상자·재인증), 온보딩 마법사(S-11), import(S-12), 프로젝트·전역 설정(S-13·S-22, 유효 값·출처 계층 표시, 비밀값 입력).
- 검증: 화면 단위 시험, `npm run build`, `npm run verify` 통과.

### Step 37
- 담당 문서: 13 5.17~5.19·7·8.3절, 전역 배너 순서. (W1-13 화면, W1-9 푸시)
- 대상: 알림(S-21), 계정(S-23), 시스템(S-24, 배정 일시정지), 자원(S-25 `/system/resources`, 5초 조회), 디스크 정리(S-26 `/system/cleanup`, 미리보기·후보 승인·재인증), 서비스 워커 푸시 구독(버튼을 눌렀을 때만 권한 요청, 알림 클릭 시 티켓 이동), 전역 배너(디스크 부족·자원 일시정지).
- 검증: 화면 단위 시험, `npm run build`, `npm run verify` 통과.

### Step 38
- 담당 문서: 14 7절, 15 4·5·7·11절, 02 8.3절. (W1-10)
- 대상: `apps/server/src/backup/`(DB 6시간 온라인 백업·첨부 매일·외부 위치 선택·복원·대조), `cli/`의 `devserver init`·`check`·`admin backup`·`admin restore`·`admin dispatch status|pause|resume`, `deploy/`(`devserver.service`: `KillMode=control-group` 등 02 8.3절 값, `Caddyfile.example`, 설치 스크립트 보조), `docs/install.md`(15 5절 요약과 사람 작업 표시).
- 구현: 백업에 `master.key` 미포함, 로그·worktree 제외, `devserver check`는 15 5.11절 항목 점검, 시스템 설치(sudo)는 실행하지 않고 파일·문서만 만든다.
- 검증: 임시 데이터 루트에서 백업→복원→대조 통합 시험(RT-5 자동화분), `devserver check` 시험, `npm run verify` 통과.

### Step 39
- 담당 문서: 17 2.4·6.1절, 16 4절(M1 대상 ACC), 13 12절(UT-1~5).
- 대상: `apps/web/e2e/`(Playwright 설정: chromium·webkit, 시험 서버 프로세스+가짜 모의 주입 진입점, `@axe-core/playwright`), `acc-*.spec.ts`(ACC-WEB-1·3·4, ACC-PRJ-1~4, ACC-TKT-1·2·4, ACC-WF-2·5 해당분, ACC-LOG-1·2, ACC-SLK-1·2, ACC-CLN-2 재인증), 반응형 360×800·768×1024·1200×800·1440×900(가로 스크롤 0건·콘솔 오류 0건), `npm run dev:fake`(8721 포트, 모의 실행 모드).
- 구현: Playwright 브라우저 설치(`npx playwright install chromium webkit`), 불가하면 `docs/acceptance/`에 사람 실행 항목으로 기록.
- 검증: `npm run build && npm run test:e2e` 실패 0건, 초기 JS gzip 300KB 이하, `npm run verify` 통과.

### Step 40
- 담당 문서: 17 7·8절(M1 완료 조건·추적표), 16 4.1절, 15 5.11절.
- 대상: M1 범위 누락 점검과 보완, 커버리지 기준 확인, ST-1·2·6·8(`npm audit --omit=dev` high·critical 0건), RT-1~3 자동화분(SIGKILL·SIGTERM 복구 통합 시험), `docs/acceptance/M1.md`(자동 판정 결과표 + 사람 확인 목록: 외부 회선 휴대전화 시연, 실기기 푸시, DNS·TLS, systemd RT-4, 새 호스트 복원).
- 검증: `npm ci && npm run verify && npm run build && npm run test:e2e` 전부 통과, M1 추적표의 FR·ACC ID마다 시험 위치가 문서에 연결됨.

### Step 40a
- 담당 문서: 17 2.1·2.2절(커버리지 기준), 17 8.1절(M1 게이트), `docs/acceptance/M1.md` 3·4.3절.
- 대상: `npx vitest run --coverage`의 분기 임계값 미달 해소 — `engine/` 82.85→90%, `workflows/` 75.43→90%, `resources/` 83.81→95%(상세 파일은 M1.md 3절). 시험 이름에 `FR-*`·`NFR-*` 번호 태깅, `npm run test:load`(NFR-7·8·10·22 측정) 스크립트 작성.
- 검증: `npx vitest run --coverage` 임계값 오류 0건, `npm run verify` 통과, M1.md 1·3절을 "충족"으로 갱신. 이 단계와 사람 확인 목록(M1.md 5절)이 끝나기 전에는 M2를 시작하지 않는다.

### Step 41
- 담당 문서: 06 1~4·6절, 12 8.1절. (W2-1)
- 대상: `workflows/spec/index.ts`(문서 색인·트리), `spec/render.ts`(Markdown 안전 렌더링: `<script>`·`javascript:`·외부 이미지 차단), `spec/versions.ts`(`vN`/`vN+M`), `spec/diff.ts`, `http/routes/spec.ts`(조회).
- 검증: TS-SPEC(버전 계산), XSS 차단 단위 시험(ST-2), `npm run verify` 통과.

### Step 42
- 담당 문서: 06 5·8절, 05 4·9절, 08 5·6절(spec 생성 작업), 01 6.2절(spec 생성 4단계 승계). (W2-2)
- 대상: `workflows/spec/generate.ts`(계획→문서별 생성·자기 검증→문서 간 충돌 검사→최종 정리, `generate_spec.bash` 승계), `workflows/spec/approval.ts`(승인 상태: 경로+blob 기록, 재승인, 무효화), `new_dev` 티켓 유형 활성화 준비.
- 검증: 가짜 `claude`로 4단계 생성→승인 요청→반려→재작업→승인 통합 시험(ACC-TKT-3), 승인 전 구현 run 0건, `npm run verify` 통과.

### Step 43
- 담당 문서: 06 4.3·4.4·6.3·7·10절, 12 8.2·8.3절, 13 5.9·5.14절. (W2-3)
- 대상: spec 편집(승인 전 티켓 브랜치에서만, multipart 저장, 편집 충돌 `ERR-MRG-6`), 이전 버전 복원, 외부 수정 감지·동기화("현재 내용 승인" 버튼·감사), 개정↔티켓↔commit 양방향 조회, 화면 S-09 승인, S-14~16 spec 관리·편집·diff.
- 검증: TS-SPEC(편집 충돌·외부 수정), ACC-SPEC-1·2 E2E, `npm run verify` 통과.

### Step 44
- 담당 문서: 05 4절, 06 9절, 08 7.2절. (W2-4)
- 대상: `workflows/new-dev-flow.ts`, 가이드 작성 작업(`docs/` 설치·사용 가이드), 티켓 유형 게이트에서 `new_dev` 허용, 화면의 생성 버튼 활성화.
- 구현: 요구 티켓→spec 생성→AI 검토·수정→사람 승인→구현 계획→구현→가이드→`done`.
- 검증: ACC-WF-1 E2E(모의), ACC-WEB-5(모의 Slack 없이 브라우저만), `npm run verify` 통과.

### Step 45
- 담당 문서: 18 4.2·5절, 19 4절, 09 4.3·5.0절, 08 5절(`impl_plan` 추가 지시문), 16 2.11절. (W2-5)
- 대상: 구현 계획 출력의 `role`·`dependsOn`(필수, 오류면 재요청)·`changeFiles` 처리, 하위 티켓별 브랜치·worktree(상위에서 분기, 중첩 금지), `merge_sub` 직렬 머지·재검증·충돌 해결 run, 검토 세션 분리(FR-AGT-7), 관리자 역할 변경 화면 연결.
- 검증: TS-PAR 전체(하위 격리·`merge_sub`·충돌→해결 run→재검증·`merge_sub` 중 재기동), ERR-PAR-1~4, ACC-PAR-3, ACC-AGT-1·2, `npm run verify` 통과.

### Step 46
- 담당 문서: 17 4·8절(M2 완료 조건), 16 4절(M2 ACC).
- 대상: M2 범위 누락 점검·보완, `npm run test:live` 스크립트(시험 전용 저장소 대상, 사람이 실행), `docs/acceptance/M2.md`(자동 판정 결과 + 사람 확인 목록: `test:live`의 ACC-WF-1).
- 검증: `npm run verify && npm run build && npm run test:e2e` 통과, M2 추적표 ID마다 시험 위치 연결.

### Step 47
- 담당 문서: 05 5·6·9.2절(APC 조건부 승인), 06 8.3절. (W3-1)
- 대상: `issue`의 `change_needed` 경로(spec 수정→조건부 승인→수정), `workflows/enhancement-flow.ts`, 승인 판정 기준(파일 추가·삭제/30줄 초과/요구사항 ID 증감/동작·데이터·보안 변경, "spec 변경 시 항상 승인"·"계획 후 멈춤" 옵션), `enhancement` 유형 활성화.
- 검증: ACC-WF-3·4 E2E·통합 시험, 승인 판정 단위 시험, `npm run verify` 통과.

### Step 48
- 담당 문서: 09 8·11절, 12 8.3절. (W3-2)
- 대상: 되돌리기 티켓(첫 하위 항목에서 revert, 나머지는 의존), `git.mergeMode=pr`(가짜 `gh` `pr create`·`view`·`merge`, 보호 브랜치), 관련 화면 버튼.
- 검증: TS-GIT(PR 방식), ERR-MRG-4, `npm run verify` 통과.

### Step 49
- 담당 문서: 15 9·10절, 08 11절. (W3-3)
- 대상: 전환 지원 기능(기존 `plan.md`·`spec-plan.md`·`decisions.md`·`task/` 상태를 읽어 남은 작업을 티켓으로 이관하는 import 보조), 병행 운영 규칙(PR-1~7: 스크립트 락 감지·외부 commit 처리), `docs/migration.md`(전환 순서, 장애 시 스크립트로 이어가기 9.5절).
- 검증: 임시 프로젝트에 `plan.md` 미완료 항목을 두고 이관 결과 통합 시험, 스크립트 락 중 중복 구현 0건 시험(RT-7 자동화분), `npm run verify` 통과.

### Step 50
- 담당 문서: 21 2~6절, 11 11.2절(SEC-38·39), 14 4.9절, 16 2.14절. (W3-4)
- 대상: `apps/server/src/selfheal/`(`detector.ts`, `fingerprint.ts`, `rate-limit.ts`, `grade.ts`, `ticket-factory.ts`, `notify-rules.ts`), `http/routes/incidents.ts`(12 11.6절 일부).
- 구현: 감지 대상·제외 대상(대상 프로젝트 시험 실패·GitHub 503·사용량 한도는 제외), 지문 병합(1시간 10회 이상 1단계 상향), 생성 상한(1시간 3건·24시간 20건, 서로 다른 지문 폭주 시 요약 알림), 입력 마스킹·설명 20,000자·로그 50줄·`[입력 자료]` 위치, 심각도 S1~S4×중요도 I1~I3→4등급(판별 불가 I2, AI `severityRaise`는 올리기만), 등급별 알림, 자가 장애 티켓 동시 1건·run 15회 상한, 저장소 없음은 `setup`. `claude` 호출 없음.
- 검증: 17 2.2절 "오류 지문·등급"(분기 95%), TS-HEAL, ST-10, ACC-HEAL-1~3, `npm run verify` 통과.

### Step 51
- 담당 문서: 21 7·8절, 11 11.3절(SEC-40·41), 09 3.4절(`devserver-vX.Y.Z` 태그), 12 11.6절. (W3-5 서버 측)
- 대상: `selfheal/apply-judge.ts`(AA-1~AA-8, 보호 영역 21 7.2절, 실행 중 코드의 규칙 사용), `update/request.ts`(`<dataRoot>/update/request.json`·`observe.json` 작성, 형식 검증), `update/status.ts`(`status.json`·`outage.json` 읽기·기동 복구 7단계 연결), 반영 승인(`approvals.kind='apply'`, 재인증), 반영 전 배정 일시정지·최대 30분 대기, 24시간 롤백 2회면 `selfHeal.autoApply=false`.
- 검증: 17 2.2절 "자동 반영 판정"(8개 위반 입력 전부 승인 대기), ST-11, TS-APL 서버 측(가짜 updater), `npm run verify` 통과.

### Step 52
- 담당 문서: 21 8·9절, 15 5.12·8.0·8.4절, 13 5.20절. (W3-5)
- 대상: `deploy/updater/`(npm 의존성 없는 JS: 태그→빌드(`cache/_updater/`)→시험 기동→백업→`current` 전환→재시작→`/healthz`→실패 시 자동 롤백·DB 복원, 롤백 실패 시 Slack), `deploy/updater/monitor`(1분 `/healthz`, `outage.json`, Slack), systemd `devserver-updater.path/.service`, `devserver-monitor.timer/.service`, polkit 규칙(`devserver.service`의 start·stop·restart만), 화면 S-27 `/incidents`·S-28 `/t/:t/apply`, 전역 배너(운영 반영).
- 구현: 시험은 `test/fakes/bin/systemctl`·임시 bare 저장소·가짜 새 버전으로만(NB-8). 실제 설치는 하지 않는다.
- 검증: TS-APL(단계별 실패 주입·자동 롤백·롤백 점검 실패·updater 중간 종료 후 재시작), RT-9 자동화분(④ updater 전환 직후), ACC-HEAL-4~6, `npm run verify` 통과.

### Step 53
- 담당 문서: 17 8절(M3 완료 조건), 6.3절 RT-7~10, 5절 ST-10~12.
- 대상: M3 범위 누락 점검·보완(W3-6 권한 도우미는 DM-8 미해결로 제외, ERR-CLN-5 경로 시험 확인), RT-9 ①~③ 통합 시험 확인, `docs/acceptance/M3.md`(자동 판정 결과 + 사람 확인 목록: 시험 호스트의 RT-8·RT-10, 실제 프로젝트 전환 시연, "미판정: DM-8").
- 검증: `npm run verify && npm run build && npm run test:e2e` 통과, M3 추적표 ID마다 시험 위치 연결.

### Step 54
- 담당 문서: 10 2~7절, 05 7절, 19 7.1절(릴리즈 정지 금지). (W4-1)
- 대상: `workflows/release-flow.ts`, `engine/release/version.ts`(유형별 버전 파일, `versionCode` 규칙·범위 검사), `engine/release/build.ts`(Gradle 빌드 캐시 끔·이전 빌드 폴더 삭제, 서명 값은 배포 빌드 환경 변수로만), `engine/release/inspect.ts`(`bundletool` 검사, `DeployAdapter`/빌드 모의), 산출물 보관(최근 10개/90일), 최종 시험, 대상 commit 고정, `release` 유형 활성화.
- 검증: 17 2.2절 "버전 파일·`versionCode`" 단위 시험, TS-REL(빌드) 통합 시험, `npm run verify` 통과.

### Step 55
- 담당 문서: 10 7.2·8·9절, 11 6·7절(SEC-34~36), 12 9절. (W4-2)
- 대상: `adapters/deploy/google-play.ts`(Play Developer API v3 직접 호출: 토큰, `edits.insert`·`delete`·`commit`, `bundles.upload` 재개 업로드, `tracks.*`, 기준 URL 주입), 가짜 Play HTTP 서버(`test/fakes/`), 배포 승인(재인증, 승인 후 태그·머지 push), 반영 확인·중복 방지(`queryRemote`: `present`·`partial`·`absent`·`unknown`), 서비스 계정 파일 경로 제한(`~/.config/devserver/` 아래).
- 검증: TS-REL(승인 전 쓰기 0건, 429 재시도, 반영 조회 불가), ACC-REL-1·2·4 E2E(모의 Play), RT-1의 `edits.commit` 직후 지점, `npm run verify` 통과.

### Step 56
- 담당 문서: 10 8.5·8.6·10절, 13 5.15절, 12 9.3절. (W4-3)
- 대상: 수동 단계 가이드(10 10.2절 템플릿, G-APR 등 가이드 목록·재개 조건), 단계적 출시(버튼으로만 조절), 트랙 승격, `done` 티켓의 "출시 관리"·"승격", 화면 S-17·S-18 릴리즈.
- 검증: ACC-REL-3 E2E(앱 미등록 시 수동 단계 가이드 표시), `npm run verify` 통과.

### Step 57
- 담당 문서: 17 6.2·7·8절(M4), 16 4·5절, 14 6절, 01 2.1절(KPI-1~10). (W4-4)
- 대상: `npm run seed:load`(프로젝트 50·티켓 10,000·코멘트 200,000·run 20,000), `npm run test:load`(`autocannon`, NFR-7·8·14, 병렬 부하 NFR-22), 전체 회귀, 17 7절 배포 전 점검 목록 1~11 중 자동화 가능 항목 실행, `docs/acceptance/M4.md`(ACC 전체·KPI-1~10 판정표, 사람 확인 목록: `test:live` ACC-REL-1, 태블릿 시연, NFR-15·21 30일 로그, "미판정: DM-8"), 루트 `README.md`·`CLAUDE.md`에 서버 개발·검증 명령 추가(Bash 스크립트 설명은 유지).
- 검증(최종 통합·빌드): `npm ci && npm run verify && npm run build && npm run test:e2e && npm run test:load` 전부 통과, `npm audit --omit=dev` high·critical 0건, 운영 빌드 산출물에 `test/` 코드 없음(NB-4), `bash -n` 3개 스크립트 통과.
