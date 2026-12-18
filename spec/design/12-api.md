# 12. REST API 및 실시간 이벤트 설계

이 문서는 프론트엔드(PWA)와 백엔드가 병행 개발할 수 있는 API 계약을 정의한다. 용어와 ID는 `spec/01-overview.md`, 프로세스 구조는 `spec/02-architecture.md`, 기능은 `spec/requirements/03-projects.md`~`06-spec-docs.md`(`FR-PRJ`·`FR-TKT`·`FR-WF`·`FR-SPEC`), 필드·상태 값은 `spec/design/07-data-model.md`, 실행·Git·배포는 `spec/design/08-agent-engine.md`~`10-release-deploy.md`, 인증·보안(`SEC-N`)은 `spec/operations/11-security.md`, 페르소나는 `spec/design/18-agent-personas.md`, 병렬·자원은 `spec/design/19-scheduling-resources.md`, 디스크 정리는 `spec/operations/20-disk-cleanup.md`, 자가 장애·운영 반영은 `spec/operations/21-self-healing.md`를 따른다.

화면 배치(Step 13), 로그 보존 기간·서버 로그(Step 14)는 각 담당 문서가 정의한다. 요청·응답의 원본 정의는 `packages/shared/src/`의 Zod 스키마 1벌이며 서버 검증과 웹의 타입이 함께 쓴다. 이 문서와 스키마는 같은 commit에서 바꾼다.

## 1. 공통 규칙

### 1.1 형식

| 항목 | 규칙 |
|---|---|
| 기본 경로 | `/api/v1`. 이 문서의 경로는 모두 이 뒤에 붙는다. 호환이 깨지는 변경만 `/api/v2`로 올리고, 필드 추가는 `v1`에서 한다. 클라이언트는 모르는 필드·이벤트 유형을 무시한다. |
| 본문 | `application/json; charset=utf-8`. 파일이 있는 요청만 `multipart/form-data`(JSON 부분 `payload` + 파일 부분 `files`) |
| 이름 | JSON 필드는 `camelCase`로 DB 열과 대응한다(`waiting_for` ↔ `waitingFor`). `_json` 열은 접미어를 뗀다(`criteria_json` → `criteria`). |
| ID·시각 | ID는 ULID 문자열. 시각은 UTC epoch **밀리초 정수**(`createdAt`). 표시 시간대 변환은 클라이언트가 한다. |
| 값 없음 | 필드를 생략하지 않고 `null`로 보낸다. |
| 경로 변수 | `{project}`는 프로젝트 ID 또는 `slug`, `{ticket}`은 티켓 ID 또는 티켓키(대소문자 무시). `slug`·티켓키는 `slugReleased=1`인 프로젝트를 제외하고 찾는다. 그 밖의 `{id}`는 ID |
| 장시간 작업 | AI·Git·빌드·배포를 시작하는 요청은 `202`와 `{ "jobId": "...", "ticketId": "..." }`를 즉시 반환하고 결과는 이벤트(10절)로 알린다. 작업(`jobs`)을 만들지 않는 즉시 처리는 `200`·`201`·`204`. 티켓이 없는 시스템 작업(디스크 정리)은 `202`와 `{ "cleanupRunId": "..." }`를 반환한다(11.5절). |

### 1.2 인증과 권한

| 권한 표기 | 조건 |
|---|---|
| `공개` | 세션 없이 호출. 로그인 API, 정적 파일, `GET /healthz`(`/api/v1` 밖, 본문 `ok`)뿐이다(SEC-9). |
| `관리자` | 유효한 `__Host-ds_session` 쿠키(SEC-3). `GET`·`HEAD` 외에는 `Origin` 일치와 `X-CSRF-Token` 헤더가 필요하다(SEC-12). |
| `재인증` | `관리자` + 최근 10분 안의 `POST /auth/reauth`(SEC-8). 아니면 `403 reauth_required`이고 아무것도 바꾸지 않는다. |
| `재인증*` | 표에 적은 조건일 때만 `재인증`, 그 밖에는 `관리자` |

- 역할은 `admin` 1개다. AI와 `claude` 프로세스는 이 API를 호출하지 않는다(인증 수단을 주지 않는다).
- 관리자 계정이 없으면 모든 `/api/v1` 요청(로그인 제외)은 `503 setup_required`이며 `details`에 생성 명령 `devserver admin create`를 담는다(SEC-1). 로그인 요청도 같은 코드로 응답한다.
- 모든 응답에 서버가 만든 `X-Request-ID` 헤더를 붙인다. 값은 오류 본문의 `requestId`와 같다(14).
- `Host`가 허용 값이 아니면 `421`(SEC-10). CORS 헤더는 보내지 않는다. 모든 API 응답은 `Cache-Control: no-store`(SEC-14).
- 세션당 분당 600회를 넘으면 `429 rate_limited`와 `Retry-After`(SEC-11).

### 1.3 오류 형식

```json
{
  "error": {
    "code": "state_conflict",
    "message": "티켓 상태가 바뀌어 실행하지 않았습니다.",
    "details": [ { "path": "expected.status", "message": "현재 상태: planning" } ],
    "current": { "status": "planning", "waitingFor": "none", "holdReason": null },
    "requestId": "01JA2M5T8QK3W9F0C7D1E4G6HB"
  }
}
```

`code`는 클라이언트 분기용 고정 값, `message`는 화면에 그대로 표시할 수 있는 한국어, `details`는 항목별 오류(없으면 `[]`), `current`는 `409`·`412`에서 최신 값(그 밖에는 `null`)이다. 내부 예외 문구·스택·절대 경로 밖의 서버 정보는 담지 않는다.

아래 **공통 오류**는 각 엔드포인트 표에 반복하지 않는다. 표의 "주요 오류"가 `—`인 엔드포인트는 공통 오류만 반환한다.

| HTTP | `code` | 상황 |
|---|---|---|
| 400 | `validation_failed` | 타입·길이·허용 값 위반. `details`에 항목별 오류를 모두 담고 일부만 저장하지 않는다. |
| 401 | `unauthenticated` | 세션 없음·만료·폐기 |
| 403 | `csrf_failed` / `reauth_required` | SEC-12 / SEC-8 |
| 404 | `not_found` | 대상 없음. `deleted` 프로젝트와 그 하위 자원 포함 |
| 409 | `project_read_only` | `archived` 프로젝트에 대한 쓰기(보관 해제·삭제는 예외) |
| 413 | `payload_too_large` | JSON 1MB, 파일 한도 초과 |
| 421·429 | `host_not_allowed` / `rate_limited` | 1.2절 |
| 500 | `internal_error` | `requestId`로 서버 로그를 찾는다. |
| 503 | `setup_required` | 관리자 계정 없음 |

동시 수정·멱등성 오류(`version_conflict`, `precondition_required`, `state_conflict`, `stale_target`, `idempotency_*`)는 1.5·1.6절에서 정의한다.

### 1.4 페이지네이션

- 목록은 커서 방식이다: `?limit=50&cursor=<불투명 문자열>` → `{ "items": [...], "nextCursor": "..." | null }`. `limit` 기본 50(04 8.2절), 최대 200. 범위 밖은 `400`.
- 커서는 정렬 키와 ID를 담으며 같은 필터·정렬에서만 유효하다. 다르면 `400 invalid_cursor`.
- 전체 건수는 필요한 곳(티켓 목록, 알림)에서만 `totalCount`로 함께 준다.
- 개수가 제한된 목록(설정, 마법사 단계, 하위 티켓 100개 이하, spec 트리, 세션)은 페이지 없이 `{ "items": [...] }`다.

### 1.5 동시 수정 제어

| 방식 | 대상 | 규칙 |
|---|---|---|
| `ETag`·`If-Match` | 프로젝트·티켓·코멘트의 `PATCH`·`DELETE`, 설정 `PATCH`, 릴리즈 입력 `PATCH`, 하위 티켓 순서 `PUT` | 단건 `GET`이 `ETag`를 준다. 프로젝트·티켓·릴리즈는 `"<updatedAt>"`, 코멘트는 `"<editedAt 또는 createdAt>"`, 설정은 해당 계층 행들의 SHA-256. 서버는 `updatedAt`을 항상 직전 값보다 크게 기록한다. 헤더가 없으면 `428 precondition_required`, 다르면 `412 version_conflict` + `current`. 목록 항목에도 같은 값을 `etag` 필드로 담는다. |
| 상태 확인 | 티켓 동작(5.3절) | 본문 `expected: { status, waitingFor, holdReason }`가 현재 값과 다르면 `409 state_conflict` |
| 대상 확인(SEC-34) | 승인(운영 반영 포함), 삭제, 브랜치 삭제, 출시 조절, 현재 내용 승인, 빌드 파일 확인, 정리 후보 승인, 등급 변경 | 확인한 대상(`slug`, commit·blob 해시, 버전, SHA-256, 비율, 반영의 `C`·`M`, 정리 후보의 크기·수정 시각·inode, 현재 등급)을 본문에 담는다. 현재 값과 다르면 `409 stale_target` |
| 첫 처리만 유효 | 답변, 승인·반려 | DB 조건부 갱신(07 3.5절). 늦은 답변은 6절, 처리된 승인은 `409 already_decided` |
| blob 비교 | spec 편집·복원 | 편집 시작 시의 `baseBlobSha`와 다르면 `409 edit_conflict`(8절) |

### 1.6 멱등성

- `Idempotency-Key: <UUID>` 헤더가 **필수**인 요청: 엔드포인트 표의 경로 뒤에 `ⓘ`를 붙인 것(생성, `202` 작업 시작, 승인·답변, 외부 시스템 변경). 없으면 `400 validation_failed`.
- 서버는 `(userId, key)`별로 메서드·경로·본문 해시와 응답(상태 코드, 본문)을 24시간 저장한다(`idempotency_keys`, 07 3.1절). 같은 키의 재요청은 저장한 응답을 `Idempotent-Replayed: true` 헤더와 함께 돌려주고 다시 실행하지 않는다.
- 같은 키로 다른 본문을 보내면 `422 idempotency_mismatch`, 첫 요청이 처리 중이면 `409 idempotency_in_progress`.
- 권한·검증 실패(4xx)는 저장하지 않는다. 클라이언트는 네트워크 오류로 재전송할 때만 같은 키를 쓴다.
- 비밀값을 응답하는 요청(2단계 인증 등록, 복구 코드)에는 적용하지 않는다.

## 2. 주요 스키마

필드 이름과 enum은 07 3절과 같다. 서버 내부 값(`pid`, `pgid`, `logDir`, `storedPath`, 해시된 토큰, 암호문)은 응답에 없다.

```ts
type ProjectStatus = 'setup' | 'active' | 'archived' | 'deleted';
type TicketType = 'new_dev' | 'issue' | 'enhancement' | 'release' | 'subtask' | 'setup';
type TicketStatus = 'open' | 'analyzing' | 'spec_writing' | 'spec_review' | 'spec_approval'
  | 'planning' | 'implementing' | 'documenting' | 'versioning' | 'building' | 'testing'
  | 'release_approval' | 'merging' | 'deploying' | 'manual_step' | 'done' | 'canceled';
type WaitingFor = 'none' | 'answer' | 'approval' | 'action' | 'limit' | 'resource';
type HoldReason = 'paused' | 'question_paused' | 'failed' | 'interrupted' | 'limit_exhausted'
  | 'step_limit' | 'plan_confirm' | 'request_changed' | 'dependency_canceled'
  | 'no_change_needed' | 'no_subtasks' | 'release_rework' | 'push_failed' | 'manual_step';
type Priority = 'urgent' | 'high' | 'medium' | 'low';
type Origin = 'admin' | 'plan' | 'system';
type Persona = 'requirements_analyst' | 'spec_writer' | 'architect' | 'impl_backend' | 'impl_frontend'
  | 'impl_database' | 'impl_system' | 'impl_network' | 'impl_general' | 'reviewer_tester'
  | 'tech_writer' | 'release_engineer';          // 18 2절
type Grade = 'critical' | 'high' | 'medium' | 'low';
type ApplyState = 'evaluating' | 'approval_waiting' | 'queued' | 'applying' | 'applied'
  | 'rolled_back' | 'failed' | 'rejected' | 'superseded';
type BlockedBy = 'dispatch_paused' | 'ai_blocked' | 'limit' | 'script_lock' | 'disk_blocked' | 'cleanup'
  | 'dependency' | 'parent_busy' | 'file_overlap' | 'resource' | 'slot' | 'build_slot' | 'merge_queue';
                                               // 표시 우선순위 순(19 10절, 20 7.2절)

interface Project {
  id: string; slug: string; ticketPrefix: string; name: string; description: string;
  stack: 'flutter' | 'android' | 'node' | 'other'; folderPath: string; status: ProjectStatus;
  createdVia: 'onboarding' | 'import' | 'system'; isSystem: boolean;   // 기본 프로젝트
  originUrl: string | null;
  githubOwner: string | null; githubRepo: string | null;
  checkResult: FolderCheck | null; checkedAt: number | null;
  lastSyncedCommit: string | null; syncedAt: number | null; syncError: string | null;
  lastActivityAt: number; archivedAt: number | null; createdAt: number; updatedAt: number;
  openTicketCount: number; waitingCount: number; runningCount: number;   // 집계
}
interface FolderCheck {                        // FR-PRJ-14
  folderExists: boolean; isGitRepo: boolean; defaultBranch: string | null;
  originUrl: string | null; uncommittedCount: number; scriptLocked: boolean;
}

interface TicketSummary {                      // 목록·칸반
  id: string; projectId: string; number: number; key: string; type: TicketType; title: string;
  status: TicketStatus; waitingFor: WaitingFor; holdReason: HoldReason | null;
  waitingSinceAt: number | null; priority: Priority; labels: string[];
  parentId: string | null; planOrder: number | null; running: boolean;
  progress: { done: number; total: number } | null;     // 취소 건 제외
  origin: Origin;
  persona: Persona | null;                     // tickets.persona. subtask의 담당 역할
  activePersona: Persona | null;               // 실행 중 AI 작업의 jobs.persona
  grade: Grade | null;                         // 자가 장애 티켓만
  applyState: ApplyState | null;               // 자가 장애 티켓의 done 이후
  blockedBy: BlockedBy | null;                 // 시작 전 대기 사유(Ticket.queue와 같음)
  createdAt: number; updatedAt: number; completedAt: number | null; etag: string;
}
interface Ticket extends TicketSummary {
  description: string; resolution: 'completed' | 'no_change' | 'canceled' | 'replanned' | 'parent_canceled' | null;
  stopAfterPlan: boolean; alwaysApproveSpec: boolean;
  specVerdict: 'change_needed' | 'no_change' | 'no_action' | null; specRejected: boolean;
  requestChangedAt: number | null; revertOfSha: string | null; createdBy: string | null;
  dependsOn: TicketRef[]; relates: TicketRef[]; childWaiting: boolean;   // "하위 대기"
  attachments: Attachment[];                                             // 설명의 첨부
  openDecision: DecisionRequest | null; pendingApproval: Approval | null;
  queue: { jobId: string; state: Job['state']; blockedBy: BlockedBy | null;
           blockedDetail: string | null } | null;   // 19 10절의 표시 문구. 예: "선행 SHOP-13 대기"
  pause: ResourcePause | null;                 // waitingFor='resource'일 때만
  changeFiles: string[] | null;                // subtask. 참고용 기록(착수 판정에 쓰지 않음, 19 3.1절)
  incident: IncidentInfo | null;               // 자가 장애 티켓만
  allowedActions: TicketAction[];              // 5.3절. 화면은 이 목록의 버튼만 활성화
}
interface ResourcePause {                      // jobs.pause_*(07 3.6절)
  cause: 'memory' | 'memory_emergency' | 'load' | 'disk';
  detail: { value: number; threshold: number } | null; stage: 'claude' | 'verify' | 'command';
  pausedAt: number; pauseCount: number; promotedAt: number | null;
}
interface IncidentInfo {                       // 21 4~7절
  fingerprint: string; fixGeneration: number;
  severity: 'S1' | 'S2' | 'S3' | 'S4'; importance: 'I1' | 'I2' | 'I3';
  grade: Grade; serverGrade: Grade; autoApplyBlocked: boolean; applyState: ApplyState | null;
  occurrenceCount: number; firstOccurredAt: number | null; lastOccurredAt: number | null;  // incidents 집계(90일)
  incidentRunCount: number;                    // 상한 15
  ackedAt: number | null; ackedBy: string | null; nextRealertAt: number | null;
}
interface TicketRef { id: string; key: string; title: string; status: TicketStatus; }

interface Comment {
  id: string; ticketId: string; author: 'admin' | 'ai' | 'system';
  kind: 'note' | 'progress' | 'question' | 'answer' | 'approval_request' | 'approval' | 'rejection' | 'error';
  body: string;                                // 삭제된 코멘트는 ''
  source: 'web' | 'server'; userId: string | null; runId: string | null;
  persona: Persona | null;                     // runId의 runs.persona("AI · 구현 BE" 표시)
  meta: Record<string, unknown> | null;
  editedAt: number | null; deletedAt: number | null; createdAt: number;
  attachments: Attachment[]; anchor: CommentAnchor | null;
  decisionRequestId: string | null; approvalId: string | null; etag: string;
}
interface CommentAnchor {
  path: string; commitSha: string; heading: string | null; lineStart: number | null;
  lineEnd: number | null; quote: string | null; resolvedAt: number | null; outdated: boolean;
}
interface Attachment {
  id: string; ticketId: string; commentId: string | null; fileName: string; mimeType: string;
  sizeBytes: number; sha256: string; deletedAt: number | null; createdAt: number;
}
interface DecisionRequest {
  id: string; ticketId: string; questionCommentId: string; answerCommentId: string | null;
  runId: string | null; mode: 'ask' | 'pause'; stage: string; summary: string;
  options: { no: number; text: string; recommended: boolean }[];
  state: 'open' | 'answered' | 'expired'; selectedOption: number | null;
  answeredAt: number | null; createdAt: number;
}
interface Approval {
  id: string; ticketId: string; kind: 'spec' | 'release' | 'apply';   // apply = 운영 반영
  state: 'pending' | 'approved' | 'rejected' | 'expired';
  requestCommentId: string; decisionCommentId: string | null; commitSha: string;
  baseCommitSha: string | null;                // apply: 실행 버전 C(commitSha는 머지 commit M)
  criteria: string[] | null;                   // ["APC-2", ...], apply는 불충족 ["AA-3", ...]
  returnStatus: 'implementing' | 'documenting' | null;
  versionName: string | null; artifactSha256: string | null;
  track: string | null; userFraction: number | null;           // 승격 승인
  documents: { path: string; blobSha: string | null }[];
  unresolvedCommentCount: number;
  decidedBy: string | null; decidedAt: number | null; expiredReason: string | null; createdAt: number;
}
interface Job {
  id: string; projectId: string; ticketId: string; kind: string;     // jobs.kind (07 3.6절)
  resource: 'ai' | 'build' | 'other'; persona: Persona | null;     // resource='ai'만
  state: 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'canceled';
  waitReason: 'answer' | 'approval' | 'action' | 'limit' | 'resource' | null;
  pause: ResourcePause | null;                 // waitReason='resource'일 때만
  queuedAt: number; notBeforeAt: number | null; retryCount: number; limitWaitCount: number;
  createdAt: number; finishedAt: number | null;
}
interface Run {
  id: string; jobId: string; projectId: string; ticketId: string; sessionId: string; attemptNo: number;
  status: 'running' | 'succeeded' | 'failed' | 'interrupted' | 'limit_reached' | 'needs_decision';
  interruptReason: 'stop' | 'cancel' | 'server' | 'environment' | 'resource' | null;
  persona: Persona;                            // spawn 시점 값
  model: string | null; exitCode: number | null; verifyExitCode: number | null;
  turns: number | null; costUsd: number | null;
  usage: { inputTokens: number | null; outputTokens: number | null; cacheCreationTokens: number | null; cacheReadTokens: number | null } | null;
  headBefore: string | null; headAfter: string | null; failureSummary: string | null;
  logExpired: boolean; startedAt: number; endedAt: number | null;
}
interface CommandRun {
  id: string; jobId: string; runId: string | null;
  kind: 'setup' | 'verify' | 'test' | 'build' | 'deploy_build' | 'git' | 'deploy';
  command: string; status: 'running' | 'succeeded' | 'failed' | 'interrupted' | 'timed_out';
  interruptReason: Run['interruptReason'];
  exitCode: number | null; logExpired: boolean; startedAt: number; endedAt: number | null;
}
```

`Release`, spec, Git, 알림 스키마는 해당 절에 있다.

## 3. 인증과 계정

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `POST /auth/login` | 공개 | `{username, password}` → `200 {next: 'totp' \| 'totp_enroll', challengeToken, expiresAt}`. 세션은 만들지 않는다(SEC-2). 토큰 유효 5분 | `401 login_failed`, `429 login_blocked` |
| `POST /auth/totp/enroll` | 공개(`challengeToken`) | `{challengeToken}` → `{secret, otpauthUri}`. `next='totp_enroll'`에서만 | `401 challenge_expired`, `409 totp_already_enrolled` |
| `POST /auth/totp/verify` | 공개(`challengeToken`) | `{challengeToken, code}` 또는 `{challengeToken, recoveryCode}` → `200 {user, csrfToken, recoveryCodes}` + 세션·기기 쿠키. `recoveryCodes`(10개)는 최초 등록 때만, 그 밖은 `null` | `401 login_failed`, `401 challenge_expired`, `429 login_blocked` |
| `GET /session` | 관리자 | → `{user: {id, username, role}, csrfToken, reauthUntil}` | — |
| `POST /auth/logout` | 관리자 | → `204`. 이 기기의 푸시 구독 삭제 | — |
| `POST /auth/reauth` | 관리자 | `{password, code}` → `{reauthUntil}` | `403 reauth_failed`, `429 login_blocked` |
| `GET /auth/sessions` | 관리자 | → `{items: [{id, userAgent, ip, createdAt, lastSeenAt, expiresAt, current}]}` | — |
| `DELETE /auth/sessions/{id}` | 관리자 | → `204` | — |
| `DELETE /auth/sessions?scope=others\|all` | 관리자 | → `204` | — |
| `PUT /auth/password` | 재인증 | `{newPassword}`(12~128자) → `204`. 다른 세션 폐기 | `400 weak_password` |
| `POST /auth/totp/reset` | 재인증 | → `{secret, otpauthUri}`. 확인 전까지 기존 값 유지 | — |
| `POST /auth/totp/confirm` | 재인증 | `{code}` → `{recoveryCodes}`. 다른 세션 폐기 | `400 invalid_code` |
| `POST /auth/recovery-codes` | 재인증 | → `{recoveryCodes}`(기존 코드 폐기) | — |

`login_failed`의 `message`는 원인과 관계없이 "로그인할 수 없습니다"다(SEC-5). 계정 생성·복구·잠금 해제 API는 없다(SEC-7).

```json
POST /api/v1/auth/login        {"username": "admin", "password": "..."}
200                            {"next": "totp", "challengeToken": "q1w2...", "expiresAt": 1765440300000}
POST /api/v1/auth/totp/verify  {"challengeToken": "q1w2...", "code": "493201"}
200                            {"user": {"id": "01JA...", "username": "admin", "role": "admin"}, "csrfToken": "...", "recoveryCodes": null}
```

## 4. 프로젝트, 온보딩, import, 설정

### 4.1 프로젝트

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /projects?q&includeArchived` | 관리자 | → `{items: Project[]}`. 기본은 `setup`·`active`(FR-PRJ-2) | — |
| `GET /projects/{project}` | 관리자 | → `Project` + `ETag`(FR-PRJ-3, 유효 설정은 4.4절) | — |
| `PATCH /projects/{project}` | 관리자 | `{name?, description?, stack?}` → `Project`(FR-PRJ-4) | `400 immutable_field`(`slug`, `folderPath`, `ticketPrefix`) |
| `POST /projects/{project}/check` | 관리자 | → `{checkResult, checkedAt}`(FR-PRJ-14) | — |
| `PUT /projects/{project}/remote` ⓘ | 관리자 | `{mode:'url', url}` 또는 `{mode:'create', owner, name, visibility:'private'\|'public'}` → `Project`(FR-PRJ-6·12) | `409 job_running`, `409 repo_exists`, `400 token_in_url`, `422 remote_unreachable`, `422 remote_permission`, `422 unrelated_history` |
| `POST /projects/{project}/archive` ⓘ | 관리자 | `{stopRunning: boolean}` → `Project`(FR-PRJ-7) | `409 job_running`(`stopRunning=false`) |
| `POST /projects/{project}/unarchive` | 관리자 | → `Project`. 보류한 작업을 다시 대기열에 넣음 | `409 invalid_project_status` |
| `GET /projects/{project}/deletion-preview` | 관리자 | → `{folderPath, repo, uncommittedCount, unpushedCommitCount, unmergedBranchCount, canDeleteFolder, folderBlockReason, canDeleteRepo, repoBlockReason}` | — |
| `POST /projects/{project}/delete` ⓘ | 재인증*(폴더·저장소 선택 시) | `{confirmSlug, deleteFolder, deleteRepo}` → `200 {results: [{target:'registration'\|'folder'\|'repo', ok, message, manualUrl}]}`(FR-PRJ-8). 저장소 삭제 실패는 `200`의 `ok=false` | `409 job_running`, `409 stale_target`, `409 script_locked`, `422 folder_delete_denied`, `500 folder_move_failed` |

**기본 프로젝트**(`isSystem=true`, 03 8절): `…/archive`, `…/delete`, `…/deletion-preview`, `…/wizard/cancel`, `PATCH`의 `stack`, 03 8.2절 "고정" 설정 키의 `PATCH`, 릴리즈 생성(9.2절)은 재인증 여부와 관계없이 `409 system_project`이며 같은 요청의 다른 항목도 저장하지 않는다. 등록·삭제용 API는 없다(서버 기동 때 자동 등록). 저장소가 확인되지 않아 `setup`이면 `POST …/check`가 확인 후 `active`로 바꾼다.

### 4.2 온보딩 (FR-PRJ-9~12, 15)

단계 키와 상태는 07의 `wizard_steps`와 같다. `WizardStep = {stepKey, state:'pending'|'running'|'done'|'failed'|'skipped', input, result, error, updatedAt}`.

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `POST /onboarding` ⓘ | 관리자 | `{name, slug, description, stack, ticketPrefix}`(1단계 `basic`) → `201 {project, setupTicket, steps}` | `409 slug_taken`, `409 prefix_taken`, `409 folder_not_empty` |
| `GET /projects/{project}/wizard` | 관리자 | → `{mode:'onboarding'\|'import', steps: WizardStep[], toolWarnings, setupTicketId}` | `409 invalid_project_status` |
| `GET /projects/{project}/wizard/preview?step=folder\|supplement&items=` | 관리자 | → `{files: [{path, action:'create'\|'append', content}], commitFiles: string[], warnings}`. 아무것도 쓰지 않음 | — |
| `POST /projects/{project}/wizard/steps/{stepKey}/run` ⓘ | 관리자 | `{input}` → 즉시 처리는 `200 WizardStep`, `claude_init`은 `202`. 재호출은 재시도이며 결과를 중복 생성하지 않음 | `409 step_order`, `409 step_running`, `409 script_locked`, `409 repo_exists`, `422 step_failed` |
| `POST /projects/{project}/wizard/steps/{stepKey}/skip` | 관리자 | → `WizardStep`(`claude_init`·`github`·`settings`·`supplement`) | `409 step_not_skippable` |
| `POST /projects/{project}/wizard/finish` ⓘ | 관리자 | → `Project`(`active`) | `409 step_order`, `422 folder_check_failed` |
| `GET /projects/{project}/wizard/cancel-preview` | 관리자 | → `{artifacts: [{kind, ref, willRevert, reason}]}` | — |
| `POST /projects/{project}/wizard/cancel` ⓘ | 재인증*(`deleteRepo=true`) | `{deleteRepo: false}` → `{results}`(FR-PRJ-15, ND-6) | `409 invalid_project_status` |

`run`의 `input`:

| `stepKey` | `input` |
|---|---|
| `folder` | `{}` |
| `claude_init` | `{productDescription(20~4000자), constraints?(0~2000자), model?}` |
| `github` | `{owner, name, visibility}` |
| `settings` | `{set: {<키>: <값>}}`(4.4절 검증) |
| `supplement` | `{items: ['git_init','standard_files','gitignore','claude_md','github_repo'], claudeMdContent?, github?: {owner, name, visibility}}` |

### 4.3 import (FR-PRJ-13)

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /system/directories?path=` | 관리자 | → `{path, parent, entries: [{name, path, isGitRepo, registeredProjectId}]}`. `allowedRoots` 안의 폴더만 | `400 path_denied` |
| `POST /import/detect` | 관리자 | `{path}` → `{path, detected: {git, originUrl, defaultBranch, workingState, stack, commands, appId, version, claudeMd, spec, plan, decisions, tasks, runningScripts}, errors: [{item, reason}], suggested: {name, slug, ticketPrefix}}`. 읽기 전용(ND-1) | `400 path_denied`, `409 folder_registered`, `422 parent_is_repo` |
| `POST /import` ⓘ | 관리자 | `{path, name, slug, stack, ticketPrefix, defaultBranch, description?, set?}`(3단계) → `201 {project, setupTicket, steps}`. DB에만 기록 | `409 slug_taken`, `409 prefix_taken`, `409 folder_registered`, `400 path_denied` |
| `POST /projects/{project}/wizard/claude-md/draft` ⓘ | 관리자 | → `202`. `import_claude_md` run. 완료 후 `GET …/wizard`의 `supplement.result.claudeMdDraft`로 받아 수정해 `supplement`에 보냄 | `409 claude_md_exists`, `409 script_locked` |

4~5단계(`supplement`, `finish`)와 취소는 4.2절의 마법사 경로를 쓴다. `git_init`이 필수인 폴더에서 이를 빼고 `finish`하면 `409 step_order`다.

### 4.4 설정과 비밀정보 (FR-PRJ-5)

`SettingItem = {key, value, source:'default'|'global'|'project'|'ticket', inheritedValue, overridable, applies:'A1'|…|'A7', requiresReauth, locked}`. `locked=true`는 기본 프로젝트의 고정 값이다. 키·타입·계층은 03 7.2절을 따른다. `personas.<식별자>.instructions`(전역·프로젝트, 4,000자), `resources.*`, `cleanup.*`, `selfHeal.*`, `maxConcurrentRuns`, `maxConcurrentBuilds`, `exclusiveTests`도 이 API로 바꾼다.

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /settings` | 관리자 | 전역 → `{items: SettingItem[]}` + `ETag` | — |
| `PATCH /settings` | 재인증* | `{set: {key: value}, unset: [key]}` → `{items}`. `unset` = 상위 값 상속(행 삭제), 값 `null` 설정과 구분 | `400 key_not_allowed`, `400 path_denied`(SEC-24) |
| `GET /projects/{project}/settings` | 관리자 | 유효 값과 출처 | — |
| `PATCH /projects/{project}/settings` | 재인증* | 위와 같음. 하나라도 틀리면 전체 미저장 | `400 key_not_allowed`, `400 branch_not_found`, `400 github_required`(`pr` 방식), `409 system_project`, `400 command_denied`(기본 프로젝트에 서버를 재시작·중지하는 명령) |
| `GET /tickets/{ticket}/settings` | 관리자 | 티켓 계층 허용 키만 | — |
| `PATCH /tickets/{ticket}/settings` | 관리자 | 다음 run부터 적용 | `400 key_not_allowed`, `409 ticket_closed` |
| `GET /secrets`, `GET /projects/{project}/secrets` | 관리자 | → `{items: [{name, configured, storage, certSha256, updatedAt}]}`. 원문 없음(SEC-31) | — |
| `PUT /projects/{project}/secrets/{name}` | 재인증 | `{value}` 또는 파일(multipart, 1MB) → `204`. `name`: `android_keystore`, `android_store_password`, `android_key_alias`, `android_key_password`, `play_service_account` | `400 invalid_secret_file` |
| `DELETE /projects/{project}/secrets/{name}` | 재인증 | → `204` | `409 secret_managed_by_env` |
| `POST /projects/{project}/deploy/check` ⓘ | 관리자 | "연결 확인" → `200 {items: [{item:'settings'\|'tools'\|'signing'\|'service_account', ok, message, guideId}]}`(10 9.4절) | `409 deploy_target_none` |

`재인증*`의 대상 키: `setupCommand`, `verifyCommand`, `testCommand`, `buildCommand`, `deploy.buildCommand`, `permissionStrategy`, `allowedTools`, `allowedRoots`, `worktreeRoot`, `worktreeCopyFiles`, `backup.dir`, `backup.externalDir`, `cleanup.*`, `selfHeal.*`, 기본 프로젝트의 `commandTimeoutMinutes`(SEC-34). Slack 토큰 등 `server.env` 값은 웹에서 바꾸지 않는다. 임계값의 대소 관계(03 7.2절의 `resources.*`, `cleanup.startGb`·`targetGb`)가 어긋나면 `400 validation_failed`다.

**페르소나 조회**: `GET /personas`(권한 `관리자`, 공통 오류만) → `{items: [{id: Persona, name, category, assignableToSubtask, instruction}]}` 12개(18 2절). `instruction`은 고정 기본 지시문이며 바꾸는 API는 없다. 추가 지침은 위 설정 API, 하위 티켓의 담당 변경은 5.2절의 `PATCH /tickets/{ticket}`이다.

```json
PATCH /api/v1/projects/shop-app/settings
If-Match: "9f2c..."
{ "set": { "maxRetries": 3, "testCommand": "flutter test" }, "unset": ["model"] }
```

## 5. 티켓

### 5.1 조회

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /tickets` | 관리자 | 리스트(FR-TKT-13) → `{items: TicketSummary[], nextCursor, totalCount}` | `400 invalid_cursor` |
| `GET /tickets/board` | 관리자 | 칸반(FR-TKT-14, FR-WF-2) → `{columns: [{column, statuses, items}]}`. `column`: `inbox`, `design`, `approval`, `develop`, `deliver`, `done`, `canceled`(05 2.3절 순서). `done`·`canceled`는 최근 14일 | — |
| `GET /tickets/{ticket}` | 관리자 | → `Ticket` + `ETag`(FR-TKT-2) | — |
| `GET /tickets/{ticket}/history` | 관리자 | → `ticket_events` 페이지: `{kind, actor, event, fromValue, toValue, userId, runId, createdAt}`(FR-WF-1) | — |
| `GET /tickets/{ticket}/subtasks` | 관리자 | → `{items: TicketSummary[]}`(`planOrder` 순) | — |
| `GET /tickets/{ticket}/plans?kind=impl\|spec` | 관리자 | → `{items: [{revision, kind, supersededAt, items: [{seq, title, detail, subtaskId, docPath, docAction, state, commitSha}]}]}` | — |
| `GET /labels?projectId` | 관리자 | → `{items: string[]}` | — |

`GET /tickets`·`/tickets/board`의 질의: `projectId`, `type`, `status`, `priority`, `waitingFor`, `persona`(`persona` 또는 `activePersona`가 일치), `origin`, `grade`, `applyState`, `label`(각각 반복 가능, 항목 간 AND), `createdFrom`·`createdTo`·`updatedFrom`·`updatedTo`, `quick=mine|running|open`, `q`(티켓키 정확 일치 또는 2자 이상 부분 일치), `includeSubtasks`·`includeSetup`(기본 `false`), `sort=updated|priority|created|key`(기본 `updated`), `order=asc|desc`. `quick=mine`은 `waitingFor`가 `answer`·`approval`·`action`이거나 `applyState=approval_waiting`인 티켓이다.

### 5.2 생성과 변경

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `POST /projects/{project}/tickets` ⓘ | 관리자 | `{type:'new_dev'\|'issue'\|'enhancement', title, description?, priority?, labels?, dependsOn?, relates?, stopAfterPlan?, alwaysApproveSpec?, settings?}`(multipart면 설명 첨부 포함) → `201 Ticket`. 저장과 작업 등록이 한 트랜잭션(FR-TKT-1). `release`는 9.2절 | `409 project_not_active`, `422 dependency_invalid`, `422 dependency_cycle`, `415 attachment_type` |
| `PATCH /tickets/{ticket}` | 관리자 | `{title?, description?, priority?, labels?, stopAfterPlan?, alwaysApproveSpec?, persona?, changeFiles?}` → `{ticket, appliesFromNextRun}`. 승인 후 설명 변경은 run 종료 후 `request_changed`(05 9.4절). `persona`·`changeFiles`는 `subtask`만 | `409 ticket_closed`, `409 locked_after_merge`(설명), `400 immutable_field`, `409 invalid_ticket_type`, `409 subtask_started`(`changeFiles`) |
| `POST /tickets/{ticket}/relations` | 관리자 | `{kind:'depends_on'\|'relates', target}` → `201 Ticket`(FR-TKT-5) | `422 dependency_cycle`, `422 dependency_invalid`, `422 dependency_limit`(20개) |
| `DELETE /tickets/{ticket}/relations/{kind}/{target}` | 관리자 | → `204`. `dependency_canceled`의 "의존 해제" 겸용(해제 후 자동 재투입) | — |
| `POST /tickets/{ticket}/subtasks` ⓘ | 관리자 | `{title(1~80자), description, dependsOn?, persona?(기본 impl_general), changeFiles?}` → `201 Ticket`(계획 검토·수정, FR-TKT-6) | `409 ticket_closed`, `409 invalid_ticket_type`, `422 subtask_limit`(100), `422 dependency_invalid`, `422 dependency_cycle` |
| `PUT /tickets/{ticket}/subtasks/order` | 관리자 | `{ids: [...]}`(미착수 항목 전체, `If-Match`는 상위 티켓) → `{items}` | `409 subtask_started` |
| `POST /tickets/{ticket}/attachments` ⓘ | 관리자 | multipart → `201 {items: Attachment[]}`(설명 첨부) | `413 payload_too_large`, `415 attachment_type`, `422 attachment_limit`(10개) |
| `GET /attachments/{id}/content` | 관리자 | 파일. 확인된 이미지 외에는 `Content-Disposition: attachment`(SEC-14) | `404 file_missing` |
| `DELETE /attachments/{id}` | 관리자 | → `204`(30일 후 파일 삭제). 관리자의 설명·`note` 첨부만 | `403 not_editable` |

하위 티켓의 제목·상세·`changeFiles` 수정과 `dependsOn` 추가·삭제(관계 API)는 미착수만 가능하다(`409 subtask_started`). `persona`는 `done`·`canceled`가 아니면 바꿀 수 있고 값은 `assignableToSubtask=true`인 8개다(그 밖은 `400 validation_failed`). 실행 중이면 `appliesFromNextRun=true`이며 다음 run은 새 세션이다(18 4.4절). `changeFiles`는 상대 경로 1~50개(19 3.1절) 또는 `null`이다. `dependsOn`이 순환하면 `422 dependency_cycle`의 `details`에 경로(`SHOP-3 → SHOP-5 → SHOP-3`)를 담는다. 하위 티켓 취소는 5.3절 `cancel`이며 `open`·`implementing`에서 가능하다(T-SUB-03). 티켓 삭제 API는 없다.

### 5.3 티켓 동작(run 제어) (FR-WF-10·11)

`GET /tickets/{ticket}/cancel-preview` → `{cancelable, blockReason, subtaskCount, branches, uncommittedCount}`(권한 `관리자`, 공통 오류만).

`POST /tickets/{ticket}/actions/{action}` ⓘ · 권한 `관리자` · 본문 `{expected: {status, waitingFor, holdReason}, comment?}` · 응답 `200 Ticket`(작업이 재투입되면 `ticket.queue`에 반영). 누른 사람과 시각은 `system` 코멘트로 남는다.

공통 오류: `409 state_conflict`(`expected` 불일치), `409 action_not_allowed`(아래 조건 밖), `409 project_read_only`.

| `action`(`TicketAction`) | 버튼 | 허용 조건 | 결과(05) | 추가 입력·오류 |
|---|---|---|---|---|
| `pause` | 일시정지 | 비종료 | T-C-09, 실행 중 run은 끝까지 | — |
| `stop` | 중지 | 비종료, 실행·대기 작업 있음 | T-C-09, SIGTERM→SIGKILL | `409 deploy_uploading` |
| `resume` | 재개 | `paused`, 답변이 저장된 `question_paused` | 같은 상태에서 재투입 | `409 answer_required` |
| `retry` | 재시도 | `failed`, `interrupted`, `limit_exhausted`, `push_failed` | 재시도·대기 횟수 0(T-C-04·06·07) | — |
| `continue` | 계속 | `step_limit` | 항목 수 0(T-C-08) | — |
| `start_implementation` | 구현 시작 | `plan_confirm` | T-NEW-06 | — |
| `replan` | 재계획 | `plan_confirm`, `no_subtasks`, `implementing`의 `waitingFor=action`이고 실행 중 run 없음 | `planning`(T-NEW-08) | `409 job_running` |
| `keep_spec` | 기존 spec으로 계속 | `request_changed` | 승인 유지 | — |
| `rewrite_spec` | spec 다시 작성 | `request_changed` | 승인 만료, `spec_writing`(T-NEW-10) | — |
| `complete_no_change` | 변경 없이 완료 | `no_change_needed` | `done`, `no_change`(T-ISS-04) | — |
| `reanalyze` | 다시 분석 | `no_change_needed` | `analyzing` 재실행. `comment`는 `note`로 전달 | — |
| `restart_release` | 다시 시작 | `release_rework`, `building`·`testing`·`merging`(반영 전)의 `failed` | `versioning`, `attemptNo+1`(T-REL-05) | `buildFilesDigest`(9.2절). 재인증*, `409 stale_target` |
| `complete_without_push` | push 없이 완료 | `push_failed` | `done`(배포 안 함) | — |
| `cancel` | 취소(칸반의 취소 열 이동 포함) | 05 10.2절의 가능 상황 | `canceled`(T-C-10) | `409 merge_applied`, `409 deploy_uploading`, `409 remote_state_unknown`, `409 use_wizard_cancel`(`setup`) |

- `waitingFor=resource`인 티켓은 자동 재개하므로 `resume`이 없다. `pause`(→ `action` / `paused`, 자동 재개 안 함)와 `cancel`만 받는다. 자가 장애 티켓의 run 15회 상한에서 `retry`하면 횟수를 0으로 한다(21 6.2절).
- 자가 장애의 "확인"·등급 변경은 11.6절, 운영 반영 승인·거부는 7절이다.
- "의존 해제"는 5.2절의 관계 삭제, "답변"은 6절, "승인"·"반려"는 7절, "완료 알림"은 9.3절, "브랜치 삭제"·"변경 되돌리기"는 8.3절이다.
- `release_rework`의 `versioning`에서 릴리즈 입력을 바꾸려면 `restart_release` 전에 9.2절 `PATCH`를 쓴다.
- `paused`인 티켓의 승인·답변 재개·완료 알림은 `409 ticket_paused`다(답변 저장 자체는 허용).

```json
POST /api/v1/tickets/SHOP-12/actions/retry
Idempotency-Key: 6f1c2a9e-...
{ "expected": { "status": "implementing", "waitingFor": "action", "holdReason": "failed" } }
```

## 6. 코멘트와 의사결정 답변

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /tickets/{ticket}/comments?order=asc\|desc&kind` | 관리자 | → `Comment` 페이지. 기본 `desc`(최신부터 불러옴) | — |
| `GET /comments/{id}` | 관리자 | → `Comment` + `ETag` | — |
| `POST /tickets/{ticket}/comments` ⓘ | 관리자 | `{body(1~20,000자), anchor?: {path, commitSha, heading?, lineStart?, lineEnd?, quote?(500자)}}`(+파일) → `201 Comment`(`note`). 질문을 해결하지 않음(FR-TKT-7·8, FR-SPEC-5) | `415 attachment_type`, `422 attachment_limit`, `400 path_denied` |
| `PATCH /comments/{id}` | 관리자 | `{body}` → `Comment`. 관리자의 웹 `note`만 | `403 not_editable` |
| `DELETE /comments/{id}` | 관리자 | → `204`. 같은 조건, 이력 보존 | `403 not_editable` |
| `GET /comments/{id}/revisions` | 관리자 | → `{items: [{body, createdAt}]}` | — |
| `POST /comments/{id}/resolve`, `/unresolve` | 관리자 | 문서 검토 코멘트의 "해결" → `Comment` | `409 not_anchor_comment` |
| `GET /decisions/{id}` | 관리자 | → `DecisionRequest` | — |
| `POST /decisions/{id}/answer` ⓘ | 관리자 | `{selectedOption, text?(0~2,000자)}` 또는 `{text(1~10,000자)}`(+파일) → `201 {accepted: true, comment, decision, requiresResume}`(FR-TKT-9) | `422 invalid_option`, `409 decision_expired`, `400 validation_failed`(빈 답변) |
| `POST /decisions/{id}/pause` | 관리자 | 질문을 미해결로 두고 `question_paused` → `DecisionRequest` | `409 already_answered`, `409 decision_expired` |

- 이미 답변된 질문에 답하면 오류가 아니라 `200 {accepted: false, comment, decision}`이다. 서버는 내용을 "이미 답변된 질문" 표시의 `note`로 저장한다(04 5.1절).
- `requiresResume=true`(`mode='pause'`)면 `resume` 동작을 눌러야 작업이 재투입된다. `ask`는 5초 이내에 자동 재투입한다.
- 빈 요청으로 권장안을 채택하는 경로는 없다(INH-24).

```json
GET /api/v1/decisions/01JA3...
200 { "id": "01JA3...", "ticketId": "01JA1...", "mode": "ask", "state": "open",
      "stage": "SHOP-13 로그인 실패 횟수 저장",
      "summary": "spec은 서버 저장과 오프라인 로그인을 동시에 요구합니다.",
      "options": [ { "no": 1, "text": "오프라인 로그인을 제외", "recommended": true },
                   { "no": 2, "text": "기기에도 횟수를 저장", "recommended": false } ] }

POST /api/v1/decisions/01JA3.../answer
{ "selectedOption": 1, "text": "다음 버전에서 다시 검토" }
201 { "accepted": true, "requiresResume": false,
      "comment": { "kind": "answer", "author": "admin", "source": "web" },
      "decision": { "state": "answered", "selectedOption": 1 } }
```

## 7. 승인 (FR-TKT-10, FR-WF-8·9)

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /tickets/{ticket}/approvals` | 관리자 | → `{items: Approval[]}`(만료·처리 이력 포함) | — |
| `GET /approvals/{id}` | 관리자 | → `Approval`. diff는 8.2절의 `GET …/spec/diff?ticket=&to=<commitSha>` | — |
| `POST /approvals/{id}/approve` ⓘ | 재인증*(`kind='release'`·`'apply'`) | `{commitSha, baseCommitSha?, versionName?, artifactSha256?, opinion?(0~2,000자), acknowledgeUnresolved?, acknowledgeProtected?}` → `200 {approval, ticket}`. release는 `versionName`·`artifactSha256`, apply는 `baseCommitSha`(`C`) 필수 | `409 already_decided`, `409 approval_expired`, `409 stale_target`, `409 unresolved_comments`(`acknowledgeUnresolved=true`로 다시 요청), `409 ticket_paused`, `409 updater_not_installed`, `409 protected_files_unconfirmed` |
| `POST /approvals/{id}/reject` ⓘ | 관리자 | `{commitSha, reason(1~10,000자)}`(+파일) → `200 {approval, ticket}` | `409 already_decided`, `409 approval_expired`, `409 stale_target`, `409 ticket_paused` |

**운영 반영**(`kind='apply'`, 21 7.3절): 티켓은 `done`인 채 `applyState=approval_waiting`이다. 승인하면 `queued`(T-APL-04), 거부하면 `rejected`(T-APL-05)다. 요청의 `C`·`M`이 현재 값과 다르면 `409 stale_target`이다. 보호 영역(21 7.2절)을 바꾼 수정은 `acknowledgeProtected=true`가 없으면 `409 protected_files_unconfirmed`이며 `details`에 파일 목록을 담는다. 확인에 필요한 정보는 11.6절의 `GET …/apply`로 읽는다.

승인은 이 API(웹 버튼)로만 처리한다. 코멘트 본문, Slack, `onConflict=auto`에는 승인 경로가 없다(APR-1·2, SEC-27).

```json
POST /api/v1/approvals/01JA7.../approve
{ "commitSha": "a1b2c3d4e5f6...", "versionName": "1.2.0", "artifactSha256": "9b74c9...", "opinion": "기기 확인 완료" }
```

## 8. spec 문서와 Git

### 8.1 문서 조회

`ref`는 `default`(기본 브랜치, 기본값) 또는 티켓키다. `path`는 `spec/`, `docs/install.md`, `docs/usage.md`, `decisions.md`만 허용하며 그 밖과 `..`, 밖을 가리키는 링크는 `400 path_denied`다(SEC-23).

```ts
interface SpecDocument {
  path: string; category: 'spec' | 'index' | 'guide' | 'decisions' | 'asset'; title: string | null;
  blobSha: string | null; version: string;          // "v3" 또는 "v3+2"
  approvalStatus: 'draft' | 'in_review' | 'approved' | 'deprecated' | null;
  revisingTicketKeys: string[]; hasUncommitted: boolean; deletedAt: number | null; updatedAt: number;
}
interface SpecRevision {
  commitSha: string; path: string; previousPath: string | null; version: string;
  action: 'write' | 'cross-check' | 'optimize' | 'implement' | 'edit' | 'restore' | 'external' | null;
  summary: string; author: 'ai' | 'admin' | 'external'; ticketKey: string | null; runId: string | null;
  approvalStatus: SpecDocument['approvalStatus']; linesAdded: number; linesDeleted: number; createdAt: number;
}
```

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /projects/{project}/spec/branches` | 관리자 | → `{items: [{ref, ticketKey, title}]}`(FR-SPEC-2) | — |
| `GET /projects/{project}/spec/tree?ref&approvalStatus&includeDeprecated` | 관리자 | → `{headCommit, syncedAt, syncError, items: SpecDocument[]}`. 호출 시 외부 변경 감지(FR-SPEC-13) | — |
| `GET /projects/{project}/spec/search?q&ref` | 관리자 | `q` 2자 이상 → `{items: [{path, title, line, snippet}]}`(최대 200) | — |
| `GET /projects/{project}/spec/file?path&ref&commit` | 관리자 | → `{document, content, commitSha, editable, notEditableReason, anchors: Comment[]}`(FR-SPEC-3·5·12). 원문만 주며 렌더링은 클라이언트 | `404 not_found`, `413 file_too_large`(1MB 초과) |
| `GET /projects/{project}/spec/raw?path&ref&commit` | 관리자 | 원문 내려받기(`attachment`) | — |
| `GET /projects/{project}/spec/history?path` | 관리자 | → `SpecRevision` 페이지(FR-SPEC-7·14) | — |
| `GET /projects/{project}/spec/diff?path&from&to` | 관리자 | 두 버전·개정 → `{files: [{path, oldPath, oldContent, newContent, patch, linesAdded, linesDeleted}]}`(FR-SPEC-8) | `404 commit_not_found` |
| `GET /projects/{project}/spec/diff?ticket&to` | 관리자 | 티켓 전체(분기점 ↔ `to`, 기본은 브랜치 최신) → 같은 형식 | `404 commit_not_found` |
| `GET /tickets/{ticket}/spec/changes` | 관리자 | "문서 변경" 탭: 하위 티켓 포함 `SpecRevision` 페이지(FR-SPEC-10) | — |

### 8.2 편집·복원·동기화

편집 가능 조건은 06 4.3절이며 저장 1회가 commit 1개다. 그 티켓의 `merge_sub`(호환)나 하위 티켓 run이 실행 중이면 `409 not_editable`(`하위 티켓 머지 중입니다. 끝난 뒤 다시 저장하세요`)이다. 응답은 `{commitSha, blobSha, version, expiredApprovalId, newApprovalId}`다.

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `PUT /tickets/{ticket}/spec/file` ⓘ | 관리자 | multipart `payload={path, baseBlobSha(새 파일은 null), summary(1~60자)}` + 본문 파일(1MB) (FR-SPEC-4) | `409 not_editable`, `409 edit_conflict`(`current`에 현재 내용·blob), `409 dirty_worktree`, `400 path_denied` |
| `POST /tickets/{ticket}/spec/rename` ⓘ | 관리자 | `{from, to, baseBlobSha, summary}` | 위와 같음, `409 path_exists` |
| `POST /tickets/{ticket}/spec/delete` ⓘ | 관리자 | `{path, baseBlobSha, summary}` | 위와 같음 |
| `POST /tickets/{ticket}/spec/restore` ⓘ | 관리자 | `{path, fromCommitSha, baseBlobSha, summary}`(FR-SPEC-9). 편집 불가 상태면 화면이 "복원 요청" 티켓 작성으로 대체 | 위와 같음, `404 commit_not_found` |
| `POST /projects/{project}/spec/approve-current` ⓘ | 관리자 | `{path, blobSha}` → `SpecDocument`("현재 내용 승인", FR-SPEC-11) | `409 stale_target`, `409 already_approved`, `409 in_ticket_review` |
| `POST /projects/{project}/spec/sync` | 관리자 | "지금 동기화" → `{newRevisionCount, uncommitted: string[], rebuilt, syncError}` | `422 sync_failed` |
| `POST /projects/{project}/spec/external-commit` ⓘ | 관리자 | `{paths: [...], summary}` → `{commitSha}` | `409 not_default_branch`, `409 script_locked`, `409 nothing_to_commit` |

문서 생성 파이프라인(FR-SPEC-6)에는 별도 실행 API가 없다. 티켓 생성·반려·`rewrite_spec`이 작업을 등록한다.

### 8.3 commit, 브랜치, 되돌리기

`GitCommit = {sha, ticketKey, runId, linkSource, origin:'server'|'ai'|'external', isMerge, onDefaultBranch, subject, committedAt, pushedAt, url}`.

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /tickets/{ticket}/commits` | 관리자 | 하위 티켓 포함 → `GitCommit` 페이지 | — |
| `GET /projects/{project}/commits/{sha}` | 관리자 | 해시 7자 이상 → `{commit, revisions: SpecRevision[]}`(FR-SPEC-10) | `409 ambiguous_sha` |
| `PUT /projects/{project}/commits/{sha}/ticket` | 관리자 | `{ticket}` → `GitCommit`. "티켓 없음" commit만 연결 | `409 already_linked` |
| `GET /tickets/{ticket}/branch` | 관리자 | → `{branchName, state:'active'\|'merged'\|'preserved'\|'deleted', baseCommit, headCommit, mergeCommitSha, pushedAt, prNumber, prUrl, worktreePath, uncommittedFiles, unmergedCommitCount, unmergedFiles}` | `404 not_found` |
| `POST /tickets/{ticket}/branch/delete` ⓘ | 재인증 | `{headCommit}` → `204`(FR-GIT-11, 휴지통 30일) | `409 stale_target`, `409 ticket_not_closed` |
| `POST /tickets/{ticket}/revert` ⓘ | 관리자 | `{mergeCommitSha, reason(1~10,000자), priority?}` → `201 Ticket`(연관된 `issue`, FR-GIT-12) | `409 ticket_not_done`, `409 stale_target`, `409 not_merged` |

머지·push는 자동이며 직접 실행 API가 없다. 실패 후에는 5.3절의 `retry`·`complete_without_push`를 쓴다.

## 9. 릴리즈 (FR-REL-1·6·8·11)

### 9.1 스키마

```ts
interface Release {
  ticketId: string; projectId: string; attemptNo: number;
  deployTarget: 'none' | 'google_play'; track: 'internal' | 'alpha' | 'beta' | 'production' | null;
  versionName: string | null; versionCode: number | null;
  requestedUserFraction: number | null;               // 0 초과 1 이하
  releaseNotes: Record<string, string> | null;        // {"ko-KR": "..."}
  tagName: string | null; tagCommitSha: string | null; tagPushedAt: number | null;
  artifact: { fileName: string; sizeBytes: number; sha256: string; certSha256: string | null; expired: boolean } | null;
  deployState: 'not_started' | 'uploading' | 'uploaded' | 'verified' | 'skipped' | 'unknown';
  userFraction: number | null; rolloutStatus: 'draft' | 'inProgress' | 'halted' | 'completed' | null;
  verifiedAt: number | null; updatedAt: number;
  manualSteps: { id: string; guideId: string; instructions: string; verifyHint: string;
                 completedAt: number | null; completedBy: string | null; createdAt: number }[];
}
```

`requestedUserFraction`·`releaseNotes`는 `releases.config_json`의 입력값이고, `artifact`의 파일명·크기·인증서 지문은 보관 폴더의 파일과 `release.json`(10 6절)에서 읽는다.

API의 비율은 모두 0 초과 1 이하의 소수다(`0.1` = 10%, `1` = 전체 출시). 화면 입력의 % 변환은 클라이언트가 한다.

### 9.2 생성과 입력

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /projects/{project}/releases/defaults` | 관리자 | → `{deployTarget, currentVersion, versionName, versionCode, remoteVersionChecked, track, releaseNotes, buildFiles: {changed: string[], digest}, openReleaseTicketKey}`. `digest`는 확인 대상 빌드 파일 내용의 SHA-256(SEC-35) | `409 project_not_active` |
| `GET /projects/{project}/releases` | 관리자 | → `{ticket: TicketSummary, release: Release}` 페이지 | — |
| `POST /projects/{project}/releases` ⓘ | 재인증*(`google_play`이고 `changed`가 있음) | `{title?, description?, priority?, versionName, versionCode?, track?, userFraction?, releaseNotes?, buildFilesDigest}` → `201 {ticket, release}` | `409 release_in_progress`, `409 tag_exists`, `409 stale_target`, `422 version_code_too_low`, `409 system_project` |
| `GET /tickets/{ticket}/release` | 관리자 | → `Release` + `ETag` | `404 not_found` |
| `PATCH /tickets/{ticket}/release` | 관리자 | `{versionName?, versionCode?, track?, userFraction?, releaseNotes?}`. `open`, `release_rework`, 태그 생성 전 `versioning` 실패에서만 | `409 release_input_locked`, `409 tag_exists`, `422 version_code_too_low` |
| `GET /tickets/{ticket}/release/artifact` | 관리자 | 보관 사본 내려받기 | `410 artifact_expired` |

릴리즈 티켓을 `POST /projects/{project}/tickets`로 만들면 `400 validation_failed`다.

```json
POST /api/v1/projects/shop-app/releases
{ "versionName": "1.2.0", "versionCode": 12, "track": "production", "userFraction": 0.1,
  "releaseNotes": { "ko-KR": "로그인 잠금 기능 추가" }, "buildFilesDigest": "c3ab8f..." }
```

### 9.3 수동 단계, 출시 관리, 승격

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `POST /tickets/{ticket}/release/manual-steps/complete` ⓘ | 관리자 | "완료 알림" `{stepIds: [열린 항목 전체], note?}` → `202`(T-REL-11). 확인 실패는 코멘트와 새 대기로 알림 | `409 stale_target`, `409 action_not_allowed`, `409 ticket_paused` |
| `GET /tickets/{ticket}/release/rollout` | 관리자 | Play를 조회 → `{track, versionCode, status, userFraction, checkedAt}` | `502 remote_unavailable`, `409 not_deployed` |
| `POST /tickets/{ticket}/release/rollout` ⓘ | 재인증*(`halt` 외) | `{action:'increase'\|'halt'\|'resume'\|'complete', userFraction?(increase), expected:{status, userFraction}}` → `202`(FR-REL-8) | `409 stale_target`(콘솔에서 변경됨), `409 action_not_allowed`, `422 fraction_not_increased`, `409 job_running` |
| `POST /tickets/{ticket}/release/promotions` ⓘ | 관리자 | `{track, userFraction?, releaseNotes}` → `201 {approval}`. 승인·반려는 7절(승인은 재인증) | `409 ticket_not_done`, `409 bundle_not_found`, `409 approval_pending`, `422 track_not_higher` |

## 10. 실시간 이벤트

서버→브라우저는 SSE만 쓰고(`spec/02-architecture.md`) 쓰기는 모두 REST다. 두 스트림 모두 권한 `관리자`, `Content-Type: text/event-stream`, 25초마다 주석 heartbeat(`: ping`), `retry: 3000`이다. 세션당 동시 연결은 10개(초과 `429 too_many_streams`)이고, 세션이 만료·폐기되면 60초 이내에 끊는다(SEC-3).

### 10.1 상태 이벤트 `GET /events`

질의: `projectId`, `ticketId`(선택. 없으면 전체), `lastEventId`(최초 연결용, 재연결은 `Last-Event-ID` 헤더가 우선). `ticketId` 필터는 그 티켓과 하위 티켓의 이벤트를 포함한다.

```text
id: 48213
event: ticket.updated
data: {"projectId":"01JA0...","ticketId":"01JA1...","at":1765440000000,
data:  "data":{"ticket":{...TicketSummary},"changed":["status","waitingFor"],"transition":"T-NEW-04"}}
```

`id`는 `events.id`(증가 정수), `event`는 `events.type`, `data.data`는 `payload`다. 상태를 바꾼 트랜잭션에서 이벤트를 함께 쓰고(SY-1) commit 후 1초 이내에 보낸다(FR-TKT-7·15의 5초 기준 충족).

| `event` | 발생 | `data` | 클라이언트 처리 |
|---|---|---|---|
| `comment.created`, `comment.updated` | 코멘트 생성·편집·삭제·해결 | `{comment: Comment}` | 타임라인에 삽입·교체 |
| `ticket.created`, `ticket.updated` | 상태·`waitingFor`(자원 일시정지·재개 포함)·필드(`persona`·`grade`·`applyState`·장애 확인)·`blockedBy`·관계·진행률 변경 | `{ticket: TicketSummary, changed, transition}` | 목록·칸반·대기 배지 갱신 |
| `decision.updated` | 질문 생성·답변·만료 | `{decision: DecisionRequest}` | 응답 대기 갱신 |
| `approval.updated` | 요청·승인·반려·만료 | `{approval: Approval}` | 같음 |
| `job.updated` | 대기열·실행 상태 변경 | `{job: Job}` | 실행 중·대기열 표시 |
| `run.updated`, `command.updated` | run·명령 시작·종료 | `{run: Run}` / `{commandRun: CommandRun}` | run 목록. 시작 시 로그 스트림 연결 가능 |
| `release.updated` | 릴리즈·수동 단계·출시 비율 | `{ticketId}` | `GET …/release` 재조회 |
| `project.updated`, `wizard.updated` | 프로젝트 상태·점검, 마법사 단계 | `{projectId}` / `{projectId, step: WizardStep}` | 재조회·교체 |
| `spec.changed` | 문서 commit·동기화·승인 상태 | `{ref, paths, commitSha}` | 열린 문서가 포함되면 "새 버전" 표시 |
| `settings.updated` | 설정 변경 | `{scope, projectId, ticketId}` | 재조회 |
| `notification.created`, `notification.read` | 알림 | `{notification, unreadCount}` / `{unreadCount}` | 배지 |
| `system.updated` | 한도, `aiBlocked`, 배정 중단(`disk_blocked` 포함), 일시정지 작업 수 변화, 운영 반영 시작·종료 | `SystemStatus`(11.3절) | 상단 배너 |
| `cleanup.updated` | 정리 회차 시작·종료, 항목 상태 변경, 후보 스캔 완료 | `{run: CleanupRun}` | 정리 화면의 현황·후보·이력 재조회 |
| `incident.updated` | 장애 기록(생성·병합·보류) | `{fingerprint, disposition, ticketId}`. 같은 지문은 10초에 1건 | 장애 목록 재조회 |
| `apply.updated` | `applyState` 전이, 반영 단계 진행 | `{ticketId, applyState, update: SelfUpdate \| null}` | 반영 표시·이력 갱신 |
| `reset` | 재전송 불가(10.2절) | `{reason:'expired'\|'unknown_id'}` | 열린 화면의 데이터를 REST로 전부 다시 조회 |

자원 측정 표본(5초)은 이벤트로 보내지 않는다. 자원 화면이 열려 있는 동안 클라이언트가 `GET /system/resources`를 5초마다 조회한다(11.4절). 운영 반영의 서버 재시작 중에는 연결이 끊기며 10.2절대로 재연결한다.

이벤트에도 비밀값 마스킹을 적용한다(SEC-32).

### 10.2 재연결

1. 모든 `GET` JSON 응답은 조회 시점의 최신 이벤트 번호를 `X-Last-Event-ID` 헤더로 준다. 클라이언트는 처음 화면을 읽은 값으로 `lastEventId`를 지정해 조회와 구독 사이의 누락을 막는다.
2. 끊기면 브라우저가 `Last-Event-ID`로 다시 연결하고 서버는 그보다 큰 이벤트를 순서대로 재전송한 뒤 실시간으로 이어 간다.
3. 요청 번호의 다음 이벤트가 이미 삭제되었거나(24시간 보관, 07 6절) 서버의 최신 번호보다 크면(백업 복원 등) `reset`을 먼저 보낸다.
4. 클라이언트는 이미 적용한 `id` 이하를 무시하고, `updatedAt`이 더 오래된 객체로 덮어쓰지 않는다.
5. `401`이면 재연결을 멈추고 로그인 화면으로 이동한다. 모바일에서 앱이 다시 화면에 나타나면 연결 상태를 확인해 즉시 재연결한다.

### 10.3 실행 로그 스트림

| 메서드·경로 | 권한 | 응답 | 주요 오류 |
|---|---|---|---|
| `GET /runs/{id}/stream` | 관리자 | SSE | `410 log_expired`, `429 too_many_streams` |
| `GET /command-runs/{id}/stream` | 관리자 | SSE | 같음 |

- 이벤트: `log.entry` = `{at, kind:'text'|'tool'|'tool_result'|'stderr'|'output'|'system', text, toolName, truncated}`, `log.end` = `{status, exitCode}`. `claude` 출력의 해석은 서버가 하며 클라이언트는 `stream-json`을 해석하지 않는다. `text`는 항목당 8,000자에서 자른다(전체는 내려받기).
- `id`는 로그 파일의 **바이트 위치**다. 재연결의 `Last-Event-ID` 다음부터 파일을 읽으므로 `events` 보관 기간과 무관하게 이어진다. `Last-Event-ID`가 없으면 마지막 200개 항목부터 보낸다.
- 끝난 run은 남은 항목을 보낸 뒤 `log.end`를 보내고 닫는다. 클라이언트는 `log.end`를 받으면 재연결하지 않는다.
- 로그는 마스킹 후 저장된 파일에서 읽는다(SEC-32). 이 스트림은 `events` 테이블에 쓰지 않는다.

## 11. 로그, 알림, 대시보드, 시스템

### 11.1 실행 기록과 로그

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /runs?projectId&ticketId&status&from&to` | 관리자 | → `Run` 페이지(최신순). `ticketId`는 하위 티켓 포함 | — |
| `GET /runs/{id}` | 관리자 | → `{run, config, input, commandRuns: CommandRun[]}` | — |
| `GET /runs/{id}/log?file=prompt\|args\|stream\|stderr\|result` | 관리자 | 원본 파일 내려받기(08 4.3절) | `410 log_expired` |
| `GET /tickets/{ticket}/jobs` | 관리자 | → `Job` 페이지 | — |
| `GET /command-runs?jobId&ticketId&kind` | 관리자 | → `CommandRun` 페이지(머지·빌드·배포 결과) | — |
| `GET /command-runs/{id}/log` | 관리자 | 내려받기 | `410 log_expired` |
| `GET /audit-logs?from&to&action&targetType&targetId&projectId&result` | 관리자 | → `{id, actorType, actorId, action, targetType, targetId, projectId, before, after, result, ip, createdAt}` 페이지(SEC-36). 쓰기 API 없음 | — |

### 11.2 알림 (FR-TKT-17)

`Notification = {id, event, projectId, ticketId, ticketKey, commentId, title, link, readAt, createdAt}`. `event`는 07의 `notifications.event`다. `link`는 눌렀을 때 열 웹 경로(티켓, 또는 티켓 없는 알림의 시스템·디스크 정리 화면)다.

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /notifications?unreadOnly` | 관리자 | `inApp=1`만 → 페이지 + `unreadCount` | — |
| `POST /notifications/{id}/read` | 관리자 | → `204` | — |
| `POST /notifications/read-all` | 관리자 | `{upToId}` → `204` | — |
| `GET /notification-deliveries?state=failed` | 관리자 | 발송 로그 → `{notificationId, channel, state, attemptCount, lastError, sentAt}` 페이지 | — |
| `GET /push/public-key` | 관리자 | → `{publicKey}`(VAPID) | — |
| `GET /push/subscriptions` | 관리자 | → `{items: [{id, deviceLabel, createdAt, lastSuccessAt}]}` | — |
| `POST /push/subscriptions` | 관리자 | `{endpoint, keys:{p256dh, auth}, deviceLabel?}` → `201`. 같은 `endpoint`는 갱신(`200`) | `400 push_endpoint_denied`(SEC-15) |
| `DELETE /push/subscriptions/{id}` | 관리자 | → `204` | — |

Slack은 발송 전용이다. Slack에서 받는 엔드포인트가 없고 서버가 Slack을 읽지도 않는다(X10, SEC-15).

### 11.3 대시보드, 응답 대기, 시스템

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /dashboard?projectId` | 관리자 | 04 9절 지표(FR-TKT-15) → 아래 예시. 분모 0·값 없음은 `null` | — |
| `GET /inbox` | 관리자 | 내 응답 대기(FR-TKT-16), 04 10절 정렬 → `{items: [{ticket: TicketSummary, projectName, requestSummary, decision, approval, errorCommentId}], count}` | — |
| `GET /system/status` | 관리자 | → `SystemStatus` | — |
| `POST /system/check` ⓘ | 관리자 | 도구·`claude`·`gh`·샌드박스 "다시 확인" → `SystemStatus` | — |
| `PUT /system/dispatch` | 관리자 | `{paused}` → `SystemStatus`(`server_state.dispatch_paused`) | `409 update_in_progress`(운영 반영이 배정을 멈춘 동안의 `paused=false`) |

`SystemStatus = {dispatchPaused, aiBlocked: {reason, since} | null, limit: {resumeAt, detectedAt} | null, running: {ai, build}, max: {ai, build}, queued, resourcePaused, tools: [{name, ok, version, message}], disk: {freeBytes, blocked}, helpers: {rootd, updater, monitor}, version: {tag, commit}, warnings: [{code, message}], lastBackup: {at, ok, sizeBytes} | null, checkedAt}`. `resourcePaused`는 자원 일시정지 작업 수, `helpers`의 값은 `ok`·`not_installed`·`error`다. `warnings`에는 Slack·외부 감시가 없어 서버 중단을 알릴 수 없음(21 9절), Slack 토큰 scope 과다(SEC-15) 등을 담는다.

로그·진단·백업(`spec/operations/14-nfr-logging.md`):

| 메서드·경로 | 권한 | 요청 → 응답 |
|---|---|---|
| `POST /client-errors` | 관리자 | `{message, stack, route, appVersion, userAgent, at, lastRequestId?}`(8KB, 세션당 분당 20건) → `204` |
| `GET /system/logs?source=server\|access\|client&level&requestId&runId&ticketKey&from&to&limit&cursor` | 관리자 | 조건에 맞는 로그 줄을 최신순으로 반환. `from`~`to`는 최대 7일, `limit` 기본 200·최대 1000 |
| `GET /system/logs/download?source&date` | 관리자 | 하루치 gzip 파일 |
| `GET /tickets/{ticket}/diagnostics` | 관리자 | zip 진단 묶음(14 3.4절) |
| `PUT /system/log-level` | 관리자 | `{level:'info'\|'debug'}` → `204` |
| `GET /system/backups`, `POST /system/backups` ⓘ | 관리자 | 백업 목록·마지막 결과 조회 / "지금 백업" |

```json
GET /api/v1/dashboard
200 { "waiting": { "count": 2, "longestSinceAt": 1765400000000 },
      "running": [ { "ticketKey": "SHOP-13", "runId": "01JA9...", "persona": "impl_backend", "startedAt": 1765439000000 } ],
      "slots": { "ai": { "running": 1, "max": 2 }, "build": { "running": 0, "max": 1 } },
      "resourcePaused": [ { "ticketKey": "SHOP-15", "cause": "memory", "pausedAt": 1765439500000 } ],
      "resources": { "availableGiB": 2.1, "load": 0.62, "diskFreeGb": 31.5, "diskBlocked": false },
      "cleanupCandidates": { "count": 0, "totalBytes": 0 },
      "selfHeal": { "openByGrade": { "critical": 0, "high": 0, "medium": 1, "low": 0 },
                    "approvalWaiting": 1, "autoApplied7d": 2, "rolledBack7d": 0 },
      "queued": 3, "queuedByReason": { "dependency": 2, "slot": 1 }, "limit": null,
      "byColumn": { "inbox": 1, "design": 2, "approval": 1, "develop": 1, "deliver": 0, "done": 12, "canceled": 1 },
      "openByPriority": { "urgent": 0, "high": 1, "medium": 4, "low": 0 },
      "throughput": { "days7": 3, "days30": 11 }, "avgLeadTimeMs": 86400000,
      "runSuccessRate7d": 0.92, "failed": [], "costUsd30d": null,
      "projects": [], "recentComments": [] }
```

`failed`는 `TicketSummary[]`, `projects`는 `Project[]`(전체 범위만, 프로젝트 범위는 `null`), `recentComments`는 최근 `Comment` 20건이다. `resources`·`cleanupCandidates`는 전체 범위만, `selfHeal`은 전체 범위와 기본 프로젝트만 값이 있고 그 밖은 `null`이다. `GET /inbox`에는 `applyState=approval_waiting`인 티켓도 담는다(`approval.kind='apply'`).

### 11.4 자원 상태 (FR-SCH-6·12)

`GET /system/resources` · 권한 `관리자` · 공통 오류만. 읽기 전용이며 임계값 변경은 4.4절의 `resources.*`다.

```json
200 { "sampledAt": 1765440000000,
      "memory": { "availableGiB": 2.1, "effectiveGiB": 0.6,
                  "assign": 3.0, "pause": 1.5, "emergency": 0.75, "resume": 4.0 },
      "load":   { "value": 0.62, "cpuCount": 12, "assign": 0.75, "pause": 1.5, "resume": 0.6 },
      "disk":   { "freeGb": 31.5, "blocked": false, "assign": 5, "pause": 2, "resume": 6 },
      "slots":  { "ai": { "running": 1, "max": 2 }, "build": { "running": 0, "max": 1 } },
      "paused": [ { "ticketKey": "SHOP-15", "jobId": "01JAB...",
                    "pause": { "cause": "memory", "detail": { "value": 1.2, "threshold": 1.5 },
                               "stage": "claude", "pausedAt": 1765439500000, "pauseCount": 1, "promotedAt": null } } ],
      "queuedByReason": { "resource": 1, "dependency": 2 } }
```

표본 읽기에 실패한 값은 `null`이다. 일시정지·재개를 직접 실행하는 API는 없다(서버가 자동 판정). 관리자는 5.3절의 `pause`·`cancel`을 쓴다.

### 11.5 디스크 정리 (FR-CLN-1·4·7·8)

```ts
interface CleanupRun {                         // 07 3.10절 cleanup_runs
  id: string; triggerKind: 'auto' | 'manual'; autoDelete: boolean;
  startFreeGb: number; endFreeGb: number | null; targetGb: number; freedBytes: number;
  result: 'target_reached' | 'below_target' | 'below_start' | 'blocked' | 'interrupted' | null;
  scannedAt: number | null; scanPartial: boolean; startedAt: number; endedAt: number | null;
}
interface CleanupItem {                        // cleanup_items
  id: string; runId: string; rule: string;     // 'A1'~'A8' 또는 후보 분류
  path: string; projectId: string | null; sizeBytes: number;
  modifiedAt: number | null; inode: number | null;
  state: 'deleting' | 'deleted' | 'skipped' | 'failed' | 'candidate'; reason: string | null;
  approvedBy: string | null; approvedAt: number | null; createdAt: number; updatedAt: number;
  removable: boolean; impact: string;          // rule에서 계산. 'unremovable'은 false
}
```

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /cleanup/status` | 관리자 | → `{freeGb, startGb, targetGb, autoDelete, currentRun: CleanupRun \| null, lastRun: CleanupRun \| null, nextAutoAt, candidates: {count, totalBytes, scannedAt, partial}, rootd: 'ok'\|'not_installed'\|'error'}` | — |
| `GET /cleanup/preview` | 관리자 | 삭제·잠금 없이 판정만(20 8.1절) → `{computedAt, estimatedBytes, items: [{rule, path, projectId, sizeBytes, willDelete, skipReason}]}` | — |
| `POST /cleanup/runs` ⓘ | 관리자 | "지금 정리"(화면에서 확인 1회) `{}` → `202 {cleanupRunId}`. `autoDelete=false`면 미리보기·후보 수집만 | `409 cleanup_running` |
| `GET /cleanup/candidates` | 관리자 | 가장 최근 스캔 → `{runId, scannedAt, expiresAt, partial, items: CleanupItem[]}`(크기 순, 최대 200). 스캔이 없으면 `runId=null` | — |
| `POST /cleanup/candidates/approve` ⓘ | 재인증 | `{runId, items: [{id, sizeBytes, modifiedAt, inode}]}`(1~200개) → `202 {cleanupRunId, itemIds}` | `409 stale_target`, `409 candidate_expired`(스캔 후 24시간), `409 protected_target`, `409 not_removable`, `409 already_decided` |
| `GET /cleanup/runs` | 관리자 | → `CleanupRun` 페이지(최신순) | — |
| `GET /cleanup/runs/{id}/items?state` | 관리자 | → `CleanupItem` 페이지 | — |

- 승인은 요청의 **모든 항목**이 검사를 통과해야 시작한다. 하나라도 실패하면 아무것도 지우지 않고 `409`이며 `details`에 항목 ID(`path`)와 사유(`message`)를 담는다. `current`는 `null`이다. 거부도 감사 로그에 남긴다.
- 승인 후 삭제 직전 재검사(20 7절)에서 걸린 항목은 `skipped`와 사유로 남고 나머지는 진행한다. 결과는 `cleanup.updated`와 이력으로 확인한다.
- 자동 삭제 대상을 추가·지정하거나 임의 경로를 삭제하는 API는 없다. 설정(`cleanup.*`)은 4.4절이다.

### 11.6 자가 장애와 운영 반영 (FR-HEAL-2·5~9)

```ts
interface Incident {                           // 07 3.11절 incidents
  id: string; fingerprint: string; detector: 'DET-1' | 'DET-2' | 'DET-3' | 'DET-4' | 'DET-5' | 'DET-6';
  errorClass: string; message: string; severity: IncidentInfo['severity']; importance: IncidentInfo['importance'];
  disposition: 'created' | 'merged' | 'suppressed' | 'recorded';
  ticketId: string | null; ticketKey: string | null; detail: Record<string, unknown>; occurredAt: number;
}
interface SelfUpdate {                         // self_updates. 서버 내부 경로는 제외
  id: string; ticketId: string | null; fromCommitSha: string; toCommitSha: string; tagName: string | null;
  mode: 'auto' | 'approved'; approvalId: string | null; hasMigration: boolean; step: number;  // 1~10(21 8.2절)
  waitRetryCount: number; result: 'applied' | 'failed' | 'rolled_back' | 'returned' | null;
  failureSummary: string | null; requestedAt: number; switchedAt: number | null; endedAt: number | null;
}
```

| 메서드·경로 | 권한 | 요청 → 응답 | 주요 오류 |
|---|---|---|---|
| `GET /incidents?disposition&detector&fingerprint&ticketId&from&to` | 관리자 | 자가 장애 발생 목록(보류분 포함) → `Incident` 페이지 | — |
| `GET /self-heal/status` | 관리자 | → `{enabled, autoApply, updater, version: {tag, commit}, openByGrade, approvalWaiting, suppressed24h, currentUpdate: SelfUpdate \| null}` | — |
| `POST /tickets/{ticket}/incident/ack` | 관리자 | 장애 "확인": 재알림 중지 → `Ticket`. 이미 확인했으면 그대로 `200` | `409 action_not_allowed`(`critical`·`high`가 아님, 자가 장애 티켓이 아님) |
| `PUT /tickets/{ticket}/incident/grade` ⓘ | 재인증 | `{grade, expectedGrade}` → `Ticket`. 올리면 그 등급의 알림을 다시 보냄 | `409 stale_target`, `409 not_incident_ticket`, `409 ticket_closed`(`canceled`) |
| `GET /tickets/{ticket}/apply` | 관리자 | → `{applyState, approval: Approval \| null, fromCommitSha, toCommitSha, conditions: [{id: 'AA-1'…'AA-8', passed, detail}], commits: GitCommit[], hasMigration, protectedFiles: string[], updater, updates: SelfUpdate[]}` | `404 not_found`(`applyState` 없음) |
| `GET /tickets/{ticket}/apply/diff` | 관리자 | `C..M` 전체 diff → 8.1절 diff 형식 | `404 not_found` |
| `GET /self-updates` | 관리자 | 반영·롤백 이력 → `SelfUpdate` 페이지(최신순) | — |

- 자가 장애 티켓 목록은 `GET /tickets?origin=system&projectId=<기본 프로젝트>`이며 `grade`·`applyState`로 거른다. 티켓을 만드는 API는 없다(서버 내부 생성).
- 반영 승인·거부는 7절이다. `updater`는 `ok`·`not_installed`·`error`이며 `ok`가 아니면 화면은 승인 버튼을 끄고 수동 업데이트(15 8.1절)를 안내한다.
- **롤백**은 점검·관찰 실패 때 업데이트 프로세스가 자동으로 하며(21 8.3절) 수동 롤백 API는 없다. 결과는 `applyState=rolled_back`, `SelfUpdate.result`, 코멘트로 확인한다. 머지한 코드를 되돌리려면 8.3절의 `POST /tickets/{ticket}/revert`("되돌리기 티켓 만들기")를 쓰고, 서버가 멈춘 뒤의 롤백은 15 8.2절의 호스트 명령으로 한다.
- 설정(`selfHeal.*`, 자동 반영 다시 켜기 포함)은 4.4절이다.

## 12. 기능 요구사항 대응표

사용자 조작이나 화면 조회가 있는 `FR-*`와 대응 절·경로다.

| FR | 대응 |
|---|---|
| FR-PRJ-1 | `POST /onboarding`, `POST /import` |
| FR-PRJ-2·3·4 | `GET /projects`, `GET`·`PATCH /projects/{project}` |
| FR-PRJ-5 | 4.4 설정·비밀정보 |
| FR-PRJ-6·7·8 | `…/remote`, `…/archive`·`unarchive`, `…/delete` |
| FR-PRJ-9~12, 15 | 4.2 마법사 |
| FR-PRJ-13·14 | 4.3 import, `…/check` |
| FR-TKT-1~6 | 5.1·5.2 |
| FR-TKT-7·8·11 | 6절 코멘트, 5.2 첨부 |
| FR-TKT-9 | `POST /decisions/{id}/answer`·`pause` |
| FR-TKT-10 | 7절 |
| FR-TKT-12 | 6절 조회, 10절 이벤트(작성은 서버) |
| FR-TKT-13·14 | `GET /tickets`, `GET /tickets/board` |
| FR-TKT-15·16 | `GET /dashboard`, `GET /inbox` |
| FR-TKT-17 | 11.2 |
| FR-WF-1~7 | 5절 조회·생성·이력, 9.2 릴리즈 생성(전이는 서버) |
| FR-WF-8·9 | 7절, `alwaysApproveSpec` |
| FR-WF-10·11·12 | 5.3 티켓 동작, 6절 답변 |
| FR-SPEC-2·3·5·7·8·10·12·14 | 8.1, 6절(`anchor`), 8.3 |
| FR-SPEC-4·9·11·13 | 8.2, 7절 |
| FR-ENG-1·5·10~12 | 5.3, 6절, 11.1, 11.3, 10절 |
| FR-GIT-9·11·12·13·14 | 5.3(`retry`, `complete_without_push`), 8.3, `…/remote`, 설정 `git.mergeMode` |
| FR-REL-1·6·8·11 | 9절, 7절 |
| FR-REL-4·10 | `…/release/artifact`, 4.4 비밀정보·`deploy/check` |
| FR-PRJ-16~19 | 4.1 기본 프로젝트, 4.4 설정(`locked`) |
| FR-WF-14·15 | 5.3(`pause`·`cancel`), 7절(`apply`), 11.6 |
| FR-AGT-1·5·9·11 | `GET /personas`, `PATCH /tickets/{ticket}`(`persona`), 4.4 `personas.*`, 2절 `persona` 필드 |
| FR-SCH-3·6·7·12 | 5.2(`dependsOn`·`changeFiles`), 4.4 `resources.*`·`maxConcurrent*`, 11.4, `queue.blockedBy` |
| FR-CLN-1·4·7·8 | 11.5, 4.4 `cleanup.*` |
| FR-HEAL-1·2·5~9 | 4.1, 7절, 11.6, 4.4 `selfHeal.*` |

18~21의 사용자 조작별 엔드포인트(권한·주요 오류는 각 절의 표):

| 조작 | 엔드포인트 | 권한 |
|---|---|---|
| 하위 티켓 담당 역할 지정·변경 | `PATCH /tickets/{ticket}` (5.2) | 관리자 |
| 역할 추가 지침 저장 | `PATCH /settings`, `PATCH /projects/{project}/settings` (4.4) | 관리자 |
| 의존성·변경 예상 파일 수정 | `…/relations`, `PATCH /tickets/{ticket}` (5.2) | 관리자 |
| 동시 실행 수·자원 임계값·`exclusiveTests` 변경 | 설정 `PATCH` (4.4) | 관리자(기본 프로젝트의 `exclusiveTests`는 고정) |
| 자원 일시정지 티켓의 일시정지·취소 | `POST /tickets/{ticket}/actions/{action}` (5.3) | 관리자 |
| 정리 현황·미리보기·후보·이력 조회, 지금 정리 | `/cleanup/*` (11.5) | 관리자 |
| 삭제 후보 승인, `cleanup.*` 변경 | `POST /cleanup/candidates/approve`, `PATCH /settings` | 재인증 |
| 장애 목록 조회, 장애 "확인" | `GET /incidents`, `…/incident/ack` (11.6) | 관리자 |
| 등급 변경, `selfHeal.*` 변경 | `…/incident/grade`, `PATCH /settings` | 재인증 |
| 반영 승인 / 거부 | `POST /approvals/{id}/approve`·`reject` (7) | 재인증 / 관리자 |
| 반영 결과·롤백 확인, 되돌리기 티켓 | `GET /self-updates`, `…/apply`, `…/revert` | 관리자 |

다음은 서버가 자동으로 수행해 호출 API가 없다: FR-SPEC-1·6, FR-ENG-2~4·6~9·13, FR-GIT-1~8·10·15, FR-REL-2·3·5·7·9·12, FR-AGT-2~4·6~8·10, FR-SCH-1·2·4·5·8~11, FR-CLN-2·3·5·6·9, FR-HEAL-3·4·10.
