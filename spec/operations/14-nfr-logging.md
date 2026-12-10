# 14. 비기능 요구사항: 로깅, 모니터링, 성능, 백업

이 문서는 문제의 원인을 추적해 고칠 수 있게 하는 로깅과 모니터링·성능·가용성·백업의 비기능 요구(`NFR-N`)를 정의한다. 용어와 ID는 `spec/01-overview.md`, 경로·프로세스 모델은 `spec/02-architecture.md`, 테이블은 `spec/design/07-data-model.md`, run·재시도·한도는 `spec/design/08-agent-engine.md`, 마스킹·감사 로그·비밀값은 `spec/operations/11-security.md`(`SEC-N`)를 따른다. API 형식은 `spec/design/12-api.md`, 화면은 `spec/design/13-ui-ux.md`다. 원문 항목 R13을 다룬다.

설치·systemd 설정 절차(Step 15)와 시험 구성(Step 17)은 각 담당 문서가 정의한다.

## 1. 로그 종류

`<dataRoot>`의 기본값은 `/home/hennylim/.local/share/devserver/`다.

| ID | 로그 | 내용 | 저장 위치 | 연결 정보(DB) |
|---|---|---|---|---|
| LOG-1 | 서버 | 기동·종료·복구, 스케줄러 배정, 상태 전이, 외부 호출(Slack·푸시·Play), 예외 | `<dataRoot>/logs/server/server-YYYYMMDD.jsonl` | 저장하지 않음 |
| LOG-2 | API 접근 | 요청마다 1줄: 메서드, 경로, 상태 코드, 처리 시간, IP, `requestId` | `<dataRoot>/logs/server/access-YYYYMMDD.jsonl` | 저장하지 않음 |
| LOG-3 | run | 프롬프트, 인자, 오류 출력, 결과 | `<dataRoot>/logs/runs/<run-id>/`의 `prompt.md`, `args.json`, `stderr.log`, `result.json` | `runs.log_dir`, 종료 코드·턴·비용·`failure_summary` |
| LOG-4 | AI 대화·도구 호출 | `claude`의 stream-json 이벤트(응답, 도구 이름·입력·결과) | `<dataRoot>/logs/runs/<run-id>/stream.jsonl` | `runs.session_id` |
| LOG-5 | git·`gh` | 명령 인자, 종료 코드, 출력 | 아래 "git 기록 규칙" | `command_runs`(`kind='git'`), `git_commits` |
| LOG-6 | 빌드·배포 | 준비·검증·시험·빌드·배포 명령 출력, Play API 요청 요약(작업, `versionCode`, 트랙, HTTP 상태, 오류 본문) | `<dataRoot>/logs/runs/<command-run-id>/` | `command_runs.log_path`, `releases` |
| LOG-7 | 감사 | SEC-36의 사건 | DB `audit_logs` | 원본이 DB |
| LOG-8 | 프론트 오류 | 브라우저의 처리되지 않은 예외, Promise 거부, 렌더링 오류 | `<dataRoot>/logs/server/client-YYYYMMDD.jsonl` | 저장하지 않음 |

**git 기록 규칙**: 티켓 작업에 속한 상태 변경 명령(`worktree add/remove`, `commit`, `merge`, `push`, `fetch`, `tag`, `branch -d`, `gh repo create`)은 `command_runs` 1행과 출력 파일 1개를 남긴다. 조회 명령(`status`, `diff`, `log`, `ls-remote`, `rev-parse`)은 LOG-1에 `debug`로 남기고, 실패하면 `warn`으로 stderr 앞 4KB를 담는다. 작업(`jobs`)이 없는 git 동작(외부 변경 동기화 등)은 LOG-1에 `info`로 남긴다.

**프론트 오류 수집**: `POST /api/v1/client-errors`(로그인·CSRF 필요, SEC-12)로 `{message, stack, route, appVersion, userAgent, at, lastRequestId?}`를 보낸다. 본문 8KB 이하, 세션당 분당 20건을 넘으면 `429`다. 오프라인·로그인 전 오류는 브라우저에 최근 20건을 두었다가 로그인 후 보낸다. 입력란의 값과 URL 쿼리 문자열은 담지 않는다.

## 2. 형식, 상관관계 ID, 레벨, 마스킹

### 2.1 구조화 필드

서버가 쓰는 LOG-1·2·8은 `pino`의 JSON Lines다. 한 줄이 한 사건이며 최대 16KB(초과분은 자르고 `truncated: true`)다.

| 필드 | 형식 | 포함 조건 |
|---|---|---|
| `time` | epoch 밀리초(UTC) | 항상 |
| `level` | `fatal`·`error`·`warn`·`info`·`debug` | 항상 |
| `event` | `영역.동작` 고정 문자열(예: `job.dispatched`, `run.finished`, `http.request`, `git.failed`) | 항상 |
| `msg` | 한국어 설명 1문장 | 항상 |
| `module` | `http`·`queue`·`engine`·`workflows`·`adapters`·`db` | 항상 |
| `appVersion`, `bootId` | 서버 버전, 기동마다 새 ULID | 항상 |
| `requestId` | ULID. API 오류 응답의 `error.requestId`와 같은 값 | HTTP 요청 처리 중 |
| `projectId`, `projectSlug` | ULID, `slug` | 프로젝트 대상 |
| `ticketId`, `ticketKey` | ULID, 예: `SHOP-12` | 티켓 대상 |
| `jobId`, `runId`, `commandRunId` | ULID | 작업·run·명령 처리 중 |
| `sessionId` | `claude` 세션 UUID | run 처리 중 |
| `durationMs`, `exitCode` | 정수 | 끝난 호출 |
| `err` | `{type, message, stack}` | `error`·`fatal` |

```json
{"time":1765439125000,"level":"warn","event":"run.finished","msg":"run이 실패했습니다.","module":"engine","appVersion":"1.0.0","bootId":"01JA8Z...","projectSlug":"shop-app","ticketKey":"SHOP-12","jobId":"01JA9A...","runId":"01JA9B...","sessionId":"5f0c...","durationMs":412000,"exitCode":1}
```

### 2.2 상관관계 ID 전파

| 흐름 | 규칙 |
|---|---|
| HTTP 요청 → 작업 | 서버가 `requestId`를 만들고(클라이언트 값은 받지 않음) 응답 헤더 `X-Request-ID`로 돌려준다. 요청이 작업을 등록하면 `job.queued` 로그에 `requestId`와 `jobId`를 함께 남긴다. |
| 작업 → run → 명령 | 워커는 작업 시작 때 `projectId`·`ticketId`·`jobId`를 담은 자식 로거를 만들고 run·명령에서 `runId`·`commandRunId`를 더한다(`AsyncLocalStorage`). |
| run → Git | commit trailer의 티켓·run 정보(06 7.1절)와 `git_commits.run_id`로 연결한다. |
| 티켓 코멘트 → 로그 | 실패 코멘트(08 7.3절)는 `runId` 또는 `commandRunId`의 로그 링크를 담는다. |

### 2.3 레벨 기준

| 레벨 | 기준 | 예 |
|---|---|---|
| `fatal` | 서버가 계속 실행할 수 없음 | 마이그레이션 실패, `master.key` 권한 오류(SEC-29) |
| `error` | 요청·작업이 서버 문제로 실패 | 처리되지 않은 예외, `500` 응답, DB 쓰기 실패 |
| `warn` | 작업 실패 또는 자동 복구 대상 | run `failed`, 명령 실패, 알림 발송 재시도, 임계값 초과(5.2절) |
| `info` | 정상 상태 변화 | 배정, 전이, run 시작·종료, 백업 완료 |
| `debug` | 원인 분석용 상세 | 배정 제외 사유, git 조회 명령, 설정 병합 결과 |

기본 레벨은 `info`다. `server.env`의 `LOG_LEVEL`로 정하고, 시스템 화면에서 `debug`를 켜면 60분 뒤 `info`로 자동 복귀한다(재시작 시에도 `LOG_LEVEL`로 복귀).

### 2.4 마스킹

대상과 패턴은 **SEC-32**가 원본이며 LOG-1~8 전체와 감사 로그에 **쓰기 전에** 적용한다. 이 문서의 추가 규칙은 다음과 같다.

- LOG-2는 요청·응답 본문과 `Authorization`, `Cookie`, `X-CSRF-Token` 헤더를 남기지 않는다. 쿼리 문자열은 키만 남긴다.
- 스트림 출력은 줄 단위로 마스킹한다. 여러 줄의 개인키 블록은 `BEGIN`부터 `END`(최대 200줄)까지 모아 `***` 1줄로 바꾼다.
- 마스킹 중 오류가 나면 그 줄을 `[마스킹 실패로 생략]`으로 바꾼다. 원문을 쓰지 않는다.

## 3. 보존, 로테이션, 디스크 한도, 조회

### 3.1 보존과 로테이션

날짜 경계는 UTC다. 정리 작업은 07 6절의 일일 정리(하루 1회와 기동 시)에 포함한다.

| 로그 | 로테이션 | 압축 | 보존 | 비고 |
|---|---|---|---|---|
| LOG-1 | 매일 또는 100MB(`-2`, `-3` 접미) | 다음 날 gzip | 30일 | |
| LOG-2 | 같음 | 같음 | 30일 | |
| LOG-8 | 같음 | 같음 | 30일 | |
| LOG-3 | run별 폴더 | 종료 7일 후 `.log`·`.jsonl`·`.md` gzip | 90일 | 미종료 티켓의 로그는 지우지 않음 |
| LOG-4 | run별 파일 | 같음 | 90일 | 파일당 200MB 초과분은 버리고 잘림 표시 줄 추가. 결과 이벤트(마지막 줄)는 항상 저장 |
| LOG-5·6 | 명령별 파일 | 같음 | 90일, 릴리즈의 `deploy_build`·`deploy`는 365일 | 파일당 50MB, 넘으면 앞 10MB와 뒤 40MB 보존 |
| LOG-7 | — | — | 삭제하지 않음 | 07 6절 |
| `systemd` journal | journald | journald | 호스트 설정 | 서버는 `fatal`·`error`와 기동·종료 줄만 stdout으로도 낸다 |

- 보존 기간 기준 시각은 run·명령의 `ended_at`이다. 파일을 지워도 DB 행은 남기고 API는 `410 log_expired`를 준다(07 6절, 12 11.1절).
- 전역 설정 `logs.runRetentionDays`(7~365, 기본 90)와 `logs.serverRetentionDays`(7~180, 기본 30)로 바꿀 수 있다.
- 로그 파일 권한은 600, 폴더는 700이다. AI 샌드박스에서는 접근할 수 없다(11 5.2절).

### 3.2 디스크 한도

| 조건 | 동작 |
|---|---|
| `<dataRoot>/logs/` 합계가 `logs.maxTotalGb`(기본 10GB, 1~100)의 80% 초과 | `warn` 로그, 시스템 화면 경고 |
| 합계가 `logs.maxTotalGb` 초과 | 보존 기간 안이라도 종료된 티켓의 run·명령 로그를 오래된 것부터 지워 80%까지 줄인다. 그다음 서버·접근 로그를 최근 7일까지 줄인다. 지운 건수를 감사 로그에 남긴다. |
| `dataRoot`가 있는 파일시스템의 여유 공간 15GB 미만 | `action_required` 알림 1회, 시스템 화면 경고 |
| 여유 공간 5GB 미만 | 새 작업 배정 중단(`server_state.disk_blocked`). 실행 중 작업은 계속한다. 6GB 이상이 되면 자동 해제한다. |

### 3.3 화면 조회와 다운로드

- run·명령·감사 로그는 12 11.1절의 API와 13 5.16절의 화면(S-19, S-20)을 쓴다. gzip 파일은 서버가 풀어서 준다.
- **서버 로그의 웹 조회를 요구로 한다**(터미널 없이 원인을 찾기 위해, KPI-2). 시스템 화면(S-24)에 "서버 로그" 영역을 두고 12 11.1절에 다음을 추가한다.

| 메서드·경로 | 권한 | 요청 → 응답 |
|---|---|---|
| `GET /system/logs?source=server\|access\|client&level&requestId&runId&ticketKey&from&to&limit&cursor` | 관리자 | 조건에 맞는 줄을 최신순으로 반환. `from`~`to`는 최대 7일, `limit` 기본 200·최대 1000 |
| `GET /system/logs/download?source&date` | 관리자 | 하루치 파일(gzip) 내려받기 |
| `GET /tickets/{ticket}/diagnostics` | 관리자 | zip 진단 묶음(3.4절) |
| `PUT /system/log-level` | 관리자 | `{level:'info'\|'debug'}` → `204` |

화면의 오류 알림에는 `requestId`를 표시하고, 누르면 복사한다.

### 3.4 진단 묶음

티켓 상세의 "진단 내려받기"는 다음을 zip 1개(최대 100MB, 넘으면 오래된 run의 `stream.jsonl`부터 제외하고 `manifest.json`에 기록)로 만든다: 티켓·상태 이력·코멘트(JSON), 작업·run·명령 행, 마지막 5개 run과 실패한 run의 로그, 해당 `ticketId`의 서버 로그 줄, 서버 버전·도구 버전. 모든 내용은 마스킹된 저장본이며 비밀 파일·첨부·소스는 넣지 않는다.

### 3.5 장애 티켓 생성 연계

AI는 티켓을 만들 수 없으므로(04 2절) **관리자의 버튼**으로만 만든다.

1. 실패한 run·명령, 실패 코멘트, 서버 로그의 `error` 줄에 "장애 티켓 만들기"를 둔다.
2. 누르면 `issue` 티켓 생성 화면이 다음 값으로 채워진다. 제목: `[장애] <원인 1줄, 80자 이내>`. 설명: 발생 시각, 원본 티켓키, `runId`/`commandRunId`/`requestId`, 종료 코드, `failure_summary`, 로그 마지막 50줄(마스킹본). 관계: 원본 티켓이 같은 프로젝트면 `relates`.
3. 관리자가 확인·수정 후 저장하면 `POST /projects/{project}/tickets`(12절)로 생성하고 이슈 워크플로우를 따른다.
4. 서버 자체의 오류는 서버 저장소를 `active` 프로젝트로 등록한 경우 그 프로젝트에 만든다. 등록하지 않았으면 3.4절의 내려받기만 제공한다.

## 4. 대표 장애의 추적 방법

아래 명령은 호스트에서 확인할 때의 예다. 같은 조회를 3.3절의 화면에서도 할 수 있어야 한다.

### 4.1 구현 run이 계속 실패해 티켓이 `action` / `failed`

1. 티켓의 `error` 코멘트에서 원인 1줄과 `runId`를 확인한다.
2. `GET /runs/{id}`로 `exit_code`, `verify_exit_code`, `failure_summary`, 유효 설정을 본다.
3. `verify_exit_code≠0`이면 `commandRuns`의 검증 출력(LOG-6), 종료 코드≠0이면 `stderr.log`, 판정 실패면 `result.json`, AI가 한 일은 `stream.jsonl`의 마지막 도구 호출(LOG-4)을 본다.
4. 서버 판정 과정: `grep '"runId":"01JA9B..."' logs/server/server-20261211.jsonl`.

예: `run.finished`의 `exitCode:1` + `stderr.log`의 `Reached max turns` → 턴 상한. 재시도 턴이 25→37→55로 늘었는지(08 7.3절) 확인하고 `maxTurns.step`을 올리거나 하위 티켓을 나눈다.

### 4.2 질문·승인 요청 알림이 오지 않음 (KPI-4)

1. `notifications`에 행이 있는지(`GET /notifications`) 본다. 없으면 LOG-1의 `event=ticket.transition`에서 전이가 일어났는지 확인한다.
2. `GET /notification-deliveries?state=failed`의 `lastError`를 본다.
3. LOG-1에서 `event=notify.send_failed`를 `ticketKey`로 찾는다. HTTP `410`이면 만료된 푸시 구독이 삭제된 것이므로 기기에서 다시 켠다. Slack `not_in_channel`이면 봇을 채널에 초대한다.

### 4.3 머지·push 실패 (`push_failed`)

1. 티켓의 오류 코멘트에서 `commandRunId`를 연다(`GET /command-runs/{id}/log`).
2. `non-fast-forward`면 원격 변경, `Permission denied`·`401`이면 `gh` 로그인 만료(`POST /system/check`로 확인), `pre-push` 실패면 SEC-25의 hook 실행 출력을 본다.
3. 전후 동작은 감사 로그 `git.merge`·`git.push`(`result=failure`)와 `git_commits`로 확인한다.

### 4.4 배포 업로드 실패

LOG-6의 `deploy_build` 출력(서명·Gradle 오류)과 Play API 요청 요약(HTTP 상태·오류 본문, 예: `versionCode` 중복)을 본다. 재실행 전에 원격 상태를 조회한다(02 8.3절).

### 4.5 서버가 재시작을 반복함

`journalctl -u devserver --since "1 hour ago"`의 `fatal` 줄을 본다. 기동 단계별 `server.boot` 이벤트(`step`: `config`→`permissions`→`migrate`→`sandbox_check`→`recover`→`listen`) 중 마지막으로 성공한 단계의 다음이 원인이다.

### 4.6 화면이 하얗게 멈추거나 저장이 실패함

화면 오류면 LOG-8의 `route`·`stack`·`lastRequestId`를, API 오류면 화면의 `requestId`로 LOG-1·2를 조회한다.

## 5. 상태 점검과 알림

### 5.1 상태 점검

| 점검 | 주기 | 통과 기준 | 실패 시 |
|---|---|---|---|
| `GET /healthz` | 외부 감시가 호출 | DB `SELECT 1` 성공, 이벤트 루프 지연 1초 미만 → `200 ok`, 아니면 `503`. 본문에 상세를 담지 않음(SEC-9) | `503`과 `error` 로그 |
| systemd watchdog | 서버가 20초마다 통지, `WatchdogSec=60` | 이벤트 루프가 응답 | 프로세스 재시작 |
| 도구·로그인(`claude`, `gh`, `git`, JDK, Flutter, `bundletool`) | 기동 시, 24시간마다, "다시 확인" | 실행 파일·버전·로그인 정상 | `SystemStatus.tools`, `claude`면 `ai_blocked`(08 7.4절) |
| 샌드박스 자가 점검 | 11 5.5절 | 11 5.5절 | SEC-22의 처리 |
| 디스크 여유·로그 합계 | 5분마다 | 3.2절 | 3.2절 |
| DB 무결성 `PRAGMA quick_check` | 매일 백업 직전 | `ok` | `action_required` 알림, 그 백업을 `-corrupt` 접미로 저장하고 기존 백업은 지우지 않음 |
| 인증서 만료 | 24시간마다 `dev.devcarrot26.com` 확인 | 남은 기간 14일 이상 | `action_required` 알림 |

서버 전체가 중단되면 서버는 알릴 수 없다. 설치 가이드(Step 15)에서 외부 감시 서비스가 `https://dev.devcarrot26.com/healthz`를 5분마다 확인하도록 권장한다(선택).

### 5.2 알림

시스템 알림은 04 11절의 채널·재시도를 쓰고 `notifications.event='action_required'`(`ticket_id` 없음)로 저장한다. 같은 원인은 `dedupe_key=system:<원인>:<UTC날짜>`로 하루 1회만 보낸다.

| 원인 | 조건 |
|---|---|
| 디스크 부족, 배정 중단 | 3.2절 |
| `ai_blocked`, 샌드박스 점검 실패 | 08 7.4절, SEC-22(발생 시 1회) |
| 백업 실패 | 7절 백업 1회 실패 |
| 비정상 재시작 | 직전 `bootId`가 정상 종료 표시 없이 끝남 |
| 서버 오류 급증 | `error` 로그 5분에 20건 이상 |
| 인증서·DB 무결성 | 5.1절 |

## 6. 비기능 요구사항

기준 부하: 관리자 1명, 동시 접속 기기 5대, 프로젝트 50개, 티켓 10,000개, 코멘트 200,000개, run 20,000개. 측정 환경은 현재 호스트(CPU 12스레드, 메모리 12GiB, NVMe)이며 AI run 2개가 실행 중인 상태다. 응답 시간은 서버 처리 시간(LOG-2의 `durationMs`) 기준이다.

### 6.1 로깅·추적

| ID | 요구 | 수치 목표 | 확인 방법 |
|---|---|---|---|
| NFR-1 | 실패한 run의 추적 정보를 보존한다(KPI-7). | 프롬프트·출력·종료 코드·검증 결과·commit 해시 100%, 보존 기간 내 | 실패 주입 시험 |
| NFR-2 | 로그는 상관관계 ID로 이어진다. | 작업 처리 중 서버 로그의 `jobId`·`ticketId` 포함 100%, `500` 응답의 `requestId` 조회 가능 100% | 통합 시험 |
| NFR-3 | 비밀값 원문이 로그에 남지 않는다. | SEC-32 시험 토큰 검색 결과 0건 | LOG-1~8·감사 로그 전수 검색 |
| NFR-4 | 로그는 지연 없이 기록된다. | 자식 프로세스 출력 수신 후 파일 반영 1초 이내, 화면 표시 3초 이내 | 시각 비교 시험 |
| NFR-5 | 로그 기록 실패가 작업을 멈추지 않는다. | 서버·접근·프론트 로그 쓰기 실패 시 요청 처리 계속, stderr에 분당 1회 경고. 단 run 로그를 쓸 수 없으면 run을 시작하지 않고, 감사 로그를 쓸 수 없으면 해당 동작을 거부 | 쓰기 권한 제거 시험 |
| NFR-6 | 로그 용량을 제한한다. | `logs/` ≤ `logs.maxTotalGb`(일일 정리 직후, 미종료 티켓의 로그만으로 넘는 경우는 `action_required` 알림) | 용량 점검 |

### 6.2 성능

| ID | 요구 | 수치 목표 | 확인 방법 |
|---|---|---|---|
| NFR-7 | 조회 API 응답 | p95 300ms 이하(대시보드·검색 p95 800ms 이하) | 기준 부하 데이터로 부하 시험 |
| NFR-8 | 쓰기 API 응답(외부 호출은 비동기) | p95 500ms 이하 | 같음 |
| NFR-9 | 첫 화면 로딩 | 4G(10Mbps, RTT 100ms), 중급 스마트폰에서 LCP 2.5초 이하, 초기 JS gzip 300KB 이하 | Playwright·Lighthouse |
| NFR-10 | 상태 변경의 화면 반영 | SSE로 p95 2초 이하 | E2E 시험 |
| NFR-11 | 질문·승인 알림 발송(KPI-4) | 60초 이내 100%(외부 서비스 장애 제외) | `notifications.created_at`과 `sent_at` 차 |
| NFR-12 | 작업 배정 지연 | 슬롯·조건이 충족된 뒤 10초 이내 | LOG-1의 `job.queued`~`job.dispatched` |
| NFR-13 | 서버 자원(자식 프로세스 제외) | RSS 512MB 이하, 유휴 CPU 1코어의 5% 이하 | 24시간 관찰 |
| NFR-14 | 로그 조회 | 100MB run 로그의 첫 화면 2초 이내, 서버 로그 1일 검색 5초 이내 | 대용량 파일 시험 |

### 6.3 가용성·복구

| ID | 요구 | 수치 목표 | 확인 방법 |
|---|---|---|---|
| NFR-15 | 월 가용성(호스트 전원·네트워크 장애, 예정 점검 제외) | 99% 이상(월 중단 7시간 18분 이내) | `server.boot`·정상 종료 로그의 공백 |
| NFR-16 | 비정상 종료 후 자동 복구 | 60초 이내 `/healthz` 200, 미완료 작업 재개 가능 100%, 중복 실행 0건(KPI-5) | 강제 종료 시험 |
| NFR-17 | 외부 서비스 장애 격리 | Slack·푸시·GitHub·Play 장애 중에도 티켓 조회·코멘트 성공률 100% | 모의 어댑터 시험 |
| NFR-18 | 정상 종료 | 30초 이내(02 8.3절) | 재시작 시험 |
| NFR-19 | 데이터 손실 한계(RPO) | 디스크 고장 시 24시간 이하, 앱·DB 손상 시 6시간 이하 | 백업 시각 점검 |
| NFR-20 | 복구 시간(RTO) | 같은 호스트 30분 이내, 새 호스트 4시간 이내 | 분기 1회 복구 연습 |
| NFR-21 | 백업 성공과 검증 | 예정 백업 성공률 99% 이상(30일), 모든 백업에 `quick_check`·체크섬 통과 | 백업 로그 |

## 7. 백업과 복구

### 7.1 백업 대상

| 대상 | 방법 | 주기 | 보관 |
|---|---|---|---|
| DB `db/devserver.sqlite` | SQLite online backup API(파일 복사 금지) | 6시간마다(UTC 0·6·12·18시) | 최근 8개 + 일별 14개 + 주별 8개 |
| 첨부 `attachments/` | 하드링크 증분 사본(`rsync --link-dest`) | 매일 18:00 UTC | 일별 14개 + 주별 8개 |
| 빌드 산출물 `artifacts/` | 같음 | 매일 | 원본(보존: 최근 10개/90일, `spec/design/10-release-deploy.md`)과 같은 파일을 담은 사본 1벌 |
| 서버 설정 `server.env`, `claude.env`, `keys/` | 관리자가 암호화 묶음으로 **수동** 보관 | 값을 바꿀 때마다 | 관리자 보관 |
| `master.key` | 위 묶음과도, DB 백업과도 **분리**해 보관(SEC-30) | 생성·교체 때 | 관리자 보관(암호 관리자 또는 오프라인 매체) |
| 프로젝트 소스·spec·`docs/`·`decisions.md` | Git 원격 push | 09의 시점 | GitHub |
| GitHub에 없는 것(원격 없는 프로젝트, 미push 브랜치, 서버 저장소 자체) | 프로젝트별 `git bundle create --all` | 매일 | 최근 7개 |

- 백업하지 않는 것: run·서버 로그, `worktrees/`(미커밋 변경 포함), `cache/`, `claude-config/`(세션을 잃으면 08 4.4절에 따라 새 세션), 휴지통.
- 위치는 `backup.dir`(기본 `<dataRoot>/backups/`, 권한 700)다. 같은 디스크의 백업은 디스크 고장에 대비되지 않으므로, `backup.externalDir`(다른 디스크·마운트된 원격 저장소)를 설정하면 매일 같은 내용을 복사한다. 설정하지 않으면 시스템 화면에 "외부 백업 없음" 경고를 계속 표시하며 이때 NFR-19의 24시간 목표는 보장하지 않는다.
- 각 백업은 `manifest.json`(시각, 서버 버전, 마이그레이션 번호, 파일 목록, SHA-256)을 가진다. 비밀 파일과 `master.key`는 자동 백업에 넣지 않는다.
- 마이그레이션 전 백업(`pre-migrate-*`, 최근 5개)은 07 5절을 따른다.
- 시스템 화면에 마지막 성공 시각·크기와 "지금 백업" 버튼을 둔다. API: `GET /system/backups`, `POST /system/backups`.
- DB 백업에는 암호화된 비밀값, 암호 해시, 코멘트가 들어 있으므로 파일 권한 600을 지키고 웹에서 내려받게 하지 않는다.

### 7.2 복구 절차

**A. DB 손상·잘못된 데이터 (같은 호스트)**

1. `sudo systemctl stop devserver`
2. 현재 `db/` 폴더를 `db.broken-<UTC시각>/`으로 옮긴다(`-wal`, `-shm` 포함. 지우지 않는다).
3. 백업의 SHA-256을 `manifest.json`과 대조하고 `PRAGMA integrity_check`가 `ok`인지 확인한다.
4. 백업을 `db/devserver.sqlite`로 복사하고 권한 600을 설정한다.
5. 백업의 마이그레이션 번호가 현재 코드보다 낮으면 기동 시 적용된다. 높으면 그 버전의 코드를 설치한다(07 5절 6번).
6. `devserver admin dispatch pause`로 배정을 멈춘 상태로 만든 뒤 `sudo systemctl start devserver`.
7. 7.3절의 대조를 끝내고 화면에서 배정을 다시 켠다.

**B. 새 호스트 (디스크 고장)**

1. Step 15의 설치 절차로 도구·서버를 설치한다(서버는 시작하지 않는다).
2. 수동 보관한 `server.env`·`claude.env`·`keys/`·`master.key`를 `/home/hennylim/.config/devserver/`에 두고 폴더 700, 파일 600으로 설정한다(SEC-29).
3. A의 3~4로 DB를 복원하고 `attachments/`, `artifacts/`를 복사한다.
4. 프로젝트 폴더를 DB에 저장된 경로에 `git clone`(또는 `git clone <bundle>`)한다.
5. `gh auth login`, `claude setup-token`, DNS·Caddy를 설정한다.
6. A의 6~7을 수행한다.

`master.key`를 잃었으면 DB 비밀값을 다시 입력하고 `devserver admin reset-2fa`를 실행한다(SEC-30).

### 7.3 복구 후 대조

DB가 과거 시점으로 돌아가므로 서버는 배정 재개 전에 다음을 처리한다.

- `running` run·작업은 02 8.3절의 복구 절차로 `interrupted` 처리한다.
- 각 프로젝트의 Git 이력을 SY-5·SY-6으로 다시 색인한다.
- push·태그·Play 업로드가 걸린 티켓은 원격 상태를 조회해 이미 반영된 단계를 다시 실행하지 않는다. 확인할 수 없으면 `action` 상태로 관리자에게 묻는다.
- 백업 시각 이후의 티켓·코멘트는 복구되지 않는다는 점을 시스템 알림에 백업 시각과 함께 남긴다.

`devserver admin dispatch pause|resume`, `devserver admin backup`, `devserver admin restore-check <파일>`(임시 위치에 풀어 `integrity_check`와 행 수 확인)을 호스트 CLI에 둔다. 분기마다 1회 `restore-check`와 절차 A의 연습을 한다.

## 8. 다른 문서에 반영할 항목

| 대상 | 추가 내용 |
|---|---|
| `spec/02-architecture.md` | `logs/server/`의 파일 구성, systemd `Type=notify`·`NotifyAccess=all`·`WatchdogSec=60`, `backups/` |
| `spec/requirements/03-projects.md` | 전역 설정 `logs.runRetentionDays`, `logs.serverRetentionDays`, `logs.maxTotalGb`, `backup.dir`, `backup.externalDir`(`backup.*` 변경은 SEC-34의 재인증 대상) |
| `spec/design/07-data-model.md` | `server_state.disk_blocked`, 정상 종료 표시·마지막 `bootId`, 마지막 백업 결과. 시스템 알림은 `notifications.project_id`·`ticket_id`가 `NULL` |
| `spec/design/08-agent-engine.md` | 배정 조건에 `disk_blocked` 추가, run 로그 크기 상한(3.1절) |
| `spec/operations/11-security.md` | 감사 `action` `system.backup`, `system.log_download`, `system.log_purge`, `system.log_level` |
| `spec/design/12-api.md` | `POST /client-errors`, 3.3절의 API, `GET·POST /system/backups`, `X-Request-ID` 헤더, `SystemStatus`에 `disk`, `lastBackup` |
| `spec/design/13-ui-ux.md` | 시스템 화면의 서버 로그·백업·디스크 영역, "장애 티켓 만들기", "진단 내려받기", 오류 알림의 `requestId` |
| `spec/operations/15-deployment-migration.md` | watchdog 설정, journald 한도, 외부 백업 위치, 수동 비밀 백업, 외부 감시(선택), 복구 CLI |
