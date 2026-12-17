# 대기열 티켓이 '접수'에서 넘어가지 않는 문제 — 운영 반영과 실호스트 검증 계획

## 요구사항 요약

- 증상(2026-12-17 21:30 KST): 티켓을 새로 만들어도 '접수'(status `open`) 상태에서 다음 단계로 넘어가지 않는다. 앞선 수정(커밋 a153e88~65b3e62, `docs/ops/queue-stall-20261217.md`)을 마친 뒤에도 같은 증상이 남아 있다.
- 요청: 실제로 진행되도록 고치기.

## 현재 상태 분석 (2026-12-17 21:35 KST)

1. **수정 코드가 운영에 반영되지 않았다(직접 원인).**
   - `devserver.service`는 21:25:48에 재시작됐지만 `WorkingDirectory`인 `/home/hennylim/apps/devserver/releases/main`은 여전히 커밋 `8b4b594`(앞선 수정 전)에 머물러 있다. `git fetch` 결과 `8b4b594..801eed6`이 아직 받아지지 않은 상태다.
   - `apps/server/dist/`는 12-14 14:35에 빌드된 것이고 `dist/production-options.js`, `dist/adapters/ai/production.js`가 없다. 즉 서버를 재시작해도 AI 어댑터 없이 기동하고 `analyze` 실행기가 등록되지 않는다.
   - 재시작 뒤 journal에는 `server.starting`·`server.started`만 있고 새 코드에 있어야 할 `queue.executors_ready`/`queue.executors_missing` 로그가 없다. 옛 코드가 돌고 있다는 증거다.
2. 21:30에 만든 `nadufit` 티켓 `01MA1ZQ072MBTEYYQX9H05Z4A8`의 `analyze` 작업 `01MA1ZQ074Y9SERCDGSWGPRRJR`이 `state=queued`, `wait_reason=NULL`로 대기 중이다. 이 티켓은 `nadufit` 프로젝트라서 `dev-agent-claude`의 `run_plan.bash` 실행(`external_script`)과는 상관없다.
3. 운영 반영 수단은 이미 있다. 서버 계정 `hennylim`은 polkit 규칙(`deploy/49-devserver-updater.rules`) 덕분에 `systemctl restart devserver`를 sudo 없이 할 수 있다. `releases/main`은 `origin`(GitHub) 클론이고, 로컬 저장소는 `origin/main`(801eed6)과 맞춰져 있다.
4. 실호스트 위험 요소(앞선 수정은 가짜 `claude` 하네스로만 시험했다): 실제 `claude`(`~/.local/bin/claude` → `~/.local/share/claude/versions/2.1.341`)가 P-AI bwrap 안에서 실행·인증(`claude.env`의 `CLAUDE_CODE_OAUTH_TOKEN`)·설정 폴더(`DATA_ROOT/claude-config/<slug>`) 쓰기를 할 수 있는지, 그리고 기동 SandboxGate가 이 호스트에서 통과하는지 아직 확인하지 않았다. 그래서 배포만 하면 다음 단계에서 다시 막힐 수 있다.

## 핵심 설계 결정

- **운영 반영은 이번 계획의 실행 단계에 넣는다.** 앞선 계획은 "재배포는 사람이 한다"로 끝났고 실제로 반영되지 않았다. 이번 요구사항은 "수정해"이고 polkit으로 재시작 권한이 이미 주어져 있다. 그래서 배포를 단계로 넣되 DB 백업, 이전 커밋 기록, 실패 시 되돌리기 절차를 함께 둔다.
- **배포 전에 실호스트 리허설을 한다.** 운영 DATA_ROOT와 DB를 건드리지 않는 임시 DATA_ROOT에서, 실제 `claude`·bwrap·`claude.env`로 P-AI 실행과 기동 SandboxGate를 확인하고 이 과정에서 나온 결함부터 고친다.
- **"재시작만 하고 빌드는 안 함"을 감지할 수 있게 한다.** 빌드할 때 커밋 정보를 `dist/build-info.json`에 기록하고, 기동 로그 `server.starting`과 `devserver check`에 보이게 한다. 같은 사고가 다시 생겨도 로그 한 줄로 알 수 있다.
- **원격 저장소 쓰기는 하지 않는다.** 원격 push나 태그 생성은 이 계획 범위 밖이다. 운영 반영은 이미 push된 `origin/main`을 `releases/main`에서 받는 것으로 한정한다. 새 커밋을 운영에 반영해야 하면 그 단계에서 push가 먼저 필요한지 판단하고 `decisions.md`에 남긴다.
- 테스트 규칙: 새 자동 시험은 기존 하네스(가짜 claude, NB-1~8 가드)를 쓴다. 실제 claude·bwrap 호출은 자동 시험이 아니라 리허설 절차(일회성 실행)로만 한다.

## 단계별 작업 체크리스트

- [x] Step 1: 실호스트 P-AI 리허설과 발견 결함 수정
- [x] Step 2: 빌드 커밋 정보 기록과 기동 로그 노출
- [ ] Step 3: 운영 release 갱신·빌드·재시작
- [ ] Step 4: 운영 티켓이 접수 다음 단계로 넘어가는지 확인
- [ ] Step 5: 전체 검증, 운영 문서와 결정 기록 갱신

### Step 1

- 목적: 배포하기 전에, 운영과 같은 조건(실제 `claude`, bwrap, `~/.config/devserver/claude.env`, systemd와 같은 PATH·HOME)에서 새 코드가 `analyze`를 실제로 실행할 수 있는지 확인한다.
- 대상: `apps/server/src/adapters/ai/production.ts`, `src/production-options.ts`, `src/adapters/sandbox/*`(P-AI 스펙, self-check), `src/main.ts`의 SandboxGate 연결.
- 작업:
  1. 저장소에서 `npm run build`.
  2. 임시 폴더(예: `/tmp/devserver-rehearsal-<시각>`)를 DATA_ROOT로 두고 리허설한다. 운영 DB·`DATA_ROOT`·서비스는 건드리지 않는다.
     - (a) `node -e`나 `npx tsx` 일회성 스크립트로 `buildProductionStartOptions`/`createProductionAiAdapter`를 운영 설정(`DEVSERVER_CONFIG_DIR=~/.config/devserver`, `HOME`, systemd 유닛의 PATH)으로 만들고, 임시 git 저장소를 cwd로 해서 아주 짧은 프롬프트(예: "OK만 출력", `--max-turns 1`)를 실제 claude로 한 번 실행한다. 종료 코드, stream 출력, 인증 오류 여부를 본다.
     - (b) 기동 SandboxGate 점검(`buildSandboxSelfCheckInput` + self-check)을 같은 조건에서 실행해 통과하는지 본다.
     - (c) 가능하면 임시 DATA_ROOT와 임의 포트로 `dist/main.js`를 띄워 `queue.executors_ready`에 `analyze`가 있는지만 확인하고 바로 끈다(server.env 값 중 PORT·DATA_ROOT는 환경변수로 덮어쓴다. 덮어쓸 수 없으면 (a)·(b)로 대신한다).
  3. 실패하면 원인을 고친다. 예상 후보: claude 실제 바이너리 폴더나 `~/.local/share/claude` 마운트 누락, `claudeConfigDir`(`DATA_ROOT/claude-config/<slug>`)가 없거나 쓸 수 없음, OAuth 토큰 환경변수 미전달, bwrap 안 네트워크·DNS(`/etc/resolv.conf`) 차단, node 경로. 수정마다 기존 하네스로 단위·통합 시험을 더한다.
- 검증: 리허설 (a)에서 claude가 0으로 끝나고 응답을 받는다. (b)가 통과한다. `npm run verify` 통과. 리허설 명령과 결과 요약을 `docs/ops/queue-stall-20261217.md`의 "실호스트 리허설" 절에 기록한다(토큰 값은 남기지 않는다). 임시 폴더는 끝나면 지운다.

### Step 2

- 목적: 운영이 어느 커밋의 빌드로 돌고 있는지 바로 알 수 있게 한다.
- 대상: 루트 `package.json`의 `build` 스크립트, 또는 `apps/server`의 작은 빌드 보조 스크립트, `src/main.ts`(`server.starting` 로그), `src/cli/check.ts`(`devserver check`).
- 작업:
  1. 빌드할 때 `git rev-parse HEAD`, 빌드 시각, dirty 여부를 `apps/server/dist/build-info.json`에 쓴다. git이 없으면 `unknown`으로 쓰고 빌드는 실패시키지 않는다. 외부 실행은 인자 배열로 한다.
  2. 기동 로그 `server.starting`에 `buildCommit`·`builtAt` 필드를 더한다(파일이 없으면 `unknown`).
  3. `devserver check`에 "빌드 정보" 항목을 더한다. 작업 폴더의 git HEAD와 `build-info.json` 커밋이 다르면 경고("소스가 갱신됐지만 다시 빌드하지 않음")를 낸다. 한국어 문구.
- 검증: 단위 시험(파일 있음·없음·불일치 경고), `npm run build` 뒤 `dist/build-info.json` 생성 확인, `npm run verify` 통과.

### Step 3

- 목적: 수정 코드를 실제 운영에 반영한다.
- 사전 조건: Step 1·2의 변경이 커밋돼 있어야 하고, `releases/main`이 받을 수 있게 `origin/main`에 올라가 있어야 한다. push가 안 됐으면 이 단계에서 push 필요 여부를 확인한다. push를 할 수 없으면 `releases/main`에서 로컬 저장소(`/home/hennylim/project/dev-agent-claude`)를 원격으로 추가해 fetch하는 방법을 쓰고 `decisions.md`에 기록한다.
- 작업(모든 명령은 `hennylim` 계정, sudo 없음):
  1. 되돌릴 기준 기록: `git -C /home/hennylim/apps/devserver/releases/main rev-parse HEAD`(현재 `8b4b594`).
  2. DB 백업: `sqlite3 <DATA_ROOT>/db/devserver.sqlite ".backup <DATA_ROOT>/backups/pre-deploy-<시각>.sqlite"`.
  3. `git -C releases/main fetch && git -C releases/main merge --ff-only origin/main`. ff가 안 되면 멈추고 원인을 기록한다.
  4. `cd releases/main && npm ci && npm run build`. 실패하면 이전 커밋으로 checkout하고 다시 빌드해 원상 복구한다.
  5. 시작 전 점검: `devserver check`(또는 `node apps/server/dist/cli/...` 해당 진입점), `~/.config/devserver/claude.env` 권한 600 확인.
  6. `systemctl restart devserver`.
  7. `journalctl -u devserver --since <재시작 시각>`에서 `server.starting`의 `buildCommit`이 새 커밋인지, `queue.executors_ready`의 kinds에 `analyze`가 있는지, `queue.executors_missing`·샌드박스 점검 실패·`ai_blocked`가 없는지 확인한다.
  8. 실패하면(기동 실패, health 실패, executors_missing) 이전 커밋으로 되돌리고 다시 빌드·재시작한 뒤 원인을 기록하고 이 단계를 미완료로 둔다.
- 검증: `curl -s http://127.0.0.1:8720/` health(또는 기존 health 경로) 정상, 위 7번 로그 조건 충족. 결과를 `docs/ops/queue-stall-20261217.md` "운영 반영 기록"에 남긴다.

### Step 4

- 목적: 사용자가 겪는 증상, 즉 티켓이 '접수'에서 다음 단계로 넘어가는 것을 운영에서 직접 확인한다.
- 대상: 운영 DB `jobs`·`runs`·`tickets`·`ticket_events`, `logs/server/server-YYYYMMDD.jsonl`, run 로그 폴더.
- 작업:
  1. 대기 중이던 `nadufit` 티켓 `01MA1ZQ072MBTEYYQX9H05Z4A8`의 `analyze` 작업이 `running`으로 바뀌고 `runs` 행이 생기는지 본다(최대 수 분 관찰).
  2. run이 끝나면 `succeeded`인지, 티켓 status가 `open`(접수)에서 다음 상태로 바뀌는지, `ticket_events`에 전이가 남는지 확인한다. 화면 문구 기준 다음 단계가 무엇인지는 코드의 상태 전이(`workflows/issue-flow*.ts`)로 확인한다.
  3. 실패하거나 멈추면 run 로그·server 로그·`queue.job_blocked` 사유·티켓 상세 `queue.blockedBy`로 원인을 찾아 코드를 고친다. 고친 경우 기존 하네스로 재현 시험을 먼저 만들고, Step 3 절차(백업 → 갱신 → 빌드 → 재시작 → 로그 확인)로 다시 반영한다. 작업이 실패 상태로 끝났으면 기존 "다시 시도" API/화면 동작으로 재시도한다(DB를 직접 고치지 않는다).
  4. 사용자 결정이 필요한 상태(승인 대기, `decision_requests`)에 도달했다면 그것은 정상 진행이다. 그 상태임을 기록하고 끝낸다.
- 검증: 티켓이 `open`이 아닌 다음 상태로 전이했거나 사람 확인 대기에 도달한 것이 DB/로그로 확인된다. 증거(작업 id, 상태, 시각)를 `docs/ops/queue-stall-20261217.md`에 남긴다.

### Step 5

- 목적: 전체 회귀 검증과 기록 마무리.
- 작업:
  1. 저장소에서 `npm run verify`, `npm run build`, `npm run test:sandbox`(이 호스트에서 가능하면)를 실행해 통과를 확인한다.
  2. `docs/ops/queue-stall-20261217.md`를 갱신한다. "재배포 절차"를 실제로 한 명령 순서로 고치고, 빌드 정보 확인법(`buildCommit` 로그, `devserver check`)과 "재시작만 하면 반영되지 않는다"는 주의를 더한다.
  3. `decisions.md`에 이번 수정 판단을 한 줄씩 남긴다(운영 반영을 에이전트가 수행, 빌드 정보 기록 방식, 리허설에서 고친 결함).
  4. `git -C releases/main rev-parse HEAD`가 저장소 HEAD(또는 반영 대상 커밋)와 같은지, 서비스가 `active (running)`인지 마지막으로 확인한다.
- 검증: 위 명령이 모두 통과하고 운영 `buildCommit`이 반영 대상 커밋과 같다.
