-- 07 3.5~3.11절(Step 7). 3.6의 runs가 이 파일에서 만들어지므로 끝에서 ticket_events·plans를 테이블 재작성(07 5절 4번)해 run FK를 추가한다.
-- 재작성은 foreign_keys=OFF에서 실행해야 한다(runMigrations가 트랜잭션 밖에서 끄고, 끝나면 foreign_key_check로 검증).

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
--> statement-breakpoint

CREATE INDEX ix_comments_ticket ON comments(ticket_id, created_at);
--> statement-breakpoint

CREATE INDEX ix_comments_recent ON comments(created_at DESC);
--> statement-breakpoint

CREATE TABLE comment_revisions (
  id TEXT PRIMARY KEY,
  comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  body TEXT NOT NULL,                          -- 편집·삭제 전 본문
  created_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint

CREATE INDEX ix_comment_revisions ON comment_revisions(comment_id, created_at);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_comment_anchors_path ON comment_anchors(path);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_attachments_ticket ON attachments(ticket_id);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE UNIQUE INDEX ux_decision_open ON decision_requests(ticket_id) WHERE state = 'open';
--> statement-breakpoint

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
--> statement-breakpoint

CREATE UNIQUE INDEX ux_approvals_pending ON approvals(ticket_id) WHERE state = 'pending';
--> statement-breakpoint

CREATE INDEX ix_approvals_ticket ON approvals(ticket_id, kind, created_at);
--> statement-breakpoint

CREATE TABLE approval_documents (
  approval_id TEXT NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  blob_sha TEXT,                               -- NULL = 삭제되는 문서
  PRIMARY KEY (approval_id, path)
) STRICT;
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_jobs_dispatch ON jobs(state, queue_rank, queued_at);
--> statement-breakpoint

CREATE UNIQUE INDEX ux_jobs_running_ticket ON jobs(ticket_id) WHERE state = 'running';       -- 티켓당 실행 1
--> statement-breakpoint

CREATE UNIQUE INDEX ux_jobs_running_merge ON jobs(project_id)                                -- 머지 직렬화 잠금
  WHERE state = 'running' AND kind IN ('merge_sub','merge');
--> statement-breakpoint

CREATE UNIQUE INDEX ux_jobs_running_port ON jobs(port_slot) WHERE state = 'running' AND port_slot IS NOT NULL;
--> statement-breakpoint

CREATE UNIQUE INDEX ux_jobs_active_ticket ON jobs(ticket_id) WHERE state IN ('queued','running','waiting');
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_ai_sessions_ticket ON ai_sessions(ticket_id, last_used_at);
--> statement-breakpoint

CREATE TABLE limit_events (                     -- 사용량 한도 사건(전 프로젝트 공통)
  id TEXT PRIMARY KEY,
  detected_at INTEGER NOT NULL,
  resume_at INTEGER NOT NULL,
  source_text TEXT,
  cleared_at INTEGER
) STRICT;
--> statement-breakpoint

CREATE UNIQUE INDEX ux_limit_open ON limit_events((1)) WHERE cleared_at IS NULL;
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_runs_ticket ON runs(ticket_id, started_at);
--> statement-breakpoint

CREATE INDEX ix_runs_job ON runs(job_id);
--> statement-breakpoint

CREATE INDEX ix_runs_running ON runs(status) WHERE status = 'running';
--> statement-breakpoint

CREATE INDEX ix_runs_stats ON runs(project_id, started_at, status);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_command_runs_job ON command_runs(job_id, started_at);
--> statement-breakpoint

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
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_git_commits_ticket ON git_commits(ticket_id, committed_at);
--> statement-breakpoint

CREATE INDEX ix_git_commits_sha ON git_commits(sha);
--> statement-breakpoint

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
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_spec_revisions_path ON spec_revisions(project_id, path, created_at DESC);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE UNIQUE INDEX ux_spec_approvals_live ON spec_approvals(project_id, path, blob_sha)
  WHERE superseded_at IS NULL;
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_releases_project ON releases(project_id, updated_at DESC);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_manual_steps_ticket ON release_manual_steps(ticket_id, created_at);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_notifications_list ON notifications(in_app, read_at, created_at DESC);
--> statement-breakpoint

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
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_deliveries_due ON notification_deliveries(next_attempt_at) WHERE state = 'pending';
--> statement-breakpoint

CREATE TABLE events (                           -- SSE 재전송 버퍼(형식은 Step 12)
  id INTEGER PRIMARY KEY AUTOINCREMENT,        -- Last-Event-ID
  type TEXT NOT NULL,
  project_id TEXT,
  ticket_id TEXT,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_audit_time ON audit_logs(created_at DESC);
--> statement-breakpoint

CREATE INDEX ix_audit_target ON audit_logs(target_type, target_id, created_at);
--> statement-breakpoint

CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_logs
  BEGIN SELECT RAISE(ABORT, 'audit_logs is append-only'); END;
--> statement-breakpoint

CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_logs
  BEGIN SELECT RAISE(ABORT, 'audit_logs is append-only'); END;
--> statement-breakpoint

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
--> statement-breakpoint

CREATE UNIQUE INDEX ux_cleanup_running ON cleanup_runs((1)) WHERE ended_at IS NULL;  -- 동시 1회차
--> statement-breakpoint

CREATE INDEX ix_cleanup_runs_time ON cleanup_runs(started_at DESC);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_cleanup_items_run ON cleanup_items(run_id, state, size_bytes DESC);
--> statement-breakpoint

CREATE INDEX ix_cleanup_items_deleting ON cleanup_items(state) WHERE state = 'deleting';
--> statement-breakpoint

CREATE TABLE cleanup_locks (                    -- 항목 1개를 지우는 동안만 존재(20 7.1절)
  path TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE RESTRICT,  -- NULL = 프로젝트와 무관한 경로
  run_id TEXT NOT NULL REFERENCES cleanup_runs(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint

CREATE INDEX ix_cleanup_locks_project ON cleanup_locks(project_id);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_incidents_fingerprint ON incidents(fingerprint, occurred_at DESC);
--> statement-breakpoint

CREATE INDEX ix_incidents_ticket ON incidents(ticket_id, occurred_at);
--> statement-breakpoint

CREATE INDEX ix_incidents_time ON incidents(occurred_at);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE UNIQUE INDEX ux_self_updates_running ON self_updates((1)) WHERE ended_at IS NULL;  -- 동시 요청 1개
--> statement-breakpoint

CREATE INDEX ix_self_updates_time ON self_updates(requested_at DESC);
--> statement-breakpoint

CREATE INDEX ix_self_updates_ticket ON self_updates(ticket_id, requested_at);
--> statement-breakpoint

-- ticket_events.run_id / plans.source_run_id에 runs(id) ON DELETE SET NULL FK 추가(Step 6에서 이월)
CREATE TABLE ticket_events_new (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('transition','waiting','field','relation','apply')),
  actor TEXT NOT NULL CHECK (actor IN ('human','system','ai')),
  event TEXT NOT NULL,
  from_value TEXT,
  to_value TEXT,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
) STRICT;
--> statement-breakpoint

INSERT INTO ticket_events_new (id, ticket_id, kind, actor, event, from_value, to_value, user_id, run_id, created_at)
  SELECT id, ticket_id, kind, actor, event, from_value, to_value, user_id, run_id, created_at FROM ticket_events;
--> statement-breakpoint

DROP TABLE ticket_events;
--> statement-breakpoint

ALTER TABLE ticket_events_new RENAME TO ticket_events;
--> statement-breakpoint

CREATE INDEX ix_ticket_events_ticket ON ticket_events(ticket_id, created_at);
--> statement-breakpoint

CREATE TABLE plans_new (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('impl','spec')),
  revision INTEGER NOT NULL,
  source_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  result_hash TEXT NOT NULL,
  superseded_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (ticket_id, kind, revision),
  UNIQUE (ticket_id, kind, result_hash)
) STRICT;
--> statement-breakpoint

INSERT INTO plans_new (id, ticket_id, kind, revision, source_run_id, result_hash, superseded_at, created_at)
  SELECT id, ticket_id, kind, revision, source_run_id, result_hash, superseded_at, created_at FROM plans;
--> statement-breakpoint

DROP TABLE plans;
--> statement-breakpoint

ALTER TABLE plans_new RENAME TO plans;
