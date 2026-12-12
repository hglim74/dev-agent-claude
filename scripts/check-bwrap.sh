#!/usr/bin/env bash
# bwrap 최소 실행 점검 (11 SEC-19, V-4 / 15 DM-2). 종료 코드: 0 모두 통과, 1 필수 점검 실패.
# 사용: scripts/check-bwrap.sh [--systemd]   (--systemd: systemd-run --user로 SEC-16 제한 아래서도 점검)
set -euo pipefail

SYSTEMD_MODE=0
INNER=0
for a in "$@"; do
  case "$a" in
    --systemd) SYSTEMD_MODE=1 ;;
    --inner) INNER=1 ;;
    -h | --help)
      echo "사용: $0 [--systemd]"
      exit 0
      ;;
    *)
      echo "알 수 없는 옵션: $a" >&2
      exit 1
      ;;
  esac
done

FAILED=0
pass() { echo "[통과] $1"; }
fail() {
  echo "[실패] $1" >&2
  FAILED=1
}
skip() { echo "[건너뜀] $1"; }

if ! command -v bwrap > /dev/null 2>&1; then
  echo "[실패] bwrap이 설치되어 있지 않습니다 (sudo apt install bubblewrap)." >&2
  exit 1
fi
echo "bwrap: $(bwrap --version)"

# SEC-19 옵션 + 최소 읽기 전용 시스템 마운트
BASE=(--unshare-user --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --cap-drop ALL
  --clearenv --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run --tmpfs "$HOME"
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64
  --setenv PATH /usr/bin:/bin --setenv HOME "$HOME")
[ -d /etc ] && BASE+=(--ro-bind /etc /etc)

run_in() { bwrap "${BASE[@]}" "$@"; }

if [ "$(run_in /bin/echo ok 2> /dev/null || true)" = "ok" ]; then
  pass "비특권 샌드박스 생성과 명령 실행"
else
  fail "샌드박스 안에서 명령을 실행하지 못했습니다 (AppArmor·userns 제한 확인)"
fi

if [ "$(run_in /bin/sh -c 'ls /proc | grep -c "^[0-9]"' 2> /dev/null || echo 99)" -le 5 ]; then
  pass "PID 격리: 호스트 프로세스가 보이지 않음"
else
  fail "PID 격리가 동작하지 않습니다"
fi

if [ -z "$(run_in /bin/ls -A "$HOME" 2> /dev/null || echo x)" ]; then
  pass "홈 디렉터리가 빈 tmpfs로 가려짐"
else
  fail "홈 디렉터리가 비어 있지 않습니다"
fi

if run_in --unshare-net /bin/sh -c 'ls /sys/class/net | grep -qv "^lo$" && exit 1 || exit 0' 2> /dev/null; then
  pass "--unshare-net: 외부 네트워크 인터페이스 없음 (P-GIT)"
else
  fail "--unshare-net 격리가 동작하지 않습니다"
fi

if ! run_in /bin/sh -c 'touch /usr/x' 2> /dev/null; then
  pass "--ro-bind 마운트에 쓰기 불가"
else
  fail "읽기 전용 마운트에 쓸 수 있습니다"
fi

# no_new_privs 상태에서도 동작해야 한다 (SEC-16 NoNewPrivileges)
if command -v setpriv > /dev/null 2>&1; then
  if [ "$(setpriv --no-new-privs bwrap "${BASE[@]}" /bin/echo ok 2> /dev/null || true)" = "ok" ]; then
    pass "no_new_privs 상태에서도 샌드박스 생성"
  else
    fail "no_new_privs 상태에서 샌드박스 생성 실패"
  fi
else
  skip "setpriv 없음: no_new_privs 점검"
fi

# DM-2: systemd 제한 아래서 점검 (사용자 매니저가 있을 때만). 제한별로 따로 확인한다.
# NoNewPrivileges는 반드시 통과해야 하고, 마운트 계열(PrivateTmp·ProtectSystem·ProtectHome)은
# 충돌 여부를 보고만 한다(충돌하면 11 V-4 대응: 해당 제한만 해제).
if [ "$SYSTEMD_MODE" = 1 ] && [ "$INNER" = 0 ]; then
  if ! command -v systemd-run > /dev/null 2>&1; then
    skip "DM-2: systemd-run 없음"
  else
    SELF="$(readlink -f "$0")"
    for prop in NoNewPrivileges=yes PrivateTmp=yes ProtectSystem=strict ProtectHome=read-only; do
      if systemd-run --user --wait --pipe --quiet -p "$prop" "$SELF" --inner > /dev/null 2>&1; then
        pass "DM-2: $prop 아래서 bwrap 동작"
      elif [ "$prop" = "NoNewPrivileges=yes" ]; then
        fail "DM-2: $prop 아래서 bwrap 실패 (유지해야 하는 제한)"
      else
        echo "[충돌] DM-2: $prop 아래서 bwrap 실패 → 11 V-4 대응: 이 제한만 해제"
      fi
    done
  fi
elif [ "$INNER" = 0 ]; then
  skip "DM-2 systemd 점검 (--systemd 옵션으로 실행)"
fi

exit "$FAILED"
