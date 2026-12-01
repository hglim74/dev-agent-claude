#!/usr/bin/env bash
# install.bash - 공용 도구(run_plan.bash, generate_spec.bash, loop_task.bash)를
#                ~/dev_tools/ 에 설치해 모든 프로젝트에서 함께 사용할 수 있게 한다.
set -euo pipefail

DEV_TOOLS_DIR="${DEV_TOOLS_DIR:-$HOME/dev_tools}"
TOOLS=(run_plan.bash generate_spec.bash loop_task.bash)
MODE="copy"      # copy | link
UPDATE_RC=1

usage() {
  cat <<USAGE
사용법: $(basename "$0") [--link] [--no-path] [--dir <경로>]

  --link        복사 대신 심볼릭 링크로 설치 (이 저장소를 수정하면 즉시 반영)
  --no-path     ~/.bashrc 에 PATH 등록을 하지 않음
  --dir <경로>  설치 위치 (기본값: ${DEV_TOOLS_DIR})
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --link) MODE="link"; shift ;;
    --no-path) UPDATE_RC=0; shift ;;
    --dir) DEV_TOOLS_DIR="${2:?--dir 값이 필요합니다}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[오류] 알 수 없는 옵션: $1" >&2; usage >&2; exit 1 ;;
  esac
done

SRC_DIR="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"
mkdir -p "$DEV_TOOLS_DIR"

for t in "${TOOLS[@]}"; do
  [[ -f "$SRC_DIR/$t" ]] || { echo "[오류] $SRC_DIR/$t 없음" >&2; exit 1; }
  bash -n "$SRC_DIR/$t"
  if [[ "$MODE" == "link" ]]; then
    ln -sfn "$SRC_DIR/$t" "$DEV_TOOLS_DIR/$t"
  else
    install -m 755 "$SRC_DIR/$t" "$DEV_TOOLS_DIR/$t"
  fi
  echo "설치됨: $DEV_TOOLS_DIR/$t ($MODE)"
done

if [[ "$UPDATE_RC" -eq 1 ]]; then
  rc="$HOME/.bashrc"
  marker="# dev_tools PATH"
  if ! grep -qF "$marker" "$rc" 2>/dev/null; then
    printf '\n%s\nexport PATH="%s:$PATH"\n' "$marker" "$DEV_TOOLS_DIR" >> "$rc"
    echo "PATH 등록: $rc (새 셸을 열거나 'source ~/.bashrc' 실행)"
  else
    echo "PATH 등록이 이미 되어 있습니다: $rc"
  fi
fi
