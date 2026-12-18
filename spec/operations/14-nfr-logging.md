# 14. 비기능 요구사항: 로깅, 모니터링, 성능, 백업

이 문서는 문제의 원인을 추적해 고칠 수 있게 하는 로깅과 모니터링·성능·가용성·백업의 비기능 요구(`NFR-N`)를 정의한다. 용어와 ID는 `spec/01-overview.md`, 경로·프로세스 모델은 `spec/02-architecture.md`, 테이블은 `spec/design/07-data-model.md`, run·재시도·한도는 `spec/design/08-agent-engine.md`, 마스킹·감사 로그·비밀값은 `spec/operations/11-security.md`(`SEC-N`)를 따른다. API 형식은 `spec/design/12-api.md`, 화면은 `spec/design/13-ui-ux.md`다. 병렬 실행·자원 판정은 `spec/design/19-scheduling-resources.md`, 디스크 정리는 `spec/operations/20-disk-cleanup.md`, 자가 장애·운영 반영은 `spec/operations/21-self-healing.md`가 동작의 단일 출처이며, 이 문서는 그 동작의 로그·알림·비기능 목표를 정한다. 원문 항목 R17, R17.1과 R21~R24의 로깅·비기능 부분을 다룬다.

설치·systemd 설정 절차(15)와 시험 구성(17)은 각 담당 문서가 정의한다.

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
| LOG-9 | 서버 밖 프로세스 | `devserver-updater`(단계·결과·빌드 출력), `devserver-monitor`(점검 실패·알림), `devserver-rootd`(받은 요청·거부) | `systemd` journal(`journalctl -u <unit>`). 반영 단계 상태는 `<dataRoot>/update/status.json` | `self_updates`(`step`·`result`·`failure_summary`) |

**git 기록 규칙**: 티켓 작업에 속한 상태 변경 명령(`worktree add/remove`, `commit`, `merge`, `push`, `fetch`, `tag`, `update-ref`, `gh repo create`)은 `command_runs` 1행과 출력 파일 1개를 남긴다. 조회 명령(`status`, `diff`, `log`, `ls-remote`, `rev-parse`)은 LOG-1에 `debug`로 남기고, 실패하면 `warn`으로 stderr 앞 4KB를 담는다. 작업(`jobs`)이 없는 git 동작(외부 변경 동기화 등)은 LOG-1에 `info`로 남긴다.

**프론트 오류 수집**: `POST /api/v1/client-errors`(로그인·CSRF 필요, SEC-12)로 보낸다(본문 항목·크기·빈도 제한은 12 11.3절, 초과하면 `429`). 오프라인·로그인 전 오류는 브라우저에 최근 20건을 두었다가 로그인 후 보낸다. 입력란의 값과 URL 쿼리 문자열은 담지 않는다.

## 2. 형식, 상관관계 ID, 레벨, 마스킹

### 2.1 구조화 필드

서버가 쓰는 LOG-1·2·8은 `pino`의 JSON Lines다. 한 줄이 한 사건이며 최대 16KB(초과분은 자르고 `truncated: true`)다.

| 필드 | 형식 | 포함 조건 |
|---|---|---|
| `time` | epoch 밀리초(UTC) | 항상 |
| `level` | `fatal`·`error`·`warn`·`info`·`debug` | 항상 |
| `event` | `영역.동작` 고정 문자열(예: `job.dispatched`, `run.finished`, `http.request`, `git.failed`) | 항상 |
| `msg` | 한국어 설명 1문장 | 항상 |
| `module` | `http`·`queue`·`engine`·`workflows`·`adapters`·`db`·`resources`·`cleanup`·`selfheal`·`update` | 항상 |
| `appVersion`, `bootId` | 서버 버전, 기동마다 새 ULID | 항상 |
| `requestId` | ULID. API 오류 응답의 `error.requestId`와 같은 값 | HTTP 요청 처리 중 |
| `projectId`, `projectSlug` | ULID, `slug` | 프로젝트 대상 |
| `ticketId`, `ticketKey` | ULID, 예: `SHOP-12` | 티켓 대상 |
| `jobId`, `runId`, `commandRunId` | ULID | 작업·run·명령 처리 중 |
| `sessionId` | `claude` 세션 UUID | run 처리 중 |
| `cleanupRunId`, `cleanupItemId` | ULID(`cleanup_runs`·`cleanup_items`) | 디스크 정리 중 |
| `incidentId`, `fingerprint` | ULID, 지문 SHA-256 64자리 | 자가 장애 처리 중 |
| `updateId` | `self_updates.id`(= `request.json`의 요청 ID) | 운영 반영 중 |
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
| 정리 회차 → 항목 | 회차의 모든 줄에 `cleanupRunId`, 항목 줄에 `cleanupItemId`를 더한다. |
| 오류 → 티켓 → 반영 | `incident.recorded`에 `incidentId`·`fingerprint`와 원인의 `requestId`·`jobId`를, 티켓이 정해지면 `ticketKey`를 담는다. 반영 줄은 `updateId`·`ticketKey`를 담고, updater는 journal 각 줄 앞에 `updateId`를 쓴다. |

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

대상과 패턴은 **SEC-32**가 원본이며 LOG-1~8과 감사 로그에 **쓰기 전에** 적용한다. 이 문서의 추가 규칙은 다음과 같다.

- LOG-2는 요청·응답 본문과 `Authorization`, `Cookie`, `X-CSRF-Token` 헤더를 남기지 않는다. 쿼리 문자열은 키만 남긴다.
- 스트림 출력은 줄 단위로 마스킹한다. 여러 줄의 개인키 블록은 `BEGIN`부터 `END`(최대 200줄)까지 모아 `***` 1줄로 바꾼다.
- LOG-9의 프로세스는 `server.env`·키의 값, 환경 변수, 요청 본문을 출력하지 않는다. updater의 빌드·시험 기동은 비밀값이 보이지 않는 샌드박스에서 실행하고(SEC-41), `devserver-monitor`가 알림에 담는 `fatal` 줄은 마스킹본이다(21 9절).
- 마스킹 중 오류가 나면 그 줄을 `[마스킹 실패로 생략]`으로 바꾼다. 원문을 쓰지 않는다.

### 2.5 병렬 실행·디스크 정리·자가 장애 이벤트

모두 LOG-1에 남긴다. 표의 필드는 2.1절의 공통 필드에 더하는 값이다. 상태가 바뀐 이유를 DB 조회 없이 알 수 있도록 판정에 쓴 **측정값과 기준값**을 함께 적는다.

| `event` | 레벨 | 시점 | 추가 필드 |
|---|---|---|---|
| `job.dispatched` | `info` | 배정·재개 | `kind`, `resumed`, `memGiB`(`M`), `effMemGiB`(`E`), `load`(`L`), `diskGb`(`D`), `aiSlots`·`buildSlots`(`실행/상한`), `minGuarantee`(19 8.3절 적용 여부) |
| `job.blocked` | `debug` | 시작을 미룬 사유가 바뀔 때만(5초마다 반복하지 않음) | `blockedBy`(19 10절, 20 7.2절), `blockingTicketKey`, `files`(전환 전 데이터의 `file_overlap`만, 최대 10개) |
| `job.paused` | `warn` | 자원 일시정지 | `cause`(`memory`·`load`·`disk`·`emergency`), `value`, `threshold`, `stage`(`claude`·`verify`·`command`), `pauseCount`, `candidates`(후보 티켓키를 19 7.1절 순서로) |
| `job.resumed`, `job.promoted` | `info` | 재개, 장기 대기 승격 | `pausedMs`, `pauseCount` |
| `resource.sample_failed` | `warn` | 표본 읽기 실패(19 5절) | `source` |
| `resource.disk_blocked`, `resource.disk_unblocked` | `warn`·`info` | 배정 중단·해제 | `diskGb`, `threshold` |
| `merge.sub_finished` | `info`(실패는 `warn`) | `merge_sub`(전환 전 하위 티켓) 종료 | `result`(`merged`·`conflict`·`verify_failed`), `files`(최대 10개), `autoFixCount` |
| `cleanup.started`, `cleanup.finished` | `info` | 회차 시작·종료 | `trigger`, `startFreeGb`, `targetGb`, `endFreeGb`, `freedBytes`, `result`, `deleted`·`skipped`·`failed` 건수 |
| `cleanup.item_deleted` | `info` | 항목 삭제 완료(자동·승인) | `rule`(`A1`~`A8` 또는 후보 분류), `path`, `sizeBytes`, `freeGbAfter`, `approvedBy` |
| `cleanup.item_skipped` | `info` | 항목 건너뜀 | `rule`, `path`, `reason`(예: `사용 중(java, PID 4123)`) |
| `cleanup.item_failed` | `warn` | 삭제 실패 | `rule`, `path`, `err` |
| `incident.recorded` | `warn` | 장애 감지 1건 | `detector`, `errorClass`, `fingerprint`, `disposition`(`created`·`merged`·`suppressed`·`recorded`), `severity`, `importance`, `occurrences` |
| `incident.grade_changed` | `info` | 등급 변경 | `from`, `to`, `by`(`server`·`ai`·`admin`) |
| `update.evaluated` | `info` | 21 7.1절 판정 | `fromCommit`, `toCommit`, `failedConditions`(예: `["AA-3"]`, 통과면 `[]`), `applyState` |
| `update.step` | `info`(실패는 `error`) | 21 8.2절 단계 종료. 서버가 `status.json`을 읽어 기록 | `step`(1~10), `ok`, `durationMs`, `reason` |
| `update.finished` | `info`(`rolled_back`·`failed`는 `error`) | 반영 종료 | `result`, `tag`, `hasMigration`, `failureSummary` |

- 같은 지문의 `incident.recorded`는 분당 10줄까지만 쓰고 나머지는 1분 뒤 `omitted` 건수 1줄로 요약한다(`incidents` 행은 모두 저장).
- `update.*`·`selfheal` 모듈의 로깅 실패나 `error` 줄은 DET-1의 감지 입력이 아니다. 감지 입력은 던져진 예외다(21 3절).
- 삭제의 영구 기록은 `cleanup_items`(365일)와 감사 로그 `cleanup.delete`이고, LOG-1 줄은 원인 분석용이다.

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
| `systemd` journal(LOG-9 포함) | journald | journald | 호스트 설정 | 서버는 `fatal`·`error`와 기동·종료 줄만 stdout으로도 낸다. 디스크 정리 A4는 최근 14일을 남기고 줄인다(20 4절) |

- 보존 기간 기준 시각은 run·명령의 `ended_at`이다. 파일을 지워도 DB 행은 남기고 API는 `410 log_expired`를 준다(07 6절, 12 11.1절).
- 전역 설정 `logs.runRetentionDays`(7~365, 기본 90)와 `logs.serverRetentionDays`(7~180, 기본 30)로 바꿀 수 있다.
- 로그 파일 권한은 600, 폴더는 700이다. AI 샌드박스에서는 접근할 수 없다(11 5.2절).

### 3.2 디스크 한도

두 한도는 따로 동작한다. **로그 합계 한도**는 이 문서가 처리하고, **파일시스템 여유 공간**이 부족할 때의 파일 삭제는 `spec/operations/20-disk-cleanup.md`가 처리한다. `D`는 19 5절의 여유 공간(`dataRoot`와 프로젝트 폴더의 파일시스템 중 가장 작은 값)이다.

| 조건 | 동작 | 단일 출처 |
|---|---|---|
| `<dataRoot>/logs/` 합계가 `logs.maxTotalGb`(기본 10GB, 1~100)의 80% 초과 | `warn` 로그, 시스템 화면 경고 | 이 문서 |
| 합계가 `logs.maxTotalGb` 초과 | 보존 기간 안이라도 종료된 티켓의 run·명령 로그를 오래된 것부터 지워 80%까지 줄인다. 그다음 서버·접근 로그를 최근 7일까지 줄인다. 지운 건수를 감사 로그에 남긴다. | 이 문서 |
| `D` < 15GB(`cleanup.startGb`) | 시스템 화면 경고, **정리 회차 시작**(목표 20GB), 회차 결과 알림(5.2절) | 20 2절 |
| `D` < 5GB | 새 작업 배정 중단(`server_state.disk_blocked`), 알림. 6GB 이상이 되면 자동 해제 | 19 6.1절, 20 8.3절 |
| `D` < 2GB | 실행 중 작업 일시정지(`merge`·`version`·`deploy` 등 정지 금지 작업 제외). 6GB 이상이면 자동 재개 | 19 7·8절 |

- 정리 회차의 A1(서버 로그)은 3.1절의 일일 정리를 앞당겨 실행할 뿐이다. 디스크가 부족해도 보존 기간을 줄이지 않고 미종료 티켓의 로그와 감사 로그를 지우지 않는다.
- `ENOSPC`로 삭제 기록을 쓸 수 없을 때를 위한 예약 파일(`<dataRoot>/cleanup-reserve`, 200MB)은 20 8.2절을 따른다.

### 3.3 화면 조회와 다운로드

- run·명령·감사 로그는 12 11.1절의 API와 13 5.16절의 화면(S-19, S-20)을 쓴다. gzip 파일은 서버가 풀어서 준다.
- **서버 로그의 웹 조회를 요구로 한다**(터미널 없이 원인을 찾기 위해, KPI-2). 시스템 화면(S-24)에 "서버 로그" 영역을 둔다. 로그 조회·내려받기·진단 묶음·로그 수준 변경 API는 12 11.3절이 정의한다.

화면의 오류 알림에는 `requestId`를 표시하고, 누르면 복사한다.

### 3.4 진단 묶음

티켓 상세의 "진단 내려받기"는 다음을 zip 1개(최대 100MB, 넘으면 오래된 run의 `stream.jsonl`부터 제외하고 `manifest.json`에 기록)로 만든다: 티켓·상태 이력·코멘트(JSON), 작업·run·명령 행, 마지막 5개 run과 실패한 run의 로그, 해당 `ticketId`의 서버 로그 줄, 서버 버전·도구 버전. 자가 장애 티켓이면 `incidents`·`self_updates` 행과 해당 `fingerprint`·`updateId`의 서버 로그 줄을 더한다(journal은 넣지 않음). 모든 내용은 마스킹된 저장본이며 비밀 파일·첨부·소스는 넣지 않는다.

### 3.5 장애 티켓 생성 연계

장애 티켓이 생기는 경로는 두 가지다. 어느 경우에도 AI는 티켓을 만들 수 없다(04 2.1절).

| 대상 | 생성 방법 |
|---|---|
| 서버 자신의 운영 오류 | **서버 코드가 자동 생성**한다(감지 후 60초 이내, 기본 프로젝트). 감지 대상·제외 대상·지문 병합·상한·등급·반영은 `spec/operations/21-self-healing.md` 3~8절 |
| 대상 프로젝트의 실패(run·검증·시험·빌드·머지·배포) | 자동 생성하지 않는다(21 3.2절). 관리자가 아래 버튼으로 만든다 |

**관리자 버튼 "장애 티켓 만들기"**

1. 실패한 run·명령, 실패 코멘트, 서버 로그의 `error` 줄에 둔다.
2. 누르면 `issue` 티켓 생성 화면이 다음 값으로 채워진다. 제목: `[장애] <원인 1줄, 80자 이내>`. 설명: 발생 시각, 원본 티켓키, `runId`/`commandRunId`/`requestId`, 종료 코드, `failure_summary`, 로그 마지막 50줄(마스킹본). 관계: 원본 티켓이 같은 프로젝트면 `relates`.
3. 관리자가 확인·수정 후 저장하면 `POST /projects/{project}/tickets`(`spec/design/12-api.md`)로 생성하고 이슈 워크플로우를 따른다.
4. 프로젝트가 없는 서버 로그 줄(자동 생성에서 제외된 설정·외부 오류 등)은 기본 프로젝트를 대상으로 채운다. 버튼으로 만든 티켓은 `origin=admin`의 일반 티켓이며 등급·자동 반영을 적용하지 않는다(21 2절).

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

아래 4.7~4.9의 예는 LOG-1의 줄에서 공통 필드를 줄인 것이다. `time`은 `HH:MM:SS`로 바꿔 적었다. DB를 보지 않고 로그만으로 원인과 결과가 이어져야 한다.

### 4.7 티켓이 멈췄다가 이어짐 (배정·정지 판단)

`grep '"ticketKey":"SHOP-15"' server-20261212.jsonl`

```text
01:00:00 job.dispatched  kind=implement resumed=false memGiB=5.2 effMemGiB=3.7 load=0.41 diskGb=31 aiSlots=2/2
01:03:15 job.paused      cause=memory value=1.2 threshold=1.5 stage=claude pauseCount=1 candidates=["SHOP-15","SHOP-12"]
01:15:40 job.dispatched  kind=implement resumed=true memGiB=5.6 effMemGiB=5.6 load=0.22 diskGb=31 aiSlots=2/2
01:15:40 job.resumed     pausedMs=745000 pauseCount=1
```

해석: 가용 메모리가 1.2GiB(기준 1.5)여서 후보 1순위인 `SHOP-15`가 멈췄고 12분 25초 뒤 자동 재개했다. 시작을 못 하는 티켓은 로그 수준을 `debug`로 올려 `job.blocked`의 `blockedBy`를 본다.

### 4.8 파일이 사라짐 (디스크 정리)

`grep '"path":"/home/hennylim/.gradle/caches"' server-*.jsonl`로 항목 줄을 찾고, 그 `cleanupRunId`로 회차 전체를 본다.

```text
02:00:05 cleanup.started       cleanupRunId=01JC1.. trigger=auto startFreeGb=12.0 targetGb=20
02:00:09 cleanup.item_skipped  cleanupRunId=01JC1.. rule=A8 path=/home/hennylim/project/shop-app/build reason=진행 중 프로젝트 SHOP
02:01:30 cleanup.item_deleted  cleanupRunId=01JC1.. rule=A6 path=/home/hennylim/.gradle/caches sizeBytes=9663676416 freeGbAfter=24.0
02:01:30 cleanup.finished      cleanupRunId=01JC1.. endFreeGb=24.0 result=target_reached deleted=6 skipped=3 failed=0
```

해석: `approvedBy`가 없으므로 허용 목록 A6에 의한 자동 삭제이며 다음 빌드에서 다시 받는다. 감사 로그 `cleanup.delete`에도 같은 항목이 있다.

### 4.9 서버 오류가 수정·반영되기까지 (오류 지문·운영 반영)

화면의 `requestId`로 `incident.recorded`를 찾고, 그 `ticketKey`와 `updateId`를 따라간다.

```text
03:00:00 http.request          requestId=01JD0.. status=500 path=/api/v1/dashboard
03:00:01 incident.recorded     requestId=01JD0.. detector=DET-1 errorClass=InternalError fingerprint=9f2c.. disposition=created severity=S3 importance=I3 ticketKey=DEV-41
03:40:12 update.evaluated      ticketKey=DEV-41 fromCommit=a1b2c3d toCommit=e4f5a6b failedConditions=[] applyState=queued
03:46:02 update.step           updateId=01JD3.. step=2 ok=true durationMs=212000
03:49:30 update.step           updateId=01JD3.. step=7 ok=false reason=120초 안에 /healthz 응답 없음
03:50:05 update.finished       updateId=01JD3.. result=rolled_back tag=devserver-v1.4.3
```

`update.step`의 빌드 출력과 재기동 사이의 상세는 `journalctl -u devserver-updater`(LOG-9)와 `<dataRoot>/update/status.json`을 본다. 서버가 뜨지 않으면 `journalctl -u devserver-monitor`를 본다(21 9절).

## 5. 상태 점검과 알림

### 5.1 상태 점검

| 점검 | 주기 | 통과 기준 | 실패 시 |
|---|---|---|---|
| `GET /healthz` | 외부 감시가 호출 | DB `SELECT 1` 성공, 이벤트 루프 지연 1초 미만 → `200 ok`, 아니면 `503`. 본문에 상세를 담지 않음(SEC-9) | `503`과 `error` 로그 |
| systemd watchdog | 서버가 20초마다 통지, `WatchdogSec=60` | 이벤트 루프가 응답 | 프로세스 재시작 |
| 도구·로그인(`claude`, `gh`, `git`, JDK, Flutter, `bundletool`) | 기동 시, 24시간마다, "다시 확인" | 실행 파일·버전·로그인 정상 | `SystemStatus.tools`, `claude`면 `ai_blocked`(08 7.4절) |
| 샌드박스 자가 점검 | 11 5.5절 | 11 5.5절 | SEC-22의 처리 |
| 자원(메모리·부하·디스크 여유) | 5초마다(19 5절) | 19 6.1절의 임계값 | 배정 보류·일시정지, 디스크는 3.2절 |
| 로그 합계 | 5분마다 | 3.2절 | 3.2절 |
| 자가 장애 감지용 상태 점검 | 60초마다 | `/healthz`와 같은 검사 | 연속 3회 실패면 DET-4(21 3.1절) |
| `devserver-monitor.timer`(선택 설치) | 1분마다 | `127.0.0.1:8720/healthz` | 연속 3회 실패면 Slack 알림(21 9절) |
| 업데이트·권한 도우미 설치 상태 | 기동 시, "다시 확인" | unit·소켓 응답 | 시스템 화면에 `updater`·`rootd` 상태와 설치 안내 |
| DB 무결성 `PRAGMA quick_check` | 매일 백업 직전 | `ok` | `action_required` 알림, 그 백업을 `-corrupt` 접미로 저장하고 기존 백업은 지우지 않음 |
| 인증서 만료 | 24시간마다 `dev.devcarrot26.com` 확인 | 남은 기간 14일 이상 | `action_required` 알림 |

서버 전체가 중단되면 서버는 알릴 수 없다(`devserver-monitor`가 알릴 수 있는 범위와 한계는 21 9절). 설치 가이드(15)에서 외부 감시 서비스가 `https://dev.devcarrot26.com/healthz`를 5분마다 확인하도록 권장한다(선택).

### 5.2 알림

채널·재시도는 04 11절을 따른다(Slack은 발송 전용). 티켓이 없는 시스템 알림은 `ticket_id` 없이 저장하고, 같은 원인은 `dedupe_key=system:<원인>:<UTC날짜>`로 하루 1회만 보낸다. 사건별 채널 전체 표는 04 11.2절이 원본이다.

| 원인 | 조건 | `notifications.event` | 앱 내 / 웹 푸시 / Slack | 빈도 |
|---|---|---|---|---|
| 디스크 정리 결과, 승인 후보 있음 | 3.2절 15GB 미만, 20 8.3절 | `action_required` | O / O / O | 하루 1회. 15GB 이상 확보하면 아래 완료 알림만 |
| 디스크 정리 완료(15GB 이상 확보) | 20 8.3절 | `cleanup_done` | X / X / O | 회차당 1회 |
| 디스크 부족, 배정 중단 | `D` < 5GB | `action_required` | O / O / O | 하루 1회(`system:disk_blocked:<날짜>`) |
| 자원 일시정지·재개 | 19 7·8절 | `resource_paused`·`resource_resumed` | X / X / O | 사건마다 |
| 자원 때문에 60분째 대기 | 19 8.2절 | `action_required` | O / O / O | 대기당 1회 |
| `ai_blocked`, 샌드박스 점검 실패 | 08 7.4절, SEC-22 | `action_required` | O / O / O | 발생 시 1회 |
| 백업 실패 | 7절 백업 1회 실패 | `action_required` | O / O / O | 하루 1회 |
| 인증서·DB 무결성 | 5.1절 | `action_required` | O / O / O | 하루 1회 |
| 자가 장애 발생·등급 상향 | 21 5.3절 | `incident` | O / O / O (`low`는 앱 내만) | 등급별 재알림 |
| 자가 장애 티켓 상한 도달 | 21 4.3절 | `incident` | O / O / O | 24시간 1회 |
| 반영 완료·롤백·실패 | 21 8.4절 | `apply_result` | 04 11.2절 | 반영당 1회 |

- "비정상 재시작"과 "서버 오류 급증"은 별도 시스템 알림을 보내지 않는다. DET-2·DET-5의 자가 장애 알림이 대신한다. `selfHeal.enabled=false`이거나 기본 프로젝트가 `setup`이면 `incidents`에 기록하고 21 2절·8.5절의 알림만 보낸다.
- 반영 승인 요청은 `approval_request`이며 채널은 04 11.2절을 따른다.

## 6. 비기능 요구사항

기준 부하: 관리자 1명, 동시 접속 기기 5대, 프로젝트 50개, 티켓 10,000개, 코멘트 200,000개, run 20,000개. 측정 환경은 현재 호스트(CPU 12스레드, 메모리 12GiB, NVMe)이며 **병렬 부하**, 즉 서로 다른 티켓의 AI run 2개(`maxConcurrentRuns=2`)와 빌드 명령 1개(`maxConcurrentBuilds=1`)가 동시에 실행 중이고 SSE 연결 5개가 열린 상태다. 응답 시간은 서버 처리 시간(LOG-2의 `durationMs`) 기준이다.

### 6.1 로깅·추적

| ID | 요구 | 수치 목표 | 확인 방법 |
|---|---|---|---|
| NFR-1 | 실패한 run의 추적 정보를 보존한다(KPI-7). | 프롬프트·출력·종료 코드·검증 결과·commit 해시 100%, 보존 기간 내 | 실패 주입 시험 |
| NFR-2 | 로그는 상관관계 ID로 이어진다. | 작업 처리 중 서버 로그의 `jobId`·`ticketId` 포함 100%, `500` 응답의 `requestId` 조회 가능 100% | 통합 시험 |
| NFR-3 | 비밀값 원문이 로그에 남지 않는다. | SEC-32 시험 토큰 검색 결과 0건 | LOG-1~9·감사 로그 전수 검색 |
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

### 6.4 병렬 실행·디스크 정리·자가 장애

| ID | 요구 | 수치 목표 | 확인 방법 |
|---|---|---|---|
| NFR-22 | 병렬 실행 중에도 웹이 응답한다. | 병렬 부하에서 NFR-7·8·10 충족, 자원 표본(5초)의 누락 1% 이하(1시간) | 병렬 부하 시험, `resource.sample_failed`·표본 시각 |
| NFR-23 | 자원 부족 시 제때 멈춘다(KPI-8). | 일시정지 조건 충족(연속 횟수 포함)에서 `job.paused`까지 5초 이내, 프로세스 종료까지 25초 이내. `merge`·`deploy` 중단 0건 | 측정값 주입 시험 |
| NFR-24 | 회복되면 사람 조작 없이 재개한다. | 재개 조건 충족 후 첫 작업 재개 35초 이내, 일시정지로 늘어난 `retry_count` 0 | 같음 |
| NFR-25 | 정리가 진행 중 작업에 영향을 주지 않는다(KPI-9). | 보호 대상·허용 목록 밖 자동 삭제 0건, 정리 때문에 실패한 run 0건, 정리 중 NFR-7 충족 | 20 9절 시나리오 |
| NFR-26 | 장애를 빨리 알린다(KPI-10). | 감지부터 알림 발송까지 60초 이내 100%(외부 서비스 장애 제외) | `incidents.occurred_at`과 `notifications` 발송 시각 차 |
| NFR-27 | 운영 반영의 중단이 짧다. | 전환부터 `/healthz` `ok`까지 120초 이내, 실패 시 롤백 완료까지 점검 실패 후 5분 이내(DB 복원 포함) | `update.step` 시각, 실패 버전 주입 시험 |
| NFR-28 | 새 기능의 동작을 로그만으로 추적할 수 있다. | 일시정지·삭제·장애·반영 사건의 2.5절 이벤트 기록 100%, 4.7~4.9의 추적이 DB 조회 없이 가능 | 통합 시험 |

- 운영 반영의 계획된 재시작은 NFR-15의 중단 시간에서 제외하지 않는다. 롤백까지 간 중단도 포함한다.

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

- 백업하지 않는 것: run·서버 로그, `update/`(21 8절의 요청·상태 파일), `cleanup-reserve`, `worktrees/`(미커밋 변경 포함), `cache/`, `claude-config/`(세션을 잃으면 08 4.4절에 따라 새 세션), 휴지통.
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

1. 15의 설치 절차로 도구·서버를 설치한다(서버는 시작하지 않는다).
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

`devserver admin dispatch pause|resume`, `devserver admin backup`, `devserver admin restore-check <파일>`(임시 위치에 풀어 `integrity_check`와 행 수 확인)을 호스트 CLI에 둔다. 설치용 `devserver init`·`devserver check`와 `devserver admin dispatch status`도 같은 CLI이며, `dispatch pause`는 서버가 중지된 상태에서도 동작한다(15). 분기마다 1회 `restore-check`와 절차 A의 연습을 한다.
