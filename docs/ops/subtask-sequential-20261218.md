# 하위 티켓 순차 실행(메인 브랜치 직접 작업) 운영 반영 메모 (2026-12-18)

## 바뀐 동작

- 메인 티켓마다 `ticket/<메인 키>` 브랜치·worktree 하나만 만든다. 하위 티켓(`subtask`)은 자기 브랜치·worktree 없이 메인 worktree에서 직접 commit한다(trailer `Ticket: <하위 키>` 유지).
- 같은 메인의 하위 티켓은 `planOrder` 순서대로 하나씩 실행한다. 앞 순서가 끝나지 않았거나(질문·실패 포함) 착수한 형제가 있으면 `dependency`(앞 단계 대기)로 막힌다. 스케줄러에도 같은 상위의 하위 작업 동시 배정 금지(`family_running`)가 있다.
- 하위 완료는 `merge_sub` 없이 run 성공 → `verifyCommand` 통과 → 메인 브랜치 commit(+push)이면 바로 `done`이다.
- `dependsOn`이 없는 메인 티켓끼리의 병렬(`maxConcurrentRuns` 안)은 그대로다.
- 다른 하위 티켓이 남긴 미커밋 변경은 지우지 않고 `git stash push -u -m "devserver: <키> 잔여 변경"`으로 보관하고 `note` 코멘트를 남긴다.

## 호환 동작(전환 전 하위 티켓)

배포 시점에 자기 `ticket_branches` 행이 `merged`·`deleted`가 아닌 하위 티켓(`isLegacySubtask`)은 기존 경로(하위 worktree·`merge_sub`·해결 run)로 끝까지 진행한다. `merge_sub` 실행기·`mergeSubIntoParent`는 이 용도로 남아 있다. `changeFiles`·`file_overlap` 값은 호환용으로 남기되 착수 판정에는 쓰지 않는다.

## 재배포 전 확인(읽기 전용 조회)

DB는 `<DATA_ROOT>/devserver.sqlite`(없으면 `<DATA_ROOT>` 아래 `*.sqlite`)이다. 조회 전에 백업을 복사해 두고 `sqlite3 -readonly`로 연다.

```sql
-- 진행 중인 하위 티켓의 자기 브랜치(전환 전 방식) 목록
SELECT t.key, t.status, b.branch_name, b.state
FROM tickets t JOIN ticket_branches b ON b.ticket_id = t.id
WHERE t.type = 'subtask' AND b.state NOT IN ('merged', 'deleted');

-- 대기·실행 중인 merge_sub 작업
SELECT id, ticket_id, status FROM jobs
WHERE kind = 'merge_sub' AND status NOT IN ('succeeded', 'failed', 'canceled');
```

- 두 조회가 모두 비어 있으면 호환 경로 없이 바로 새 규칙으로 전환된다.
- 비어 있지 않으면 그대로 배포해도 해당 하위 티켓은 기존 경로로 마무리되지만, 병렬 실행 중이던 형제는 새 규칙의 순서 대기 대상이 된다. 가능하면 진행 중인 병렬 하위 티켓이 끝난 뒤 배포한다.
- 컬럼·테이블 이름이 다르면 `apps/server/src/db/schema/`를 기준으로 고쳐 쓴다.

## 반영 절차와 결정

절차는 `docs/ops/queue-stall-20261217.md`의 재배포 절차(DB 백업 → ff-only → `npm ci && npm run build` → 재시작 → `dist/build-info.json` 확인)를 따른다. **이 변경의 운영 반영 시점은 사람이 정한다.** 에이전트는 이 계획에서 운영 서버를 건드리지 않았다.
