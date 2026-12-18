# 계획: 메인 티켓 브랜치에서 하위 티켓을 순서대로 실행

## 요구사항 요약

- 메인 티켓(요청 티켓: `issue`·`enhancement`·`new_dev` 등)마다 브랜치 `ticket/<메인 키>`와 worktree 하나를 만들어 작업한다.
- 하위 티켓(`subtask`)은 자기 브랜치·worktree를 만들지 않고 **메인 티켓의 브랜치(worktree)에서 직접** 작업한다.
- 같은 메인 티켓의 하위 티켓은 동시에 실행하지 않고 계획 순서(`planOrder`)대로 하나씩 실행한다.
- 서로 `dependsOn`이 없는 메인 티켓들은 동시에 진행할 수 있다(의존이 있으면 선행이 `done`이 된 뒤 시작).

## 현재 구조 분석(변경 전)

- 기술 스택: Node.js·TypeScript(ESM) npm workspaces(`apps/server`, `apps/web`, `packages/shared`), SQLite+drizzle, vitest(단위·통합), Playwright(E2E). 기본 검증은 `npm run verify`.
- 시험은 `apps/server/test/harness/`(가짜 `claude`·`gh`, bare 저장소, 주입 Clock·IdGen)를 쓴다.
- 현재 하위 티켓은 spec 19 4절(FR-SCH-4·5)대로 동작한다.
  - `engine/git/worktree.ts` `createTicketWorktree`가 하위 티켓마다 `ticket/<하위 키>` 브랜치·worktree를 상위 HEAD에서 분기해 만든다(`parentKey`).
  - `workflows/issue-flow.ts`: 구현 run → 하위 브랜치 commit → `onImplemented`가 `merge_sub` 작업 등록 → `runMergeSub`(`engine/git/merge-sub.ts` `mergeSubIntoParent`)가 상위 브랜치에 `--no-ff` 머지·재검증·push → `onSubMerged`가 `subtask_done`(T-SUB-02, `mergedToParent` 필수)·하위 브랜치 삭제·`P..M` spec 승인 판정. 충돌·검증 실패는 `merge_sub_resolve` → 해결 run.
  - 착수 조건 `queue/dependency.ts` `evaluateSubtaskStart`(19 3.2절): 상위 상태, `dependsOn`, `changeFiles` 겹침, `maxSteps`. 파일이 겹치지 않으면 **형제 하위 티켓이 병렬 실행**된다. `queue/parallel-gate.ts`·`queue/supervisor.ts`가 스케줄러 훅으로 잇는다.
  - 스케줄러(`queue/scheduler.ts` `check`): 티켓당 running 1, 상위 범위 작업(`PARENT_SCOPE_KINDS`)과 하위 작업 상호 배제, 프로젝트당 머지 1, `dependsOn` 미완료면 `dependency`, AI 슬롯 `maxConcurrentRuns`(기본 2).
- 메인 티켓 사이 병렬은 이미 지원된다: 티켓마다 브랜치가 분리되고, `dependsOn`만 막으며, worktree는 첫 쓰기 작업 직전(선행 `done` 뒤)에 기본 브랜치에서 분기한다.
- 참고: 원래 spec(08 3.1절 "implement 작업 디렉터리 = 상위 worktree", 09 3.1절 "subtask는 브랜치 없음", 04 3절 6항·05 T-SUB-01 "planOrder 순으로 1개씩")이 이번 요구와 같은 규칙이었고, spec 19 12절이 이를 병렬 규칙으로 대체했다. 이번 변경은 19 12절의 하위 티켓 관련 대체를 되돌리는 것이다.

## 핵심 설계 결정

1. **하위 티켓의 작업 폴더 = 메인 티켓 worktree.** 하위 티켓은 `ticket_branches` 행·`ticket/<하위 키>` 브랜치·하위 worktree를 만들지 않는다. `implement` run의 cwd는 `getTicketBranch(메인)`의 worktree이며, commit은 `expectedBranch=ticket/<메인 키>`로 메인 브랜치에 직접 쌓는다. commit 메시지는 기존 `implement_feat`(제목 `[<하위 키>]`, trailer `Ticket: <하위 키>`)를 그대로 써서 하위 티켓과 commit 연결(`git_commits.ticket_id`=하위)을 유지한다. 메인 브랜치 `head_commit`은 commit마다 갱신한다.
2. **완료 조건(T-SUB-02) 변경.** run 성공 → `verifyCommand` 통과 → 메인 브랜치 commit이면 바로 `done`. `merge_sub` 작업·머지 commit·재검증·해결 run이 필요 없다(같은 브랜치에서 직렬이므로 충돌이 생기지 않음). 원격이 있으면 commit 뒤 메인 브랜치를 push한다(기존 `merge_sub` 성공 뒤 push와 같은 위치·실패 시 경고 코멘트). spec 승인 판정(05 9.2절)은 `P..M` 대신 이 하위 티켓의 run 전 HEAD..commit 범위에 적용한다. `subtask_done` 사건의 `mergedToParent`는 "메인 브랜치에 반영됨(commit 완료)"의 뜻으로 쓴다(필드명 유지).
3. **엄격한 순차 실행.** 하위 티켓 착수 조건(19 3.2절 대체):
   1. 상위가 `implementing`·`waitingFor=none`·`request_changed` 아님(기존 1번 유지),
   2. `dependsOn` 모두 `done`(유지),
   3. `planOrder`가 앞선 형제 중 `done`·`canceled`가 아닌 것이 없다(새 규칙, `changeFiles` 겹침 판정 대체),
   4. 이미 착수한(`open`이 아니고 끝나지 않은) 형제가 없다(새 규칙),
   5. `maxSteps` 여유(유지).
   질문·실패로 멈춘 하위 티켓은 뒤 순서 전부를 막는다(관리자가 답변·재시도·취소해야 진행). 취소된 형제는 건너뛴다. 스케줄러에도 이중 방어로 "같은 상위의 다른 하위 티켓 작업이 running이면 배정 안 함"을 넣는다.
4. **`changeFiles`는 남기되 판정에 쓰지 않는다.** 계획 결과 스키마(`packages/shared`)·DB 컬럼·관리자 편집은 호환을 위해 그대로 두고, 하위 티켓 착수 판정에서만 뺀다. `file_overlap` `BlockedBy` 값도 shared·웹에서 제거하지 않는다(기존 데이터·API 호환). 순서 대기는 새 값을 만들지 않고 기존 `dependency`로 매핑하고 설명 문구를 `앞 단계 <키> 대기`로 한다.
5. **계획 순서와 `dependsOn`의 정합.** 순차 실행에서 뒤 항목에 의존하면 교착이 생기므로 `createPlanAndSubtasks`가 `planOrder`를 `dependsOn`을 만족하는 위상 정렬(동순위는 `seq` 순, 안정 정렬)로 매긴다. `impl_plan` 프롬프트에 "항목은 순서대로 하나씩 같은 브랜치에서 실행된다"를 넣는다.
6. **기존(전환 전) 하위 티켓 호환.** 배포 시점에 이미 자기 `ticket_branches` 행(상태가 `merged`·`deleted`가 아닌)이 있는 하위 티켓은 기존 경로(하위 worktree·`merge_sub`·해결 run)로 끝까지 진행한다. `merge_sub` 실행기·`mergeSubIntoParent`·`deleteMergedChildBranch`는 그 용도로 유지하고, 새 하위 티켓에는 `merge_sub`를 등록하지 않는다. 판정 함수 `isLegacySubtask(ticket)` 하나로 갈라 쓴다.
7. **메인 worktree 오염 방지.** 하위 티켓이 실패·취소로 끝나 미커밋 변경이 메인 worktree에 남은 상태에서 **다른** 하위 티켓의 run을 시작하게 되면, 삭제하지 않고 `git stash push -u -m "devserver: <이전 키> 잔여 변경"`으로 보관한 뒤 메인·해당 하위 티켓에 `note` 코멘트를 남긴다(GP-2: 강제 삭제 금지). 같은 하위 티켓의 재시도·답변 이어하기면 그대로 이어서 쓴다. 판정은 그 worktree의 마지막 run의 `ticketId`로 한다. 일시정지 보존(`ctx.paused.isHeld`)은 메인 worktree 기준이다.
8. **메인 티켓 병렬은 기존 규칙 유지.** `dependsOn`이 없는 메인 티켓은 동시에 배정되고(AI 슬롯 `maxConcurrentRuns` 안에서), `dependsOn`이 있으면 선행 `done` 뒤 브랜치를 만든다. 코드 변경은 필요 시 보완만 하고 통합 시험으로 보장한다.
9. **운영 반영은 이번 계획 범위 밖.** 운영 DB에 진행 중인 병렬 하위 티켓이 있을 수 있어 재배포 시점은 사람이 정한다. 반영 절차·호환 동작은 문서로 남긴다.

## 단계별 작업 체크리스트

- [x] Step 1: spec 문서에 하위 티켓 순차·메인 브랜치 작업 규칙 반영
- [x] Step 2: 하위 티켓 착수 조건을 계획 순서 직렬로 변경
- [x] Step 3: 스케줄러에 같은 상위의 하위 작업 동시 배정 금지 추가
- [x] Step 4: 하위 티켓이 메인 worktree에서 run·commit하도록 변경
- [x] Step 5: 하위 완료를 merge_sub 없이 처리하고 기존 하위는 호환 유지
- [x] Step 6: 메인 worktree 잔여 변경 보관과 중단 복구·되돌리기 점검
- [ ] Step 7: 계획 순서 위상 정렬과 구현·계획 프롬프트 갱신
- [ ] Step 8: 브랜치 API·화면 문구를 메인 브랜치 기준으로 정리
- [ ] Step 9: 메인 병렬·하위 순차 통합 시험 추가
- [ ] Step 10: 운영 문서·결정 기록 갱신과 전체 검증

### Step 1

- 대상: `spec/design/19-scheduling-resources.md`(3.1 표의 "변경 예상 파일" 행, 3.2절, 4절 전체, 9·10절 중 관련 문구, 11절 시나리오, 12절 대체표), `spec/design/09-git-github.md`(3.1절, 4.3절, 7.3절, 9.2절, 12절 중단 복구의 하위 관련 부분), `spec/requirements/05-workflows.md`(T-SUB-01·02 완료 조건), 그 밖에 `grep -rn "merge_sub\|하위 worktree\|ticket/<하위" spec/`로 찾은 문구(08·04·02 등).
- 내용: 핵심 설계 결정 1~8을 spec 규칙으로 적는다. 하위 티켓은 브랜치·worktree 없음, `implement` cwd = 메인 worktree, 착수 조건 5개(3.2절 새 목록), 완료 = 메인 브랜치 commit(+push), `merge_sub`는 "전환 전 하위 티켓 호환용"으로만 남김, spec 승인 판정 범위 = 하위 run 전 HEAD..commit, 메인 티켓 사이 병렬(3.3절) 유지. 19 12절 대체표의 하위 관련 행(08 3.1절, 09 3.1절, 04 3절 6항·T-SUB-01)은 "원래 규칙으로 복귀"로 고친다. 예시(SHOP-12~16)를 순차 예시로 바꾼다.
- 코드는 바꾸지 않는다. `decisions.md`에 "(하위 순차 Step 1)" 한 줄.
- 검증: spec 안에 서로 모순되는 문구가 남지 않았는지 `grep -rn "changeFiles.*겹\|하위 worktree\|merge_sub" spec/`로 확인하고, 남은 것은 호환 설명뿐인지 본다.

### Step 2

- 대상: `apps/server/src/queue/dependency.ts`(`evaluateSubtaskStart`, `SubtaskBlock`), `queue/parallel-gate.ts`, `queue/supervisor.ts`(`subtaskStartBlock` 매핑, `BLOCKED_BY`), `queue/block-reason.ts`, 시험 `queue/dependency.test.ts`·`queue/parallel-gate.test.ts`.
- 내용: 3.2절 새 조건 3·4번을 구현한다. 앞 순서(`planOrder` 작음, `null`이면 맨 뒤로 취급)의 끝나지 않은 형제 → `{reason:'sequence', ticketKey, detail:'앞 단계 <키> 대기'}`, 착수 중인 형제 → 같은 사유(`'<키> 진행 중 — 순서 대기'`). `changeFiles` 겹침 분기는 제거하되 `findOverlap`·`parseChangeFiles`는 다른 사용처(merge_sub 보정 등)가 있으면 유지. 이미 착수한 자신(`status!=='open'`)은 기존처럼 2번까지만 본다. supervisor는 `sequence`를 스케줄러 사유 `dependency`로 넘기고 API `queue.blockedBy`도 `dependency`다(shared·웹 BlockedBy 값 추가 없음). `explainJob`/`describe`가 새 설명 문구를 돌려주는지 확인.
- 시험: 형제 3개(순서 1·2·3) — 1 `open`이면 2·3 막힘, 1 `implementing`(대기 포함)이면 2 막힘, 1 `done`이면 2 착수 가능·3 막힘, 1 `canceled`면 2 착수 가능, 파일이 겹치지 않아도 병렬 금지, `maxSteps`·상위 상태 규칙 유지. 기존 `file_overlap` 기대 시험은 새 규칙에 맞게 고친다.
- 검증: `npm run test:unit -w apps/server -- queue` 통과(또는 해당 vitest 필터), `npm run typecheck`.

### Step 3

- 대상: `apps/server/src/queue/scheduler.ts`(`check`의 상위·하위 상호 배제 부분), `queue/scheduler.test.ts`.
- 내용: 배정하려는 작업의 티켓이 `subtask`이고, running 작업 중 같은 `parentId`를 가진 다른 하위 티켓의 작업이 있으면 `family_running`(API `parent_busy`)으로 막는다. 전환 전 호환 하위 티켓의 `merge_sub`도 같은 상위면 막힌다(메인 worktree를 공유하므로 안전 쪽). 다른 메인 티켓의 하위 작업은 막지 않는다. 기존 `PARENT_SCOPE_KINDS` 상호 배제·`dependency`·`merge_running` 규칙은 그대로.
- 시험: (a) 같은 상위의 하위 2개가 착수 조건을 통과해도(훅 미주입 상태) 동시에 running이 되지 않음, (b) 서로 다른 메인 티켓의 하위 작업 2개는 슬롯이 2면 동시에 배정됨, (c) `dependsOn`이 있는 메인 티켓의 작업은 선행이 `done` 전까지 `dependency`.
- 검증: 스케줄러 단위 시험 통과, `npm run typecheck`.

### Step 4

- 대상: `apps/server/src/workflows/issue-flow.ts`(`ensureWorktree`/`ensureWorktreeOnce`, `runAi`의 cwd·commit 부분), 필요 시 `engine/git/worktree.ts`(하위용 `parentKey` 분기는 호환 경로에서만 쓰이도록), `db/repos/vcs.ts`(메인 `head_commit` 갱신 헬퍼가 없으면 추가).
- 내용:
  - `isLegacySubtask(ticket)` 헬퍼(하위 티켓 자신의 `ticket_branches` 행이 있고 `state`가 `merged`·`deleted`가 아님)를 `workflows/subtask.ts`에 둔다.
  - 새 하위 티켓의 worktree 요청은 메인 티켓의 `ensureWorktree` 결과를 그대로 돌려준다(하위 `createTicketWorktree` 호출·`ticket_branches` 행 생성 없음). 호환 하위 티켓은 기존 동작.
  - commit: `expectedBranch`를 메인의 `ticket_branches.branchName`으로, `ticketId`는 하위(commit 연결), 성공 시 메인 `ticket_branches.head_commit` 갱신. run 전 HEAD(`headBefore`)를 Outcome(`implement`)에 담아 Step 5가 spec 승인 범위로 쓴다.
  - run 뒤 HEAD 확인(09 2절)이 메인 브랜치 기준으로 동작하는지 확인한다.
- 시험: `issue-flow` 통합 시험(또는 새 시험)에서 하위 티켓 run의 cwd가 메인 worktree이고, `ticket/<하위 키>` ref가 생기지 않으며, commit이 `ticket/<메인 키>`에 쌓이고 trailer `Ticket: <하위 키>`·`git_commits.ticket_id=하위`가 기록됨을 확인. 이 단계에서는 완료 처리(Step 5)가 아직 `merge_sub`를 등록할 수 있으므로 시험은 commit까지만 단언한다.
- 검증: `npm run typecheck`, 관련 통합 시험 통과.

### Step 5

- 대상: `workflows/issue-flow.ts`(`onImplemented`, `onSubMerged`, `requestSpecApprovalAfterSubMerge`, `maybeFinishChildren` 호출부), `workflows/transitions/subtask.ts`(T-SUB-02 가드 문구), `workflows/subtask.ts`(`markPlanItemDone`), `workflows/ticket-core.ts`(`merging`→`merge_sub` 매핑은 호환용 유지 확인), `workflows/spec/edit.ts`(running `merge_sub` 확인부 영향 점검).
- 내용:
  - 새 하위 티켓: 구현 run 성공·commit 후 `onImplemented`가 `merge_sub`를 등록하지 않고 한 트랜잭션에서 `subtask_done`(verifyPassed·mergedToParent=true) → `markPlanItemDone(commitSha)` → `autoFixCount` 0 → 메인 티켓에 `progress` 코멘트("하위 티켓 <키> 구현을 메인 브랜치에 반영"). 트랜잭션 밖에서 원격이 있으면 `pushTicketBranch(메인)`(실패는 메인에 `note` 경고), spec 승인 판정(`requestSpecApprovalAfterSubMerge`를 `base..head` 범위를 받도록 일반화: 새 경로는 `headBefore..commitSha`, 호환 경로는 `M^1..M`), 승인 요청이 없으면 `maybeFinishChildren`.
  - 빈 commit(변경 없음 사유 인정) 하위 티켓도 같은 절차.
  - 호환 하위 티켓은 기존 `merge_sub`·`merge_sub_resolve`·하위 브랜치 삭제 경로 그대로.
  - 하위 브랜치 삭제(`deleteMergedChildBranch`)는 새 경로에서 호출하지 않는다.
- 시험: 하위 2개 계획 → 1 완료 시 즉시 `done`·`merge_sub` 작업 없음·2가 착수 → 2 완료 → 메인 `merging` → `merge`가 기본 브랜치에 1회 머지. spec 변경이 있는 하위 commit이면 메인이 `spec_approval`로 가는지. 기존 `merge-sub.int.test.ts`는 호환 하위(미리 하위 `ticket_branches` 행을 만든 상태)로 계속 통과하도록 준비 부분만 조정.
- 검증: `npm run test:int -- issue-flow merge-sub` 통과, `npm run typecheck`.

### Step 6

- 대상: `workflows/issue-flow.ts`(run 시작 전 worktree 점검), `engine/git/`(stash 헬퍼가 없으면 `util.ts` 또는 새 함수), `engine/recovery.ts`·`engine/git/recovery.ts`(서버 재기동 때 하위 작업 복구), 되돌리기 티켓 첫 하위(`prepareRevert`) 경로, `cleanup/protect.ts`·`cleanup/allowlist.ts`(하위 worktree 보호 규칙 영향 점검), 하위 티켓 취소(`transitions/common.ts` `cancelTicket` 이후 처리).
- 내용:
  - 핵심 결정 7: 새 하위 티켓 run 시작 전 메인 worktree에 미커밋 변경이 있고, 그 worktree의 마지막 run이 다른 티켓이면 `git stash push -u -m "devserver: <이전 키> 잔여 변경"`(실패 시 run을 시작하지 않고 실패+코멘트) 후 메인·이전 하위 티켓에 `note`. 같은 티켓이면 그대로 진행. 진행 중 merge/revert 상태(`operationInProgress`)는 기존 처리 우선.
  - 서버 재기동 복구: 중단된 하위 `implement`가 메인 worktree에서 같은 티켓으로 재시도되는지, 호환 하위의 `merge_sub` 복구는 기존대로인지 확인하고 필요한 분기만 고친다.
  - 되돌리기 티켓: 첫 하위 항목의 `git revert --no-commit -m 1`이 메인 worktree에서 적용되고 나머지 하위가 순서대로 이어지는지 확인.
  - 정리(cleanup): 하위 worktree 경로를 전제로 한 보호·삭제 규칙이 새 구조에서 오동작하지 않는지 확인(메인 worktree는 하위가 진행 중이면 보호).
- 시험: (a) 하위 1이 실패로 미커밋 변경을 남긴 채 취소 → 하위 2 시작 시 stash가 생기고 코멘트가 남으며 하위 2 run은 깨끗한 트리에서 시작, (b) 하위 1 재시도는 변경을 유지, (c) `revert-ticket.int.test.ts`·`recovery.int.test.ts`가 새 구조에서 통과(기대값 조정 포함).
- 검증: 관련 통합 시험 통과, `npm run typecheck`.

### Step 7

- 대상: `workflows/subtask.ts`(`createPlanAndSubtasks`의 `planOrder` 부여), `prompts/templates.ts`(`impl_plan` 지시), `workflows/issue-flow.ts` `materials`(`implement`), 시험 `workflows/`·`prompts` 관련 단위 시험.
- 내용:
  - `planOrder`를 `dependsOn` 위상 정렬(Kahn, 동순위는 `seq` 오름차순)로 매긴다. 순환은 이미 `packages/shared` 파서가 거부하므로 여기서는 가정만 한다. 되돌리기 티켓의 "첫 항목" 규칙과 충돌하지 않게 첫 항목(`seq` 최소)이 1번으로 유지되는지 확인.
  - `impl_plan` 프롬프트에 "항목은 계획 순서대로 하나씩 같은 메인 브랜치에서 실행된다. 앞 항목의 결과를 쓰는 항목은 뒤에 두고 dependsOn에 지정한다." 추가(기존 `changeFiles` 안내는 유지하되 "동시 실행 판정" 같은 뜻이 있으면 제거).
  - `implement` 입력 자료에 "작업 브랜치: ticket/<메인 키>(메인 티켓 브랜치). 앞 단계 하위 티켓(완료 목록: 키·제목)의 commit이 이미 포함되어 있다. 이번 항목 범위만 구현한다."와 남은 뒤 단계 제목 목록을 넣는다.
- 시험: 위상 정렬(예: seq 1이 seq 3에 의존하면 3이 먼저), 기존 순서가 이미 맞으면 seq 순 유지, 프롬프트 문자열 포함 여부 단위 시험(`prompt-judge.test.ts` 등 기존 패턴).
- 검증: 단위 시험 통과, `npm run typecheck`.

### Step 8

- 대상: `workflows/ticket-service.ts`(`branchInfo`, 티켓 상세의 브랜치 표시), `apps/web/src/messages/ko.ts`(대기 사유·브랜치 문구), 필요 시 웹 티켓 상세 컴포넌트·`packages/shared` API 스키마(필드 추가가 필요할 때만, 선택 필드로).
- 내용: 새 하위 티켓의 `GET /tickets/{ticket}/branch`는 404 대신 메인 티켓의 브랜치 정보를 돌려주고 `sharedWithParent: true`(또는 기존 스키마에 맞는 표시)를 더한다. 호환 하위는 기존 값. 웹의 대기 사유 문구가 "앞 단계 대기"를 자연스럽게 보여주는지 확인하고, `file_overlap` 문구는 남겨 둔다(호환). UI 문자열은 `ko.ts`에만.
- 시험: `tickets.int.test.ts`(또는 branches 시험)에 하위 티켓 branch 조회 케이스, 웹 단위 시험이 있으면 문구 확인.
- 검증: `npm run typecheck`, 관련 시험 통과, `npm run lint`.

### Step 9

- 대상: `apps/server/test/int/`에 새 시험 `subtask-sequential.int.test.ts`(하네스의 가짜 claude·bare 저장소·주입 Clock 사용), 필요 시 `queue.int.test.ts`.
- 시나리오:
  1. 메인 티켓 A(하위 3개)와 B(하위 2개), `dependsOn` 없음, `maxConcurrentRuns=2`: A·B의 하위가 동시에 진행되는 순간이 있고, 같은 메인의 하위는 어떤 시점에도 2개 이상 running이 아니며 `planOrder` 순으로 `done`이 된다(작업 시작·종료 시각 기록으로 단언).
  2. A의 하위 commit이 모두 `ticket/A`에 순서대로 쌓이고(`git log`의 `Ticket:` trailer 순서), `ticket/<하위 키>` ref가 하나도 없으며, `merge_sub` 작업이 생성되지 않는다. A 완료 시 기본 브랜치에 머지 1회.
  3. 메인 티켓 C가 A에 `dependsOn`: A `done` 전에는 C 작업이 `dependency`로 대기, A `done` 뒤 C 브랜치가 A 머지를 포함한 기본 브랜치에서 분기.
  4. A의 하위 2가 질문(`waitingFor`)으로 멈추면 하위 3은 `dependency`(앞 단계 대기)로 막히고 B는 계속 진행.
- 검증: `npm run test:int -- subtask-sequential` 통과, NB 가드 위반 없음.

### Step 10

- 대상: `decisions.md`, `README.md`·`docs/usage.md`(하위 티켓 동작 설명이 있으면), `CLAUDE.md`의 서버 섹션(필요 시 한 줄), `docs/ops/`에 운영 반영 메모(새 파일 `docs/ops/subtask-sequential-20261218.md`: 호환 동작, 재배포 전 확인 — 운영 DB에 진행 중인 하위 `merge_sub`/하위 브랜치 목록 조회 방법, 반영은 사람이 결정).
- 내용: 구현 중 내린 판단을 `decisions.md`에 한 줄씩 정리하고, 문서에서 "하위 티켓 병렬" 설명을 순차 규칙으로 고친다.
- 검증(전체): `npm run verify`(lint + typecheck + test:unit + test:int) 통과, `npm run build` 성공, 웹 화면을 건드렸으면 `npm run test:e2e` 중 티켓 상세 관련 스펙 통과. 실패가 호스트 의존 기존 문제면 근거와 함께 기록.
