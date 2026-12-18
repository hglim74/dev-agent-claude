# 구현 완료 후 오류 점검 (DEV-2 / DEV-7)

NADU-3에서 구현 완료 후 오류가 났다는 보고(상위 티켓 DEV-2)에 대응하는 점검 문서다. 이 문서를 쓴 환경에서는 운영 DB·서버 로그·run 로그를 읽을 수 없어 **NADU-3의 실제 원인은 확인하지 못했다.** 아래는 원인을 읽는 절차와 재현용 리허설 방법이다. 배포·되돌리기 절차와 앞선 접수 정체 기록은 [queue-stall-20261217.md](queue-stall-20261217.md)를 본다.

## 1. 운영 로그를 읽을 수 있는 환경에서 원인 확인

전제: 서비스 계정(`hennylim`)으로 운영 호스트에 접속했고 `DATA_ROOT=/home/hennylim/.local/share/devserver`다. DB는 `<DATA_ROOT>/db/devserver.sqlite`(`apps/server/src/main.ts`의 기본값). 조회만 하고 DB를 직접 고치지 않는다.

1. NADU-3의 상태와 작업·run을 찾는다. 티켓 키는 `tickets.key` 컬럼이다.
   ```
   DB=/home/hennylim/.local/share/devserver/db/devserver.sqlite
   sqlite3 "$DB" "select id,key,status from tickets where key='NADU-3';"
   sqlite3 "$DB" "select id,kind,state,retry_count from jobs where ticket_id='<티켓 id>' order by id desc;"
   sqlite3 "$DB" "select id,job_id,attempt_no,status,exit_code,verify_exit_code,failure_summary,log_dir from runs where ticket_id='<티켓 id>' order by id desc limit 5;"
   ```
   화면 상태가 `failed`/`action`이면 마지막 작업의 `state`가 `failed`인지 본다.
2. 마지막 run의 `result_json`을 본다.
   ```
   sqlite3 "$DB" "select result_json from runs where id='<run id>';"
   ```
3. 마지막 run의 `stderr.log`를 본다. 경로는 위 `log_dir`(`<DATA_ROOT>/logs/runs/<run id>`) 아래다. 같은 폴더에 `prompt.md`·`args.json`·`stream.jsonl`·`result.json`도 있다. 화면(API)에서는 `GET /runs/:id/log?file=stderr`로 읽을 수 있다.
   ```
   tail -n 50 <log_dir>/stderr.log
   ```
4. 서버 로그에서 해당 시각의 `queue.*` 항목을 본다. 파일은 `<DATA_ROOT>/logs/server/*.jsonl`이다.
   ```
   grep '"queue\.' /home/hennylim/.local/share/devserver/logs/server/server-<날짜>.jsonl | grep '<티켓 id>'
   ```
   코드에 있는 항목: `queue.job_started`(배정), `queue.job_blocked`(막힘 사유 `reason`), `queue.executors_ready`·`queue.executors_missing`(기동 시 실행기), `queue.dispatch_failed`, `queue.hook_failed`, `queue.start_conflict`. 기동 시점 정보는 `server.starting`의 `buildCommit`으로 운영 빌드가 수정 커밋을 포함하는지 본다(`dist/build-info.json`과 같아야 한다).
5. 기록한 증거로 다음을 가른다: stderr에 claude 인자 거부가 있는가, `result_json`이 "AI 결과 형식 오류"인가(`data` 필드 누락), `--resume` 실패인가, `verify_exit_code`가 0이 아닌가, 머지 단계의 git 오류인가.

## 2. 구현·검증·머지 리허설 (4번 항목)

운영 DB·DATA_ROOT·서비스를 건드리지 않고 임시 폴더에서 티켓 하나를 analyze → impl_plan → implement → merge_sub → merge로 돌린다(`scripts/rehearse-pipeline.sh`, 본체 `apps/server/test/rehearsal/pipeline.ts`). 시험 서버 포트는 20000~20099만 쓴다(기본 20010).

전제: 저장소 루트에서 `npm ci`가 끝나 `node_modules/.bin/tsx`가 있다(없으면 종료 코드 2). 실호스트 모드는 `~/.config/devserver/claude.env`(권한 600)가 필요하고 읽기만 한다.

```
npm run rehearse:pipeline                       # 가짜 claude, 코드·배선 점검(기본 120초 제한)
scripts/rehearse-pipeline.sh --mode real        # 실제 claude + bwrap P-AI + claude.env(기본 1800초, 모델 호출 비용 발생)
# 옵션: --port N(20000~20099) --timeout 초 --config-dir 경로 --keep(임시 폴더 유지)
```

실호스트 모드는 `deploy/devserver.service`의 `Environment=PATH` 값으로 PATH를 맞춰 실행한다.

**판정 기준**(스크립트 머리 주석과 같다. 종료 코드 0이면 통과, 아니면 1):
- 출력 끝 `[리허설 결과]`에서 analyze·impl_plan·implement·merge_sub·merge가 모두 "통과"
- verifyCommand가 implement run에서 1회 이상 실행되고 종료 코드가 모두 0
- Ticket trailer가 붙은 commit이 main에 있고 main이 `--no-ff` 머지 커밋이며 임시 origin과 같다
- 티켓 상태가 done

실패하면 실패한 작업의 run 상태·종료 코드·stderr 끝 600자·오류 코멘트가 이어서 출력된다. 한계: 자원 표본은 가짜 값이고 systemd 샌드박스 제한은 재현하지 않는다.

## 3. 실패 코멘트로 원인 보기 (DEV-5)

작업이 실패하면 티켓에 실패 코멘트가 남고, 그 '실패 원인'에 `IssueFlow.failureDetail`이 다음을 덧붙인다(`apps/server/src/workflows/issue-flow.ts`).
- `사유 코드: <code>, 종료 코드: <exit>`
- `stderr 끝부분:` 최대 600자(비밀은 마스킹). 코멘트 전체 상한은 2500자.

티켓 화면의 코멘트에서 이를 읽고, 더 필요하면 1절 3번처럼 `stderr.log` 전체를 본다. 코멘트가 `comments` 테이블에 있으므로 `sqlite3 "$DB" "select body from comments where ticket_id='<티켓 id>' order by id desc limit 3;"`로도 볼 수 있다. 이 기능은 DEV-5에서 작성됐고 해당 통합 시험은 실행 확인을 못 했다(`decisions.md`의 DEV-5 항목).

## 4. 아직 확인하지 못한 점

- NADU-3의 실제 원인. 운영 DB·서버 로그·run 로그를 이 환경에서 볼 수 없었다. 위 1절 결과를 얻기 전에는 원인을 단정하지 않는다.
- 다른 티켓이 영향을 받았는지. NADU-3은 다른 프로젝트(nadufit)의 티켓으로 보이나 조회하지 못했다.
- 구현·검증·머지 단계가 실제 claude·bwrap에서 끝까지 통과하는지. 리허설 스크립트는 만들었지만 `--mode real`은 실행한 기록이 없다.
- 근거 있는 추정(미확인): 직전 정체에서 고친 실호스트 결함 3건(`--json-schema`의 `$schema` 거부, 작업 본문의 `data` 필드 미안내, 세션 tmpfs 저장으로 `--resume` 실패)과 같은 유형이 구현·검증·머지 단계에 남아 있을 수 있다.
