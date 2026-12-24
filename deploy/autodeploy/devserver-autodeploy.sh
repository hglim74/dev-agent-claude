#!/usr/bin/env bash
# 시스템 저장소의 main이 병합으로 바뀌면 서버에 자동 반영한다.
#
# 흐름: post-merge 훅이 `<DATA_ROOT>/update/autodeploy.request`를 만들고 → systemd 사용자 path 유닛이
# 이 스크립트(`run`)를 실행한다. 훅은 devserver.service 안(서버의 git 호출)에서도 돌기 때문에 서버를 직접
# 재시작하면 자기 자신도 함께 죽는다(KillMode=control-group). 그래서 반영은 서버 밖의 유닛이 맡는다.
#
# run: 새 release 폴더에 clone·빌드 → 실행 중 작업이 0이 될 때 배정 일시정지 → DB 백업 → 시험 기동(--smoke)
#      → `current` 전환·재시작 → /healthz 점검 → 실패하면 이전 release로 되돌림(마이그레이션이 있으면 DB 복원).
# install: 이 스크립트를 ~/.local/lib에 복사하고 사용자 유닛·post-merge 훅을 설치한다.
set -euo pipefail

HOME_DIR="${HOME:?}"
CONFIG_DIR="${DEVSERVER_CONFIG_DIR:-$HOME_DIR/.config/devserver}"
SERVER_ENV="$CONFIG_DIR/server.env"

env_value() { # server.env에서 KEY의 값을 읽는다(따옴표 없는 KEY=값 형식)
  [[ -r "$SERVER_ENV" ]] || return 0
  sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$SERVER_ENV" | tail -n 1
}

DATA_ROOT="${DATA_ROOT:-$(env_value DATA_ROOT)}"
DATA_ROOT="${DATA_ROOT:-$HOME_DIR/.local/share/devserver}"
REPO="${SYSTEM_REPO_PATH:-$(env_value SYSTEM_REPO_PATH)}"
PORT="${PORT:-$(env_value PORT)}"
PORT="${PORT:-8720}"
APP_ROOT="${DEVSERVER_APP_ROOT:-$HOME_DIR/apps/devserver}"
BRANCH="${AUTODEPLOY_BRANCH:-main}"
UNIT="${DEVSERVER_UNIT:-devserver}"
NODE_BIN="${AUTODEPLOY_NODE:-/usr/bin/node}"
BUILD_COMMAND="${AUTODEPLOY_BUILD_COMMAND:-npm ci && npm run build}"
IDLE_WAIT_SEC="${AUTODEPLOY_IDLE_WAIT_SEC:-21600}" # 실행 중 작업이 끝나기를 기다리는 최대 시간(6시간)
KEEP_RELEASES="${AUTODEPLOY_KEEP_RELEASES:-3}"
SLACK_LIB="${AUTODEPLOY_SLACK_LIB:-/usr/local/lib/devserver-updater/lib.js}"

UPDATE_DIR="$DATA_ROOT/update"
REQUEST_FILE="$UPDATE_DIR/autodeploy.request"
LOCK_FILE="$UPDATE_DIR/autodeploy.lock"
CURRENT_LINK="$APP_ROOT/current"
RELEASES_DIR="$APP_ROOT/releases"
HEALTH_URL="http://127.0.0.1:${PORT}/healthz"

INSTALL_LIB_DIR="$HOME_DIR/.local/lib/devserver-autodeploy"
USER_UNIT_DIR="$HOME_DIR/.config/systemd/user"
SELF_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"

log() { printf '%s %s\n' "$(date '+%F %T')" "$*"; }

notify() { # Slack 알림(업데이터의 sendSlack 재사용). 설정이 없거나 실패해도 반영을 막지 않는다.
  log "$1"
  [[ -r "$SLACK_LIB" ]] || return 0
  "$NODE_BIN" -e 'const l=require(process.argv[1]);l.sendSlack(l.loadConfig(),process.argv[2]).catch(()=>{})' \
    "$SLACK_LIB" "$1" >/dev/null 2>&1 || true
}

devserver_cli() { # devserver_cli <release 폴더> <인자...>
  local rel="$1"
  shift
  DEVSERVER_CONFIG_DIR="$CONFIG_DIR" "$NODE_BIN" "$rel/apps/server/bin/devserver" "$@"
}

health_ok_3() { # 120초 안에 /healthz가 연속 3번 200이면 성공
  local deadline=$((SECONDS + 120)) ok=0
  while ((SECONDS < deadline)); do
    if curl -fsS -o /dev/null --max-time 3 "$HEALTH_URL"; then
      ok=$((ok + 1))
      ((ok >= 3)) && return 0
    else
      ok=0
    fi
    sleep 5
  done
  return 1
}

running_release() { # 실행 중인 서버(MainPID)의 작업 폴더
  local pid
  pid="$(systemctl show -p MainPID --value "$UNIT" 2>/dev/null || echo 0)"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 0
  readlink -f "/proc/$pid/cwd" 2>/dev/null || true
}

latest_backup_dir() {
  find "$DATA_ROOT/backups/db" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sort | tail -n 1
}

migrations_differ() { # migrations_differ <이전 release> <새 release>
  ! diff -rq "$1/apps/server/src/db/migrations" "$2/apps/server/src/db/migrations" >/dev/null 2>&1
}

PAUSED_BY_US=0
resume_dispatch() {
  if ((PAUSED_BY_US)); then
    devserver_cli "$(readlink -f "$CURRENT_LINK")" admin dispatch resume >/dev/null 2>&1 \
      || log "배정 재개 실패: devserver admin dispatch resume을 직접 실행하세요."
    PAUSED_BY_US=0
  fi
}

dispatch_status() { # 출력: "<paused 0|1> <running>"
  local out
  out="$(devserver_cli "$1" admin dispatch status 2>&1)" || return 1
  local paused=0 running
  [[ "$out" == *일시정지* ]] && paused=1
  running="$(grep -oE '실행 중 작업 [0-9]+' <<<"$out" | grep -oE '[0-9]+$')" || return 1
  echo "$paused $running"
}

wait_idle_and_pause() { # 실행 중 작업이 0이 되면 배정을 멈춘다. 관리자가 이미 멈춰 뒀으면 그대로 둔다.
  local rel="$1" deadline=$((SECONDS + IDLE_WAIT_SEC)) st paused running
  while ((SECONDS < deadline)); do
    st="$(dispatch_status "$rel")" || { log "배정 상태를 읽지 못했습니다."; return 1; }
    read -r paused running <<<"$st"
    if ((running == 0)); then
      if ((paused == 0)); then
        devserver_cli "$rel" admin dispatch pause >/dev/null
        PAUSED_BY_US=1
        # 상태를 읽은 뒤 멈추기 전 사이에 시작된 작업이 있으면 끝날 때까지 다시 기다린다.
        read -r paused running <<<"$(dispatch_status "$rel")"
        if ((running > 0)); then
          resume_dispatch
          continue
        fi
      fi
      return 0
    fi
    sleep 15
  done
  return 1
}

prune_releases() { # autodeploy-* 중 최근 N개와 실행 중·이전 release만 남긴다
  local keep_cur="$1" keep_prev="$2" d n=0
  while read -r d; do
    [[ -z "$d" ]] && continue
    n=$((n + 1))
    ((n <= KEEP_RELEASES)) && continue
    [[ "$(readlink -f "$d")" == "$keep_cur" || "$(readlink -f "$d")" == "$keep_prev" ]] && continue
    rm -rf -- "$d"
  done < <(find "$RELEASES_DIR" -mindepth 1 -maxdepth 1 -type d -name 'autodeploy-*' -printf '%T@ %p\n' \
    | sort -rn | cut -d' ' -f2-)
}

cmd_run() {
  mkdir -p "$UPDATE_DIR"
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    log "다른 자동 반영이 진행 중입니다. 끝나면 요청 파일로 다시 실행됩니다."
    return 0
  fi
  # 진행 중에 새 병합이 오면 훅이 요청 파일을 다시 만들고, path 유닛이 끝난 뒤 한 번 더 실행한다.
  rm -f "$REQUEST_FILE"

  [[ -n "$REPO" && -d "$REPO/.git" ]] || { log "시스템 저장소를 찾을 수 없습니다: '${REPO}'"; return 1; }
  if [[ -e "$UPDATE_DIR/request.json" ]]; then
    log "devserver-updater 요청이 처리 중이라 자동 반영을 건너뜁니다."
    return 0
  fi

  local target prev prev_sha
  target="$(git -C "$REPO" rev-parse --verify "refs/heads/$BRANCH^{commit}")"
  prev="$(readlink -f "$CURRENT_LINK")"
  prev_sha="$(git -C "$prev" rev-parse HEAD 2>/dev/null || true)"
  if [[ "$prev_sha" == "$target" ]]; then
    log "이미 반영되어 있습니다(${target:0:8})."
    return 0
  fi
  log "반영 시작: ${prev_sha:0:8} → ${target:0:8}"

  local rel
  rel="$RELEASES_DIR/autodeploy-$(date +%Y%m%d%H%M%S)-${target:0:8}"
  mkdir -p "$RELEASES_DIR"
  if ! git clone --quiet --no-hardlinks "$REPO" "$rel" \
    || ! git -C "$rel" checkout --quiet --detach "$target"; then
    rm -rf -- "$rel"
    notify "⚠ devserver 자동 반영 실패(${target:0:8}): clone 실패"
    return 1
  fi
  local build_log="$rel/.autodeploy-build.log"
  if ! (cd "$rel" && CI=1 bash -c "$BUILD_COMMAND") >"$build_log" 2>&1; then
    notify "⚠ devserver 자동 반영 실패(${target:0:8}): 빌드 실패 — $(tail -n 5 "$build_log" | tr '\n' ' ')"
    rm -rf -- "$rel"
    return 1
  fi
  log "빌드 완료: $rel"

  trap resume_dispatch EXIT
  if ! wait_idle_and_pause "$prev"; then
    notify "⚠ devserver 자동 반영 보류(${target:0:8}): ${IDLE_WAIT_SEC}초 동안 실행 중 작업이 끝나지 않았습니다. 'devserver-autodeploy.sh run'으로 다시 시도하세요."
    rm -rf -- "$rel"
    return 1
  fi

  if ! devserver_cli "$prev" admin backup >/dev/null 2>&1; then
    notify "⚠ devserver 자동 반영 실패(${target:0:8}): DB 백업 실패"
    rm -rf -- "$rel"
    return 1
  fi
  local backup
  backup="$(latest_backup_dir)"

  local smoke_root smoke_out
  smoke_root="$(mktemp -d "${TMPDIR:-/tmp}/devserver-smoke-XXXXXX")"
  mkdir -p "$smoke_root/data/db"
  [[ -n "$backup" && -f "$backup/devserver.sqlite" ]] && cp "$backup/devserver.sqlite" "$smoke_root/data/db/"
  smoke_out="$(cd "$rel" && DEVSERVER_SMOKE_ROOT="$smoke_root/data" NODE_ENV=production \
    timeout 120 "$NODE_BIN" apps/server/dist/main.js --smoke 2>&1)" || true
  rm -rf -- "$smoke_root"
  if [[ "$smoke_out" != *SMOKE_OK* ]]; then
    notify "⚠ devserver 자동 반영 실패(${target:0:8}): 시험 기동 실패 — ${smoke_out: -300}"
    rm -rf -- "$rel"
    return 1
  fi

  ln -sfn "$rel" "$CURRENT_LINK.autodeploy-new"
  mv -T "$CURRENT_LINK.autodeploy-new" "$CURRENT_LINK"
  local reason=""
  if ! systemctl restart --no-ask-password "$UNIT"; then
    reason="재시작 실패"
  elif ! health_ok_3; then
    reason="/healthz 점검 실패"
  elif [[ "$(running_release)" != "$(readlink -f "$rel")" ]]; then
    reason="실행 중인 버전이 새 release가 아님"
  fi

  if [[ -z "$reason" ]]; then
    resume_dispatch
    trap - EXIT
    prune_releases "$(readlink -f "$rel")" "$prev"
    notify "✅ devserver 자동 반영 완료: ${prev_sha:0:8} → ${target:0:8} ($(git -C "$rel" log -1 --format=%s))"
    return 0
  fi

  log "롤백 시작: $reason"
  ln -sfn "$prev" "$CURRENT_LINK.autodeploy-new"
  mv -T "$CURRENT_LINK.autodeploy-new" "$CURRENT_LINK"
  local restored=0 rb_ok=1
  if migrations_differ "$prev" "$rel" && [[ -n "$backup" ]]; then
    systemctl stop --no-ask-password "$UNIT" || true
    if devserver_cli "$prev" admin restore "$backup"; then
      restored=1
    else
      rb_ok=0
    fi
    systemctl start --no-ask-password "$UNIT" || rb_ok=0
  else
    systemctl restart --no-ask-password "$UNIT" || rb_ok=0
  fi
  ((rb_ok)) && health_ok_3 || rb_ok=0
  if ((restored)); then
    PAUSED_BY_US=0 # 복원한 DB는 배정이 멈춘 상태다. 화면에서 대조한 뒤 직접 재개한다.
    trap - EXIT
  fi
  if ((rb_ok)); then
    notify "⚠ devserver 자동 반영 실패(${target:0:8}): ${reason}. 이전 버전(${prev_sha:0:8})으로 되돌렸습니다$( ((restored)) && echo '(DB 복원, 배정 일시정지 상태)')."
  else
    notify "🚨 devserver 자동 반영 롤백 실패(${target:0:8}): ${reason}. 수동 조치가 필요합니다."
  fi
  return 1
}

cmd_install() {
  local repo="${REPO:-$(git -C "$SELF_DIR" rev-parse --show-toplevel)}"
  mkdir -p "$INSTALL_LIB_DIR" "$USER_UNIT_DIR"
  # 실행 중에 저장소가 갱신되어도 스크립트가 바뀌지 않도록 복사본을 쓴다.
  install -m 0755 "$SELF_DIR/devserver-autodeploy.sh" "$INSTALL_LIB_DIR/devserver-autodeploy.sh"
  sed "s#@REQUEST_FILE@#$REQUEST_FILE#" "$SELF_DIR/devserver-autodeploy.path" >"$USER_UNIT_DIR/devserver-autodeploy.path"
  sed "s#@SCRIPT@#$INSTALL_LIB_DIR/devserver-autodeploy.sh#" "$SELF_DIR/devserver-autodeploy.service" \
    >"$USER_UNIT_DIR/devserver-autodeploy.service"
  local hooks
  hooks="$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)/hooks"
  mkdir -p "$hooks"
  if [[ -e "$hooks/post-merge" && ! -L "$hooks/post-merge" ]]; then
    mv "$hooks/post-merge" "$hooks/post-merge.bak.$(date +%s)"
  fi
  ln -sfn "$SELF_DIR/post-merge" "$hooks/post-merge"
  mkdir -p "$UPDATE_DIR"
  systemctl --user daemon-reload
  systemctl --user enable --now devserver-autodeploy.path
  log "설치했습니다. 상태: systemctl --user status devserver-autodeploy.path"
  log "로그: journalctl --user -u devserver-autodeploy -f"
}

cmd_uninstall() {
  local repo="${REPO:-$(git -C "$SELF_DIR" rev-parse --show-toplevel)}"
  systemctl --user disable --now devserver-autodeploy.path 2>/dev/null || true
  rm -f "$USER_UNIT_DIR/devserver-autodeploy.path" "$USER_UNIT_DIR/devserver-autodeploy.service"
  systemctl --user daemon-reload
  local hook
  hook="$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)/hooks/post-merge"
  [[ -L "$hook" ]] && rm -f "$hook"
  rm -rf "$INSTALL_LIB_DIR"
  log "제거했습니다."
}

case "${1:-}" in
  run) cmd_run ;;
  install) cmd_install ;;
  uninstall) cmd_uninstall ;;
  *)
    echo "사용법: $0 run | install | uninstall" >&2
    exit 2
    ;;
esac
