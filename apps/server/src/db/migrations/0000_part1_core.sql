-- 07 3.1~3.4절. Step 7이 나머지 테이블(3.5~3.11)을 0001에서 추가한다.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,                 -- 해시 방식은 Step 11
  role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin')),
  disabled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint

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
--> statement-breakpoint
CREATE INDEX ix_auth_sessions_user ON auth_sessions(user_id, expires_at);
--> statement-breakpoint

CREATE TABLE server_state (                     -- 서버 전역 상태(아래 키 목록)
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint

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
--> statement-breakpoint
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  ticket_prefix TEXT NOT NULL,
  slug_released INTEGER NOT NULL DEFAULT 0 CHECK (slug_released IN (0,1)),
                                               -- setup에서 취소하면 1: slug·접두어 재사용 허용
  next_ticket_no INTEGER NOT NULL DEFAULT 1,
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
--> statement-breakpoint
CREATE UNIQUE INDEX ux_projects_system ON projects(is_system) WHERE is_system = 1;
--> statement-breakpoint
CREATE UNIQUE INDEX ux_projects_slug ON projects(slug) WHERE slug_released = 0;
--> statement-breakpoint
CREATE UNIQUE INDEX ux_projects_prefix ON projects(ticket_prefix) WHERE slug_released = 0;
--> statement-breakpoint
CREATE UNIQUE INDEX ux_projects_folder ON projects(folder_path) WHERE status <> 'deleted';
--> statement-breakpoint
CREATE INDEX ix_projects_status ON projects(status, last_activity_at);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE TABLE wizard_artifacts (                 -- 되돌리기 대상(서버가 직접 만든 것만)
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('dir','file','appended_lines','git_init','commit','github_repo')),
  ref TEXT NOT NULL,                           -- 경로, commit 해시, owner/repo
  content_sha TEXT,                            -- 파일이 그대로인지 확인
  reverted_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint
CREATE INDEX ix_wizard_artifacts_project ON wizard_artifacts(project_id);
--> statement-breakpoint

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
--> statement-breakpoint
CREATE INDEX ix_trash_due ON trash_entries(expires_at) WHERE purged_at IS NULL;
--> statement-breakpoint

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
--> statement-breakpoint
CREATE UNIQUE INDEX ux_secret_global ON secret_refs(name) WHERE project_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX ux_secret_project ON secret_refs(project_id, name) WHERE project_id IS NOT NULL;
--> statement-breakpoint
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
--> statement-breakpoint
CREATE INDEX ix_tickets_key ON tickets(key);
--> statement-breakpoint
CREATE INDEX ix_tickets_list ON tickets(project_id, updated_at DESC);
--> statement-breakpoint
CREATE INDEX ix_tickets_board ON tickets(project_id, status, priority);
--> statement-breakpoint
CREATE INDEX ix_tickets_waiting ON tickets(waiting_for, priority, waiting_since_at) WHERE waiting_for <> 'none';
--> statement-breakpoint
CREATE INDEX ix_tickets_parent ON tickets(parent_id, plan_order);
--> statement-breakpoint
CREATE INDEX ix_tickets_completed ON tickets(completed_at) WHERE completed_at IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX ux_tickets_open_release ON tickets(project_id)
  WHERE type = 'release' AND status NOT IN ('done','canceled');
--> statement-breakpoint
CREATE UNIQUE INDEX ux_tickets_open_fingerprint ON tickets(fingerprint)
  WHERE fingerprint IS NOT NULL AND status NOT IN ('done','canceled');   -- 지문당 미종료 1건
--> statement-breakpoint
CREATE INDEX ix_tickets_fingerprint ON tickets(fingerprint, created_at) WHERE fingerprint IS NOT NULL;
--> statement-breakpoint
CREATE INDEX ix_tickets_apply ON tickets(apply_state) WHERE apply_state IS NOT NULL;
--> statement-breakpoint
CREATE INDEX ix_tickets_realert ON tickets(next_realert_at) WHERE next_realert_at IS NOT NULL;
--> statement-breakpoint

CREATE TABLE ticket_labels (
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  PRIMARY KEY (ticket_id, label)
) STRICT;
--> statement-breakpoint
CREATE INDEX ix_ticket_labels_label ON ticket_labels(label);
--> statement-breakpoint

CREATE TABLE ticket_relations (
  from_ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  to_ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('depends_on','relates')),  -- from이 to에 의존
  created_at INTEGER NOT NULL,
  PRIMARY KEY (from_ticket_id, to_ticket_id, kind),
  CHECK (from_ticket_id <> to_ticket_id),
  CHECK (kind <> 'relates' OR from_ticket_id < to_ticket_id)    -- 방향 없음: 1행만
) STRICT;
--> statement-breakpoint
CREATE INDEX ix_ticket_relations_to ON ticket_relations(to_ticket_id, kind);
--> statement-breakpoint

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
  run_id TEXT,                                 -- FK(runs, ON DELETE SET NULL)는 runs를 만드는 Step 7 마이그레이션에서 추가
  created_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint
CREATE INDEX ix_ticket_events_ticket ON ticket_events(ticket_id, created_at);
--> statement-breakpoint

CREATE TABLE plans (                            -- 구현 계획과 spec 문서 계획
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('impl','spec')),
  revision INTEGER NOT NULL,                   -- 1부터. 재계획마다 +1
  source_run_id TEXT,                                 -- FK(runs, ON DELETE SET NULL)는 runs를 만드는 Step 7 마이그레이션에서 추가
  result_hash TEXT NOT NULL,                   -- 같은 결과의 중복 적용 방지
  superseded_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (ticket_id, kind, revision),
  UNIQUE (ticket_id, kind, result_hash)
) STRICT;
--> statement-breakpoint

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
--> statement-breakpoint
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
--> statement-breakpoint
CREATE UNIQUE INDEX ux_settings_global ON settings(key) WHERE scope = 'global';
--> statement-breakpoint
CREATE UNIQUE INDEX ux_settings_project ON settings(project_id, key) WHERE scope = 'project';
--> statement-breakpoint
CREATE UNIQUE INDEX ux_settings_ticket ON settings(ticket_id, key) WHERE scope = 'ticket';
