# 기존 스크립트 방식에서 서버로 전환

`run_plan.bash`·`generate_spec.bash`·`loop_task.bash`로 운영하던 프로젝트를 웹 서버로 옮기는 절차와, 서버가 멈췄을 때 스크립트로 이어가는 방법이다. 근거는 `spec/operations/15-deployment-migration.md` 9절과 `spec/design/08-agent-engine.md` 3.5·11절이다.

## 원칙

- 스크립트 3개는 수정·삭제하지 않고 장애 대비 수단으로 남긴다. `./install.bash`로 설치한 `~/dev_tools/` 사본을 유지한다(`--link` 설치는 쓰지 않는다).
- 한 프로젝트의 작업 지시 창구는 한 시점에 **서버 또는 스크립트 하나**다.
- 서버는 `plan.md`, `spec-plan.md`, `task/`를 옮기거나 고치거나 지우지 않는다. 미완료 작업은 관리자가 티켓으로 옮긴다.

## 전환 순서

프로젝트를 **하나씩** 옮긴다. 첫 프로젝트에서 티켓 3건이 `done`이 된 뒤 다음 프로젝트를 옮긴다.

1. **[사람]** `task/open/`에 새 파일 추가를 중단한다.
2. **[명령]** 프로젝트 폴더에서 `loop_task.bash --status`로 확인하고, 현재 작업이 끝난 뒤 `loop_task.bash --stop`. `--tmux`로 띄웠다면 `tmux ls`로 확인한다. `pgrep -af 'run_plan\|generate_spec\|loop_task'`에 이 프로젝트가 없어야 한다.
3. **[명령]** 자동 시작(cron, 사용자 systemd, `nohup` 스크립트)을 제거한다. `crontab -l`에 없어야 한다.
4. **[사람]** 미커밋 변경을 검토해 commit·push한다. `git worktree list`로 남은 worktree를 확인한다. `git status --porcelain`이 비어 있어야 한다.
5. **[사람]** 웹에서 "기존 폴더 가져오기"를 실행한다. 감지 화면의 `plan.md`·`task/` 미완료 개수를 기록한다.
6. **[사람]** 설정: `verifyCommand`(스크립트의 `--verify` 값), 모델, `onConflict`, Slack 진행 알림 채널(답변은 웹에서만), `worktreeCopyFiles`(`.env` 등).
7. **[사람]** 남은 작업을 티켓으로 만든다(아래 "남은 작업의 이관").
8. **[자동]+[사람]** 첫 티켓을 실행해 결과를 검토한다. 티켓이 `done`이 되고 원격에 반영되어야 한다.

## 남은 작업의 이관

서버는 읽기 전용 이관 제안을 제공한다.

```
GET /api/v1/projects/{프로젝트}/migration/proposal
```

`plan.md`·`spec-plan.md`·`task/{open,in-progress,close}/`를 읽기만 하고 아무것도 쓰지 않는다. 응답의 `suggestions`는 `task/open/`을 수정 시각 오름차순(FIFO)으로 나열한 뒤 진행 중 작업, 미완료 `spec-plan.md` 순이며, 항목마다 제안 유형·제목·설명에 붙일 본문·첨부할 원본 경로·남은 `- [ ]` 항목·`preferFinishWithScript`를 담는다. 유형은 기본값일 뿐이므로 결함은 `issue`, 기존 기능 확장은 `enhancement`, 새 개발은 `new_dev`로 사람이 고른다.

| 기존 상태 | 이관 방법 |
|---|---|
| `task/open/*.md` | 파일마다 티켓 1개. 내용을 설명에 붙여 넣고 원본을 첨부한다. 수정 시각 순으로 만들어 FIFO를 지킨다. |
| `task/in-progress/*.md` + 미완료 `plan.md` | 요구 문서를 설명에, `plan.md`를 첨부한다. `impl_plan`이 `- [ ]` 항목만 계획에 반영한다. **남은 항목이 3개 이하면**(`preferFinishWithScript`) 스크립트로 끝내고 전환한다. |
| 미완료 `spec-plan.md` | 남은 문서 목록을 `enhancement` 티켓 설명에 적고 `spec-plan.md`를 첨부한다. |
| `task/close/*.md` | 이관하지 않는다. |
| `decisions.md`, `spec/`, `CLAUDE.md` | 그대로 사용한다. |
| `.claude-*-logs/` | 이관하지 않는다. 필요한 기간만 보관한다. |

티켓을 만든 뒤 `task/`의 원본은 손으로 `task/close/`로 옮겨 두 번 처리되지 않게 한다(서버는 옮기지 않는다).

## 병행 운영 규칙

| ID | 규칙 |
|---|---|
| PR-1 | 전환한 프로젝트에서는 `loop_task.bash` 데몬을 켜지 않는다. |
| PR-2 | 전환하지 않은 프로젝트는 스크립트를 계속 쓸 수 있다. 서로 다른 폴더의 서버 작업과 동시 실행해도 되지만 사용량 한도는 공유한다. 서버는 스크립트의 한도 도달을 알지 못하고 자신의 run에서 감지한다. |
| PR-3 | 전환한 프로젝트에서 스크립트를 수동 실행하려면 먼저 웹에서 실행 중 티켓이 없는지 확인한다. 서버는 프로젝트 폴더의 락(`.claude-plan-logs/run_plan.lock`, `.claude-spec-logs/generate_spec.lock`, `.claude-loop-task-logs/loop_task.lock`)을 `flock`으로 감지해 새 작업을 10초마다 재확인하며 대기한다(실패 횟수·알림 없음, 화면에 "외부 스크립트 실행 중"). |
| PR-4 | `LOG_DIR`·`RUN_PLAN_LOG_DIR`로 로그 폴더를 바꿔 실행하지 않는다. 서버가 락을 감지하지 못한다. |
| PR-5 | 스크립트를 한 번도 실행하지 않은 폴더(락 파일 없음)에서는 서버 작업 중 첫 스크립트 실행을 막지 못한다. 배정을 일시정지(`devserver admin dispatch pause`)한 뒤 실행한다. 서버는 락 파일·폴더를 새로 만들지 않는다. |
| PR-6 | 스크립트 작업이 끝나면 commit·push까지 하고 서버에 넘긴다. 서버는 외부의 미커밋 변경을 commit하지 않는다. |
| PR-7 | 서버의 티켓 브랜치(`ticket/<키>`, 하위 티켓 포함)와 worktree(`<dataRoot>/worktrees/`)를 손으로 바꾸거나 지우지 않는다. |

## 서버 장애 시 스크립트로 이어가기

**복구를 먼저 시도한다.** `sudo systemctl restart devserver` 후 로그로 원인을 확인한다. 30분 안에 복구되지 않거나 급한 수정이 있으면 아래로 전환한다.

1. **[명령]** 서버를 멈춰 두 실행기가 겹치지 않게 한다: `sudo systemctl disable --now devserver`. `pgrep -af claude`로 서버가 띄운 프로세스가 없는지 확인한다.
2. **[명령]** 진행 중이던 티켓의 상태를 Git으로 확인한다(DB를 열 수 없어도 된다). 기본 브랜치명이 `main`이 아니면 바꿔 읽는다.

   ```bash
   cd /home/hennylim/project/<slug>
   git worktree list                                  # ticket/<키> 의 worktree 경로
   git -C <worktree 경로> status --short              # 미커밋 변경
   git log --oneline main..ticket/<키>                # 이미 commit된 항목
   ```

3. **[사람]** 어디서 이어갈지 정한다.
   - 하던 티켓을 이어감: `cd <worktree 경로>`에서 실행한다(그 브랜치가 이미 checkout되어 있다). 미커밋 변경을 검토해 commit하거나 버린 뒤 남은 작업만 적은 요구 문서를 `-i`로 준다.
   - 새 급한 작업: 프로젝트 폴더에서 `git switch -c hotfix/<이름>` 후 실행한다.
4. **[명령]** 서버에는 `plan.md`가 없으므로(계획 원본은 DB) 요구 문서로 새로 만든다. 요구 문서는 저장소 밖(`~/req.md`)에 둔다.

   ```bash
   ~/dev_tools/run_plan.bash --check-env
   ~/dev_tools/run_plan.bash -i ~/req.md
   ```

   스크립트는 호스트의 `claude` 로그인(`~/.claude`)을 쓰며 서버의 샌드박스 밖에서 실행된다. 신뢰할 수 없는 첨부·저장소를 대상으로 할 때는 `PERMISSION_STRATEGY=auto`로 실행한다.
5. **[사람]** 검증 후 직접 commit·머지·push한다(`git merge --no-ff`). `--auto-commit`은 `plan.md`까지 commit하므로 쓰지 않는다. `git status`를 보고 `plan.md`와 `.claude-plan-logs/`를 뺀 파일만 `git add`한다.
6. **[사람]** 서버 복구 후 순서를 지킨다: `devserver admin dispatch pause` → `sudo systemctl enable --now devserver` → 스크립트로 끝낸 티켓은 취소하고 "스크립트로 처리, commit `<해시>`" 코멘트를 남긴다 → 반영 안 된 티켓만 재개 → `devserver admin dispatch resume`. 서버가 중단 작업을 자동 재개하므로 **pause를 먼저** 해야 중복 구현을 막는다.

호스트 자체가 고장이면 다른 Ubuntu 장비에서 저장소를 clone하고 `claude`·`gh` 로그인, `./install.bash` 후 4~5단계를 수행한다. push하지 않은 commit은 git bundle 백업에서 복원한다.
