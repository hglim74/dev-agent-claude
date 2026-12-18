#!/usr/bin/env bash
# 구현·검증·머지 단계 리허설 (운영 반영 전 점검용).
#
# 하는 일: 운영 DB·DATA_ROOT·서비스를 건드리지 않고, /tmp 임시 폴더의 메모리 DB·임시 bare origin·임시 git 저장소에서
#   티켓 하나를 analyze → impl_plan → implement(worktree 생성·verifyCommand 실행·commit) → merge_sub → merge 까지 한 번 돌린다.
#   끝나면 임시 폴더를 지운다(--keep이면 남김). 시험 서버는 20100~20199 포트만 쓴다(기본 20110).
#
# 사용:
#   scripts/rehearse-pipeline.sh                 # 가짜 claude(기본). 코드·배선 점검용, 몇 초 걸린다
#   scripts/rehearse-pipeline.sh --mode real     # 실호스트: 실제 claude + bwrap P-AI + claude.env + systemd와 같은 PATH
#   옵션: --port N(20100~20199) --timeout 초 --config-dir 경로(기본 ~/.config/devserver) --keep
#
# 실호스트 실행 방법(관리자가 서비스 계정으로 실행):
#   1. 저장소 루트에서 npm ci 가 끝난 상태인지 확인한다(tsx 필요).
#   2. ~/.config/devserver/claude.env 가 있고 권한이 600인지 확인한다. 이 파일은 읽기만 하며 복사하지 않는다.
#   3. scripts/rehearse-pipeline.sh --mode real
#      PATH는 deploy/devserver.service 의 Environment=PATH 값으로 바꿔 실행한다. 모델 호출 비용이 든다(analyze·impl_plan·implement 각 1회 이상).
#
# 판정 기준(종료 코드 0이면 통과, 아니면 1):
#   - 출력 마지막의 [리허설 결과]에서 analyze·impl_plan·implement·merge_sub·merge 가 모두 "통과"
#   - verifyCommand 가 implement run 에서 1회 이상 실행되고 종료 코드가 모두 0
#   - Ticket trailer 가 붙은 commit 이 main 에 있고, main 이 --no-ff 머지 커밋이며 임시 origin 과 같다
#   - 티켓 상태가 done
#   실패하면 실패한 작업의 run 상태·종료 코드·stderr 끝 600자·오류 코멘트를 이어서 출력한다.
#   (--json-schema 거부, 작업 본문 data 필드 누락 "AI 결과 형식 오류", --resume 실패 같은 실호스트 결함이 여기에 나타난다.)
#
# 비밀: claude.env 값은 마스커에 등록해 모든 출력에서 가린다. 임시 폴더에는 비밀을 복사하지 않는다.
# 한계: 자원 표본은 여유 있는 가짜 값을 쓴다(호스트 부하로 배정이 막히지 않게). 운영 DB 이전·systemd 샌드박스 제한(SEC-16)은 재현하지 않는다.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ ! -x "$ROOT/node_modules/.bin/tsx" ]; then
  echo "[실패] node_modules/.bin/tsx 가 없다. 먼저 npm ci 를 실행한다." >&2
  exit 2
fi

exec "$ROOT/node_modules/.bin/tsx" --conditions=@devserver/source \
  "$ROOT/apps/server/test/rehearsal/pipeline.ts" "$@"
