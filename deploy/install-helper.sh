#!/usr/bin/env bash
# 15 5.5·5.7절 보조: 설치 명령을 "출력만" 한다. sudo가 필요한 단계는 실행하지 않는다(사람이 복사해 실행).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cur="${DEVSERVER_CURRENT:-$HOME/apps/devserver/current}"
cat <<MSG
# [사람] 아래 명령을 검토한 뒤 직접 실행하세요(이 스크립트는 아무것도 설치하지 않습니다).
sudo ln -sfn ${cur}/apps/server/bin/devserver /usr/local/bin/devserver
sudo install -m 644 ${here}/devserver.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now devserver
sudo install -m 644 ${here}/Caddyfile.example /etc/caddy/Caddyfile   # 도메인을 먼저 고치세요
sudo caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile
MSG
