# 대기열 멈춤(2026-12-17) 원인·수정·재배포 절차

## 증상

티켓을 만든 뒤 10분이 넘어도 진행되지 않고, 다른 티켓도 진행되지 않는다(대기열 전체 정지).

## 원인 분석 요약

운영 서버: `devserver.service`(20:00:59 기동, `/home/hennylim/apps/devserver/current` → `releases/main`, 커밋 `8b4b594`), `DATA_ROOT=/home/hennylim/.local/share/devserver`.

1. 티켓 생성 API(`POST /projects/<slug>/tickets`)는 모두 201로 정상 생성됐다.
2. 운영 `main()`이 `startServer`에 `ai`(AI 어댑터)를 넘기지 않아 IssueFlow·SpecFlow 실행기가 등록되지 않았다.
3. 그 결과 `analyze` 작업을 맡을 실행기가 없어 스케줄러가 `no_executor`로 작업을 건너뛰었고, 이 사유가 로그·티켓 화면 어디에도 나오지 않아 "조용히" 대기했다.
4. `dev-agent-claude` 프로젝트의 티켓은 별도로 `run_plan.bash`가 같은 디렉터리에서 실행 중이면 `external_script`로 기다리는 것이 정상 동작이다.

## 수정 내용

- `adapters/ai/production.ts`: `ClaudeCliAdapter` + bwrap P-AI 래핑 + `claude.env`(Step 1·2). `main()`이 `buildProductionStartOptions`(`production-options.ts`)로 조립해 주입한다(Step 4).
- 기동 시 샌드박스 자가 점검(`SandboxGate`)을 `startAssigning` 전에 수행(Step 3). 실패하면 `ai_blocked`.
- `claude.env` 오류(권한·형식)로 어댑터를 못 만들면 AI 없이 올리고 `ai_blocked`(source `config`)와 `action_required` 알림을 남긴다. 설정을 고친 뒤 재시작해야 풀린다.
- 기동 로그 `queue.executors_ready`(실행기 종류 목록)와, `analyze`가 없을 때 `queue.executors_missing`(warn)(Step 4).
- 스케줄러가 막힘 사유가 바뀔 때 `queue.job_blocked`를 남기고, 티켓 상세 `queue.blockedBy`에 실제 사유를 노출한다(Step 5).
- 통합 시험 `test/int/production-ai-wiring.int.test.ts`, `test:sandbox`의 P-AI 래핑 케이스(Step 6).

## 재배포 절차 (2026-12-17 실제로 수행한 순서)

**주의: 재시작만 하면 반영되지 않는다.** `releases/main`을 갱신하고 `npm ci && npm run build`로 `dist/`를 다시 만들어야 새 코드가 돈다. 이번 정체의 직접 원인이 "재시작만 하고 빌드는 안 함"이었다.

1. 사전 확인: `~/.config/devserver/claude.env`가 있으면 권한 600, `KEY=VALUE` 줄 형식인지 본다.
2. 되돌릴 기준 기록: `git -C /home/hennylim/apps/devserver/releases/main rev-parse HEAD`.
3. DB 백업: `<DATA_ROOT>/backups/pre-deploy-<날짜-시각>.sqlite`로 복사한다.
4. 갱신: origin/main에 반영할 커밋이 올라가 있으면 `git -C releases/main pull --ff-only`. 아직 push 전이면 이 저장소를 원격(`local`)으로 추가해 `git fetch local && git merge --ff-only local/main`.
5. `cd /home/hennylim/apps/devserver/releases/main && npm ci && npm run build`
6. `systemctl restart devserver` (polkit 규칙 덕분에 sudo 불필요)
7. 확인: `curl -s localhost:8720/healthz`, 아래 "빌드 정보 확인".

되돌리기: 이전 HEAD로 `git reset --hard <이전 커밋>` → 5, 6단계 반복. DB는 백업본으로 복원한다.

## 빌드 정보 확인

- `apps/server/dist/build-info.json`의 `commit`·`dirty`가 `git rev-parse HEAD`와 같아야 한다.
- 기동 로그 `server.starting`에 `buildCommit`·`builtAt`이 나온다(`DATA_ROOT/logs/server/server-<날짜>.jsonl`). `unknown`이면 빌드 정보 없이 기동한 것이다.
- `devserver check`도 빌드 정보를 보여 준다(docker 항목 실패는 기존 호스트 문제).

## 배포 뒤 확인

1. `journalctl -u devserver -n 200`에서 `queue.executors_ready`의 kinds에 `analyze`가 있는지 본다. `queue.executors_missing`이 보이면 어댑터가 주입되지 않은 것이다(`claude.env` 오류 또는 샌드박스 점검 실패 로그를 함께 확인).
2. DB에서 대기 중이던 두 `analyze` 작업이 `running` → `succeeded`로 넘어가는지 확인한다.
   ```
   sqlite3 /home/hennylim/.local/share/devserver/<db 파일> "select id,kind,state from jobs where kind='analyze' order by id desc limit 5;"
   ```
3. 티켓 상세(`GET /projects/<slug>/tickets/<id>`)의 `queue.blockedBy`가 실제 사유를 보여 주는지 확인한다.
4. `dev-agent-claude` 티켓이 `run_plan.bash` 실행 중이면 `external_script`로 기다리는 것이 정상이다. 스크립트가 끝나면 이어서 배정된다.

## 실호스트 리허설 (2026-12-17, 배포 전)

운영 DB·`DATA_ROOT`·서비스는 건드리지 않고 `/tmp` 임시 폴더에서 운영과 같은 조건(`HOME=/home/hennylim`, `DEVSERVER_CONFIG_DIR=~/.config/devserver`, systemd 유닛과 같은 PATH, 실제 `claude` 2.1.341, bwrap)으로 실행했다. 결과: **결함 없음**(코드 수정 없음).

- (a) `buildProductionStartOptions`로 운영 어댑터를 만들어 임시 git 저장소에서 "OK만 출력"을 `--max-turns 1`, `permissionStrategy=bypass`로 실행 → `outcome=exited`, 종료 코드 0, `resultSubtype=success`, 응답 `OK`, stderr 비어 있음. `claude.env`의 OAuth 토큰으로 인증됐고(값은 기록하지 않음) bwrap P-AI 안에서 실행·네트워크가 모두 동작했다.
- (b) `buildSandboxSelfCheckInput` + `runSandboxSelfCheck`(P-CMD 점검) → `ok=true`, 실패 0건.
- (c) 임시 설정 폴더(`DEVSERVER_CONFIG_DIR`에 `server.env` 복사본의 `PORT=18799`·임시 `DATA_ROOT`, Slack 항목 제거, `claude.env`·`master.key` 복사)로 `dist/main.js`를 띄움 → `queue.executors_ready`의 kinds에 `analyze`가 있고 `queue.executors_missing`·`sandbox.blocked` 없음. 임시 폴더(비밀 복사본 포함)는 끝나고 삭제했다.
- 참고: `server.env` 값은 환경변수로 덮어쓸 수 없어(파일만 읽음) (c)는 임시 설정 폴더 방식으로 했다. 표준 출력에는 `http` 모듈 로그만 나오고 `queue.*`·`sandbox.*` 로그는 `DATA_ROOT/logs/server/server-<날짜>.jsonl`에 있다. 배포 후 확인은 journal이 아니라 이 파일을 본다.

## 알려진 사항

- `selfheal-api.int` 시험의 `updater` 기대는 호스트에 `/usr/local/lib/devserver-updater`가 설치돼 있으면 실패한다(기존 호스트 의존 문제, 이번 수정과 무관).
- 프로젝트별 `claudeConfigDir`는 아직 연결되지 않았다(인증은 `claude.env` 토큰).

## 운영 반영 기록 (2026-12-17 21:47 KST)

- 되돌릴 기준: `releases/main` 이전 HEAD `8b4b5940ef38c3ab4e50a2e1afcda39a11d50955`.
- DB 백업: `<DATA_ROOT>/backups/pre-deploy-20261217-214708.sqlite`.
- 갱신: origin/main에 3커밋이 올라가 있지 않아 push 없이 `releases/main`에 원격 `local`(이 저장소)을 추가하고 `fetch` → `merge --ff-only local/main`으로 `6370e3d`까지 올렸다.
- `npm ci && npm run build` 성공, `dist/build-info.json` commit=`6370e3d`(dirty=false). `devserver check`는 docker 항목(기존 호스트 문제)만 실패, 빌드 정보·샌드박스 통과. `claude.env` 권한 600.
- `systemctl restart devserver` 후: `server.starting`의 `buildCommit=6370e3d`, `queue.executors_ready`의 kinds에 `analyze` 포함, `executors_missing`·샌드박스 실패·`ai_blocked` 없음, `/healthz` 200 `ok`.
- 관찰(Step 4 대상): 기동 직후 `nadufit` 티켓의 `analyze` 작업에 `queue.job_started`가 5초 간격으로 반복 기록된다. 배정은 되지만 run이 유지되는지 Step 4에서 확인한다.

## Step 4 운영 티켓 전이 확인 (2026-12-17 21:48~21:52 KST)

- 6370e3d 반영 뒤 `nadufit` 티켓 `01MA1ZQ072MBTEYYQX9H05Z4A8`는 `open`→`analyzing`(T-ISS-01, 21:47:34)로 전이했고 `analyze` 작업 `01MA1ZQ074Y9SERCDGSWGPRRJR`에 run 3개가 생겼다. 그러나 3개 모두 `exit 1`로 실패해 T-C-06(`analyzing/action/failed`)에서 멈췄다.
- 원인(run 로그 `stderr.log`): `Error: --json-schema is not a valid JSON Schema: no schema with key or ref "https://json-schema.org/draft/2020-12/schema"`. `aiOutputJsonSchema()`(zod `toJSONSchema`)가 넣는 `$schema`를 claude 2.1.341이 해석하지 못한다. 가짜 claude 하네스로는 드러나지 않는 실호스트 결함이다(Step 1 리허설은 `--json-schema` 없이 실행해 놓쳤다).
- 수정: `packages/shared/src/ai-output.ts`에서 `$schema` 키를 제거(커밋 dd6acd0), 시험 추가. 실제 claude로 수정된 스키마가 오류 없이 받아들여지는 것을 확인했다.
- 반영: DB 백업 `backups/pre-deploy-20261217-215026.sqlite` → `releases/main` ff-only `dd6acd0` → `npm ci && npm run build`(`build-info.json` commit=dd6acd0) → 재시작, `/healthz` ok.
- 남은 일(사람): 실패한 작업은 사람이 화면의 "다시 시도"(`POST /tickets/{id}/actions/retry`, W-RETRY)를 눌러야 한다. 이 호스트에는 에이전트가 쓸 수 있는 로그인 세션이 없고 DB를 직접 고치지 않는 규칙이라 에이전트가 하지 못했다. 재시도 뒤 `analyze` run이 `succeeded`가 되고 티켓이 다음 단계(질문·승인 대기 등)로 가는지 확인한다.

## Step 4 재시도에서 드러난 결함 2건과 최종 확인 (2026-12-17 21:54~22:05 KST)

- 사람이 "다시 시도"를 눌러 작업 `01MA213WZ346C2R55VPZ1JJKZH`가 돌았으나 run 5개가 실패했다. (1) `AI 결과 형식 오류`: analyze 작업 본문이 `data` 필드(`causeSummary`·`impactScope`·`specVerdict`·`verdictReason`)를 알려주지 않았고 `--json-schema`의 `data`는 임의 값(`{}`)이라 모델이 `data`를 빼고 `completed`로 답했다. (2) 보정 재시도의 `--resume`이 `No conversation found with session ID`(`resume_target_not_found`)로 종료 코드 1: `resolveSlug`를 연결하지 않아 `claudeConfigDir`가 없으면 세션이 run마다 사라지는 tmpfs 홈에 저장된다.
- 수정(커밋 19db0d3): analyze 작업 본문에 `data` 필드 4개를 명시, `claudeConfigDir`는 slug를 못 찾으면 `<DATA_ROOT>/claude-config/_default`(자동 생성)를 쓴다. 시험 2개 추가, `npm run verify` 통과.
- 반영: DB 백업 `backups/pre-deploy-20261217-220257.sqlite` → `releases/main` ff-only 19db0d3 → `npm ci && npm run build`(`build-info.json` commit=19db0d3) → `systemctl restart devserver`(22:03:29), `/healthz` ok.
- 결과: 작업 `01MA21EE3YPYBMNVDZSJKCGR83`(analyze)가 `succeeded`, 티켓 `01MA1ZQ072MBTEYYQX9H05Z4A8`가 `analyzing`→`planning`으로 전이(`ticket_events` T-ISS-03, actor `ai`). Step 4 검증 기준 충족.

## 최종 검증 (Step 5, 2026-12-17)

- `npm run verify`, `npm run build`, `npm run test:sandbox` 통과.
- 같은 결함 유형 점검: analyze 외에도 `spec_plan`·`spec_doc`·`spec_cross_check`·`spec_optimize`·`failure_analysis`·`guide` 본문이 `data` 필드를 알려 주지 않아 실호스트에서 "AI 결과 형식 오류"가 날 수 있어 본문에 필드를 명시하고 시험을 추가했다.
- 운영 `releases/main` HEAD·`build-info.json` commit·서비스 상태는 아래 반영 기록을 본다.
- 반영(2026-12-18 01:41 KST): DB 백업 `backups/pre-deploy-20261218-014107.sqlite` → `releases/main` ff-only `b7e81fc` → `npm ci && npm run build`(`build-info.json` commit=b7e81fc, dirty=false) → 재시작. 서비스 `active`, `/healthz` ok, `server.starting`의 `buildCommit`=b7e81fc.
