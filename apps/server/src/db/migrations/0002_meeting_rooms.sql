-- 07 3.12절: 미팅룸(23). 기존 테이블 데이터는 건드리지 않고 projects에 열 1개와 새 테이블 5개를 더한다.

ALTER TABLE projects ADD COLUMN next_meeting_no INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_meeting_rooms_list ON meeting_rooms(project_id, status, created_at DESC);
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_meeting_runs_room ON meeting_runs(room_id, queued_at);
--> statement-breakpoint

CREATE INDEX ix_meeting_runs_active ON meeting_runs(status, queued_at) WHERE status IN ('queued','running');
--> statement-breakpoint

CREATE INDEX ix_meeting_runs_stats ON meeting_runs(project_id, started_at, status);
--> statement-breakpoint

CREATE UNIQUE INDEX ux_meeting_runs_room_running ON meeting_runs(room_id) WHERE status = 'running';  -- 방당 응답 1개씩 순차
--> statement-breakpoint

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
--> statement-breakpoint

CREATE UNIQUE INDEX ux_meeting_messages_attempt ON meeting_messages(trigger_message_id, speaker, attempt_no)
  WHERE trigger_message_id IS NOT NULL;
--> statement-breakpoint

CREATE INDEX ix_meeting_messages_pending ON meeting_messages(room_id, seq) WHERE status = 'pending';
--> statement-breakpoint

CREATE INDEX ix_meeting_messages_run ON meeting_messages(run_id) WHERE run_id IS NOT NULL;
--> statement-breakpoint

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
--> statement-breakpoint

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
--> statement-breakpoint

CREATE INDEX ix_meeting_items_room ON meeting_action_items(room_id, state);
--> statement-breakpoint

CREATE INDEX ix_meeting_items_title ON meeting_action_items(room_id, title) WHERE state = 'linked';
