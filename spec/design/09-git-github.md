# 09. Git 브랜치·머지 및 GitHub 연동 설계

이 문서는 티켓 브랜치와 worktree의 수명, commit·태그 규약, 기본 브랜치 머지, push, 브랜치 삭제, 되돌리기, GitHub 연동을 정의한다. 용어와 ID는 `spec/01-overview.md`, 경로와 복구 절차는 `spec/02-architecture.md`, 프로젝트 설정·온보딩은 `spec/requirements/03-projects.md`, 상태·전이(`T-*`, `holdReason`)는 `spec/requirements/05-workflows.md`, commit trailer·문서 버전은 `spec/requirements/06-spec-docs.md`, 테이블은 `spec/design/07-data-model.md`, 작업·run·성공 판정은 `spec/design/08-agent-engine.md`를 따른다. 병렬 허용 조건·`changeFiles`·`merge_sub`는 `spec/design/19-scheduling-resources.md`, 역할은 `spec/design/18-agent-personas.md`, worktree 자동 정리는 `spec/operations/20-disk-cleanup.md`, 자가 장애 수정의 운영 반영은 `spec/operations/21-self-healing.md`가 단일 출처다. 원문 항목 R10, R15.1.1.c와 R21·R22·R24의 Git 부분을 다룬다.

버전 번호 결정·빌드·배포(Step 10), 인증·비밀값 보호(Step 11), API(Step 12), 화면(Step 13)은 각 담당 문서가 정의한다.

문서에서 `<기본>`은 설정 `git.defaultBranch`(기본 `main`), `<키>`는 요청 티켓키(3.1·4절처럼 "하위 키"를 따로 쓴 곳 제외), `<하위 키>`는 하위 티켓키, "원격 있음"은 `origin`이 등록된 상태를 뜻한다.

## 1. 기능 요구사항

| ID | 기능 | 수용 동작 | 절 |
|---|---|---|---|
| FR-GIT-1 | 브랜치 이름 | 요청 티켓과 하위 티켓은 각각 `ticket/<자기 키>` 브랜치 1개를 쓴다. | 3.1 |
| FR-GIT-2 | commit 규약 | 서버가 티켓키 trailer를 가진 commit을 만들고 티켓·run과 연결한다. | 3.2 |
| FR-GIT-3 | 버전 태그 | 릴리즈마다 `v<버전>` 주석 태그를 만들고, push한 태그는 옮기거나 지우지 않는다. | 3.3 |
| FR-GIT-4 | worktree | 티켓별 worktree를 만들고, 7절의 조건에서만 지운다. | 4 |
| FR-GIT-5 | 하위·상위 머지 | 하위 티켓은 자기 브랜치·worktree에서 병렬로 작업해 상위 브랜치에 하나씩 머지하고 삭제한다. `<기본>`에는 상위 티켓만 머지한다. | 4.3 |
| FR-GIT-6 | 머지 전 조건 | 승인·검증·깨끗한 작업 트리를 확인한 뒤에만 머지한다. | 5.1 |
| FR-GIT-7 | 머지 | `--no-ff` 머지 commit만 만들고, 머지 결과를 시험·빌드한 뒤 `<기본>`에 반영한다. | 5.2 |
| FR-GIT-8 | 충돌 해결 | 충돌·시험 실패는 티켓 브랜치에서 수정용 하위 티켓으로 해결한다. | 5.3 |
| FR-GIT-9 | push | 강제 push 없이 push하고, 실패하면 `push_failed`에서 사람의 선택을 받는다. | 6 |
| FR-GIT-10 | 외부 변경 대응 | 원격·로컬 `<기본>`의 외부 변경과 더러운 작업 트리를 덮어쓰지 않는다. | 5.4, 9 |
| FR-GIT-11 | 브랜치 삭제·보존 | 머지가 확인된 브랜치만 로컬·원격에서 지운다. 미머지 작업은 자동 삭제하지 않는다. | 7 |
| FR-GIT-12 | 되돌리기 | 완료 티켓의 머지를 새 티켓의 revert commit으로 되돌린다. 이력은 지우지 않는다. | 8 |
| FR-GIT-13 | GitHub 저장소·인증 | 저장소를 생성·연결하고, 호스트의 인증을 최소 권한으로 사용한다. | 10 |
| FR-GIT-14 | 보호 브랜치(PR 방식) | `<기본>`에 직접 push할 수 없는 저장소는 PR을 만들어 머지한다. | 11 |
| FR-GIT-15 | 중단 복구 | Git 작업 중 중단되면 로컬·원격 상태를 조회해 끝나지 않은 단계부터 이어 간다. | 12 |
| FR-GIT-16 | 머지 직렬화 | 프로젝트당 머지 작업(`merge_sub`, `merge`)은 동시에 1개이며, 선행 머지가 있으면 최신 기준으로 합쳐 다시 검증한 결과만 반영한다. | 5.0 |
| FR-GIT-17 | 일시정지 작업 보존 | 일시정지·대기 중인 티켓의 브랜치·worktree·미커밋 변경을 서버가 바꾸거나 지우지 않는다. | 4.2 |
| FR-GIT-18 | 운영 반영 태그 | 자가 장애 수정을 운영에 반영할 때 `devserver-vX.Y.Z` 태그를 머지 commit에 만든다. | 3.4 |

## 2. 공통 원칙

| ID | 원칙 |
|---|---|
| GP-1 | `git`·`gh`는 서버(`adapters/git/`)가 인자 배열로 실행한다. `claude`는 commit·push·브랜치 변경을 하지 않는다(08 5.1절). 모든 실행은 `command_runs.kind='git'`에 기록한다. |
| GP-2 | 다음 명령은 서버가 쓰지 않는다: `push --force`, `branch -D`, `worktree remove --force`, `reset --hard`, `clean`, `rebase`, `commit --amend`, `gh pr merge --admin`. |
| GP-3 | ref를 옮기거나 지울 때는 예상 commit 해시를 함께 지정한다. 해시가 다르면 아무것도 바꾸지 않는다. |
| GP-4 | 대화형 입력을 막는다: `GIT_TERMINAL_PROMPT=0`, `GIT_SSH_COMMAND='ssh -o BatchMode=yes'`, `GH_PROMPT_DISABLED=1`. 네트워크 명령(`fetch`, `push`, `ls-remote`, `gh`)의 제한 시간은 5분이다. |
| GP-5 | 저장소의 Git hook은 건너뛰지 않는다(`--no-verify` 금지). hook 거부는 해당 명령의 실패다. 인증 명령의 hook은 SEC-25의 방식(`pre-push`를 샌드박스에서 먼저 실행)으로 지킨다. |
| GP-6 | `<기본>`을 바꾸기 직전에 기존 스크립트의 락을 다시 확인한다(INH-29, 08 3.5절). |

run 종료 후 서버는 08 7.1절 7번에 더해 ① worktree의 HEAD가 그 티켓의 `ticket/<자기 키>`인지 ② 태그 ref가 run 전과 같은지(다른 티켓의 서버 작업이 만든 태그는 제외) ③ `<기본>`과 상위 브랜치 ref가 run 중에 서버의 Git 작업 없이 바뀌지 않았는지 확인한다. 병렬 실행 중에는 다른 티켓의 머지가 `<기본>`·상위 브랜치를 정상적으로 옮기므로, 새 해시가 서버가 기록한 머지(`ticket_branches.merge_commit_sha`) 또는 5.4절의 fast-forward 결과면 통과다. 어긋나면 run을 `failed`로 판정하고 `error` 코멘트에 전후 해시를 남긴다. 옮겨진 `<기본>`·태그는 서버가 자동으로 되돌리지 않는다.

실행 위치는 `spec/operations/11-security.md`를 따른다. 로컬 `git`은 샌드박스 안에서(SEC-17), 인증을 쓰는 `git`·`gh`는 샌드박스 밖에서 SEC-25의 옵션으로 실행한다.

## 3. 이름과 메시지 규약

### 3.1 브랜치 (FR-GIT-1)

| 용도 | 이름 | 예 | 원격 push |
|---|---|---|---|
| 요청 티켓(`new_dev`·`issue`·`enhancement`) | `ticket/<키>` | `ticket/SHOP-12` | O(6.1절) |
| 하위 티켓(`subtask`) | `ticket/<하위 키>` | `ticket/SHOP-13` | X(상위 브랜치를 push해 백업) |
| 릴리즈 티켓 | `ticket/<키>` | `ticket/SHOP-30` | 직접 머지 방식은 X, PR 방식은 배포 승인 후 |
| 릴리즈 "다시 시작"으로 밀려난 시도 | `preserved/<키>-<attempt_no>` | `preserved/SHOP-30-1` | X |

- 제목·한글은 브랜치 이름에 넣지 않는다. `setup` 티켓은 브랜치가 없다. 하위 브랜치는 `ticket/<상위 키>/…` 형태로 중첩하지 않는다(Git은 같은 이름의 브랜치와 폴더를 동시에 둘 수 없다).
- 서버가 기록하지 않은 같은 이름의 브랜치가 로컬이나 원격에 있으면 덮어쓰지 않고 T-C-06으로 멈춘다.

### 3.2 commit 메시지 (FR-GIT-2)

형식과 trailer는 `spec/requirements/06-spec-docs.md` 7.1절을 따른다. 아래는 그 밖의 commit이다.

| 상황 | 제목 | trailer |
|---|---|---|
| 구현(`new_dev`·`enhancement`의 하위 티켓) | `feat(app): <하위 티켓 제목> [SHOP-13]` | `Ticket`, `Run` |
| 구현(`issue`의 하위 티켓) | `fix(app): <하위 티켓 제목> [SHOP-13]` | `Ticket`, `Run` |
| 버전 반영 | `chore(release): 버전 1.2.0 [SHOP-30]` | `Ticket` |
| 하위 브랜치를 상위 브랜치로 머지(`merge_sub`) | `merge: <하위 티켓 제목> [SHOP-14]` | `Ticket`(하위 티켓키) |
| 상위 브랜치를 하위 브랜치로 머지(해결 run) | `merge: 상위 브랜치 반영 [SHOP-14]` | `Ticket`(하위 티켓키) |
| `<기본>`으로 머지 | `merge: <요청 티켓 제목> [SHOP-12]` | `Ticket`(요청 티켓키) |
| `<기본>`을 티켓 브랜치로 머지 | `merge: <기본> 반영 [SHOP-15]` | `Ticket`(수정 하위 티켓키, PR 방식의 갱신은 요청 티켓키) |
| 되돌리기 | `revert: <원래 요청 티켓 제목> [SHOP-41]` | `Ticket`, `Reverts: <머지 해시>` |

- 제목은 72자 이내다. 넘으면 요약 부분을 자른다.
- commit 대상은 worktree의 변경 전체다. `plan.md`, `spec-plan.md`, `worktreeCopyFiles`의 파일은 제외한다.
- 추가할 파일이 `.gitignore` 공통 목록의 비밀 파일 패턴(03 5절: `.env`, `*.jks`, `*service-account*.json` 등)과 일치하면 commit하지 않고 실패로 판정해 파일명을 표시한다.
- 작성자는 호스트의 Git 설정(`user.name`, `user.email`)을 쓴다. 없으면 상태 점검에서 오류로 표시한다.

### 3.3 버전 태그 (FR-GIT-3)

- 이름은 `v<versionName>`이다(예: `v1.2.0`). 버전 값의 형식과 `versionCode`는 Step 10이 정한다.
- 주석 태그이며 메시지는 `release: 1.2.0 [SHOP-30]`과 `Ticket: SHOP-30` trailer다.
- 생성 전에 로컬 `refs/tags/v1.2.0`과 `git ls-remote --tags origin v1.2.0`을 확인한다. 하나라도 있으면 T-C-06이다.
- 태그는 `versioning`에서 로컬에만 만들고 배포 승인 후 push한다(T-REL-02, T-REL-08).
- 원격에 없는 태그만 "다시 시작"·릴리즈 취소 때 삭제한다. 태그가 가리키던 commit은 브랜치(`preserved/…` 또는 `ticket/<키>`)에 남는다.

### 3.4 운영 반영 태그 (FR-GIT-18)

기본 프로젝트(21 2절)의 자가 장애 수정을 운영에 반영할 때만 쓴다. 자동 반영과 승인 반영에 같이 적용하며, 반영 판정·절차는 21 7·8절이 정한다.

| 항목 | 규칙 |
|---|---|
| 이름 | `devserver-vX.Y.Z`. 실행 중 버전의 patch +1이다(실행 `1.4.2` → `devserver-v1.4.3`). 3.3절의 `v<버전>`과 접두어가 달라 겹치지 않는다. |
| 대상 | 반영 요청의 머지 commit `M`(`<기본>`에 반영된 commit)만 가리킨다. |
| 형식 | 주석 태그. 메시지 `deploy: devserver 1.4.3 [DEV-7]`, trailer `Ticket: DEV-7` |
| 생성 시점 | `applyState=queued`에서 업데이트 요청을 쓰기 직전(21 8.2절 1단계). `evaluating`·`approval_waiting`에서는 만들지 않는다. |
| 이름 충돌 | 로컬이나 원격에 같은 이름이 있고 같은 `M`을 가리키면 그대로 쓴다(재시도). 다른 commit이면 patch를 1씩 늘려 처음 비어 있는 이름을 쓴다(예: `1.4.3`이 있으면 `1.4.4`). |
| push | `git push origin refs/tags/devserver-vX.Y.Z`. 실패는 경고만 남기고 반영을 계속한다(clone 원본이 로컬 저장소다). |
| 보존 | 반영 실패·롤백이어도 태그를 옮기거나 지우지 않는다. `releases/` 폴더 정리(최근 3개)는 태그에 영향이 없다. |

## 4. 브랜치와 worktree 수명

### 4.1 생성 (FR-GIT-4)

요청 티켓의 첫 작업(T-NEW-01, T-ISS-01, T-ENH-01, T-REL-01)에서 아래 순서로 만든다. 하위 티켓의 생성은 4.3절이다.

1. 원격이 있으면 `git fetch --prune origin`.
2. 분기점을 정한다.

| 로컬 `<기본>`과 `origin/<기본>`의 관계 | 처리 |
|---|---|
| 같음, 또는 원격 없음 | 로컬 `<기본>`에서 분기 |
| 로컬이 뒤처짐 | 로컬을 fast-forward(5.2절 7단계의 방법)한 뒤 분기. fast-forward가 거부되면 `origin/<기본>`에서 분기하고 경고 코멘트 |
| 로컬이 앞섬 | 로컬에서 분기. 단, `push_failed` 티켓의 머지 commit이 끝에 있으면 그 첫 번째 부모에서 분기 |
| 갈라짐 | T-C-06. 관리자가 정리한 뒤 "재시도" |

3. `git worktree add --no-track -b ticket/<키> <worktreeRoot>/<slug>/<키> <분기점>`.
4. 공용 Git 폴더의 `info/attributes`에 `decisions.md merge=union` 줄이 없으면 덧붙인다. 여러 티켓이 `decisions.md` 끝에 덧붙여도 양쪽 줄을 모두 남겨 충돌 없이 머지하기 위해서다. 추적 파일은 바꾸지 않는다.
5. `worktreeCopyFiles`를 복사한다. `git check-ignore`에 해당하지 않는 파일은 commit될 수 있으므로 거부한다.
6. `setupCommand`를 실행한다.
7. `ticket_branches`에 `state='active'`, `base_commit`, `head_commit`, `worktree_path`를 저장한다.

3~6단계가 실패하면 이번에 만든 worktree와 commit이 없는 브랜치만 되돌리고 T-C-06으로 둔다. 같은 프로젝트의 티켓이 동시에 시작하면 1~4단계(`fetch`, `<기본>` fast-forward, `worktree add`, `info/attributes` 추가)는 프로젝트별 Git 직렬 구간(5.0절)에서 한 번에 1개씩 실행한다.

### 4.2 유지와 재생성, 일시정지 작업 보존 (FR-GIT-17)

- 요청·하위 티켓의 worktree는 질문·승인·한도·실패·관리자 일시정지(`paused`)·자원 일시정지(`resource`, T-C-11) 중에도 그대로 둔다. 중단된 run의 미커밋 변경은 다음 run이 이어받는다.
- 일시정지·대기 중인 worktree에 서버는 `commit`, `stash`, `reset`, `clean`, `restore`, `switch`, `merge`를 실행하지 않는다. 보존용 임시 commit도 만들지 않는다. 충돌 표시와 `MERGE_HEAD`가 있는 해결 run 도중에 멈췄으면 그 상태 그대로 재개한다.
- 상위 티켓의 하위 하나가 멈춰도 다른 하위의 `merge_sub`는 진행한다. `merge_sub`는 상위 worktree와 머지 대상 하위 브랜치만 사용하며 멈춘 하위의 worktree를 건드리지 않는다.
- 멈춘 worktree의 파일은 push되지 않으므로 원격 백업 대상이 아니다. 디스크 정리는 미커밋 변경이 있는 worktree를 지우지 않는다(20).
- worktree 폴더가 없고 브랜치가 있으면 `git worktree prune` 후 `git worktree add <경로> ticket/<자기 키>`로 다시 만들고 새 AI 세션을 쓴다(08 4.4절). 사라진 미커밋 변경이 있을 수 있다는 코멘트를 남긴다.
- 다른 티켓이 `<기본>`이나 상위 브랜치에 머지해도 진행 중 브랜치를 자동으로 갱신하지 않는다. 차이는 머지 단계에서 처리한다(5.0절).

### 4.3 하위 티켓의 브랜치·worktree·머지 (FR-GIT-5)

착수 조건(`dependsOn`, `changeFiles` 겹침, 상위 상태)은 19 3.2절이 정한다.

**생성** — 하위 티켓의 첫 run 직전에 만든다.

1. 분기점 `B` = 그 시점의 `ticket/<상위 키>` HEAD(머지가 끝난 선행 항목 포함).
2. `git worktree add --no-track -b ticket/<하위 키> <worktreeRoot>/<slug>/<하위 키> B`.
3. 4.1절 5~7단계(`worktreeCopyFiles`, `setupCommand`, `ticket_branches` 기록, `base_commit=B`). 실패 처리도 4.1절과 같다.

**작업과 완료** — run은 하위 worktree에서만 실행한다. 성공하고 `verifyCommand`를 통과하면 `ticket/<하위 키>`에 commit하고 `merge_sub` 작업을 등록한다. 하위 티켓은 상위 브랜치 반영 후에 `done`이다(T-SUB-02). 변경이 없는 항목의 빈 commit도 같은 절차를 거친다.

**상위 브랜치 머지(`merge_sub`)** — 프로젝트별로 직렬화하며(5.0절) 순서는 등록 순(FIFO)이다.

| 순서 | 동작 | 실패·불일치 시 |
|---|---|---|
| 1 | 상위 worktree가 깨끗하고(`git status --porcelain` 빈 값) HEAD가 `ticket/<상위 키>`인지 확인. `P` = 상위 HEAD | T-C-06, 파일 목록 표시. 자동 commit·삭제 없음 |
| 2 | `git switch --detach P` 후 `git merge --no-ff -F <메시지 파일> ticket/<하위 키>` → `M` | 충돌이면 아래 "해결 run" |
| 3 | `git merge-base P ticket/<하위 키>`가 `P`와 다르면(분기 후 상위가 갱신됨) 빌드 슬롯을 잡고 `M`에서 `verifyCommand` 실행. 부산물 정리는 5.2절 6단계. 같으면 이미 검증한 트리이므로 생략 | 시험 실패면 "해결 run" |
| 4 | `git update-ref refs/heads/ticket/<상위 키> M P` 후 `git switch ticket/<상위 키>`. 원격이 있으면 상위 브랜치 push(6.1절) | 상위 브랜치가 `P`에서 바뀌었으면 갱신이 거부되며 1단계부터(3회 연속이면 T-C-06) |
| 5 | 하위 티켓 `done`, `merge_commit_sha=M` 기록, `P..M`에 spec 승인 판정(05 9.2절, 06 8.4절) | — |
| 6 | 7.3절의 조건으로 하위 worktree·브랜치 삭제 | 경고 코멘트만 남기고 `done` 유지 |

**해결 run** — 상위 worktree를 5.2절 끝의 방법(`git merge --abort`, `git switch ticket/<상위 키>`)으로 되돌린 뒤 **같은 하위 티켓**에서 해결한다(5.3절).

**순서와 취소**

- `<기본>`에는 하위 브랜치를 직접 머지하지 않는다. 취소 건을 뺀 하위 티켓이 모두 `done`이면(05 8.3절) 가이드 작성(`new_dev`·`enhancement`)을 거쳐 상위 티켓이 `<기본>`에 1회 머지한다.
- 요청 티켓 사이의 순서는 `dependsOn`이 정한다. 선행 티켓이 `done`이 된 뒤 브랜치를 만들므로 선행 변경이 포함된다. `dependsOn`이 없는 요청 티켓은 병렬로 진행하며 파일이 겹치면 머지에서 처리한다(5.0절).
- 취소한 하위 티켓의 브랜치는 상위에 머지하지 않고 보존한다(7.2절).

## 5. 머지

### 5.0 프로젝트별 머지 직렬화와 최신 기준 갱신 (FR-GIT-16)

같은 프로젝트의 여러 티켓이 동시에 실행되므로 머지 요청은 겹칠 수 있다. 직렬화는 서버가 다음과 같이 보장한다.

| 항목 | 규칙 |
|---|---|
| 대상 | `merge_sub`(하위 → 상위)와 `merge`(상위 → `<기본>`, 직접·PR 방식, 릴리즈 포함) |
| 상한 | 프로젝트당 `running` 1개. 부분 유일 인덱스 `ux_jobs_running_merge`(07). 두 종류도 서로 동시에 실행하지 않는다. 다른 프로젝트끼리는 병렬이다. |
| 순서 | `merge`·`merge_sub`는 AI·빌드 작업보다 먼저 배정하고, 서로 간에는 19 6.3절의 정렬을 따른다. `merge_sub`끼리는 등록 순(FIFO)이다. |
| 대기 표시 | `queue.blockedBy=merge_queue`(`머지 순서 대기(SHOP-15 머지 중)`) |
| 중단 | 자원 부족으로 머지 작업을 끊지 않는다(19 7.1절). 안에서 실행하는 시험·빌드도 같다. |
| 점유 해제 | 작업이 끝나거나 다음 시도로 예약되면(PR 검사 대기 60초, 11절) 해제한다. 단, `push_failed` 티켓이 있으면 같은 프로젝트의 `merge`만 대기한다(6.3절). `merge_sub`는 `<기본>`을 쓰지 않으므로 계속한다. |
| Git 직렬 구간 | 공용 Git 폴더를 바꾸는 짧은 명령(`fetch`, `worktree add/remove/prune`, `update-ref`, `<기본>` fast-forward)은 머지 작업 밖에서도 프로젝트별 프로세스 내 뮤텍스로 한 번에 1개씩 실행한다. |

**선행 머지 후 갱신·재검증** — 대기하던 머지는 시작 시점의 최신 대상(`P` 또는 `D`)을 다시 읽어 그 위에 `--no-ff`로 합친다. 대기 전에 읽어 둔 해시나 시험 결과는 재사용하지 않는다.

| 머지 | 최신 기준 | 재검증 | 실패·충돌 |
|---|---|---|---|
| `merge_sub` | 상위 HEAD `P` | 분기 후 `P`가 바뀐 경우 `verifyCommand`(4.3절) | 같은 하위 티켓의 해결 run |
| `merge`(직접) | `<기본>` 해시 `D`(5.4절) | 항상 `M`에서 `testCommand`·`buildCommand`(5.2절 5단계, 릴리즈 제외) | 수정용 하위 티켓(5.3절) |
| `merge`(PR) | `origin/<기본>` | 티켓 브랜치에 가져온 뒤 `testCommand`·`buildCommand`(11절) | 수정용 하위 티켓 |

진행 중인 다른 티켓의 브랜치는 선행 머지 직후에 갱신하지 않는다. 그 티켓이 자기 머지 차례에 위 표대로 갱신한다.

### 5.1 머지 전 조건 (FR-GIT-6)

`merging` 작업 시작 시 모두 확인한다. 하나라도 어긋나면 머지하지 않고 T-C-06(`error` 코멘트에 항목 표시)이다.

| ID | 조건 |
|---|---|
| MC-1 | 취소 건을 뺀 하위 티켓이 1개 이상이고 모두 `done`(상위 브랜치 머지 포함)이며, 그 티켓과 하위의 `implement`·`merge_sub` 작업에 `running`·`waiting`이 없음(릴리즈 제외) |
| MC-2 | 필요한 승인 기록이 유효함: `new_dev`는 spec 승인(APR-1), 조건부 승인을 요청한 티켓은 그 승인, 릴리즈는 배포 승인(APR-2) |
| MC-3 | 미해결 질문·승인 요청이 없음 |
| MC-4 | worktree에서 `git status --porcelain`이 비어 있음(`.gitignore` 대상 제외). 서버는 남은 변경을 자동으로 commit·삭제하지 않음 |
| MC-5 | worktree에 진행 중인 merge·revert·rebase가 없고 HEAD가 `ticket/<키>`(릴리즈는 태그 commit을 포함) |
| MC-6 | 원격이 있으면 `git fetch` 성공, 5.4절의 판정 통과 |
| MC-7 | 원격 티켓 브랜치에 로컬에 없는 commit이 있으면, 로컬이 그 조상일 때만 fast-forward하고 외부 개정으로 등록(06 10절). 갈라졌으면 불합격 |

`ticket/<키>`에 있는 외부 commit은 머지에 포함하며 머지 코멘트에 해시 목록을 표시한다.

### 5.2 직접 머지 절차 (FR-GIT-7, `git.mergeMode=direct`)

머지는 프로젝트 폴더가 아니라 **티켓 worktree의 detached HEAD**에서 만든다. 프로젝트 폴더에는 충돌 상태가 생기지 않는다.

1. 5.1절 확인.
2. `<기본>`의 현재 해시 `D`를 정한다(5.4절).
3. `git switch --detach D`.
4. `git merge --no-ff -F <메시지 파일> ticket/<키>` → 머지 commit `M`. fast-forward·squash·rebase는 쓰지 않는다(06 6.1절의 버전 규칙).
5. `M`에서 `testCommand`, `buildCommand`를 차례로 실행한다. 빈 값은 건너뛰고 코멘트에 "시험(빌드) 명령 없음"을 표시한다. 릴리즈는 승인한 산출물을 그대로 배포하므로 이 단계를 생략한다(T-REL-03·04에서 확인).
6. 명령이 추적 파일을 바꿨으면 diff를 명령 로그 폴더에 patch로 저장한 뒤 `git restore`로 되돌린다. 명령이 새로 만든 미추적 파일(`.gitignore` 제외)은 같은 로그 폴더로 옮긴다. MC-4로 시작 시점이 깨끗함을 확인했으므로 대상은 명령의 부산물이다. `M`의 내용은 바뀌지 않는다. PR 방식(11절 3단계)에도 같이 적용한다.
7. `<기본>`을 `M`으로 옮긴다.
   - `<기본>`이 어떤 worktree(보통 프로젝트 폴더)에 checkout되어 있으면 그곳에서 `git merge --ff-only M`. 겹치는 미커밋 변경이 있으면 Git이 거부하며 T-C-06이다.
   - checkout되어 있지 않으면 `git update-ref refs/heads/<기본> M D`.
   - 그 사이에 `<기본>`이 `D`에서 바뀌었으면 2단계부터 다시 한다. 3회 연속이면 T-C-06.
8. push(6절).
9. 브랜치·worktree 정리(7절).

실패해 중단할 때는 `git merge --abort`(진행 중일 때) 후 `git switch ticket/<키>`로 되돌린다. 7단계 성공 전까지가 05 10.2절의 "머지 반영 전"(취소 가능)이다.

### 5.3 충돌·시험 실패 해결 흐름 (FR-GIT-8)

충돌 해결 run은 `implement` 작업이며 두 경우로 나뉜다.

| 구분 | 상위 → `<기본>` 머지(`merge`) | 하위 → 상위 머지(`merge_sub`) |
|---|---|---|
| 해결하는 티켓 | 수정용 하위 티켓 1개를 새로 추가(`persona=impl_general`) | 같은 하위 티켓(자기 역할 유지) |
| 상태 전이 | T-NEW-12(T-ISS-15, T-ENH-16): `implementing`으로 복귀 | 상태 유지(`implementing`) |
| 작업 위치 | 수정용 하위 티켓의 worktree(상위 HEAD에서 분기) | 그 하위 티켓의 worktree |
| 가져올 대상 | `<기본>` | `ticket/<상위 키>` |
| `changeFiles` | 충돌 파일 목록(시험 실패면 알 수 없음) | 기존 값에 실제 변경 파일 추가 |
| 횟수 상한 | 상위의 `auto_fix_count` > `maxRetries`(기본 2)면 T-C-06 | 하위의 `auto_fix_count` > `maxRetries`면 T-C-06 |

1. 충돌 파일 목록(`git diff --name-only --diff-filter=U`) 또는 실패 명령의 로그 끝 200줄과 먼저 머지한 티켓키를 `error` 코멘트에 남기고, 머지를 한 worktree를 5.2절의 되돌리기로 복구한다.
2. 위 표에 따라 해결 티켓을 정한다. 수정용 하위 티켓 제목 예: `머지 충돌 해결(lib/auth.dart 외 2개)`, `머지 전 시험 실패 수정`.
3. 해결 run 직전에 서버가 해결 티켓의 worktree에서 `git merge --no-ff --no-commit <가져올 대상>`을 실행한다. 충돌 표시가 남은 상태로 AI에게 넘긴다. 이어하기·재시도·일시정지 재개에서 `MERGE_HEAD`가 있으면 다시 실행하지 않는다.
4. AI는 `.git`을 쓸 수 없으므로 서버가 `git add -A`(3.2절의 제외 대상은 뺌, SEC-26)를 한 뒤 판정한다. 성공 판정은 08 7절에 더해 미해결 경로(`git ls-files -u`)가 없고 `git diff --check`에 충돌 표시가 없어야 한다.
5. 서버가 머지 commit으로 저장한다. 이 commit은 06 7.1절의 `spec/` 분리 commit 규칙을 적용하지 않는다. 충돌 해결에서 바뀐 `spec/`은 06 8.4절의 재승인 판정 대상이다.
6. 해결 티켓의 `merge_sub`를 등록한다. 수정용 하위 티켓이 `done`이 되면 상위가 `merging`에 다시 들어가 5.1절부터 수행한다. 그 사이 `<기본>`이 또 바뀌어 충돌하면 1단계부터 반복하며 횟수를 늘린다.

릴리즈의 머지 충돌은 수정 티켓 없이 T-C-06이며 "다시 시작"(T-REL-05) 또는 "취소"를 받는다.

### 5.4 `<기본>`의 외부 변경 (FR-GIT-10)

`git fetch` 후 `L`=로컬 `<기본>`, `R`=`origin/<기본>`으로 판정한다.

| 상황 | 처리 |
|---|---|
| `L = R` 또는 원격 없음 | `D = L` |
| 원격에만 새 commit(`L`이 `R`의 조상) | 로컬을 `R`로 fast-forward(5.2절 7단계의 방법), `D = R` |
| 로컬에만 새 commit이며 모두 서버가 만든 것(`git_commits.origin`이 `server`·`ai`) | `D = L`. push 때 함께 올라감 |
| 로컬에만 있는 commit에 외부 commit이 포함 | 관리자의 미공개 작업을 서버가 공개하지 않는다. T-C-06, 목록과 "직접 push한 뒤 재시도" 안내 |
| 양쪽에 서로 없는 commit(갈라짐) | T-C-06. 서버는 병합·재작성하지 않음 |
| 마지막 동기화 commit이 `R`의 조상이 아님(원격 이력 재작성) | T-C-06. 06 10절의 색인 재구성과 경고 |

외부에서 추가된 commit과 티켓 변경이 같은 줄을 바꿨으면 5.3절의 충돌이 되고, 충돌이 없어도 5.2절 5단계의 시험·빌드는 합쳐진 결과에 대해 실행한다.

## 6. push (FR-GIT-9)

### 6.1 티켓 브랜치

- 원격이 있으면 요청 티켓 브랜치에 commit을 만든 작업(`merge_sub` 포함)이 끝날 때마다 `git push origin ticket/<키>`(릴리즈 제외). 백업이 목적이다.
- 하위 브랜치 `ticket/<하위 키>`는 push하지 않는다. 그 변경은 `merge_sub` 후 상위 브랜치 push로 백업된다.
- 브랜치에 `origin/<기본>`에 없는 외부 commit(5.4절)이 로컬 `<기본>`을 통해 들어 있으면 push하지 않는다. PR 방식에서는 머지 전에 5.4절의 외부 commit 행에 따라 멈춘다.
- 실패해도 티켓을 멈추지 않고 경고 코멘트를 남긴다(티켓당 연속 실패는 1건). 다음 작업 후와 머지 전에 다시 시도한다.

### 6.2 `<기본>`과 태그

- 개발 티켓: `git push origin <기본>`.
- 릴리즈: `git push --atomic origin <기본> refs/tags/v<버전>`.
- 원격이 없으면 push 없이 머지 완료로 처리한다.
- push 직전에 `git ls-remote`로 원격에 이미 `M`(과 태그)이 있는지 확인해, 있으면 다시 push하지 않는다.

### 6.3 실패 처리

`<기본>` 반영 후 push가 실패하면 `action` / `push_failed`로 두고 원인을 분류해 표시한다.

| 원인 | "재시도"의 동작 |
|---|---|
| 네트워크·시간 초과·GitHub 장애 | 같은 push를 다시 실행 |
| 인증·권한 | 관리자가 호스트 인증을 고친 뒤 같은 push |
| 거부(non-fast-forward: 그 사이 원격 `<기본>`이 변경됨) | 아래 "다시 머지" |
| 보호 규칙 거부(`GH006`, `GH013`, `protected branch`) | `git.mergeMode`를 `pr`로 바꾼 뒤 재시도하면 아래 조건으로 로컬을 되돌리고 11절 수행 |

**다시 머지**: 로컬 `<기본>`의 끝이 이번 `M`이고 `M`의 첫 번째 부모가 `origin/<기본>`의 조상일 때만, 로컬 `<기본>`을 그 부모로 되돌린다(checkout된 곳에서는 `git reset --keep`, 아니면 해시를 지정한 `update-ref`). 티켓 브랜치가 남아 있으므로 변경은 잃지 않는다. 이후 5.1절부터 다시 수행한다. 조건이 어긋나면 되돌리지 않고 관리자의 수동 정리를 안내한다.

**push 없이 완료**: 머지는 로컬에만 남기고 `done`이 된다. 릴리즈는 배포하지 않는다(05 10.2절). 티켓 브랜치는 7.1절 조건을 만족할 때까지 보존한다. `push_failed` 티켓이 있는 동안 같은 프로젝트의 다른 `merge` 작업은 대기한다.

## 7. 브랜치 삭제와 보존 (FR-GIT-11)

### 7.1 미머지 작업이 자동 삭제되지 않는다는 보장

서버가 **자동으로** 브랜치를 삭제하려면 아래를 모두 만족해야 한다. 하나라도 확인할 수 없으면 삭제하지 않는다.

| ID | 조건 |
|---|---|
| DG-1 | 티켓이 `done` |
| DG-2 | 삭제 직전의 브랜치 끝 `T`가 로컬 `<기본>`의 조상(`git merge-base --is-ancestor T <기본>`) |
| DG-3 | 원격이 있으면 `fetch` 후 `T`가 `origin/<기본>`의 조상이기도 함 |
| DG-4 | 원격 티켓 브랜치를 지울 때는 그 끝 해시도 DG-3을 만족 |
| DG-5 | 해당 worktree에 미커밋·미추적(`.gitignore` 제외) 파일이 없음 |

- 로컬: worktree에서 브랜치를 해제한 뒤 `git update-ref -d refs/heads/ticket/<키> T`. `git branch -d`는 upstream 기준으로 판정할 수 있어 쓰지 않는다.
- 원격: `git push --force-with-lease=refs/heads/ticket/<키>:<확인한 해시> origin :refs/heads/ticket/<키>`. 그 사이에 commit이 추가되었으면 거부되어 남는다.
- worktree: `git worktree remove`(`--force` 없음). `.gitignore` 대상 파일(빌드 산출물, 복사한 `.env` 등)은 함께 지워진다.
- 릴리즈 worktree는 산출물을 배포에 쓰므로 태그 commit에 detach해 두고, 티켓이 `done`·`canceled`가 된 뒤 지운다(산출물 보관은 Step 10).
- 삭제하면 `state='deleted'`, `worktree_path=NULL`. 머지했으나 아직 지우지 못했으면 `state='merged'`로 두고 프로젝트의 다음 `fetch` 때 다시 판정한다.
- 삭제 실패는 경고만 남기고 티켓은 `done`이다(T-NEW-13).
- DG-1~DG-5는 요청 티켓 브랜치의 조건이다. 하위 브랜치는 7.3절을 따른다.

### 7.2 실패·취소 티켓의 보존 정책

| 상황 | 브랜치 | worktree |
|---|---|---|
| 실패(`failed`)·중단·일시정지(`paused`)·자원 대기(`resource`) — 요청·하위 티켓 | 유지(`active`) | 유지(미커밋 변경 포함, 4.2절) |
| 하위 티켓 취소(상위 취소 포함) | 보존(`preserved`), push 안 함 | 깨끗하면 제거, 미커밋 변경이 있으면 기한 없이 유지 |
| 취소, worktree 깨끗함 | 보존(`preserved`), 원격이 있으면 push(릴리즈 제외) | 제거 |
| 취소, 미커밋 변경 있음 | 보존 | **기한 없이 유지**. 티켓 화면에 파일 수와 경로 표시 |
| `done`이지만 DG-2·3 불충족(예: 변경 없이 완료했으나 `decisions.md` commit이 있음) | 보존 | DG-5 충족 시 제거 |
| 릴리즈 "다시 시작" | 기존 브랜치를 `preserved/<키>-<attempt_no>`로 이름 변경 후 `<기본>`에서 새로 생성. 미커밋 변경은 이름 변경 전에 `chore(release): 다시 시작 전 변경 보존` commit으로 저장 | 새 분기로 전환 |

보존 브랜치는 만료 기간이 없다. 삭제는 관리자가 티켓 화면의 "브랜치 삭제"에서 미머지 commit 수·파일 목록을 확인하고 실행할 때만 한다. 이때 브랜치 끝을 `refs/devserver/trash/<키>`로 옮기고 worktree는 `<dataRoot>/trash/`로 옮겨(`trash_entries`) 30일 후 삭제하며, 해시를 감사 기록에 남긴다. 프로젝트 삭제 시의 worktree 처리는 03 3.2절을 따른다(사용자가 요청한 삭제이며 자동 정리가 아니다).

### 7.3 하위 브랜치 삭제

`merge_sub` 성공 직후 서버가 삭제한다. 하위 브랜치는 `<기본>`이 아니라 상위 브랜치를 기준으로 판정한다.

| ID | 조건 |
|---|---|
| SG-1 | 하위 티켓이 `done` |
| SG-2 | 삭제 직전의 하위 브랜치 끝 `S`가 `ticket/<상위 키>`의 조상(`git merge-base --is-ancestor S ticket/<상위 키>`) |
| SG-3 | 하위 worktree에 미커밋·미추적(`.gitignore` 제외) 파일이 없음 |

- 순서: `git worktree remove`(`--force` 없음) → `git update-ref -d refs/heads/ticket/<하위 키> S` → `state='deleted'`.
- 원격에 push하지 않으므로 원격 삭제는 없다.
- 조건 불충족·삭제 실패는 `state='merged'`로 두고 상위의 `<기본>` 머지 정리(9단계) 때 다시 판정한다.
- 상위 브랜치는 하위 commit을 포함하므로, 상위가 취소·미머지여도 머지된 하위 작업은 상위의 보존 정책(7.2절)으로 남는다.

## 8. 되돌리기 (FR-GIT-12)

- `done`인 개발 티켓의 "변경 되돌리기"는 `issue` 티켓을 만들고 원래 티켓과 `relates`로 연결한다. 설명에 머지 해시 `M`, 변경 파일, 되돌리는 이유를 채우며 이유 입력은 필수다. 이 티켓은 05의 이슈 흐름(승인 규칙 포함)을 그대로 거친다.
- 되돌리기 티켓의 첫 하위 티켓(계획의 `planOrder` 1번, 나머지 항목은 이 항목에 `dependsOn`) run 직전에 서버가 그 하위 worktree에서 `git revert --no-commit -m 1 M`을 실행하고, `decisions.md`는 HEAD 내용으로 되돌려 결정 기록을 지우지 않는다. 충돌은 AI가 5.3절 4항의 판정 기준으로 해결한다.
- 서버가 적용한 `spec/` 변경은 그 run의 변경으로 보고 승인 판정(APC-1~7)에 포함한다.
- 서버는 `revert:` commit을 만든 뒤 일반 머지 절차로 반영한다. `<기본>`을 `reset`하거나 강제 push해 되돌리지 않는다.
- 되돌린 변경을 다시 넣으려면 같은 브랜치를 재머지하지 말고 되돌리기 티켓을 다시 되돌린다(Git은 이미 머지한 commit을 다시 가져오지 않는다).
- 태그와 릴리즈 기록은 되돌리지 않는다. 배포한 앱의 롤백은 Step 10이 정의한다.

## 9. 정상 흐름과 예외

### 9.1 정상 흐름 시퀀스 (직접 머지, 하위 티켓 1개)

하위 티켓이 여러 개인 병렬 흐름은 9.2절이다.

```mermaid
sequenceDiagram
    actor A as 관리자
    participant S as 서버(워커)
    participant W as 티켓 worktree
    participant P as 프로젝트 폴더(main)
    participant G as GitHub(origin)
    participant C as claude

    A->>S: 요청 티켓 생성
    S->>G: git fetch
    S->>W: git worktree add -b ticket/SHOP-12
    S->>W: worktreeCopyFiles 복사, setupCommand
    S->>C: spec 작성·검토 run
    C->>W: 파일 변경
    S->>W: docs(spec) commit
    S->>G: push ticket/SHOP-12
    S->>A: spec 승인 요청
    A->>S: 승인
    S->>S: 하위 SHOP-13의 브랜치·worktree 생성
    S->>C: 구현 run(SHOP-13 worktree)
    C->>S: 파일 변경
    S->>S: verifyCommand, commit(ticket/SHOP-13)
    S->>W: merge_sub(--no-ff)
    S->>G: push ticket/SHOP-12
    S->>S: SHOP-13 worktree·브랜치 삭제
    S->>G: git fetch
    S->>W: 머지 전 조건 확인(MC-1~7)
    S->>W: switch --detach, merge --no-ff
    S->>W: testCommand, buildCommand
    S->>P: merge --ff-only M
    S->>G: push main
    S->>G: fetch로 반영 확인
    S->>G: 원격 ticket/SHOP-12 삭제(lease)
    S->>W: worktree remove
    S->>P: 로컬 ticket/SHOP-12 삭제(update-ref -d)
    S->>A: 티켓 done 알림
```

### 9.2 병렬 흐름 시퀀스 (하위 병렬 머지와 요청 티켓의 머지 직렬화)

`SHOP-12`의 하위 `SHOP-13`·`SHOP-15`가 병렬로 실행되고, 같은 프로젝트의 요청 티켓 `SHOP-20`이 먼저 `main`에 머지된 경우다. 두 하위의 `changeFiles`는 겹치지 않는다.

```mermaid
sequenceDiagram
    participant Q as 머지 대기열(프로젝트당 1)
    participant S as 서버(워커)
    participant A as SHOP-13 worktree
    participant B as SHOP-15 worktree
    participant U as SHOP-12 worktree(상위)
    participant M as main

    S->>A: worktree add -b ticket/SHOP-13 (상위 HEAD P0)
    S->>B: worktree add -b ticket/SHOP-15 (상위 HEAD P0)
    par 병렬 구현
        S->>A: claude run, verifyCommand, commit
    and
        S->>B: claude run, verifyCommand, commit
    end
    A->>Q: merge_sub 등록
    B->>Q: merge_sub 등록(대기: merge_queue)
    Q->>U: SHOP-13을 P0에 merge --no-ff → P1 (재검증 생략)
    S->>A: worktree remove, 브랜치 삭제
    Q->>U: SHOP-15를 최신 P1에 merge --no-ff → P2
    U->>U: P1이 분기 후 갱신됨 → P2에서 verifyCommand
    alt 통과
        S->>U: ticket/SHOP-12 = P2, SHOP-15 done
        S->>B: worktree remove, 브랜치 삭제
    else 충돌 또는 실패
        S->>U: merge --abort(상위는 P1 유지)
        S->>B: ticket/SHOP-12를 merge --no-commit
        S->>B: 해결 run, commit
        B->>Q: merge_sub 다시 등록
    end
    Note over M: SHOP-20의 merge가 먼저 반영됨(D0 → D1)
    U->>Q: SHOP-12의 merge 등록
    Q->>U: switch --detach D1, merge --no-ff → M1
    U->>U: testCommand, buildCommand(M1)
    alt 통과
        S->>M: main = M1, push
    else 충돌 또는 실패
        S->>U: merge --abort, switch ticket/SHOP-12
        S->>S: 수정용 하위 티켓 추가, main을 가져와 해결 run
    end
```

### 9.3 예외 처리 요약

| 예외 | 감지 | 처리 | 티켓 |
|---|---|---|---|
| 머지 충돌 | 5.2절 4단계 | 되돌린 뒤 수정 하위 티켓(5.3절) | `implementing`(릴리즈는 `failed`) |
| 하위 → 상위 머지 충돌·재검증 실패 | 4.3절 2·3단계 | 상위를 되돌린 뒤 같은 하위 티켓의 해결 run | 하위 `implementing` |
| 다른 머지가 실행 중 | `ux_jobs_running_merge` | 대기열에서 기다림 | 변화 없음(`merge_queue`) |
| 해결 run 중 일시정지 | T-C-09, T-C-11 | `MERGE_HEAD`·미커밋 변경 그대로 두고 재개 | `action`/`paused` 또는 `resource` |
| 머지 후 시험·빌드 실패 | 5.2절 5단계 | 같음 | `implementing` |
| push 실패(네트워크·인증·거부) | 6.2절 | 6.3절 | `merging` + `push_failed` |
| 티켓 worktree가 더러움 | MC-4 | 파일 목록 표시, 자동 commit·삭제 없음. 관리자가 정리 후 "재시도" | `failed` |
| 프로젝트 폴더의 미커밋 변경이 머지와 겹침 | 5.2절 7단계 | 폴더를 바꾸지 않음. 겹치지 않는 미커밋 변경은 그대로 두고 머지 진행 | 겹치면 `failed` |
| 프로젝트 폴더에 진행 중인 merge·rebase | `MERGE_HEAD` 등 존재 | 머지하지 않음 | `failed` |
| 프로젝트 폴더가 다른 브랜치 | `git worktree list` | `update-ref`로 `<기본>`만 이동, 작업 파일 불변 | 정상 진행 |
| 외부에서 `<기본>` 변경 | 5.4절, 5.2절 7단계 | 5.4절 표 | 상황별 |
| 기존 스크립트 락 보유 | GP-6 | 작업을 `queued`로 되돌려 10초 후 확인(08 3.5절) | 변화 없음 |

## 10. GitHub 연동 (FR-GIT-13)

### 10.1 저장소 생성·연결

- 온보딩 생성은 03 4.2절 4단계(`gh repo create … --source <폴더> --remote origin` 후 별도 push, SEC-25), import와 사후 연결은 FR-PRJ-6·12를 따른다. GitHub Projects 보드는 만들지 않는다.
- 연결 시 `git ls-remote origin`과 `gh repo view <owner>/<repo> --json defaultBranchRef,viewerPermission,mergeCommitAllowed`를 확인한다. 권한이 `WRITE`·`MAINTAIN`·`ADMIN`이 아니면 저장을 거부한다.
- 기존 원격에 commit이 있고 로컬과 공통 이력이 없으면 연결을 거부한다.
- `github.com`이 아닌 원격은 fetch·push만 지원하며 저장소 생성과 PR 방식은 쓸 수 없다.
- webhook은 쓰지 않는다. 원격 상태는 작업 시점의 `fetch`·`gh` 조회로 확인한다.

### 10.2 인증과 최소 권한

서버는 토큰·키를 DB와 프로젝트 파일에 저장하지 않고 실행 계정의 `gh` 로그인과 Git 인증을 그대로 쓴다.

| 방식 | 설정 | 최소 권한 |
|---|---|---|
| HTTPS(권장) | `gh auth login` 후 `gh auth setup-git` | OAuth·classic 토큰 `repo`, 조직 저장소는 `read:org` |
| SSH | 암호 입력 없이 쓸 수 있는 키 등록. `gh` 명령에는 별도 `gh auth login` 필요 | 대상 저장소 쓰기 |
| fine-grained 토큰 | `gh auth login --with-token` | Contents 읽기·쓰기, Pull requests 읽기·쓰기, Metadata 읽기. 저장소 생성에 Administration 쓰기(정확한 범위는 **확인 필요**) |

- 추가 권한은 해당 기능을 쓸 때만 요구한다: `.github/workflows/` 변경 push는 `workflow`, 저장소 삭제는 `delete_repo`(03 3.1절).
- 상태 점검은 `gh auth status`와 프로젝트별 `git ls-remote`다. 실패하면 해당 프로젝트에 "GitHub 인증 필요"를 표시한다.
- 토큰이 포함된 원격 URL(`https://<토큰>@github.com/…`)은 등록을 거부하고, 명령 출력의 토큰 형태 문자열은 로그에서 가린다.
- `claude` 프로세스도 같은 계정의 인증에 접근할 수 있다. 샌드박스가 `claude`에서 이 인증을 차단한다(`spec/operations/11-security.md` 5.2절).

## 11. 보호 브랜치 저장소: PR 방식 (FR-GIT-14)

프로젝트 설정 `git.mergeMode`(`direct` 기본 \| `pr`)로 고른다. `pr`은 GitHub 원격이 있어야 저장할 수 있다. 저장소 연결 시 `gh api repos/<owner>/<repo>/branches/<기본>`의 `protected`가 참이면 `pr`을 제안한다(자동 변경하지 않음).

1. MC-1~7을 확인한다.
2. 티켓 worktree의 `ticket/<키>`에서 `origin/<기본>`이 조상이 아니면 `git merge --no-ff origin/<기본>`. 충돌은 `git merge --abort` 후 5.3절.
3. `testCommand`·`buildCommand` 실행(릴리즈 제외), `git push origin ticket/<키>`.
4. 같은 head의 열린 PR이 없으면 `gh pr create --base <기본> --head ticket/<키> --title "<머지 제목>" --body-file <파일>`. 본문은 티켓키, 하위 티켓 목록, 검증 결과다. PR 번호를 기록한다.
5. `gh pr merge <번호> --merge --match-head-commit <해시> --subject "<머지 제목>" --body-file <Ticket trailer 파일>`. `--squash`, `--rebase`, `--admin`, `--delete-branch`는 쓰지 않는다.
6. `gh pr view <번호> --json state,mergeStateStatus,reviewDecision,statusCheckRollup`로 확인한다.

| 결과 | 처리 |
|---|---|
| `MERGED` | `fetch` 후 로컬 `<기본>` fast-forward(거부되면 경고만), 7절 정리, `done`(릴리즈는 태그 push 후 `deploying`) |
| 필수 검사 실행 중, 머지 큐 대기 | `merge` 작업을 60초 뒤로 예약해 다시 확인(슬롯 반납). 24시간이 지나면 T-C-06 |
| 리뷰 필요·변경 요청, 검사 실패 | T-C-06. PR 링크와 필요한 조치를 표시. GitHub에서 처리한 뒤 "재시도" |
| `<기본>` 갱신 필요(`BEHIND`) | 2단계부터 다시(3회 초과 시 T-C-06) |
| 외부에서 PR이 닫힘 | T-C-06. "재시도"는 새 PR 생성 |

- 저장소가 머지 commit을 허용하지 않으면(`mergeCommitAllowed=false`, 선형 이력 필수) PR 방식을 쓸 수 없다고 안내하고 T-C-06으로 둔다. squash로 대체하지 않는다.
- "머지 반영"은 PR이 `MERGED`가 된 시점이다. 그 전의 취소는 `gh pr close <번호>`(자동 머지 예약 해제 포함) 성공 후 7.2절을 적용한다.
- `<기본>`을 직접 push하지 않으므로 `push_failed`는 릴리즈의 태그 push 실패에만 생긴다.
- 티켓이 `failed`인 동안 사람이 GitHub에서 PR을 머지하면 다음 `fetch` 때 감지해 `MERGED` 처리를 한다.

## 12. 중단 복구 (FR-GIT-15)

Git 작업을 먼저 하고 DB에 기록하므로(SY-4), `merge_sub`·`merge` 작업을 다시 시작할 때는 로컬·원격 상태를 조회한다. `merge_sub`는 상위 브랜치에 `Ticket: <하위 키>`이고 두 번째 부모가 하위 브랜치 끝(브랜치가 없으면 trailer만 확인)인 머지 commit이 있으면 4.3절 5단계부터, 없으면 상위 worktree를 되돌리고 1단계부터 한다. `merge`는 아래를 위에서부터 조회한다. 원격을 조회할 수 없으면 자동 재실행하지 않고 T-C-06으로 관리자에게 알린다.

| 확인 | 참이면 |
|---|---|
| worktree에 `MERGE_HEAD`가 있거나 detached 상태이고 `<기본>`에 이번 머지가 없음 | 5.2절의 되돌리기 후 1단계부터 |
| `<기본>`에 `Ticket: <키>`이고 두 번째 부모가 티켓 브랜치 끝인 머지 commit이 있음 | 5.2절 8단계(push)부터 |
| 그 commit이 `origin/<기본>`에 있음 | 9단계(정리)부터 |
| 브랜치가 이미 없고 머지 commit이 `<기본>`에 있음 | DB만 `deleted`로 기록 |
| PR 방식에서 PR이 `MERGED` | 11절의 `MERGED` 처리 |
