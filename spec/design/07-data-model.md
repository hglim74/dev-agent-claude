# 07. 데이터 모델 및 저장소 설계

이 문서는 SQLite 스키마, 상태 enum, 저장 위치와 동기화 규칙, 마이그레이션, 삭제·보관 정책을 정의한다. 용어와 ID(`INH-xx`)는 `spec/01-overview.md`, 경로·프로세스·설정 계층은 `spec/02-architecture.md`, 기능은 `spec/requirements/03-projects.md`(FR-PRJ), `04-tickets.md`(FR-TKT), `05-workflows.md`(FR-WF), `06-spec-docs.md`(FR-SPEC)를 따른다. 새 기능이 저장하는 값의 의미와 판정 규칙은 `spec/design/18-agent-personas.md`(FR-AGT), `spec/design/19-scheduling-resources.md`(FR-SCH), `spec/operations/20-disk-cleanup.md`(FR-CLN), `spec/operations/21-self-healing.md`(FR-HEAL)가 단일 출처이며(이하 18~21), 이 문서는 저장 구조만 정한다. 미팅룸의 값의 의미와 판정 규칙은 `spec/requirements/23-meeting-rooms.md`(FR-MTG, 이하 23)가 단일 출처다.

실행·판정 규칙(Step 8), Git 절차(Step 9), 배포 절차(Step 10), 인증·비밀값 암호화(Step 11), API·이벤트 형식(Step 12), 로그 보존·백업 주기(Step 14)는 각 담당 문서가 정의한다. 담당 문서가 컬럼이나 enum 값을 더 필요로 하면 5절의 마이그레이션으로 추가하고 이 문서를 함께 고친다.

## 1. 공통 규칙

| 항목 | 규칙 |
|---|---|
| DB | SQLite(WAL), 파일 `<dataRoot>/db/devserver.sqlite`(권한 600). 연결마다 `PRAGMA foreign_keys=ON`, `busy_timeout=5000`, `synchronous=FULL` |
| 테이블 | 모두 `STRICT`. 테이블·열 이름은 `snake_case`, API·TypeScript에서는 `camelCase`(`waiting_for` ↔ `waitingFor`) |
| 기본 키 | `id TEXT`에 ULID(26자). 예외: `ai_sessions.id`는 `claude --session-id`에 넘기는 UUID, `events.id`는 증가 정수. `spec/requirements/06-spec-docs.md` 7.1절의 `Run:` 값은 `runs.id` 전체를 쓴다(예시는 줄인 값) |
| 시각 | `INTEGER`, UTC epoch 밀리초. 열 이름은 `_at`으로 끝난다 |
| 불리언 | `INTEGER` 0·1 |
| JSON | `TEXT` + `CHECK(json_valid(...))`. 열 이름은 `_json`으로 끝난다. 쓰기 전에 `packages/shared`의 Zod 스키마로 검증 |
| 길이·개수 | 화면 입력 한도(제목 120자 등)는 Zod로 검증하고, DB `CHECK`는 불변식만 둔다 |
| 비밀값 | 평문을 어떤 열에도 저장하지 않는다 |

## 2. ERD

`PK`·`FK`와 핵심 열만 표시한다. 전체 열은 3절이다.

```mermaid
erDiagram
    users ||--o{ auth_sessions : "로그인"
    users ||--o{ push_subscriptions : "기기 구독"
    users ||--o{ approvals : "결정"

    projects ||--o{ wizard_steps : "온보딩·import"
    projects ||--o{ wizard_artifacts : "생성 목록"
    projects ||--o{ settings : "프로젝트 설정"
    projects ||--o{ tickets : "소유"
    projects ||--o{ secret_refs : "비밀정보"
    projects ||--o{ spec_documents : "색인"
    projects ||--o{ git_commits : "commit"
    projects ||--o{ trash_entries : "휴지통"
    projects ||--o{ meeting_rooms : "미팅룸"

    tickets ||--o{ tickets : "상위·하위"
    tickets ||--o{ ticket_relations : "의존·연관"
    tickets ||--o{ ticket_labels : "라벨"
    tickets ||--o{ ticket_events : "이력"
    tickets ||--o{ settings : "티켓 재정의"
    tickets ||--o{ plans : "계획"
    plans ||--o{ plan_items : "항목"
    tickets ||--o{ comments : "소통"
    comments ||--o{ comment_revisions : "이전 본문"
    comments ||--o| comment_anchors : "문서 위치"
    comments ||--o{ attachments : "첨부"
    tickets ||--o{ decision_requests : "질문"
    tickets ||--o{ approvals : "승인"
    approvals ||--o{ approval_documents : "대상 문서"
    approvals ||--o{ spec_approvals : "문서 승인"

    tickets ||--o{ jobs : "큐"
    jobs ||--o{ runs : "작업 실행"
    jobs ||--o{ command_runs : "명령 실행"
    ai_sessions ||--o{ runs : "AI 세션"
    limit_events ||--o{ runs : "한도"

    tickets ||--o| ticket_branches : "브랜치"
    tickets ||--o{ git_commits : "commit 연결"
    git_commits ||--o{ spec_revisions : "spec 개정"
    tickets ||--o| releases : "릴리즈"
    releases ||--o{ release_manual_steps : "수동 단계"

    tickets ||--o{ notifications : "알림"
    notifications ||--o{ notification_deliveries : "발송"
    cleanup_runs ||--o{ cleanup_items : "항목·후보·승인"
    cleanup_runs ||--o{ cleanup_locks : "삭제 중 잠금"
    projects ||--o{ cleanup_locks : "배정 보류"
    users ||--o{ cleanup_items : "삭제 승인"
    tickets ||--o{ incidents : "오류 발생 이력"
    tickets ||--o{ self_updates : "운영 반영 이력"
    approvals ||--o{ self_updates : "반영 승인"

    meeting_rooms ||--o{ meeting_messages : "발언"
    meeting_rooms ||--o{ meeting_runs : "미팅 run"
    meeting_rooms ||--o{ meeting_summaries : "정리본 버전"
    meeting_runs ||--o{ meeting_messages : "응답 생성"
    meeting_runs ||--o| meeting_summaries : "정리 생성"
    meeting_summaries ||--o{ meeting_action_items : "action item"
    meeting_messages ||--o{ meeting_action_items : "출처 발언"
    tickets ||--o| meeting_action_items : "연결 티켓"

    audit_logs }o..o| projects : "감사(FK 없음)"
```

## 3. 테이블 정의

아래 SQL을 순서대로 실행하면 빈 DB가 만들어져야 한다. Drizzle 스키마(`apps/server/src/db/`)는 이 정의와 같아야 한다.

### 3.1 사용자, 서버 상태

```sql
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,                 -- 해시 방식은 Step 11
  role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin')),
  disabled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE auth_sessions (                    -- 웹 로그인 세션(AI 세션과 다름)
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  user_agent TEXT,
  ip TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  reauth_at INTEGER                             -- 마지막 재인증 시각(SEC-34)
) STRICT;
CREATE INDEX ix_auth_sessions_user ON auth_sessions(user_id, expires_at);

CREATE TABLE server_state (                     -- 서버 전역 상태(아래 키 목록)
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE idempotency_keys (                 -- 12 1.6절, 24시간 보관
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  status_code INTEGER,                          -- NULL = 첫 요청 처리 중
  response_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, key)
) STRICT;
```

`server_state`에 두는 값: 배정 일시중지(`dispatch_paused`), 마지막 정리 시각(`last_purge_at`), `ai_blocked`·`max_turns_unsupported`(08), 디스크 부족 `disk_blocked`·정상 종료 표시·마지막 `bootId`·마지막 백업 결과(14), 로그인 실패 횟수·기기 쿠키 해시·사용한 TOTP 구간(11), 로그인 `challengeToken` 해시(5분, 12), 다음 자동 정리 가능 시각(`cleanup_next_at`)·마지막 후보 스캔 시각(`cleanup_last_scan_at`)(20 2·5.1절). 자원 측정 표본(19 5절)은 메모리에만 두고 저장하지 않는다. `updated_at`은 같은 행의 직전 값보다 항상 크게 기록한다(12 1.5절의 `ETag`).

### 3.2 프로젝트, 설정, 비밀정보

```sql
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  ticket_prefix TEXT NOT NULL,
  slug_released INTEGER NOT NULL DEFAULT 0 CHECK (slug_released IN (0,1)),
                                               -- setup에서 취소하면 1: slug·접두어 재사용 허용
  next_ticket_no INTEGER NOT NULL DEFAULT 1,
  next_meeting_no INTEGER NOT NULL DEFAULT 1,  -- 미팅 키 번호 할당(23 1.4절). 티켓 번호와 별도
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  stack TEXT NOT NULL CHECK (stack IN ('flutter','android','node','other')),
  folder_path TEXT NOT NULL,                   -- 심볼릭 링크를 해석한 절대 경로
  status TEXT NOT NULL CHECK (status IN ('setup','active','archived','deleted')),
  created_via TEXT NOT NULL CHECK (created_via IN ('onboarding','import','system')),
  is_system INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0,1)),  -- 기본 프로젝트(03 8절)
  origin_url TEXT,                             -- NULL이면 "원격 미연결"
  github_owner TEXT,
  github_repo TEXT,
  check_result_json TEXT CHECK (check_result_json IS NULL OR json_valid(check_result_json)),
  checked_at INTEGER,
  last_synced_commit TEXT,                     -- 기본 브랜치 동기화 위치
  synced_at INTEGER,
  sync_error TEXT,
  last_activity_at INTEGER NOT NULL,
  archived_at INTEGER,
  deleted_at INTEGER,
  purged_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (is_system = 0 OR status IN ('setup','active'))       -- 보관·삭제 불가(FR-PRJ-17)
) STRICT;
CREATE UNIQUE INDEX ux_projects_system ON projects(is_system) WHERE is_system = 1;
CREATE UNIQUE INDEX ux_projects_slug ON projects(slug) WHERE slug_released = 0;
CREATE UNIQUE INDEX ux_projects_prefix ON projects(ticket_prefix) WHERE slug_released = 0;
CREATE UNIQUE INDEX ux_projects_folder ON projects(folder_path) WHERE status <> 'deleted';
CREATE INDEX ix_projects_status ON projects(status, last_activity_at);

CREATE TABLE wizard_steps (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  step_key TEXT NOT NULL CHECK (step_key IN
    ('basic','folder','claude_init','github','settings',   -- 온보딩 1~5
     'select','detect','confirm','supplement',             -- import 1~4
     'finish')),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','done','failed','skipped')),
                                               -- 대기·진행 중·완료·실패·건너뜀
  input_json TEXT CHECK (input_json IS NULL OR json_valid(input_json)),
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, step_key)
) STRICT;

CREATE TABLE wizard_artifacts (                 -- 되돌리기 대상(서버가 직접 만든 것만)
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('dir','file','appended_lines','git_init','commit','github_repo')),
  ref TEXT NOT NULL,                           -- 경로, commit 해시, owner/repo
  content_sha TEXT,                            -- 파일이 그대로인지 확인
  reverted_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_wizard_artifacts_project ON wizard_artifacts(project_id);

CREATE TABLE trash_entries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('project_folder','worktree')),
  original_path TEXT NOT NULL,
  trash_path TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,                 -- 이동 시각 + 30일
  purged_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_trash_due ON trash_entries(expires_at) WHERE purged_at IS NULL;

CREATE TABLE secret_refs (                      -- 비밀정보의 위치와 설정 여부
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,  -- NULL = 전역
  name TEXT NOT NULL,                          -- 예: SLACK_BOT_TOKEN, play_service_account
  storage TEXT NOT NULL CHECK (storage IN ('env','file','db')),
  ref TEXT,                                    -- env 변수 이름 또는 파일 절대 경로
  ciphertext BLOB,                             -- storage='db'만. 암호화 방식은 Step 11
  nonce BLOB,
  key_version INTEGER,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK ((storage = 'db') = (ciphertext IS NOT NULL)),
  CHECK ((storage = 'db') = (ref IS NULL))
) STRICT;
CREATE UNIQUE INDEX ux_secret_global ON secret_refs(name) WHERE project_id IS NULL;
CREATE UNIQUE INDEX ux_secret_project ON secret_refs(project_id, name) WHERE project_id IS NOT NULL;
```

`server.env`에서만 읽는 기동 비밀값(`spec/02-architecture.md` 9.1절)은 `storage='env'`다. 어느 비밀값을 `file`·`db`에 둘지는 Step 10·11이 정한다.

### 3.3 티켓, 관계, 이력, 계획

```sql
CREATE TABLE tickets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  number INTEGER NOT NULL,                     -- projects.next_ticket_no에서 할당
  key TEXT NOT NULL,                           -- <접두어>-<number>
  type TEXT NOT NULL CHECK (type IN ('new_dev','issue','enhancement','release','subtask','setup')),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN
    ('open','analyzing','spec_writing','spec_review','spec_approval','planning','implementing',
     'documenting','versioning','building','testing','release_approval','merging','deploying',
     'manual_step','done','canceled')),
  waiting_for TEXT NOT NULL DEFAULT 'none' CHECK (waiting_for IN ('none','answer','approval','action','limit','resource')),
  hold_reason TEXT CHECK (hold_reason IN
    ('paused','question_paused','failed','interrupted','limit_exhausted','step_limit','plan_confirm',
     'request_changed','dependency_canceled','no_change_needed','no_subtasks','release_rework',
     'push_failed','manual_step')),
  waiting_since_at INTEGER,
  resolution TEXT CHECK (resolution IN ('completed','no_change','canceled','replanned','parent_canceled')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('urgent','high','medium','low')),
  parent_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
  plan_order INTEGER,
  stop_after_plan INTEGER NOT NULL DEFAULT 0 CHECK (stop_after_plan IN (0,1)),          -- "계획 후 멈춤"
  always_approve_spec INTEGER NOT NULL DEFAULT 0 CHECK (always_approve_spec IN (0,1)),  -- APC-7
  spec_verdict TEXT CHECK (spec_verdict IN ('change_needed','no_change','no_action')),
  spec_rejected INTEGER NOT NULL DEFAULT 0 CHECK (spec_rejected IN (0,1)),              -- 05 10.1절
  request_changed_at INTEGER,                  -- 05 9.4절, 처리하면 NULL
  steps_since_confirm INTEGER NOT NULL DEFAULT 0,  -- maxSteps(T-C-08)
  auto_fix_count INTEGER NOT NULL DEFAULT 0,       -- T-NEW-12의 수정 하위 티켓 수
  revert_of_sha TEXT,                          -- 되돌리기 티켓의 대상 merge commit(09)
  origin TEXT NOT NULL CHECK (origin IN ('admin','plan','system')),  -- 생성 주체(04 2.2절)
  persona TEXT CHECK (persona IN               -- subtask의 담당 역할(18 4.2절). NULL이면 impl_general로 배정
    ('impl_backend','impl_frontend','impl_database','impl_system','impl_network','impl_general',
     'reviewer_tester','tech_writer')),
  change_files_json TEXT CHECK (change_files_json IS NULL OR json_valid(change_files_json)),
                                               -- subtask의 변경 예상 파일(19 3.1절). NULL = 알 수 없음
  -- 아래 열은 자가 장애 티켓(type='issue', origin='system')만 값을 갖는다(21 4~7절)
  fingerprint TEXT,                            -- 오류 지문 SHA-256(16진 64자)
  fix_generation INTEGER NOT NULL DEFAULT 0,   -- 같은 지문의 수정 세대. 첫 티켓 0
  severity TEXT CHECK (severity IN ('S1','S2','S3','S4')),
  importance TEXT CHECK (importance IN ('I1','I2','I3')),
  grade TEXT CHECK (grade IN ('critical','high','medium','low')),         -- 현재 등급
  server_grade TEXT CHECK (server_grade IN ('critical','high','medium','low')),
                                               -- 서버 규칙·AI 상향의 값. 관리자 변경은 grade만 바꾼다(AA-1)
  auto_apply_blocked INTEGER NOT NULL DEFAULT 0 CHECK (auto_apply_blocked IN (0,1)),
                                               -- 24시간 내 재발, 롤백된 지문
  apply_state TEXT CHECK (apply_state IN
    ('evaluating','approval_waiting','queued','applying','applied','rolled_back','failed','rejected','superseded')),
  incident_run_count INTEGER NOT NULL DEFAULT 0,  -- 하위 포함 AI run 수(상한 15). "재시도"하면 0
  acked_at INTEGER,                            -- 장애 "확인" 버튼
  acked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  realert_count INTEGER NOT NULL DEFAULT 0,    -- 보낸 재알림 수
  next_realert_at INTEGER,                     -- NULL = 재알림 없음
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,  -- NULL = 서버
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,                        -- 종료 상태 진입 시각
  UNIQUE (project_id, number),
  CHECK ((type = 'subtask') = (parent_id IS NOT NULL)),
  CHECK ((type = 'subtask') = (plan_order IS NOT NULL)),
  CHECK ((waiting_for = 'action') = (hold_reason IS NOT NULL)),
  CHECK ((status IN ('done','canceled')) = (resolution IS NOT NULL)),
  CHECK (status NOT IN ('done','canceled') OR waiting_for = 'none'),
  CHECK (type = 'subtask' OR (persona IS NULL AND change_files_json IS NULL)),
  CHECK (type <> 'setup' OR origin = 'system'),
  CHECK ((type = 'issue' AND origin = 'system') = (fingerprint IS NOT NULL)),
  CHECK ((fingerprint IS NULL) = (severity IS NULL)),
  CHECK ((fingerprint IS NULL) = (importance IS NULL)),
  CHECK ((fingerprint IS NULL) = (grade IS NULL)),
  CHECK ((fingerprint IS NULL) = (server_grade IS NULL)),
  CHECK (apply_state IS NULL OR (fingerprint IS NOT NULL AND status = 'done' AND resolution IS 'completed'))
) STRICT;
CREATE INDEX ix_tickets_key ON tickets(key);
CREATE INDEX ix_tickets_list ON tickets(project_id, updated_at DESC);
CREATE INDEX ix_tickets_board ON tickets(project_id, status, priority);
CREATE INDEX ix_tickets_waiting ON tickets(waiting_for, priority, waiting_since_at) WHERE waiting_for <> 'none';
CREATE INDEX ix_tickets_parent ON tickets(parent_id, plan_order);
CREATE INDEX ix_tickets_completed ON tickets(completed_at) WHERE completed_at IS NOT NULL;
CREATE UNIQUE INDEX ux_tickets_open_release ON tickets(project_id)
  WHERE type = 'release' AND status NOT IN ('done','canceled');
CREATE UNIQUE INDEX ux_tickets_open_fingerprint ON tickets(fingerprint)
  WHERE fingerprint IS NOT NULL AND status NOT IN ('done','canceled');   -- 지문당 미종료 1건
CREATE INDEX ix_tickets_fingerprint ON tickets(fingerprint, created_at) WHERE fingerprint IS NOT NULL;
CREATE INDEX ix_tickets_apply ON tickets(apply_state) WHERE apply_state IS NOT NULL;
CREATE INDEX ix_tickets_realert ON tickets(next_realert_at) WHERE next_realert_at IS NOT NULL;

CREATE TABLE ticket_labels (
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  PRIMARY KEY (ticket_id, label)
) STRICT;
CREATE INDEX ix_ticket_labels_label ON ticket_labels(label);

CREATE TABLE ticket_relations (
  from_ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  to_ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('depends_on','relates')),  -- from이 to에 의존
  created_at INTEGER NOT NULL,
  PRIMARY KEY (from_ticket_id, to_ticket_id, kind),
  CHECK (from_ticket_id <> to_ticket_id),
  CHECK (kind <> 'relates' OR from_ticket_id < to_ticket_id)    -- 방향 없음: 1행만
) STRICT;
CREATE INDEX ix_ticket_relations_to ON ticket_relations(to_ticket_id, kind);

CREATE TABLE ticket_events (                    -- 전이·필드 변경 이력(추가만)
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('transition','waiting','field','relation','apply')),
                                               -- apply = applyState 전이(T-APL-01~12)
  actor TEXT NOT NULL CHECK (actor IN ('human','system','ai')),
  event TEXT NOT NULL,                         -- 전이 ID(T-NEW-04, T-C-01 등) 또는 필드 이름
  from_value TEXT,
  to_value TEXT,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_ticket_events_ticket ON ticket_events(ticket_id, created_at);

CREATE TABLE plans (                            -- 구현 계획과 spec 문서 계획
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('impl','spec')),
  revision INTEGER NOT NULL,                   -- 1부터. 재계획마다 +1
  source_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  result_hash TEXT NOT NULL,                   -- 같은 결과의 중복 적용 방지
  superseded_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (ticket_id, kind, revision),
  UNIQUE (ticket_id, kind, result_hash)
) STRICT;

CREATE TABLE plan_items (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  detail_json TEXT NOT NULL CHECK (json_valid(detail_json)),
                                               -- impl: 상세, 선행 순번, role, changeFiles(계획 원본) / spec: 목적, 내용, 의존, 검증 기준
  subtask_id TEXT UNIQUE REFERENCES tickets(id) ON DELETE SET NULL,  -- impl만
  doc_path TEXT,                               -- spec만
  doc_action TEXT CHECK (doc_action IN ('create','modify','delete')),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','canceled')),
                                               -- spec 항목의 완료. impl 완료는 하위 티켓 status
  commit_sha TEXT,
  UNIQUE (plan_id, seq)
) STRICT;
```

- `ticket_events.event`·`from_value`·`to_value`는 `status`, `waiting_for` 변경에도 쓴다. 제목·설명 변경은 `kind='field'`로 전후 값을 저장한다.
- 의존 순환, 같은 프로젝트·같은 상위 제약, 티켓당 의존 20개 제한은 서버가 저장 트랜잭션에서 검사한다.
- `setup` 티켓은 `open`·`done`·`canceled`만 사용한다. 유형별 허용 전이는 DB 제약이 아니라 전이 함수(FR-WF-1)가 검사한다.

### 3.4 설정

```sql
CREATE TABLE settings (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('global','project','ticket')),
  project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
  ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
  key TEXT NOT NULL,                           -- 예: model, deploy.track, personas.impl_backend.instructions
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((scope = 'global'  AND project_id IS NULL     AND ticket_id IS NULL) OR
         (scope = 'project' AND project_id IS NOT NULL AND ticket_id IS NULL) OR
         (scope = 'ticket'  AND project_id IS NULL     AND ticket_id IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX ux_settings_global ON settings(key) WHERE scope = 'global';
CREATE UNIQUE INDEX ux_settings_project ON settings(project_id, key) WHERE scope = 'project';
CREATE UNIQUE INDEX ux_settings_ticket ON settings(ticket_id, key) WHERE scope = 'ticket';
```

"상위 값 상속"은 행 삭제다. 코드 기본값은 저장하지 않는다. 서버가 바꾼 값(`selfHeal.autoApply` 자동 해제)은 `updated_by`가 `NULL`이다. 허용 키와 계층은 `spec/requirements/03-projects.md` 7.2절을 따른다.

### 3.5 코멘트, 첨부, 질문, 승인

```sql
CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author TEXT NOT NULL CHECK (author IN ('admin','ai','system')),
  kind TEXT NOT NULL CHECK (kind IN
    ('note','progress','question','answer','approval_request','approval','rejection','error')),
  body TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('web','server')),  -- web = 관리자 입력, server = ai·system 코멘트
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  meta_json TEXT CHECK (meta_json IS NULL OR json_valid(meta_json)),
                                               -- 조치 버튼, "이미 답변된 질문" 표시 등
  dedupe_key TEXT UNIQUE,                      -- 자동 코멘트 중복 방지
  delivered_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,  -- note·사유가 전달된 첫 run
  edited_at INTEGER,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_comments_ticket ON comments(ticket_id, created_at);
CREATE INDEX ix_comments_recent ON comments(created_at DESC);

CREATE TABLE comment_revisions (
  id TEXT PRIMARY KEY,
  comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  body TEXT NOT NULL,                          -- 편집·삭제 전 본문
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_comment_revisions ON comment_revisions(comment_id, created_at);

CREATE TABLE comment_anchors (                  -- spec 검토 코멘트(FR-SPEC-5)
  comment_id TEXT PRIMARY KEY REFERENCES comments(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  heading TEXT,
  line_start INTEGER,
  line_end INTEGER,
  quote TEXT,
  resolved_at INTEGER
) STRICT;
CREATE INDEX ix_comment_anchors_path ON comment_anchors(path);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,  -- NULL = 티켓 설명의 첨부
  file_name TEXT NOT NULL,
  stored_path TEXT NOT NULL UNIQUE,            -- dataRoot 기준 상대 경로
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 0 AND 20971520),
  sha256 TEXT NOT NULL,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_attachments_ticket ON attachments(ticket_id);

CREATE TABLE decision_requests (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  question_comment_id TEXT NOT NULL UNIQUE REFERENCES comments(id) ON DELETE CASCADE,
  answer_comment_id TEXT REFERENCES comments(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  mode TEXT NOT NULL CHECK (mode IN ('ask','pause')),   -- "일시정지"하면 pause로 변경
  stage TEXT NOT NULL,
  summary TEXT NOT NULL,
  options_json TEXT NOT NULL CHECK (json_valid(options_json)),  -- [{no, text, recommended}]
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','answered','expired')),
  selected_option INTEGER,
  decision_commit_sha TEXT,                    -- decisions.md 반영 commit. NULL이면 재개 전에 작성
  answered_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX ux_decision_open ON decision_requests(ticket_id) WHERE state = 'open';

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('spec','release','apply')),  -- apply = 운영 반영 승인(21 7.3절)
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','expired')),
  request_comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  decision_comment_id TEXT REFERENCES comments(id) ON DELETE SET NULL,
  commit_sha TEXT NOT NULL,                    -- 승인 대상 commit(apply는 머지 commit M)
  base_commit_sha TEXT,                        -- apply만: 요청 시점의 실행 버전 commit C
  criteria_json TEXT CHECK (criteria_json IS NULL OR json_valid(criteria_json)),  -- ["APC-2",...], apply는 불충족 ["AA-3",...]
  return_status TEXT CHECK (return_status IN ('implementing','documenting')),      -- T-NEW-14
  version_name TEXT,                           -- release만
  artifact_sha256 TEXT,                        -- release만
  track TEXT CHECK (track IN ('internal','alpha','beta','production')),  -- 승격 승인의 대상 트랙(10)
  user_fraction REAL,                          -- 승격 승인의 출시 비율 0~1(10)
  decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  decided_at INTEGER,
  expired_reason TEXT,
  created_at INTEGER NOT NULL,
  CHECK ((kind = 'apply') = (base_commit_sha IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX ux_approvals_pending ON approvals(ticket_id) WHERE state = 'pending';
CREATE INDEX ix_approvals_ticket ON approvals(ticket_id, kind, created_at);

CREATE TABLE approval_documents (
  approval_id TEXT NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  blob_sha TEXT,                               -- NULL = 삭제되는 문서
  PRIMARY KEY (approval_id, path)
) STRICT;
```

- 한 티켓의 미해결 질문과 미해결 승인 요청은 합쳐서 1건이다. 각 테이블의 부분 유일 인덱스에 더해 서버가 같은 트랜잭션에서 두 테이블을 함께 검사한다.
- 첫 답변·첫 승인 처리만 유효하게 `UPDATE ... WHERE id=? AND state='open'`(승인은 `'pending'`)의 변경 행 수 1을 확인한다.
- 승인된 기록도 "spec 다시 작성"(05 9.4절) 시 `expired`로 바꾼다. `planning`·`merging`·`deploying` 진입 검사는 `state='approved'`만 인정한다.
- `kind='apply'`의 요청 중에는 티켓이 `status='done'`, `waiting_for='none'`, `apply_state='approval_waiting'`이다. 반영 거부는 `rejected`, 다른 반영에 포함되어 닫히면 `expired`다. `queued`에서 승인 대기로 되돌아오면(T-APL-06) 새 요청 행을 만든다.

### 3.6 큐, 작업 실행, AI 세션

```sql
CREATE TABLE jobs (                             -- 큐(INH-30 대체)
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN
    ('claude_init','import_claude_md','analyze','spec_plan','spec_doc','spec_cross_check',
     'spec_optimize','impl_plan','implement','guide','version','build','test','merge_sub','merge','deploy',
     'failure_analysis')),
  resource TEXT NOT NULL CHECK (resource IN ('ai','build','other')),  -- 동시 실행 제한 구분
  persona TEXT CHECK (persona IN               -- resource='ai'만. 등록 트랜잭션에서 정함(18 4.1절)
    ('requirements_analyst','spec_writer','architect','impl_backend','impl_frontend','impl_database',
     'impl_system','impl_network','impl_general','reviewer_tester','tech_writer','release_engineer')),
  plan_item_id TEXT REFERENCES plan_items(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN
    ('queued','running','waiting','succeeded','failed','canceled')),
  wait_reason TEXT CHECK (wait_reason IN ('answer','approval','action','limit','resource')),
  queue_rank INTEGER NOT NULL DEFAULT 1,       -- 0 = 중단 복구(맨 앞), 1 = 일반
  queued_at INTEGER NOT NULL,
  not_before_at INTEGER,                       -- 한도 해제 예정 시각 등
  retry_count INTEGER NOT NULL DEFAULT 0,
  limit_wait_count INTEGER NOT NULL DEFAULT 0,
  interrupt_count INTEGER NOT NULL DEFAULT 0,  -- 연속 중단. 정상 종료 시 0
  -- 자원 일시정지·대기(19 7·8절)
  pause_cause TEXT CHECK (pause_cause IN ('memory','memory_emergency','load','disk')),  -- 마지막 일시정지 사유
  pause_detail_json TEXT CHECK (pause_detail_json IS NULL OR json_valid(pause_detail_json)),
                                               -- {"value":1.2,"threshold":1.5}
  pause_stage TEXT CHECK (pause_stage IN ('claude','verify','command')),  -- 재개 지점
  paused_at INTEGER,                           -- 마지막 일시정지 시각(재개 순서)
  pause_count INTEGER NOT NULL DEFAULT 0,      -- 3회면 승격
  promoted_at INTEGER,                         -- 장기 대기 승격
  protected_until_at INTEGER,                  -- 재개 직후 정지 제외(5분, 승격 15분)
  resource_wait_since_at INTEGER,              -- 자원 때문에 대기 시작(60분 알림). 배정되면 NULL
  scope_snapshot TEXT,                         -- 일시정지된 첫 run의 spawn 직전 작업 트리 해시
  port_slot INTEGER CHECK (port_slot BETWEEN 0 AND 15),  -- 시험 포트 번호 n(19 9절). 실행 중에만
  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  CHECK ((state = 'waiting') = (wait_reason IS NOT NULL)),
  CHECK ((resource = 'ai') = (persona IS NOT NULL)),
  CHECK (wait_reason IS NOT 'resource' OR (pause_cause IS NOT NULL AND paused_at IS NOT NULL))
) STRICT;
CREATE INDEX ix_jobs_dispatch ON jobs(state, queue_rank, queued_at);
CREATE UNIQUE INDEX ux_jobs_running_ticket ON jobs(ticket_id) WHERE state = 'running';       -- 티켓당 실행 1
CREATE UNIQUE INDEX ux_jobs_running_merge ON jobs(project_id)                                -- 머지 직렬화 잠금
  WHERE state = 'running' AND kind IN ('merge_sub','merge');
CREATE UNIQUE INDEX ux_jobs_running_port ON jobs(port_slot) WHERE state = 'running' AND port_slot IS NOT NULL;
CREATE UNIQUE INDEX ux_jobs_active_ticket ON jobs(ticket_id) WHERE state IN ('queued','running','waiting');

CREATE TABLE ai_sessions (
  id TEXT PRIMARY KEY,                         -- claude 세션 UUID
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  cwd TEXT NOT NULL,                           -- worktree 또는 프로젝트 폴더
  persona TEXT NOT NULL CHECK (persona IN      -- 한 세션의 역할은 바뀌지 않는다(18 4.4절)
    ('requirements_analyst','spec_writer','architect','impl_backend','impl_frontend','impl_database',
     'impl_system','impl_network','impl_general','reviewer_tester','tech_writer','release_engineer')),
  resumable INTEGER NOT NULL DEFAULT 1 CHECK (resumable IN (0,1)),
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_ai_sessions_ticket ON ai_sessions(ticket_id, last_used_at);

CREATE TABLE limit_events (                     -- 사용량 한도 사건(전 프로젝트 공통)
  id TEXT PRIMARY KEY,
  detected_at INTEGER NOT NULL,
  resume_at INTEGER NOT NULL,
  source_text TEXT,
  cleared_at INTEGER
) STRICT;
CREATE UNIQUE INDEX ux_limit_open ON limit_events((1)) WHERE cleared_at IS NULL;

CREATE TABLE runs (                             -- claude 구동 1회
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES ai_sessions(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN
    ('running','succeeded','failed','interrupted','limit_reached','needs_decision')),
  interrupt_reason TEXT CHECK (interrupt_reason IN ('stop','cancel','server','environment','resource')),
  persona TEXT NOT NULL CHECK (persona IN      -- spawn 시점 값(18 9절)
    ('requirements_analyst','spec_writer','architect','impl_backend','impl_frontend','impl_database',
     'impl_system','impl_network','impl_general','reviewer_tester','tech_writer','release_engineer')),
  pid INTEGER,
  pgid INTEGER,
  proc_start_ticks INTEGER,                    -- PID 재사용 판별
  model TEXT,
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),  -- 유효 설정 스냅샷
  input_json TEXT NOT NULL CHECK (json_valid(input_json)),    -- 시작 시 제목·설명·전달 코멘트 ID
  log_dir TEXT NOT NULL,                       -- logs/runs/<run-id>
  exit_code INTEGER,
  verify_exit_code INTEGER,                    -- NULL = 검증 명령 없음
  turns INTEGER,
  cost_usd REAL,                               -- 보고값 없으면 NULL
  head_before TEXT,
  head_after TEXT,
  failure_summary TEXT,
  result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),  -- 구조화 결과
  limit_event_id TEXT REFERENCES limit_events(id) ON DELETE SET NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  CHECK (interrupt_reason IS NULL OR status = 'interrupted')
) STRICT;
CREATE INDEX ix_runs_ticket ON runs(ticket_id, started_at);
CREATE INDEX ix_runs_job ON runs(job_id);
CREATE INDEX ix_runs_running ON runs(status) WHERE status = 'running';
CREATE INDEX ix_runs_stats ON runs(project_id, started_at, status);

CREATE TABLE command_runs (                     -- claude가 아닌 명령(준비·검증·빌드·시험·배포)
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,  -- 검증 명령이 속한 run
  kind TEXT NOT NULL CHECK (kind IN ('setup','verify','test','build','deploy_build','git','deploy')),
  command TEXT NOT NULL,                       -- 비밀값 가림 후 저장
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','interrupted','timed_out')),
  interrupt_reason TEXT CHECK (interrupt_reason IN ('stop','cancel','server','environment','resource')),
  pid INTEGER,
  pgid INTEGER,
  proc_start_ticks INTEGER,
  exit_code INTEGER,
  log_path TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
) STRICT;
CREATE INDEX ix_command_runs_job ON command_runs(job_id, started_at);
```

- 답변·승인·한도·일시정지처럼 같은 작업을 이어 가는 대기는 `jobs.state='waiting'`이다. 재시도를 소진했거나 명령이 실패하면 `failed`로 끝내고, "재시도"는 새 작업을 만든다. 그래서 실패 분석 작업(`failure_analysis`)을 같은 티켓에 등록할 수 있다.
- run 성공률(04 9절)은 `succeeded`와 `failed`만 센다.
- 한도 대기·답변 후 이어하기는 같은 세션을 이어받는 새 run 행을 만든다(08).
- 보관 프로젝트의 작업은 `queued`로 둔 채 배정 질의에서 `projects.status='active'`(설정 작업은 `'setup'`)로 거른다.
- 동시 실행(19 2절): 티켓당 `running` 1개는 `ux_jobs_running_ticket`, 프로젝트당 `merge`·(호환용) `merge_sub` 1개(머지 직렬화 잠금)는 `ux_jobs_running_merge`가 보장한다. 같은 프로젝트의 서로 다른 요청 티켓은 동시에 `running`일 수 있고, 같은 상위의 하위 티켓은 서로 동시에 `running`일 수 없다(19 3.2절). `maxConcurrentRuns`·빌드 슬롯·`exclusiveTests`·하위 순서는 배정 트랜잭션에서 검사한다.
- `queue.blockedBy`(19 10절, 20 7.2절)는 저장하지 않고 조회 시 계산한다. `cleanup_locks`에 있는 프로젝트의 작업은 배정하지 않는다.
- 자원 일시정지(19 7.2절): 한 트랜잭션에서 run `interrupted`·`interrupt_reason='resource'`, 작업 `waiting`·`wait_reason='resource'`, 티켓 `waiting_for='resource'`(`hold_reason` 없음)로 쓴다. `retry_count`·`interrupt_count`·`limit_wait_count`·`tickets.auto_fix_count`와 `attempt_no`는 늘리지 않는다.

### 3.7 브랜치, commit, spec 개정

```sql
CREATE TABLE ticket_branches (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,  -- 요청·하위 티켓 각 1행(19 4.1절)
  branch_name TEXT NOT NULL,                   -- 이름 규칙은 Step 9
  worktree_path TEXT,                          -- 정리 후 NULL
  base_commit TEXT NOT NULL,
  head_commit TEXT NOT NULL,                   -- 서버가 마지막으로 본 HEAD(외부 변경 감지)
  state TEXT NOT NULL CHECK (state IN ('active','merged','preserved','deleted')),
  merge_commit_sha TEXT,
  pr_number INTEGER,                           -- git.mergeMode='pr'의 PR 번호(09)
  pushed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE git_commits (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  sha TEXT NOT NULL,                           -- 40자
  ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  link_source TEXT CHECK (link_source IN ('server','trailer','head_range','manual')),
  origin TEXT NOT NULL CHECK (origin IN ('server','ai','external')),
  is_merge INTEGER NOT NULL DEFAULT 0 CHECK (is_merge IN (0,1)),
  on_default_branch INTEGER NOT NULL DEFAULT 0 CHECK (on_default_branch IN (0,1)),
  subject TEXT NOT NULL,
  committed_at INTEGER NOT NULL,
  pushed_at INTEGER,
  PRIMARY KEY (project_id, sha)
) STRICT;
CREATE INDEX ix_git_commits_ticket ON git_commits(ticket_id, committed_at);
CREATE INDEX ix_git_commits_sha ON git_commits(sha);

CREATE TABLE spec_documents (                   -- 기본 브랜치 색인(본문은 Git)
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  path TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('spec','index','guide','decisions','asset')),
  title TEXT,
  blob_sha TEXT,                               -- 삭제된 문서는 NULL
  version INTEGER NOT NULL DEFAULT 0,          -- vN의 N
  approval_status TEXT CHECK (approval_status IN ('draft','in_review','approved','deprecated')),
                                               -- category='spec'만. 나머지는 NULL
  deleted_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, path),
  CHECK ((category = 'spec') = (approval_status IS NOT NULL))
) STRICT;

CREATE TABLE spec_revisions (                   -- (commit, 경로) 1행
  project_id TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  path TEXT NOT NULL,
  previous_path TEXT,                          -- 이름 변경
  blob_sha TEXT,                               -- 삭제면 NULL
  action TEXT CHECK (action IN ('write','cross-check','optimize','implement','edit','restore','external')),
  restore_from_sha TEXT,
  summary TEXT NOT NULL,
  author TEXT NOT NULL CHECK (author IN ('ai','admin','external')),
  base_version INTEGER NOT NULL,               -- 확정 vN 또는 분기 시점의 N
  branch_seq INTEGER,                          -- 개정안 vN+M의 M. 확정 버전은 NULL
  lines_added INTEGER NOT NULL DEFAULT 0,
  lines_deleted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, commit_sha, path),
  FOREIGN KEY (project_id, commit_sha) REFERENCES git_commits(project_id, sha) ON DELETE CASCADE
) STRICT;
CREATE INDEX ix_spec_revisions_path ON spec_revisions(project_id, path, created_at DESC);

CREATE TABLE spec_approvals (                   -- 경로 + blob에 대한 승인 기록
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  path TEXT NOT NULL,
  blob_sha TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  basis TEXT NOT NULL CHECK (basis IN ('ticket','inherited','auto_merged','manual')),
                                               -- manual = "현재 내용 승인"
  reason TEXT,                                 -- 승인 생략 근거
  approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
  approved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  superseded_at INTEGER,                       -- 기본 브랜치가 이 내용에서 벗어난 시각
  created_at INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX ux_spec_approvals_live ON spec_approvals(project_id, path, blob_sha)
  WHERE superseded_at IS NULL;
```

- `commit` 연결 목록(티켓 상세)은 해당 티켓과 하위 티켓의 `git_commits`다.
- 새 하위 티켓은 `ticket_branches` 행이 없다(상위 티켓의 행을 쓰며 commit마다 상위 행의 `head_commit`을 갱신한다). 전환 전 하위 티켓의 행은 `base_commit`이 분기 때의 상위 브랜치 HEAD이고, `merge_sub` 후 `merge_commit_sha`를 기록한다. 브랜치를 지웠으면 `deleted`, 취소해 보존하면 `preserved`다.
- 기본 브랜치에 들어가지 못한 승인 기록과 취소한 티켓의 승인 기록도 `superseded_at`을 기록한다(06 8.4절).
- 승인 상태 판정은 위에서부터 첫 일치다: 폐기 표시·삭제 → `deprecated`, 그 blob의 유효 승인(`superseded_at IS NULL`) → `approved`, 검토 중인 티켓의 내용 → `in_review`, 그 밖 → `draft`. 기본 브랜치의 내용이 바뀌면 이전 blob의 승인에 `superseded_at`을 기록하므로, 과거 내용으로 복원해도 다시 판정한다(06 6.3절).
- 티켓 브랜치 문서의 상태는 저장하지 않고 같은 규칙으로 조회 시 계산한다.

### 3.8 릴리즈

```sql
CREATE TABLE releases (
  ticket_id TEXT PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  attempt_no INTEGER NOT NULL DEFAULT 1,       -- "다시 시작"마다 +1, 아래 결과 열 초기화
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),  -- 시작 시 deploy.* 스냅샷(A4)
  deploy_target TEXT NOT NULL CHECK (deploy_target IN ('none','google_play')),
  track TEXT CHECK (track IN ('internal','alpha','beta','production')),
  version_name TEXT,
  version_code INTEGER,
  tag_name TEXT,
  tag_commit_sha TEXT,
  tag_pushed_at INTEGER,
  artifact_path TEXT,                          -- dataRoot 기준 보관 사본 경로(10 6절)
  artifact_sha256 TEXT,
  user_fraction REAL,                          -- 단계적 출시 비율 0~1(10)
  rollout_status TEXT,                         -- 원격 출시 상태(10)
  deploy_state TEXT NOT NULL DEFAULT 'not_started' CHECK (deploy_state IN
    ('not_started','uploading','uploaded','verified','skipped','unknown')),
  remote_ref TEXT,                             -- 원격 식별자(Step 10)
  verified_at INTEGER,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_releases_project ON releases(project_id, updated_at DESC);

CREATE TABLE release_manual_steps (             -- R16.2
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES releases(ticket_id) ON DELETE CASCADE,
  instructions TEXT NOT NULL,
  verify_hint TEXT NOT NULL,
  guide_id TEXT,                               -- 수동 단계 안내 식별자(10)
  completed_at INTEGER,
  completed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_manual_steps_ticket ON release_manual_steps(ticket_id, created_at);
```

### 3.9 알림, 이벤트, 감사 로그

```sql
CREATE TABLE notifications (                    -- 앱 내 알림 + 발송의 원본
  id TEXT PRIMARY KEY,
  event TEXT NOT NULL CHECK (event IN
    ('question','approval_request','action_required','ticket_done','stage_progress',
     'limit_started','limit_resumed','reminder','external_change',
     'resource_paused','resource_resumed','cleanup_done','incident','apply_result')),
  project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,
  ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
  comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  in_app INTEGER NOT NULL DEFAULT 1 CHECK (in_app IN (0,1)),  -- 0 = Slack만: stage_progress, resource_*, cleanup_done
  dedupe_key TEXT NOT NULL UNIQUE,             -- 예: limit:<id>, reminder:<요청 id>
  read_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_notifications_list ON notifications(in_app, read_at, created_at DESC);

CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  device_label TEXT,
  created_at INTEGER NOT NULL,
  last_success_at INTEGER
) STRICT;

CREATE TABLE notification_deliveries (
  id TEXT PRIMARY KEY,
  notification_id TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('web_push','slack')),
  subscription_id TEXT REFERENCES push_subscriptions(id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sent','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,    -- 최초 1회 + 재시도 3회 = 최대 4
  next_attempt_at INTEGER,
  last_error TEXT,
  sent_at INTEGER
) STRICT;
CREATE INDEX ix_deliveries_due ON notification_deliveries(next_attempt_at) WHERE state = 'pending';

CREATE TABLE events (                           -- SSE 재전송 버퍼(형식은 Step 12)
  id INTEGER PRIMARY KEY AUTOINCREMENT,        -- Last-Event-ID
  type TEXT NOT NULL,
  project_id TEXT,
  ticket_id TEXT,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE audit_logs (                       -- 대상 목록은 Step 11. 추가만 가능
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('admin','system','anonymous')),
  actor_id TEXT,
  action TEXT NOT NULL,                        -- 예: project.delete, cleanup.delete, selfheal.apply
  target_type TEXT NOT NULL,
  target_id TEXT,
  project_id TEXT,                             -- FK 없음: 원본을 지워도 남음
  before_json TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json TEXT CHECK (after_json IS NULL OR json_valid(after_json)),
  result TEXT NOT NULL CHECK (result IN ('success','failure','denied')),
  ip TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_audit_time ON audit_logs(created_at DESC);
CREATE INDEX ix_audit_target ON audit_logs(target_type, target_id, created_at);
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_logs
  BEGIN SELECT RAISE(ABORT, 'audit_logs is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_logs
  BEGIN SELECT RAISE(ABORT, 'audit_logs is append-only'); END;
```

Slack은 발송 전용이므로(04 6.1절) 스레드·답글·Slack 사용자를 저장하는 테이블이나 열을 두지 않는다. 발송 결과만 `notification_deliveries`에 남긴다.

### 3.10 디스크 정리 (20)

```sql
CREATE TABLE cleanup_runs (                     -- 정리 회차
  id TEXT PRIMARY KEY,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('auto','manual')),  -- manual = "지금 정리"
  auto_delete INTEGER NOT NULL CHECK (auto_delete IN (0,1)),             -- cleanup.autoDelete 스냅샷
  start_free_gb REAL NOT NULL,
  end_free_gb REAL,
  target_gb REAL NOT NULL,
  freed_bytes INTEGER NOT NULL DEFAULT 0,
  result TEXT CHECK (result IN ('target_reached','below_target','below_start','blocked','interrupted')),
                                               -- 20 8.3절 표의 4구간(blocked = 5GB 미만) + 서버 중단
  scanned_at INTEGER,                          -- 후보 스캔 시각(승인 유효 24시간). NULL = 스캔 안 함
  scan_partial INTEGER NOT NULL DEFAULT 0 CHECK (scan_partial IN (0,1)),  -- "일부만 검색"
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  CHECK ((ended_at IS NULL) = (result IS NULL))
) STRICT;
CREATE UNIQUE INDEX ux_cleanup_running ON cleanup_runs((1)) WHERE ended_at IS NULL;  -- 동시 1회차
CREATE INDEX ix_cleanup_runs_time ON cleanup_runs(started_at DESC);

CREATE TABLE cleanup_items (                    -- 삭제 항목, 건너뜀, 승인 후보
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES cleanup_runs(id) ON DELETE CASCADE,
  rule TEXT NOT NULL CHECK (rule IN
    ('A1','A2','A3','A4','A5','A6','A7','A8',  -- 자동 삭제 허용 목록(20 4절)
     'downloads','large_file','unregistered_build','local_repo','android_avd',
     'docker_image','docker_volume','snap_revision','unremovable')),     -- 후보 분류(20 5.1절)
  path TEXT NOT NULL,                          -- 절대 경로. docker·snap은 식별자
  project_id TEXT,                             -- FK 없음: 이력 보존
  size_bytes INTEGER NOT NULL DEFAULT 0,
  modified_at INTEGER,                         -- 스캔 시점 수정 시각(승인 때 대조)
  inode INTEGER,                               -- 같음
  state TEXT NOT NULL CHECK (state IN ('deleting','deleted','skipped','failed','candidate')),
  reason TEXT,                                 -- 건너뜀·실패 사유
  renamed_path TEXT,                           -- <이름>.devserver-del-<ID>. 중단 복구에 사용
  approved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  approved_at INTEGER,                         -- 자동 삭제는 NULL
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (rule <> 'unremovable' OR state = 'candidate')                    -- 승인 불가
) STRICT;
CREATE INDEX ix_cleanup_items_run ON cleanup_items(run_id, state, size_bytes DESC);
CREATE INDEX ix_cleanup_items_deleting ON cleanup_items(state) WHERE state = 'deleting';

CREATE TABLE cleanup_locks (                    -- 항목 1개를 지우는 동안만 존재(20 7.1절)
  path TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,  -- NULL = 프로젝트와 무관한 경로
  run_id TEXT NOT NULL REFERENCES cleanup_runs(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_cleanup_locks_project ON cleanup_locks(project_id);
```

- 잠금 행은 3.1절 보호 검사와 같은 `BEGIN IMMEDIATE` 트랜잭션에서 넣고 항목 처리가 끝나면 삭제한다. 기동 시 남은 행을 모두 지운다(20 7.3절).
- 후보 승인은 해당 행의 `approved_by`·`approved_at`을 기록하고 `candidate` → `deleting`으로 바꾼다. 갱신 조건에 `state='candidate'`를 넣어 1회만 처리한다. 승인 거부(`409`)는 행을 바꾸지 않고 `audit_logs`(`cleanup.approve`, `denied`)에 남긴다.
- 미리보기(20 8.1절)는 저장하지 않는다. 후보 화면은 `scanned_at`이 가장 최근인 회차의 `candidate` 행을 보여 준다.

### 3.11 자가 장애와 운영 반영 (21)

```sql
CREATE TABLE incidents (                        -- 오류 발생 1건 = 1행(추가만)
  id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,                   -- 오류 지문(21 4.2절)
  detector TEXT NOT NULL CHECK (detector IN ('DET-1','DET-2','DET-3','DET-4','DET-5','DET-6')),
  error_class TEXT NOT NULL,
  message TEXT NOT NULL,                       -- 마스킹·정규화한 값
  severity TEXT NOT NULL CHECK (severity IN ('S1','S2','S3','S4')),
  importance TEXT NOT NULL CHECK (importance IN ('I1','I2','I3')),
  disposition TEXT NOT NULL CHECK (disposition IN ('created','merged','suppressed','recorded')),
                                               -- suppressed = 상한 초과, recorded = 티켓 없이 기록
                                               -- (selfHeal.enabled=false, 기본 프로젝트 setup, 취소 후 30일)
  ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,  -- 만들었거나 병합한 티켓
  detail_json TEXT NOT NULL CHECK (json_valid(detail_json)),
                                               -- 마스킹한 스택, 서버 버전·commit, bootId, requestId, jobId
  occurred_at INTEGER NOT NULL                 -- 감지 시각
) STRICT;
CREATE INDEX ix_incidents_fingerprint ON incidents(fingerprint, occurred_at DESC);
CREATE INDEX ix_incidents_ticket ON incidents(ticket_id, occurred_at);
CREATE INDEX ix_incidents_time ON incidents(occurred_at);

CREATE TABLE self_updates (                     -- 운영 반영 시도 이력
  id TEXT PRIMARY KEY,                         -- update/request.json의 요청 ID
  ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
  from_commit_sha TEXT NOT NULL,               -- 실행 버전 C
  to_commit_sha TEXT NOT NULL,                 -- 머지 commit M
  tag_name TEXT,                               -- devserver-vX.Y.Z
  mode TEXT NOT NULL CHECK (mode IN ('auto','approved')),
  approval_id TEXT REFERENCES approvals(id) ON DELETE SET NULL,
  has_migration INTEGER NOT NULL DEFAULT 0 CHECK (has_migration IN (0,1)),
  step INTEGER NOT NULL DEFAULT 1 CHECK (step BETWEEN 1 AND 10),  -- 21 8.2절의 마지막 단계
  wait_retry_count INTEGER NOT NULL DEFAULT 0,  -- 4단계 재시도(최대 3)
  dispatch_was_paused INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_was_paused IN (0,1)),
  previous_release_path TEXT,
  backup_path TEXT,
  result TEXT CHECK (result IN ('applied','failed','rolled_back','returned')),
                                               -- NULL = 진행 중, returned = 승인 대기로 되돌림(T-APL-06)
  failure_summary TEXT,
  requested_at INTEGER NOT NULL,
  switched_at INTEGER,                         -- current 링크 전환 시각
  ended_at INTEGER,
  CHECK ((ended_at IS NULL) = (result IS NULL))
) STRICT;
CREATE UNIQUE INDEX ux_self_updates_running ON self_updates((1)) WHERE ended_at IS NULL;  -- 동시 요청 1개
CREATE INDEX ix_self_updates_time ON self_updates(requested_at DESC);
CREATE INDEX ix_self_updates_ticket ON self_updates(ticket_id, requested_at);
```

- 감지 기록, 병합 또는 티켓 생성, 알림 등록은 한 트랜잭션이다(21 4.1절).
- 지문별 발생 횟수·최초·최근 시각은 `incidents`를 집계한다. 수정 세대는 `tickets.fix_generation`, 취소 후 30일 억제는 같은 지문 티켓의 `completed_at`으로 판정한다. 90일 보관으로 지워진 발생분은 횟수에서 빠진다.
- 티켓 생성 상한(21 4.3절)은 `fingerprint`가 있는 `tickets.created_at`, 자동 반영·롤백 횟수 상한(21 6.2절)은 `self_updates`의 `mode`·`result`·`requested_at`으로 센다.

### 3.12 미팅룸 (23)

```sql
CREATE TABLE meeting_rooms (                    -- 프로젝트별 미팅룸(23 3절)
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  number INTEGER NOT NULL,                     -- projects.next_meeting_no에서 할당. 재사용하지 않는다
  key TEXT NOT NULL,                           -- <접두어>-M<number>. 예: SHOP-M3
  title TEXT NOT NULL,                         -- 1~60자(Zod). 프로젝트 안 중복 허용
  agenda TEXT NOT NULL DEFAULT '',             -- 안건 0~2,000자(Zod)
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  last_seq INTEGER NOT NULL DEFAULT 0,         -- 마지막 발언 순서. 발언 수 상한 500(Zod·서버)에도 쓴다
  last_message_at INTEGER,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,                 -- 이름 변경·상태 변경 시각
  closed_at INTEGER,                           -- closed 진입 시각. 재개하면 NULL
  UNIQUE (project_id, number),
  UNIQUE (key),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL))
) STRICT;
CREATE INDEX ix_meeting_rooms_list ON meeting_rooms(project_id, status, created_at DESC);

CREATE TABLE meeting_runs (                     -- 역할 응답·정리 1건 = claude 호출 1회(23 4.4절). runs와 별도
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES meeting_rooms(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  purpose TEXT NOT NULL CHECK (purpose IN ('reply','summary')),
  role TEXT CHECK (role IN ('dev','planner','qa')),            -- summary는 NULL(진행자 지침)
  trigger_message_id TEXT REFERENCES meeting_messages(id) ON DELETE SET NULL,  -- 응답을 부른 관리자 발언
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN
    ('queued','running','ok','failed','timeout','canceled','interrupted')),
  wait_reason TEXT CHECK (wait_reason IN ('slot','resource','limit')),  -- queued만(23 9.3절)
  interrupt_reason TEXT CHECK (interrupt_reason IN ('stop','cancel','server','environment','resource')),
  wait_notified_at INTEGER,                    -- "대기가 길어지고 있습니다" 시스템 발언을 남긴 시각(1회)
  model TEXT,
  config_json TEXT CHECK (config_json IS NULL OR json_valid(config_json)),  -- 유효 설정·맥락 구성 스냅샷
  log_dir TEXT,                                -- logs/meetings/<meeting-run-id>. 시작 전이면 NULL
  exit_code INTEGER,
  input_tokens INTEGER,                        -- 보고값 없으면 NULL
  output_tokens INTEGER,
  cost_usd REAL,
  failure_summary TEXT,
  queued_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  CHECK ((purpose = 'reply') = (role IS NOT NULL)),
  CHECK (purpose = 'reply' OR trigger_message_id IS NULL),
  CHECK ((status = 'queued') = (started_at IS NULL)),
  CHECK (wait_reason IS NULL OR status = 'queued'),
  CHECK (interrupt_reason IS NULL OR status = 'interrupted')
) STRICT;
CREATE INDEX ix_meeting_runs_room ON meeting_runs(room_id, queued_at);
CREATE INDEX ix_meeting_runs_active ON meeting_runs(status, queued_at) WHERE status IN ('queued','running');
CREATE INDEX ix_meeting_runs_stats ON meeting_runs(project_id, started_at, status);
CREATE UNIQUE INDEX ux_meeting_runs_room_running ON meeting_runs(room_id) WHERE status = 'running';  -- 방당 응답 1개씩 순차

CREATE TABLE meeting_messages (                 -- 발언(23 4절)
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES meeting_rooms(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,                        -- 방 안 순서. 1부터, 빈 번호 없이 증가
  speaker TEXT NOT NULL CHECK (speaker IN ('admin','dev','planner','qa','system')),
  body TEXT NOT NULL DEFAULT '',               -- Markdown. 비밀값 가림 후 저장. 관리자 1~4,000자·AI 응답 1~3,000자(Zod)
  status TEXT NOT NULL DEFAULT 'done' CHECK (status IN
    ('pending','streaming','done','partial','failed')),
                                               -- admin: pending(AI 응답 대기)·done. AI: pending(실행 대기)·streaming·done(완료)·
                                               -- partial(부분 응답 보존)·failed(받은 텍스트 없음). system: done
  stop_reason TEXT CHECK (stop_reason IN ('error','timeout','canceled','interrupted','resource','environment')),
                                               -- partial·failed의 중단 사유(23 9.2절). "응답이 중단됨(사유)" 표시
  truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0,1)),          -- 3,000자 초과로 생략(23 4.3절)
  context_trimmed INTEGER NOT NULL DEFAULT 0 CHECK (context_trimmed IN (0,1)),  -- "맥락 일부 생략"(23 5.1절)
  mentions_json TEXT CHECK (mentions_json IS NULL OR json_valid(mentions_json)),
                                               -- admin만. 호출할 역할 목록(고정 순서). 전체 호출은 ["planner","dev","qa"]
  trigger_message_id TEXT REFERENCES meeting_messages(id) ON DELETE SET NULL,  -- AI만. 응답한 관리자 발언
  attempt_no INTEGER NOT NULL DEFAULT 1,       -- AI만. "다시 응답"마다 +1, 상한 4(첫 응답 + 3회, 23 9.2절)
  run_id TEXT REFERENCES meeting_runs(id) ON DELETE SET NULL,
  meta_json TEXT CHECK (meta_json IS NULL OR json_valid(meta_json)),
                                               -- system: 생성한 티켓키 목록, 대기 사유 등
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,   -- admin 발언만
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  UNIQUE (room_id, seq),
  CHECK (speaker IN ('dev','planner','qa') OR (status IN ('pending','done') AND run_id IS NULL AND stop_reason IS NULL)),
  CHECK (speaker <> 'system' OR status = 'done'),
  CHECK (speaker = 'admin' OR mentions_json IS NULL),
  CHECK (speaker IN ('dev','planner','qa') OR (trigger_message_id IS NULL AND attempt_no = 1)),
  CHECK ((status IN ('partial','failed')) = (stop_reason IS NOT NULL)),
  CHECK (status NOT IN ('done','partial') OR length(body) > 0)   -- 받은 텍스트 없으면 failed(빈 발언을 만들지 않음, 23 9.2절)
) STRICT;
CREATE UNIQUE INDEX ux_meeting_messages_attempt ON meeting_messages(trigger_message_id, speaker, attempt_no)
  WHERE trigger_message_id IS NOT NULL;
CREATE INDEX ix_meeting_messages_pending ON meeting_messages(room_id, seq) WHERE status = 'pending';
CREATE INDEX ix_meeting_messages_run ON meeting_messages(run_id) WHERE run_id IS NOT NULL;

CREATE TABLE meeting_summaries (                -- 정리본 버전(23 6절). 성공한 정리만 행이 된다
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES meeting_rooms(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,                    -- 1부터. "다시 정리"마다 +1. 최대 20개 보존(서버 규칙)
  run_id TEXT REFERENCES meeting_runs(id) ON DELETE SET NULL,
  decisions_json TEXT NOT NULL CHECK (json_valid(decisions_json)),
                                               -- [{text, evidenceMessageIds[]}]. 비어 있으면 "결정 없음"
  open_issues_json TEXT NOT NULL CHECK (json_valid(open_issues_json)),
                                               -- [{text, roles[], evidenceMessageIds[]}]. "후보 한도로 제외" 항목 포함
  covered_seq INTEGER NOT NULL,                -- 정리에 포함한 마지막 발언 seq
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (room_id, version)
) STRICT;

CREATE TABLE meeting_action_items (             -- action item 후보와 티켓 연결(23 6.2·7·8절)
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES meeting_rooms(id) ON DELETE CASCADE,
  summary_id TEXT NOT NULL REFERENCES meeting_summaries(id) ON DELETE CASCADE,
  item_no INTEGER NOT NULL,                    -- 정리본 안 항목 번호. 1~10
  source_message_id TEXT REFERENCES meeting_messages(id) ON DELETE SET NULL,  -- 주 근거 발언
  evidence_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_json)), -- 근거 발언 ID 전체
  title TEXT NOT NULL,                         -- 1~120자(Zod). 정리본 원본값. 편집해도 바꾸지 않는다
  description TEXT NOT NULL DEFAULT '',
  suggested_type TEXT CHECK (suggested_type IN ('new_dev','enhancement','issue')),  -- NULL = 관리자가 고름. release 없음
  suggested_priority TEXT NOT NULL DEFAULT 'medium' CHECK (suggested_priority IN ('urgent','high','medium','low')),
  state TEXT NOT NULL DEFAULT 'candidate' CHECK (state IN ('candidate','linked','dismissed')),
  ticket_id TEXT UNIQUE REFERENCES tickets(id) ON DELETE RESTRICT,   -- 항목당 티켓 1개(중복 방지, 23 8.1절)
  approved_json TEXT CHECK (approved_json IS NULL OR json_valid(approved_json)),
                                               -- 승인 시점의 최종 {title, description, type, priority}
  linked_at INTEGER,
  linked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  dismissed_at INTEGER,
  last_error TEXT,                             -- 마지막 티켓 생성 실패 사유(23 MTG-F9). 성공하면 NULL
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (summary_id, item_no),
  CHECK ((state = 'linked') = (ticket_id IS NOT NULL)),
  CHECK ((state = 'linked') = (linked_at IS NOT NULL)),
  CHECK ((state = 'linked') = (approved_json IS NOT NULL)),
  CHECK ((state = 'dismissed') = (dismissed_at IS NOT NULL))
) STRICT;
CREATE INDEX ix_meeting_items_room ON meeting_action_items(room_id, state);
CREATE INDEX ix_meeting_items_title ON meeting_action_items(room_id, title) WHERE state = 'linked';
```

- 번호·키: 미팅룸 생성 트랜잭션에서 `projects.next_meeting_no`를 읽고 1 올려 `number`·`key`를 정한다. 방은 삭제하지 않으므로 번호는 재사용되지 않는다. 키 접두어는 방 생성 시점의 `projects.ticket_prefix`다.
- 상한(23 3.2·4.1절): 프로젝트당 `open` 10개·전체 100개, 방당 발언 500건·`pending` 관리자 발언 3건, "다시 응답" 역할당 3회는 서버가 저장 트랜잭션에서 검사한다(DB `CHECK`는 불변식만 둔다, 1절). `meeting_messages.seq`는 `meeting_rooms.last_seq`를 올려 정한다.
- 발언 상태(23 9절): 관리자 발언은 저장 즉시 `done`이며, 방에서 다른 응답이 진행 중이면 `pending`으로 저장하고 응답이 끝나면 `done`으로 바꾼다. AI 발언은 미팅 run 시작 전 `pending`(자원·슬롯 대기), 스트리밍 중 `streaming`, 끝나면 `done`·`partial`·`failed`다. 오류·시간 초과로 끊겨도 받은 텍스트는 그대로 `partial`로 저장하고 사유를 `stop_reason`에 둔다. "다시 응답"은 이전 행을 지우지 않고 같은 `trigger_message_id`·역할의 새 행(`attempt_no`+1)을 만든다. 서버 재시작 때 `streaming`·`running`은 `partial`+`interrupted`(받은 텍스트 없으면 `failed`)로 바꾸고 자동 재시도하지 않는다(MTG-E10).
- 미팅 run: 티켓 `jobs`·`runs`와 별도 표다. `runs`·`jobs`가 `ticket_id NOT NULL`이고 티켓 진행률·재시도·성공률 집계(04 9절)에 들어가기 때문이다. 동시 실행 상한 공유와 낮은 우선순위, 자원 부족 시 먼저 정지하는 순서는 19가 정한다. 이 표는 `queued`(`wait_reason`)·`interrupted`(`interrupt_reason='resource'`) 값만 저장한다. 같은 방은 `ux_meeting_runs_room_running`으로 응답을 한 번에 1개만 실행한다(23 4.1절의 순차 처리). `meeting_runs.status` `ok`는 23 4.4절의 결과 `ok`다.
- 정리본: 성공한 정리만 `meeting_summaries` 행이 된다. 시간 초과·실패는 `meeting_runs`에만 남고 이전 버전은 영향받지 않는다(MTG-D7). 이전 버전에서 연결된 항목의 "연결됨 이월" 표시(23 6.2절)는 행을 복사하지 않고 조회 시 같은 방의 `state='linked'` 항목을 모아 보여 준다(`ticket_id` 유일 제약 때문에 복사하지 않는다).
- 티켓 연결(23 7절): 한 트랜잭션에서 `tickets` 행 삽입, `meeting_action_items`의 `state='linked'`·`ticket_id`·`approved_json`·`linked_at`·`linked_by` 갱신(`WHERE state = 'candidate'` 조건부), 티켓 타임라인 시스템 코멘트("미팅 SHOP-M1에서 생성", `comments.author='system'`·`kind='note'`·`dedupe_key='meeting-item:<항목 ID>'`), 미팅룸 시스템 발언("SHOP-31 생성", `meta_json`에 티켓키), `ticket_events`, `events`를 쓴다(SY-1). 항목 ID 기준 조건부 갱신과 `ticket_id` 유일 제약으로 이중 클릭·두 탭·재전송에서도 티켓은 1개다(MTG-G1~G3). 항목별로 별도 트랜잭션이라 중간 실패 시 앞 항목은 연결되고 나머지는 `candidate`로 남으며, 실패한 항목에는 `last_error`를 쓴다(MTG-F9).
- 티켓 → 미팅 방향("미팅 연결" 필드, 23 7.3절)은 `tickets`에 열을 더하지 않고 `meeting_action_items.ticket_id`(유일 인덱스)로 조회한다: 항목 → `summary_id`(버전)·`item_no` → `room_id`(미팅 키). 티켓 설명 끝의 링크 문구는 생성 시점 텍스트다. `release` 유형 티켓은 연결되지 않으므로 `suggested_type`·`approved_json.type`에 `release`를 두지 않는다.
- `title`·`description`의 편집은 승인 전에는 서버에 저장하지 않고(승인 확인 화면의 값), 승인하면 `approved_json`에 최종값을 남긴다. 정리본 원본(`title` 등)은 바뀌지 않는다(MTG-F2). 같은 제목 경고(MTG-G7)는 `ix_meeting_items_title`로 조회한다.
- 로그: 미팅 run의 프롬프트·원본 출력은 `<dataRoot>/logs/meetings/<meeting-run-id>/`에 두고 `meeting_runs.log_dir`에 상대 경로를 저장한다(4.1절). 발언 본문은 DB가 원본이다.

### 3.13 상태 enum 요약

값은 `packages/shared`에 한 번만 정의하고 서버·웹·DB `CHECK`가 같은 목록을 쓴다. 미팅 action item의 상태는 23이 정한 `candidate`·`linked`·`dismissed`를 쓴다("승인"은 `candidate`→`linked`로 가는 한 트랜잭션 안의 동작이라 별도 `approved` 상태를 두지 않는다. 항목을 거절하는 동작은 "제외"이며 `dismissed`로 저장하고 `candidate`로 되돌릴 수 있다(23 8.2절)).

| enum | 값 | 원본 |
|---|---|---|
| `tickets.status` (17개) | `open`, `analyzing`, `spec_writing`, `spec_review`, `spec_approval`, `planning`, `implementing`, `documenting`, `versioning`, `building`, `testing`, `release_approval`, `merging`, `deploying`, `manual_step`, `done`, `canceled` | 05 2.2절 |
| `tickets.waiting_for` | `none`, `answer`, `approval`, `action`, `limit`, `resource` | 04 4.2절 |
| `tickets.origin` | `admin`, `plan`, `system` | 04 2.2절 |
| `persona` (`jobs`·`runs`·`ai_sessions` 12개, `tickets` 8개) | `requirements_analyst`, `spec_writer`, `architect`, `impl_backend`, `impl_frontend`, `impl_database`, `impl_system`, `impl_network`, `impl_general`, `reviewer_tester`, `tech_writer`, `release_engineer` | 18 2·4.2절 |
| `tickets.severity` / `importance` | `S1`~`S4` / `I1`~`I3` | 21 5.1절 |
| `tickets.grade`·`server_grade` | `critical`, `high`, `medium`, `low` | 21 5.3절 |
| `tickets.apply_state` (9개) | `evaluating`, `approval_waiting`, `queued`, `applying`, `applied`, `rolled_back`, `failed`, `rejected`, `superseded` | 05 5.1절 |
| `jobs.wait_reason` | `answer`, `approval`, `action`, `limit`, `resource` | 이 문서, 19 7.2절 |
| `jobs.pause_cause` | `memory`, `memory_emergency`, `load`, `disk` | 19 6.1절 |
| `interrupt_reason` (`runs`·`command_runs`) | `stop`, `cancel`, `server`, `environment`, `resource` | 이 문서 |
| `cleanup_items.state` | `deleting`, `deleted`, `skipped`, `failed`, `candidate` | 20 8.2절 |
| `incidents.disposition` | `created`, `merged`, `suppressed`, `recorded` | 21 4절 |
| `tickets.hold_reason` (14개) | `paused`, `question_paused`, `failed`, `interrupted`, `limit_exhausted`, `step_limit`, `plan_confirm`, `request_changed`, `dependency_canceled`, `no_change_needed`, `no_subtasks`, `release_rework`, `push_failed`, `manual_step` | 05 3.2절 |
| `tickets.resolution` | `completed`, `no_change`, `canceled`, `replanned`, `parent_canceled` | 05 2.2절 |
| `projects.status` | `setup`, `active`, `archived`, `deleted` | 03 1절 |
| `spec_documents.approval_status` | `draft`, `in_review`, `approved`, `deprecated` | 06 8.1절 |
| `jobs.state` | `queued`, `running`, `waiting`, `succeeded`, `failed`, `canceled` | 이 문서 |
| `runs.status` | `running`, `succeeded`, `failed`, `interrupted`, `limit_reached`, `needs_decision` | 이 문서 |
| `meeting_rooms.status` | `open`, `closed` | 23 3.1절 |
| `meeting_messages.speaker` | `admin`, `dev`, `planner`, `qa`, `system` | 23 1.4·4.2절 |
| `meeting_messages.status` | `pending`, `streaming`, `done`, `partial`, `failed` | 이 문서, 23 9.2절 |
| `meeting_messages.stop_reason` | `error`, `timeout`, `canceled`, `interrupted`, `resource`, `environment` | 이 문서, 23 9절 |
| `meeting_runs.purpose` / `role` | `reply`, `summary` / `dev`, `planner`, `qa` | 23 4.4·6.1절 |
| `meeting_runs.status` | `queued`, `running`, `ok`, `failed`, `timeout`, `canceled`, `interrupted` | 23 4.4절 |
| `meeting_runs.wait_reason` | `slot`, `resource`, `limit` | 23 9.3절 |
| `meeting_action_items.state` | `candidate`, `linked`, `dismissed` | 23 8.2절 |
| `meeting_action_items.suggested_type` | `new_dev`, `enhancement`, `issue`(또는 NULL) | 23 7.2절 |

### 3.14 외래키 삭제 동작

삭제 시 동작의 기준: 프로젝트 행은 지우지 않으므로 `projects` 참조는 `RESTRICT`, 티켓에 속한 데이터는 `CASCADE`, 참고용 연결(작성자, run 링크 등)은 `SET NULL`이다. 미팅 데이터는 미팅룸에 속하므로 `meeting_rooms`가 `CASCADE`의 기준이다. 미팅 항목이 가리키는 티켓(`meeting_action_items.ticket_id`)은 링크가 조용히 사라지지 않도록 `RESTRICT`다. 티켓은 개별 삭제가 없고 프로젝트 물리 삭제(6절)에서만 지워지며, 그때는 미팅룸을 먼저 지운다.

| 테이블 | `CASCADE` | `SET NULL` | `RESTRICT` |
|---|---|---|---|
| `users`, `server_state`, `projects`, `limit_events`, `events`, `audit_logs` | FK 없음 | — | — |
| `auth_sessions`, `idempotency_keys` | `user_id` | — | — |
| `wizard_steps`, `wizard_artifacts`, `trash_entries`, `secret_refs` | — | — | `project_id` |
| `tickets` | `parent_id` | `created_by`, `acked_by` | `project_id` |
| `ticket_labels` | `ticket_id` | — | — |
| `ticket_relations` | `from_ticket_id`, `to_ticket_id` | — | — |
| `ticket_events` | `ticket_id` | `user_id`, `run_id` | — |
| `plans` | `ticket_id` | `source_run_id` | — |
| `plan_items` | `plan_id` | `subtask_id` | — |
| `settings` | `ticket_id` | `updated_by` | `project_id` |
| `comments` | `ticket_id` | `user_id`, `run_id`, `delivered_run_id` | — |
| `comment_revisions`, `comment_anchors` | `comment_id` | — | — |
| `attachments` | `ticket_id`, `comment_id` | — | — |
| `decision_requests` | `ticket_id`, `question_comment_id` | `answer_comment_id`, `run_id` | — |
| `approvals` | `ticket_id`, `request_comment_id` | `decision_comment_id`, `decided_by` | — |
| `approval_documents` | `approval_id` | — | — |
| `jobs` | `ticket_id` | `plan_item_id` | `project_id` |
| `ai_sessions` | `ticket_id` | — | `project_id` |
| `runs` | `job_id`, `ticket_id`, `session_id` | `limit_event_id` | `project_id` |
| `command_runs` | `job_id` | `run_id` | — |
| `ticket_branches` | `ticket_id` | — | — |
| `git_commits` | — | `ticket_id`, `run_id` | `project_id` |
| `spec_documents` | — | — | `project_id` |
| `spec_revisions` | `(project_id, commit_sha)` | — | — |
| `spec_approvals` | — | `approval_id`, `ticket_id`, `approved_by` | `project_id` |
| `releases` | `ticket_id` | — | `project_id` |
| `release_manual_steps` | `ticket_id` | `completed_by` | — |
| `notifications` | `ticket_id`, `comment_id` | — | `project_id` |
| `push_subscriptions` | `user_id` | — | — |
| `notification_deliveries` | `notification_id` | `subscription_id` | — |
| `cleanup_runs` | FK 없음 | — | — |
| `cleanup_items` | `run_id` | `approved_by` | — |
| `cleanup_locks` | `run_id` | — | `project_id` |
| `incidents` | — | `ticket_id` | — |
| `meeting_rooms` | — | `created_by` | `project_id` |
| `meeting_runs` | `room_id` | `trigger_message_id` | `project_id` |
| `meeting_messages` | `room_id` | `trigger_message_id`, `run_id`, `created_by` | — |
| `meeting_summaries` | `room_id` | `run_id`, `created_by` | — |
| `meeting_action_items` | `room_id`, `summary_id` | `source_message_id`, `linked_by` | `ticket_id` |
| `self_updates` | — | `ticket_id`, `approval_id` | — |

## 4. 저장 위치와 동기화

### 4.1 무엇을 어디에

| 데이터 | 원본 | DB에 두는 것 | 백업 |
|---|---|---|---|
| 소스, `spec/`, `docs/`, `decisions.md`, `CLAUDE.md` | 대상 Git 저장소 | 색인, 경로, commit·blob 해시 | Git 원격(없으면 호스트 파일) |
| commit, 브랜치, 태그 | 대상 Git 저장소 | `git_commits`, `ticket_branches`, `releases` | 같음 |
| 문서 diff·과거 본문·본문 검색 | 대상 Git 저장소(조회 시 `git` 실행) | 저장하지 않음 | — |
| 프로젝트, 티켓, 코멘트, 계획, 승인, 큐, run 요약, 설정, 알림, 감사 | **DB** | 전부 | **DB 백업 필수** |
| run의 프롬프트·원본 출력·검증 출력 | `<dataRoot>/logs/runs/<run-id>/` | `runs.log_dir`, 요약·종료 코드·비용 | Step 14 |
| `claude`가 아닌 명령 출력 | `<dataRoot>/logs/runs/<command-run-id>/` | `command_runs.log_path` | Step 14 |
| 서버 로그 | `<dataRoot>/logs/server/` | 저장하지 않음 | Step 14 |
| 첨부 파일 | `<dataRoot>/attachments/<project-slug>/` | `attachments` 메타데이터 | 백업 필수 |
| 빌드 산출물(AAB 등) | `<dataRoot>/artifacts/<slug>/<티켓키>/<attempt_no>/`(worktree 산출물의 보관 사본, 10 6절) | `releases.artifact_path`, `artifact_sha256` | 10 6절·14 7.1절 |
| 디스크 정리 회차·항목·승인 | **DB** | `cleanup_runs`·`cleanup_items`·`cleanup_locks` | DB 백업 |
| 미팅룸·발언·정리본·action item·미팅 run 요약 | **DB** | `meeting_rooms`·`meeting_messages`·`meeting_summaries`·`meeting_action_items`·`meeting_runs` | **DB 백업 필수** |
| 미팅 run의 프롬프트·원본 출력 | `<dataRoot>/logs/meetings/<meeting-run-id>/` | `meeting_runs.log_dir`, 종료 코드·토큰·비용 | Step 14 |
| 정리 기록용 예약 파일(200MB) | `<dataRoot>/cleanup-reserve` | 저장하지 않음 | 백업 제외 |
| 업데이트 요청·진행·관찰·중단 기록 | `<dataRoot>/update/`의 `request.json`·`status.json`·`observe.json`·`outage.json`(21 8·9절) | `self_updates`, `tickets.apply_state` | 백업 제외 |
| 기동 비밀값 | `/home/hennylim/.config/devserver/server.env` | `secret_refs`(이름·위치만) | 관리자가 별도 보관 |
| 마지막으로 본 보기, 편집 임시 저장 | 브라우저 저장소 | 저장하지 않음 | — |

프로젝트 저장소에는 서버의 DB 파일이나 상태 파일을 만들지 않는다.

### 4.2 동기화 규칙

| ID | 상황 | 규칙 |
|---|---|---|
| SY-1 | 상태 변경 | 상태 전이, `ticket_events`, 코멘트, 작업 등록, `events`, `notifications`를 **한 트랜잭션**으로 쓴다. 프로세스 실행·네트워크 호출은 트랜잭션 밖에서 한다. |
| SY-2 | 답변·승인 | 코멘트 저장, `decision_requests`·`approvals` 갱신, 작업 재투입이 같은 트랜잭션이다. 저장에 실패하면 재개하지 않는다(04 6절). |
| SY-3 | `decisions.md` | `decision_commit_sha`가 `NULL`인 답변은 워커가 AI 재개 전에 파일에 덧붙이고 commit한 뒤 해시를 기록한다. 재시도 시 같은 항목(날짜·티켓키·질문 요약)이 파일에 있으면 다시 덧붙이지 않는다. |
| SY-4 | 서버의 Git 작업 | Git 작업을 먼저 하고 성공하면 DB에 기록한다. 그 사이에 중단되면 기동 복구 시 `head_commit`(또는 `runs.head_before`) 이후의 commit을 trailer·HEAD 범위로 다시 연결한다. |
| SY-5 | 외부 변경 | 06 10절의 시점에 `last_synced_commit` 이후를 읽어 `git_commits`(`origin='external'`), `spec_revisions`, `spec_documents`를 갱신한다. 프로젝트당 갱신은 한 번에 1개만 실행한다. |
| SY-6 | 색인 재구성 | 이력이 재작성되면 `spec_documents`·`spec_revisions`를 Git에서 다시 만든다. 새 이력에 없는 `git_commits` 행은 `on_default_branch=0`으로 바꾸고 지우지 않는다. `spec_approvals`는 지우지 않고 blob 해시로 다시 대조한다. |
| SY-7 | 첨부·로그 파일 | 파일을 임시 이름으로 쓰고 이름을 바꾼 뒤 DB 행을 넣는다. DB에 없는 파일은 24시간 후 정리한다. 행은 있는데 파일이 없으면 "파일 없음"을 표시하고 행은 유지한다. |
| SY-8 | 파일 경로 | `dataRoot` 안의 경로는 상대 경로로, 프로젝트 폴더·worktree는 절대 경로로 저장한다. 정리 대상 경로(`cleanup_*`)는 `dataRoot` 안이어도 절대 경로다. |
| SY-9 | 디스크 정리 삭제 | `cleanup_items`를 `deleting`으로 commit한 뒤 삭제한다(SY-4와 순서가 반대). 기록을 쓸 수 없으면 삭제하지 않는다. |
| SY-10 | 운영 반영 결과 | 서버는 기동 때와 진행 중에 `status.json`을 읽어 `self_updates`를 요청 ID로 갱신(없으면 삽입)하고 `apply_state`·코멘트·알림을 한 트랜잭션으로 쓴다. 롤백에서 DB를 복원했으면 복원 전에 만든 행이 없을 수 있기 때문이다. |
| SY-11 | 미팅 티켓화·응답 | 항목마다 티켓 삽입, 항목 `linked` 갱신(`state='candidate'` 조건부), 시스템 코멘트·시스템 발언, `ticket_events`, `events`를 **한 트랜잭션**으로 쓴다. 미팅 run 실행은 트랜잭션 밖이다. 발언은 응답을 받는 동안 `streaming`으로 갱신하고, 끝나면 `done`·`partial`·`failed`와 `meeting_runs`의 종료 값을 한 트랜잭션으로 쓴다(23 9.2절). |

## 5. 스키마 마이그레이션

서버 코드가 아직 없으므로 3절 전체가 첫 마이그레이션(`0000`)이다. Slack 수신 구조의 제거나 `ux_jobs_running_project` 교체를 위한 별도 변경 SQL은 만들지 않는다. 아래 규칙은 첫 배포 이후의 변경에 적용한다.

1. `apps/server/src/db/`의 Drizzle 스키마를 고치고 `drizzle-kit generate`로 SQL 파일(`NNNN_설명.sql`)을 만들어 commit한다. 부분 인덱스·트리거처럼 생성되지 않는 구문은 같은 파일에 직접 쓴다. `drizzle-kit push`는 쓰지 않는다.
2. 서버는 기동 시 작업 배정 전에 미적용 파일을 순서대로 적용한다. 적용 기록은 Drizzle의 `__drizzle_migrations`다.
3. 적용할 것이 있으면 먼저 SQLite online backup API로 `<dataRoot>/backups/pre-migrate-<UTC시각>.sqlite`를 만든다. 백업에 실패하면 적용하지 않고 기동을 중단한다. 이 백업은 최근 5개를 보관한다.
4. 각 파일은 트랜잭션으로 적용한다. `CHECK` 변경처럼 테이블을 다시 만드는 경우는 `foreign_keys=OFF`(트랜잭션 밖에서 설정) → 새 테이블 생성·복사·이름 변경 → `PRAGMA foreign_key_check` 결과 0행 확인 → commit 순서로 한다.
5. 실패하면 서버를 시작하지 않는다. 내리는(down) 마이그레이션은 만들지 않고, 되돌릴 때는 이전 코드와 3번의 백업을 복원한다.
6. DB에 코드가 모르는 마이그레이션이 있으면(구버전 실행) 기동을 거부한다.

## 6. 삭제·보관 정책

정리 작업은 서버가 하루 1회와 기동 시 실행하고, 건수를 감사 로그에 남긴다.

| 대상 | 보관 | 처리 |
|---|---|---|
| 티켓, 하위 티켓 | 프로젝트가 있는 동안 | 개별 삭제 없음. 취소만 가능 |
| 코멘트 | 같음 | 관리자 `note` 삭제는 `deleted_at` 설정 + `comment_revisions` 보존 |
| 미팅룸·발언·정리본·action item·미팅 run 행 | 프로젝트가 있는 동안 | 개별 삭제 없음. 종료(`closed`)만 가능하다(23 3.1절). 정리본은 방당 최대 20버전이며 넘으면 서버가 가장 오래된 버전 중 연결 항목(`state='linked'`)이 없는 것부터 삭제한다(항목은 `CASCADE`). 연결 항목이 있는 버전은 삭제하지 않는다 |
| 미팅 run 로그 파일 | Step 14 | 파일을 지워도 행은 남기고 "로그 만료" 표시 |
| 첨부 | 같음 | 사용자가 지우면 `deleted_at`, 30일 후 파일과 행 삭제 |
| 삭제된 프로젝트 | 30일 | 30일 후 아래 순서로 물리 삭제 |
| `setup`에서 취소한 프로젝트 | 계속 | 설정 티켓·run 로그를 보존(03 4.3절). 물리 삭제하지 않음 |
| 휴지통 폴더·worktree | 30일 | `expires_at`이 지나면 삭제하고 `purged_at` 기록 |
| 앱 내 알림·발송 기록 | 90일 | 읽지 않았어도 삭제. 미해결 요청은 `waitingFor`로 계속 보인다 |
| `events` | 24시간 | 삭제. 더 오래 끊긴 클라이언트는 전체를 다시 조회 |
| `auth_sessions` | 만료·폐기 후 7일 | 삭제 |
| `idempotency_keys` | 24시간 | 삭제 |
| `jobs`, `runs`, `command_runs` 행 | 프로젝트가 있는 동안 | 로그 파일의 보존 기간은 Step 14. 파일을 지워도 행은 남기고 "로그 만료" 표시 |
| `audit_logs` | 계속 | 삭제·수정하지 않음(트리거) |
| `cleanup_runs`, `cleanup_items` | 365일 | `ended_at`이 365일 지난 회차를 삭제(항목은 `CASCADE`) |
| `cleanup_locks` | 항목 처리 중 | 처리 직후와 기동 시 삭제 |
| `incidents` | 90일 | `occurred_at` 기준 삭제 |
| `self_updates` | 계속 | 삭제하지 않음 |
| 기본 프로젝트(`is_system=1`) | 계속 | 보관·삭제 불가이므로 아래 물리 삭제 대상이 아님 |

**삭제된 프로젝트의 물리 삭제**(한 트랜잭션, 대상: `status='deleted' AND slug_released=0 AND purged_at IS NULL AND deleted_at < 지금-30일`):

1. 해당 프로젝트의 `meeting_rooms` 행을 먼저 삭제한다(발언·미팅 run·정리본·action item이 `CASCADE`로 삭제된다). `meeting_action_items.ticket_id`가 `RESTRICT`이므로 이 단계가 티켓 삭제보다 앞서야 한다.
2. 해당 프로젝트의 `tickets` 행을 삭제한다(티켓에 속한 데이터가 `CASCADE`로 삭제된다).
3. `notifications`, `spec_approvals`, `spec_documents`, `git_commits`(`spec_revisions` 포함), `settings`, `secret_refs`, `wizard_steps`, `wizard_artifacts`와 처리가 끝난(`purged_at`이 있는) `trash_entries`를 삭제한다.
4. `projects` 행은 남기고 `purged_at`을 기록한다. `slug`·접두어 중복 검사(FR-PRJ-1)에 필요하기 때문이다.
5. 트랜잭션 후 첨부 폴더, 산출물 폴더(`artifacts/<slug>/`), 해당 run·미팅 run 로그 폴더를 삭제한다. 프로젝트 폴더와 GitHub 저장소는 건드리지 않는다.

## 7. 기능 대응 확인표

### 7.1 프로젝트(Step 3)

| 기능 | 저장 위치 |
|---|---|
| FR-PRJ-1 생성 | `projects`(부분 유일 인덱스 3개) |
| FR-PRJ-2·3 목록·상세 | `projects`, `tickets` 집계, `check_result_json`, `settings` |
| FR-PRJ-4 기본 정보 변경 | `projects`, `audit_logs` |
| FR-PRJ-5 설정 변경 | `settings`, `audit_logs` |
| FR-PRJ-6 원격 변경 | `projects.origin_url`·`github_owner`·`github_repo` |
| FR-PRJ-7 보관·해제 | `projects.status`·`archived_at`, `jobs`(queued 유지) |
| FR-PRJ-8 삭제 | `projects.deleted_at`, `trash_entries`, `audit_logs` |
| FR-PRJ-9~13 온보딩·import | `wizard_steps`, `wizard_artifacts`, `setup` 티켓, `jobs`·`runs` |
| FR-PRJ-14 폴더 점검 | `projects.check_result_json`·`checked_at` |
| FR-PRJ-15 마법사 취소 | `wizard_artifacts.reverted_at`, `projects.slug_released` |
| FR-PRJ-16~19 기본 프로젝트 | `projects.is_system`·`created_via`, `settings`, `audit_logs` |

### 7.2 티켓·소통(Step 4)

| 기능 | 저장 위치 |
|---|---|
| FR-TKT-1·2 생성·조회·변경 | `tickets`, `ticket_events`, `comments`, `runs`, `git_commits` |
| FR-TKT-3·4 번호·우선순위 | `projects.next_ticket_no`, `tickets.number`·`key`·`priority` |
| FR-TKT-5 관계 | `tickets.parent_id`, `ticket_relations` |
| FR-TKT-6 하위 티켓 | `plans`, `plan_items.subtask_id`, `tickets.plan_order` |
| FR-TKT-7 코멘트 | `comments`, `events` |
| FR-TKT-8 첨부·편집·삭제 | `attachments`, `comment_revisions`, `comments.edited_at`·`deleted_at` |
| FR-TKT-9 질문·재개 | `decision_requests`, `jobs`, `ai_sessions` |
| FR-TKT-10 승인·반려 | `approvals`, `approval_documents`, `audit_logs` |
| FR-TKT-11 소통 단일화 | `comments.source`(`web`·`server`) |
| FR-TKT-12 진행 코멘트 | `comments`(`kind='progress'`, `dedupe_key`) |
| FR-TKT-13·14 리스트·칸반 | `tickets`, `ticket_labels`(검색은 `LIKE` 부분 일치) |
| FR-TKT-15 대시보드 | `tickets`, `jobs`, `runs`(`cost_usd`), `limit_events`, `comments` |
| FR-TKT-16 응답 대기 | `tickets.waiting_for`·`waiting_since_at` |
| FR-TKT-17 알림 | `notifications`, `notification_deliveries`, `push_subscriptions` |

### 7.3 워크플로우(Step 5)

| 기능 | 저장 위치 |
|---|---|
| FR-WF-1·2 상태 머신·칸반 | `tickets.status`, `ticket_events` |
| FR-WF-3~5 신규·이슈·추가 개발 | `tickets.spec_verdict`, `plans`, `approvals`, `ticket_branches` |
| FR-WF-6 릴리즈 | `releases`, `release_manual_steps`, `approvals`, `command_runs` |
| FR-WF-7 하위·설정 티켓 | `tickets.parent_id`·`type`, `wizard_steps` |
| FR-WF-8 승인 판정 | `approvals.criteria_json`, `tickets.always_approve_spec`, `runs.result_json` |
| FR-WF-9 반려·재작업 | `approvals.state`, `tickets.spec_rejected`, `comments` |
| FR-WF-10·11 취소·일시정지·재개 | `tickets.resolution`·`hold_reason`, `jobs.state`, `runs.status` |
| FR-WF-12 질문·한도·실패·중단 | `decision_requests`, `limit_events`, `jobs.retry_count`·`limit_wait_count`·`interrupt_count` |
| FR-WF-13·14 병렬·자원 일시정지 | `ux_jobs_running_ticket`, `tickets.waiting_for='resource'`, `jobs.pause_*` |
| FR-WF-15 자가 장애 흐름 | `tickets.apply_state`, `ticket_events`(`kind='apply'`), `approvals`(`kind='apply'`), `self_updates` |

### 7.4 spec 문서(Step 6)

| 기능 | 저장 위치 |
|---|---|
| FR-SPEC-1~3 원본·트리·렌더링 | Git, `spec_documents` |
| FR-SPEC-4 편집 | Git commit, `git_commits`, `spec_revisions`(`action='edit'`) |
| FR-SPEC-5 검토 코멘트 | `comments`, `comment_anchors` |
| FR-SPEC-6 생성 파이프라인 | `plans`(`kind='spec'`), `plan_items`, `jobs`, `runs` |
| FR-SPEC-7~9 버전·diff·복원 | `spec_revisions`(`base_version`, `branch_seq`, `restore_from_sha`), Git |
| FR-SPEC-10 개정·티켓·commit 연결 | `git_commits.ticket_id`·`link_source`, `spec_revisions` |
| FR-SPEC-11 승인 상태 | `spec_approvals`, `spec_documents.approval_status` |
| FR-SPEC-12 가이드 | Git, `spec_documents`(`category='guide'`) |
| FR-SPEC-13 외부 수정 | `projects.last_synced_commit`·`sync_error`, `ticket_branches.head_commit`, `notifications` |
| FR-SPEC-14 의사결정 기록 | `decision_requests.decision_commit_sha`, Git |
| FR-SPEC-15 병렬 문서 수정 | `spec_approvals`(`basis='auto_merged'`·`inherited`, `superseded_at`), `approvals`, `comments` |

### 7.5 AI 역할(18)

| 기능 | 저장 위치 |
|---|---|
| FR-AGT-1 페르소나 목록 | DB에 저장하지 않음(코드 상수·지시문 파일). 허용 값은 `persona` 열의 `CHECK` |
| FR-AGT-2 자동 배정 | `jobs.persona`(`resource='ai'`면 필수) |
| FR-AGT-3·4 하위 티켓 역할·기본 역할 | `tickets.persona`, `plan_items.detail_json`, `comments`(`progress`) |
| FR-AGT-5 관리자 변경 | `tickets.persona`, `jobs.persona`, `ticket_events`, `comments`, `audit_logs` |
| FR-AGT-6 영역 분할 | `plan_items`, `ticket_relations`(`depends_on`) |
| FR-AGT-7 검토 세션 분리 | `ai_sessions.persona`, `runs.session_id`(18의 `ai_session_id`) |
| FR-AGT-8 프롬프트 주입 | `<runs.log_dir>/prompt.md` |
| FR-AGT-9 프로젝트 추가 지침 | `settings`(`personas.<식별자>.instructions`), `runs.config_json` |
| FR-AGT-10 권한 불변 | 저장 데이터 없음(인자·샌드박스 구성은 페르소나를 입력으로 받지 않음) |
| FR-AGT-11 역할 표시 | `runs.persona`, `tickets.persona`, `comments.run_id` |

### 7.6 병렬 실행·자원(19)

| 기능 | 저장 위치 |
|---|---|
| FR-SCH-1 티켓당 1개 | `ux_jobs_running_ticket` |
| FR-SCH-2·3 병렬·의존성 | `ticket_relations`, `tickets.parent_id`·`plan_order`·`change_files_json` |
| FR-SCH-4·5 하위 티켓 직접 commit·(호환) 직렬 머지 | `ticket_branches`, `jobs`(`kind='merge_sub'`), `ux_jobs_running_merge`, `tickets.auto_fix_count`, `command_runs` |
| FR-SCH-6 자원 측정 | 표본은 저장하지 않음. 임계값은 `settings`(`resources.*`), 한도는 `limit_events`, 디스크 차단은 `server_state.disk_blocked` |
| FR-SCH-7 배정 제어 | `settings`(`maxConcurrentRuns`·`maxConcurrentBuilds`), `jobs.queue_rank`·`queued_at` |
| FR-SCH-8 일시정지 | `jobs.pause_cause`·`pause_detail_json`·`pause_stage`·`scope_snapshot`, `runs.interrupt_reason`, `tickets.waiting_for` |
| FR-SCH-9·10 재개·기아 방지 | `jobs.paused_at`·`pause_count`·`promoted_at`·`protected_until_at`·`resource_wait_since_at`, `notifications` |
| FR-SCH-11 시험 충돌 방지 | `jobs.port_slot`, `settings`(`exclusiveTests`) |
| FR-SCH-12 대기 사유 표시 | `queue.blockedBy`는 조회 시 계산. 일시정지·재개는 `comments` |

### 7.7 디스크 정리(20)

| 기능 | 저장 위치 |
|---|---|
| FR-CLN-1 시작·종료 | `cleanup_runs`, `settings`(`cleanup.*`), `server_state.cleanup_next_at` |
| FR-CLN-2 진행 중 작업 보호 | `projects`, `tickets`, `jobs` 조회, `settings`(`cleanup.excludePaths`), `cleanup_items.reason` |
| FR-CLN-3 허용 목록 삭제 | `cleanup_items`(`rule='A1'`~`'A8'`), `trash_entries.purged_at` |
| FR-CLN-4 후보·승인 | `cleanup_items`(`candidate`, `approved_by`·`approved_at`·`inode`·`modified_at`), `cleanup_runs.scanned_at` |
| FR-CLN-5 권한 도우미 | `cleanup_items.reason`(`권한 도우미 없음`). 거부한 요청은 journal |
| FR-CLN-6 안전 삭제·경합 | `cleanup_locks`, `cleanup_items.renamed_path` |
| FR-CLN-7 미리보기 | 저장하지 않음 |
| FR-CLN-8 삭제 감사 | `cleanup_runs`, `cleanup_items`, `audit_logs`(`cleanup.*`) |
| FR-CLN-9 확보 실패 | `cleanup_runs.result`, `server_state.disk_blocked`, `notifications` |

### 7.8 자가 장애(21)

| 기능 | 저장 위치 |
|---|---|
| FR-HEAL-1 기본 프로젝트 | `projects.is_system` |
| FR-HEAL-2 장애 감지 | `incidents`(`detector`), `server_state`(`bootId`·정상 종료 표시) |
| FR-HEAL-3 티켓 자동 생성 | `tickets`(`origin='system'`, `fingerprint`), `ticket_labels`, `incidents.ticket_id` |
| FR-HEAL-4 중복·폭주 방지 | `incidents.fingerprint`·`disposition`, `ux_tickets_open_fingerprint`, `tickets.fix_generation`·`incident_run_count` |
| FR-HEAL-5 등급 | `tickets.severity`·`importance`·`grade`·`server_grade`, `ticket_events`, `audit_logs` |
| FR-HEAL-6 등급별 알림 | `notifications`, `notification_deliveries`, `tickets.acked_at`·`acked_by`·`realert_count`·`next_realert_at` |
| FR-HEAL-7 반영 판정 | `tickets.apply_state`·`auto_apply_blocked`, `approvals`(`kind='apply'`), `comments`(조건별 결과) |
| FR-HEAL-8 반영 절차 | `self_updates`, `<dataRoot>/update/` |
| FR-HEAL-9 롤백·보고 | `self_updates.result`·`failure_summary`, `settings`(`selfHeal.autoApply`), `comments`, `audit_logs`(`selfheal.*`) |
| FR-HEAL-10 기동 불가 감지 | `<dataRoot>/update/outage.json` → `incidents`(`DET-3`) |

### 7.9 미팅룸(23)

| 기능 | 저장 위치 |
|---|---|
| FR-MTG-1 미팅룸 관리(생성·이름·종료·재개·상한) | `meeting_rooms`(`status`·`closed_at`·`updated_at`·`number`·`key`), `projects.next_meeting_no`, `audit_logs`. 방 수 상한은 서버 검사 |
| FR-MTG-2 발언과 AI 3역할 응답 | `meeting_messages`(`speaker`·`status`·`mentions_json`·`trigger_message_id`·`attempt_no`·`run_id`), `meeting_runs`(`purpose='reply'`·`role`·`status`·토큰·비용), `meeting_rooms.last_seq` |
| FR-MTG-3 프로젝트 맥락 | 저장하지 않음(응답마다 조립). 구성·생략 결과는 `meeting_runs.config_json`, `meeting_messages.context_trimmed`, 읽기 전용은 인자·샌드박스(08) |
| FR-MTG-4 회의 정리본 | `meeting_summaries`(`version`·`decisions_json`·`open_issues_json`·`run_id`), `meeting_runs`(`purpose='summary'`) |
| FR-MTG-5 action item 티켓화 | `meeting_action_items`(`suggested_type`·`suggested_priority`·`approved_json`·`ticket_id`·`state`), `tickets`, `comments`(시스템 코멘트), `meeting_messages`(시스템 발언), `ticket_events`, `audit_logs` |
| FR-MTG-6 중복 방지·상태 표시 | `ticket_id` 유일 제약, `state='candidate'` 조건부 갱신, `ix_meeting_items_title`(같은 제목 경고), 연결 티켓 상태는 `tickets.status`·`waiting_for` 조인 |
| FR-MTG-7 오류·빈 값·권한 | `meeting_messages.status`·`stop_reason`·`body` `CHECK`(빈 발언 없음), `meeting_runs.status`·`wait_reason`·`interrupt_reason`·`wait_notified_at`, 인증은 `auth_sessions`, 길이·상한은 Zod·서버 |
