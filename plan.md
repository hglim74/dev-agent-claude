# 대기열 작업이 시작되지 않는 문제 수정 계획

## 요구사항 요약

- 증상: 티켓을 만든 뒤 10분이 넘어도 진행되지 않음. 다른 티켓도 진행 중이지 않음(대기열이 완전히 멈춤).
- 요청: 현재 상태와 로그를 분석해 원인을 찾고 고치기.

## 로그·상태 분석 결과 (2026-12-17 20:49 KST 기준)

운영 서버: `devserver.service`(PID 4290, 20:00:59 기동, `/home/hennylim/apps/devserver/current` → `releases/main`, 커밋 `8b4b594`), `DATA_ROOT=/home/hennylim/.local/share/devserver`.

1. `logs/server/access-20261217.jsonl`: 20:06:39 `POST /projects/nadufit/tickets` 201, 20:40:42 `POST /projects/dev-agent-claude/tickets` 201. 둘 다 정상적으로 만들어졌다.
2. `db/devserver.sqlite`의 `jobs`: 두 티켓 모두 `analyze` 작업(`resource=ai`, `persona=requirements_analyst`)이 `state=queued`, `wait_reason=NULL`, `retry_count=0`로 남아 있다. `running` 작업은 0건이고 `runs`도 생성되지 않았다.
3. 배정을 막을 만한 다른 상태는 없다: `limit_events`에 열린 행 없음, `cleanup_locks` 없음, `server_state`에 `dispatch_paused`·`disk_blocked`·`ai_blocked` 없음.
4. `logs/server/server-20261217.jsonl`에는 `server.starting`, `recovery.done`, `server.started`만 있다. `queue.job_started`도, 배정 오류(`queue.dispatch_failed`)도 없다. 막힌 이유를 로그로 남기는 코드가 없어서 **멈춤이 아무 흔적 없이 일어난다**.

### 근본 원인

- `apps/server/src/main.ts`의 운영 진입점 `main()`이 `startServer({...})`를 부를 때 **`ai`(AiAdapter)를 넘기지 않는다**(`main.ts:733-744`).
- `startServer`는 `o.ai`가 있을 때만 `IssueFlow`·`SpecFlow`를 만든다(`main.ts:313-337`). 그래서 운영에서는 `analyze`·`plan`·`implement`·spec 작업의 실행기가 하나도 등록되지 않는다(릴리즈 실행기만 등록됨).
- `Scheduler.check()`의 첫 조건 `if (!this.runner.canRun(job.kind)) return 'no_executor'`(`queue/scheduler.ts:246`) 때문에 모든 `analyze` 작업이 5초마다 조용히 건너뛰어진다. 대기열에서 영원히 머무는 이유가 이것이다.
- `ClaudeCliAdapter`(`adapters/ai/claude-adapter.ts`)와 bwrap 샌드박스(`adapters/sandbox/`)는 구현돼 있다. 그러나 운영에서 둘을 이어 주는 코드(어댑터 생성, `wrapCommand`에 P-AI `SandboxSpec` 조립, `claude.env` 읽기, 기동 시 `SandboxGate`)가 없다. decisions.md의 Step 20·27 기록대로 "실행기 Step 이후"로 미뤄 둔 연결이 끝내 들어가지 않은 것이다. 같은 이유로 온보딩·가져오기의 `claude_init`도 운영에서는 503("claude 실행기가 준비되지 않았습니다")이다.
- 덧붙여 관측성도 부족하다. 티켓 상세 `queue.blockedBy`(`workflows/dto.ts:364-372`)는 `dependency`만 계산하고, 스케줄러의 실제 사유(`explain`)를 쓰지 않는다. 화면에서도 "왜 안 도는지"를 볼 수 없다.

## 핵심 설계 결정

- **AI 어댑터 연결**: 새 모듈 `apps/server/src/adapters/ai/production.ts`에 `createProductionAiAdapter()`를 둔다. 하는 일은 셋이다.
  - `ClaudeCliAdapter`를 `SystemSpawner`·`Masker`·`claude.env`와 함께 만든다.
  - `wrapCommand`에서 `createSandboxRunner()`(bwrap만 사용)로 P-AI 프로필을 감싼다.
  - 외부 spawn은 `adapters/` 안에서만 한다는 의존 규칙을 지킨다.
- **run별 샌드박스 명세**: `wrapCommand`가 받는 입력을 확장해 run 요청 정보(`logDir`·`readOnly`·`addDirs`)를 함께 넘긴다. 이 정보와 `cwd`로 P-AI `SandboxSpec`을 조립한다.
  - `projectGitDir`: worktree의 `.git` 파일이 가리키는 공통 git dir. 프로젝트 폴더면 `cwd/.git`.
  - `inputsDir`: `<logDir>/inputs`.
  - `claudeConfigDir`: `<dataRoot>/claude-config/<slug>`.
  - `toolPaths`·`pathDirs`: `claude` 실행 파일과 Node 경로, `~/.local/bin`.
  - 기존 시험의 `wrapCommand` 호출부는 바꾸지 않는다. 새 필드는 선택 필드로 추가한다.
- **인증**: 샌드박스 안 홈은 빈 tmpfs라서 `claude.env`(`CLAUDE_CODE_OAUTH_TOKEN`, 600 권한 검사는 기존 `permissions.ts` 규칙을 따름)를 기동 때 읽는다. 어댑터 기본 `claudeEnv`로 넘기고, 요청에 `claudeEnv`가 있으면 그 값이 우선한다. 파일이 없으면 빈 값으로 두고 경고 로그를 남긴다(`claude` 자체 인증 실패는 기존 env-errors 경로가 처리).
- **샌드박스 게이트**: `startServer`가 `ai`를 받으면 기동 시 `SandboxGate.start()`를 부른다. 자가 점검 입력은 `cli/check.ts`의 `defaultSandbox`(작업 트리에 미커밋으로 있는 `.git` 바깥 배치 수정 포함)를 공용 함수로 옮겨 재사용한다. 점검에 실패하면 `ai_blocked`가 켜지고 기존 알림 경로로 `action_required`를 보낸다. 샌드박스를 끄는 설정은 만들지 않는다(SEC-17).
- **관측성**:
  - 스케줄러는 작업별로 막힌 이유가 바뀔 때 1회만 로그를 남긴다(`queue.job_blocked`, `no_executor`·`ai_blocked`·`project`는 warn, 나머지는 debug). 5초마다 반복 로그는 남기지 않는다.
  - 기동 시 등록된 실행기 종류를 `queue.executors_ready`로 남긴다. `analyze`가 없으면 warn을 남긴다.
  - 티켓 상세 `queue.blockedBy`는 스케줄러 `explain()` 결과(supervisor의 `BLOCKED_BY` 매핑)를 쓴다. 매핑에 없는 사유(`no_executor` 등)는 기존 `BlockedBy` 타입에 맞는 값으로 정하고, 매핑 방식은 decisions.md에 한 줄로 남긴다.
- **시험**: 하네스 규칙(NB-1~8)을 따른다. 가짜 `claude` 실행 파일과 시험 전용 `DirectRunner`를 쓰고, 실제 bwrap·Claude는 호출하지 않는다. 실제 bwrap 경로는 기존 `test:sandbox` 스위트에 P-AI 케이스로 추가한다.
- **배포**: 코드 수정과 `npm run verify` 통과까지만 에이전트가 한다. `releases/main` 갱신·빌드·`systemctl restart devserver`는 사람이 하는 운영 작업이다. 절차는 마지막 Step에서 문서로 남긴다.
- 참고: `dev-agent-claude` 프로젝트의 티켓은 수정 뒤에도 이 저장소에서 `run_plan.bash`가 도는 동안(`.claude-plan-logs/run_plan.lock` 보유) `external_script`로 기다린다. 의도된 동작이며 버그가 아니다(3.5절 스크립트 락).

## 작업 체크리스트

- [ ] Step 1: 운영용 Claude AI 어댑터 팩토리와 P-AI 샌드박스 명세 조립
- [ ] Step 2: claude.env 읽기와 어댑터 기본 인증 환경 연결
- [ ] Step 3: 샌드박스 자가 점검 공용화와 기동 시 SandboxGate 연결
- [ ] Step 4: 운영 main에 AI 어댑터 주입과 실행기 등록 기동 로그
- [ ] Step 5: 스케줄러 막힘 사유 로그와 티켓 queue.blockedBy 실제 사유 노출
- [ ] Step 6: 운영 구성으로 analyze 작업이 배정되는 통합 시험
- [ ] Step 7: 전체 검증, 결정 기록, 운영 재배포 절차 문서화

### Step 1

- 대상: `apps/server/src/adapters/ai/production.ts`(신규), `adapters/ai/claude-adapter.ts`, `adapters/ai/index.ts`, 시험 `adapters/ai/production.test.ts`.
- 구현:
  - `ClaudeAdapterOptions.wrapCommand`의 입력에 선택 필드 `run?: { logDir; readOnly?; addDirs? }`를 추가하고, `runOnce`에서 함께 넘긴다. 기존 호출부·시험은 그대로 통과해야 한다.
  - `createProductionAiAdapter({ spawner, clock, dataRoot, homeDir, masker?, sandbox?: SandboxRunner, claudeEnv?, resolveSlug? })`를 만든다. 기본 `sandbox`는 `createSandboxRunner()`이다.
  - `wrapCommand`에서 P-AI `SandboxSpec`을 조립한다.
    - `workDir=cwd`.
    - `projectGitDir`: `cwd/.git`이 파일이면 `gitdir:`을 읽어 `commondir`까지 따라가고, 폴더면 그 경로를 쓴다.
    - `inputsDir=<logDir>/inputs`(있을 때만).
    - `claudeConfigDir=<dataRoot>/claude-config/<slug>`(slug는 cwd로 찾은 프로젝트, 찾지 못하면 생략).
    - `toolPaths`: `claude`의 realpath 폴더, `process.execPath` 폴더, `~/.local/bin`. `pathDirs`: `~/.local/bin`.
    - `env`: 서버가 만든 env.
  - 만든 명세로 `runner.wrap()`을 부른다.
  - 시험: 가짜 `SandboxRunner`로 넘어간 spec을 단언한다(worktree `.git` 파일, 프로젝트 폴더 `.git` 폴더, inputs 유무, readOnly 전달).
- 검증: `npm run verify` 통과. 기존 `adapters/ai/ai.test.ts`가 수정 없이 통과.

### Step 2

- 대상: `apps/server/src/config/`(예: `claude-env.ts` 신규 또는 기존 secrets 모듈), `adapters/ai/claude-adapter.ts`, 시험.
- 구현:
  - `loadClaudeEnv(configDir)`: `~/.config/devserver/claude.env`를 `KEY=VALUE` 형식으로 읽는다. 권한은 기존 `permissions.ts`의 600 규칙으로 검사한다. 파일이 없으면 `{}`를 돌려주고, 권한이 틀리면 오류를 낸다.
  - `ClaudeAdapterOptions`에 `defaultClaudeEnv?`를 추가하고 `runOnce`에서 `{...defaultClaudeEnv, ...req.claudeEnv}`로 합친다.
  - 값은 로그에 쓰지 않는다. 마스커에 값을 등록한다(SEC-32).
  - 시험: 파일 없음, 정상, 권한 644 거부, 요청 값 우선, 로그 파일에 토큰이 마스킹되는지.
- 검증: `npm run verify` 통과.

### Step 3

- 대상: `apps/server/src/adapters/sandbox/self-check.ts` 또는 `engine/sandbox-gate.ts` 주변(공용 입력 생성기), `cli/check.ts`, `main.ts`, 시험.
- 구현:
  - `cli/check.ts`의 `defaultSandbox`가 하던 일(임시 작업 폴더, 바깥 `.git` 폴더, hidden 목록 `server.env`·`master.key`·`~/.ssh`·`DATA_ROOT/db`)을 `buildSandboxSelfCheckInput({ dataRoot, homeDir, configDir })` 공용 함수로 옮긴다. 정리 함수도 함께 돌려준다.
    - 작업 트리의 미커밋 `check.ts` 수정(`.git`을 작업 폴더 밖에 둠)을 그대로 살린다.
    - 프로필은 P-AI로도 한 번 점검할지 판단해 decisions.md에 남긴다.
  - `startServer`가 `o.ai`를 받았고 `o.sandboxGate !== false`이면 `SandboxGate`를 만들어 배정 시작(`supervisor.startAssigning()`) 전에 `start()`한다. `onBlocked`는 기존 알림 서비스의 `action_required` 경로로 보낸다. 종료 시 `stop()`한다.
  - 시험: 주입한 `check` 실패 시 `ai_blocked`가 켜지고 AI 작업이 배정되지 않음, 통과 시 해제.
- 검증: `npm run verify` 통과. `node apps/server/dist/cli/index.js check --local`(빌드 후) 결과가 이전과 같다.

### Step 4

- 대상: `apps/server/src/main.ts`(`main()`·`startServer`), 시험 `apps/server/test/` 아래 기동 관련 시험.
- 구현:
  - `main()`에서 `loadClaudeEnv`와 `createProductionAiAdapter`로 어댑터를 만들어 `startServer({ ..., ai })`로 넘긴다. 이렇게 하면 IssueFlow·SpecFlow·온보딩·가져오기 `claude_init`이 함께 켜진다.
    - 어댑터 생성 실패(예: claude.env 권한 오류) 때 서버를 기동 실패로 끝낼지, AI 없이 기동하고 경고만 남길지 정한다. 권장은 기동은 하되 `ai_blocked`(source `config`) 설정과 알림이다. 정한 내용은 decisions.md에 남긴다.
  - 운영 옵션 조립을 `buildProductionStartOptions(env, deps)` 같은 순수 함수로 분리해 시험할 수 있게 한다.
  - `QueueSupervisor`(또는 `JobRunner`)에서 등록된 실행기 종류 목록을 얻을 수 있게 하고, 기동 시 `queue.executors_ready`(kinds 배열)를 info로 남긴다. `analyze` 실행기가 없으면 `queue.executors_missing` warn을 남긴다.
  - 시험: 운영 옵션에 `ai`가 포함됨, 실행기 로그에 `analyze`·`plan`·`implement`·`merge`가 포함됨.
- 검증: `npm run verify` 통과.

### Step 5

- 대상: `apps/server/src/queue/scheduler.ts`, `queue/supervisor.ts`, `workflows/dto.ts`(`ticketExtras`), 티켓 조회 라우트 연결부, `packages/shared`의 `BlockedBy` 타입(필요 시), `apps/web/src/messages/ko.ts`(새 사유 문구), 시험 `queue/scheduler.test.ts`·dto 시험.
- 구현:
  - `dispatchOnce`에서 작업별 직전 사유를 `Map`에 기억한다. 사유가 바뀔 때만 `queue.job_blocked` 로그를 남긴다(`jobId`·`kind`·`ticketId`·`reason`). `no_executor`·`project`·`ai_blocked`는 warn, 나머지는 debug다. 배정되거나 대기열에서 빠지면 맵에서 지운다.
  - `ticketExtras`가 선택 의존성 `explainJob?(jobId)`를 받아 queued 작업의 `blockedBy`·`blockedDetail`을 실제 사유로 채운다. 기존 `dependency` 계산은 기본값으로 남긴다.
    - `no_executor`처럼 `BLOCKED_BY`에 없는 사유는 기존 `BlockedBy` 값 중 하나로 매핑한다(새 값 추가가 필요하면 shared 타입과 웹 문구를 함께 고친다).
    - `blockedDetail`에는 한국어 설명을 넣는다.
  - 시험: 같은 사유가 반복되면 로그 1회, 사유가 바뀌면 다시 로그. 실행기 없는 작업의 티켓 상세에 사유가 나오는지.
- 검증: `npm run verify` 통과.

### Step 6

- 대상: `apps/server/test/` 아래 통합 시험(예: `production-ai-wiring.int.test.ts`), 기존 하네스(`apps/server/test/harness/`)의 가짜 `claude`.
- 구현:
  - `createProductionAiAdapter`에 시험 전용 `DirectRunner`와 가짜 `claude` 실행 파일(PATH 주입)을 넣는다. 이 어댑터를 `buildProductionStartOptions` 경로로 `startServer`에 주입하고, 가짜 `SandboxGate` 점검(통과)을 쓴다.
  - 시나리오:
    - (a) 이슈 티켓 생성 → `analyze` 작업이 `queued`에서 `running`으로 바뀌고 run이 생성되며 가짜 claude가 호출됨(`claude.env` 값이 환경으로 전달됨).
    - (b) 어댑터 미주입 구성에서는 `queue.executors_missing` 로그와 티켓 `queue.blockedBy`가 사유를 보여 줌.
    - (c) 샌드박스 점검 실패 시 `ai_blocked`로 배정 0건.
  - 실제 bwrap 경로는 `test:sandbox` 스위트에 P-AI wrap 케이스 1개를 추가한다(일반 verify에서는 제외 유지).
- 검증: `npm run test:int`와 `npm run verify` 통과. 가능하면 `npm run test:sandbox` 통과(호스트에 bwrap 있음).

### Step 7

- 대상: `decisions.md`, `docs/`(예: `docs/ops/queue-stall-20261217.md` 또는 기존 운영 문서), 필요하면 `README.md`.
- 구현:
  - `npm run verify`, `npm run build`, `npm run test:sandbox`를 실행하고 결과를 확인한다. 실패하면 고친다.
  - decisions.md에 이번 수정의 판단을 한 줄로 요약한다(어댑터 위치, `wrapCommand` 확장, 어댑터 생성 실패 정책, blockedBy 매핑).
  - 운영 문서에 다음을 남긴다.
    - 원인 분석: 위 "로그·상태 분석 결과" 요약.
    - 재배포 절차: `releases/main` 갱신 → `npm ci && npm run build` → `sudo systemctl restart devserver`.
    - 배포 뒤 확인 방법:
      - `journalctl -u devserver`에서 `queue.executors_ready`에 `analyze`가 있는지.
      - DB에서 두 `analyze` 작업이 `running`/`succeeded`가 됐는지.
      - `dev-agent-claude` 티켓이 `run_plan.bash` 실행 중이면 `external_script`로 기다리는 것이 정상이라는 점.
  - 재배포·재시작은 에이전트가 하지 않는다(사람 작업).
- 검증: `npm run verify`와 `npm run build`가 성공하고, 문서·decisions.md가 갱신됨.
