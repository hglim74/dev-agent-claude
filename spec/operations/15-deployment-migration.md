# 15. 설치, 도메인 연결, 운영 및 기존 방식 전환 가이드

이 문서는 빈 Ubuntu 호스트에 서버를 설치해 `dev.devcarrot26.com`으로 공개하고, 기존 Bash 스크립트 방식에서 전환하는 절차를 정의한다. 용어와 ID는 `spec/01-overview.md`, 경로·프로세스 모델은 `spec/02-architecture.md`, 실행 엔진은 `spec/design/08-agent-engine.md`, 보안 요구(`SEC-N`)는 `spec/operations/11-security.md`, 로그·백업(`NFR-N`)은 `spec/operations/14-nfr-logging.md`, 병렬·자원은 `spec/design/19-scheduling-resources.md`, 디스크 정리와 권한 도우미는 `spec/operations/20-disk-cleanup.md`, 기본 프로젝트·자동 반영은 `spec/operations/21-self-healing.md`를 따른다.

## 1. 읽는 법과 전제

- 표시: **[사람]** 관리자가 판단·로그인·외부 콘솔 조작을 해야 하는 단계, **[명령]** 관리자가 호스트에서 명령을 실행하는 단계, **[자동]** 서버·systemd·Caddy가 스스로 하는 일.
- 명령은 서버 실행 계정 `hennylim`(`sudo` 가능, root 아님)으로 실행한다. 계정 이름이 다르면 모든 `/home/hennylim`과 unit의 `User=`를 바꾼다.
- 설치는 2~5절의 순서대로 한다. 각 단계의 "확인"이 통과하지 않으면 다음 단계로 가지 않는다.
- 서버 코드가 구현되기 전에는 `devserver`·`npm run build`를 실행할 수 없다. 이 문서의 명령 이름과 파일 위치는 구현이 지켜야 할 계약이다.

### 1.1 배치

| 구분 | 경로 |
|---|---|
| 서버 설치(실행본) | `/home/hennylim/apps/devserver/releases/<버전>/`, 현재 버전은 심볼릭 링크 `/home/hennylim/apps/devserver/current` |
| 서버 개발 저장소(소스, 기본 프로젝트) | `/home/hennylim/project/dev-agent-claude/`(`SYSTEM_REPO_PATH`) |
| 업데이트·감시(선택, root 소유) | `/usr/local/lib/devserver-updater/` |
| 권한 도우미(선택, root 소유) | `/usr/local/lib/devserver-rootd/` |
| 설정·비밀값 | `/home/hennylim/.config/devserver/`(700) |
| 데이터 | `/home/hennylim/.local/share/devserver/`(`dataRoot`, 700) |
| 관리 대상 프로젝트 | `/home/hennylim/project/<slug>/` |

실행본과 개발 저장소는 반드시 분리한다. 개발 저장소에서 서버를 직접 실행하면 AI의 변경이 실행 중인 코드를 바꾸고, SEC-24에 따라 그 저장소를 기본 프로젝트로 등록할 수 없다(5.9절의 기본 프로젝트 확인).

## 2. 호스트 요구사항

| 항목 | 최소 | 권장(현재 호스트, 2026-12-11 확인) |
|---|---|---|
| OS | Ubuntu 24.04 LTS 이상, x86_64, systemd | Ubuntu 26.04.1 LTS |
| CPU / 메모리 | 4스레드 / 8GiB(`maxConcurrentRuns=1`, `maxConcurrentBuilds=1`) | 12스레드 / 12GiB(`maxConcurrentRuns=2`, `maxConcurrentBuilds=1`) |
| 디스크 여유 | 40GB | 60GB 이상. 15GB 미만이면 경고와 자동 정리(20), 5GB 미만이면 배정 중단, 2GB 미만이면 실행 중 작업 일시정지(19 6.1절) |
| 백업용 저장소 | 없어도 설치 가능(경고 표시) | 다른 디스크 또는 마운트한 원격 저장소 |
| 네트워크 | 밖으로 HTTPS 가능 | 공인 IP + 80·443 개방(6절) |

### 2.1 병렬 실행 기준 사양

기준 호스트는 12스레드 / 12GiB다. 03 7.2절의 `resources.*` 기본값과 14의 성능 목표(NFR)는 이 사양에서 AI run 2개 + 빌드 1개를 동시에 실행하는 것을 전제로 한다. 소비량 가정(OS·서버 2GiB, AI run 1개 1.5GiB, Android 빌드 1개 4GiB)은 **확인 필요**다(19 6.2절).

| 호스트 | 설치 때 정할 값 | 동작 |
|---|---|---|
| 12스레드 / 12GiB(기준) | 기본값 유지 | AI 2개 + 빌드 1개. 가용 메모리 3GiB 미만이면 새 배정 보류, 1.5GiB 미만이 15초 지속되면 1개씩 일시정지 |
| 4~11스레드 / 8~11GiB(최소) | `maxConcurrentRuns=1` | AI 1개. Android 빌드 중에는 새 배정이 보류될 수 있음 |
| 12스레드 초과 / 24GiB 이상 | 시험 후 `maxConcurrentRuns`를 1씩 올림(상한 8) | 상한을 올려도 19 6.1절의 자원 조건을 통과해야 배정 |

- 상한은 웹의 전역 설정에서 바꾼다. 서버는 상한 값을 스스로 바꾸지 않고 자원 상태에 따라 0~상한 사이에서 실행한다.
- 병렬 시험은 포트 20000~21599를 쓴다(19 9절). 이 범위를 쓰는 다른 서비스는 두지 않는 것을 권장하며, 열린 포트가 있는 번호는 서버가 건너뛴다.
- **확인**: `nproc`, `free -g`(`total` 열), `df -h ~`.

### 2.2 도구

| 도구 | 기준 버전 | 용도 | 설치 위치 |
|---|---|---|---|
| Node.js / npm | 22.x / 9 이상 | 서버·웹 빌드 | `/usr/bin` |
| `git` | 2.43 이상 | 저장소 작업 | `/usr/bin` |
| `gh` | 2.46 이상 | GitHub | `/usr/bin` |
| `claude` | 2.1.341 이상(08 4.1절의 옵션 확인 버전) | AI 실행 | `~/.local/bin` |
| `bwrap` | 0.11.1에서 확인 | 샌드박스(필수, SEC-17) | `/usr/bin` |
| `rsync`, `flock`, `curl`, `openssl` | 배포판 기본 | 백업, 락, 확인 | `/usr/bin` |
| polkit(`pkaction`) | 배포판 기본 | 업데이트 프로세스의 서비스 재시작 권한(5.12절, 선택) | `/usr/bin` |
| Caddy | 2.x | 리버스 프록시(터널 방식이면 불필요) | `/usr/bin` |
| JDK, Flutter SDK, Android SDK, `bundletool` | JDK 17 이상, 나머지는 대상 앱이 요구하는 버전 | Android·Flutter 프로젝트만 | `/usr`, `~/sdk/flutter`, `~/android-sdk`, `~/tools/bundletool.jar` |

## 3. 사람이 준비할 항목

설치 전에 아래를 끝낸다. "자동화"가 불가인 항목은 서버가 대신할 수 없다.

| # | 준비 항목 [사람] | 필요한 것 | 필수 | 확인 방법 |
|---|---|---|---|---|
| H-1 | DNS 권한 | `devcarrot26.com`의 DNS 관리 화면 로그인, 레코드 추가 권한 | 필수 | `dev` 레코드를 추가·삭제할 수 있음 |
| H-2 | 네트워크 | 공유기 관리 권한(포트포워딩), 공인 IP 여부(6.1절). 불가하면 Cloudflare 계정 | 필수 | 6.1절 판정 |
| H-3 | GitHub | 계정, 대상 저장소 쓰기·저장소 생성 권한, `gh auth login`용 브라우저. 권한 범위는 09 10.2절 | 필수 | `gh auth status` |
| H-4 | Git 작성자 | `user.name`, `user.email` | 필수 | `git config --global user.email` |
| H-5 | `claude` 로그인 | Claude 구독 또는 API 키. `claude setup-token`(브라우저 인증) | 필수 | 5.6절 |
| H-6 | 2단계 인증 앱 | 스마트폰의 TOTP 앱, 복구 코드 10개를 보관할 곳 | 필수 | 5.9절 |
| H-7 | 비밀 보관처 | `master.key`와 설정 묶음을 **서로 다른 곳**에 보관(암호 관리자, 오프라인 매체) | 필수 | 5.10절 |
| H-8 | Google Play | 개발자 계정, 서비스 계정 JSON, Play Console 권한 부여(10의 G-SA), 앱 최초 등록·업로드(G-APP), 업로드 키 | 릴리즈를 쓸 때 | 서버의 릴리즈 사전 점검 |
| H-9 | Slack(발송 전용) | 둘 중 하나. ① Bot Token(scope는 `chat:write` 하나)과 채널 ID, 봇을 채널에 초대 ② Incoming Webhook URL(SEC-15) | 선택 | 시험 알림 수신 |
| H-10 | 외부 감시 | `https://dev.devcarrot26.com/healthz`를 5분마다 확인하는 서비스 | 선택(권장) | 시험 알림 수신 |
| H-11 | 정전 대비 | BIOS의 "전원 복구 시 자동 켜짐" 설정 | 권장 | 전원 차단 시험 |

### 3.1 사람의 작업과 자동 작업의 구분

| 영역 | [사람] 판단·인증 | [명령] 관리자가 실행 | [자동] |
|---|---|---|---|
| 설치 | BIOS, 비밀 보관, 선택 구성 요소(업데이트·감시, 권한 도우미) 설치 여부 | 패키지 설치, 빌드, `devserver init`, unit 등록 | 부팅 시 시작, 장애 재시작, watchdog, 기본 프로젝트 등록 |
| 도메인·TLS | DNS 레코드, 공유기·Cloudflare 설정 | Caddyfile 배치, 방화벽 | 인증서 발급·갱신, HTTPS 전환 |
| 인증 | `gh`·`claude` 로그인, TOTP 등록 | `devserver admin create` | 세션 만료, 로그인 제한 |
| 운영 | 반영 승인("낮음" 외 등급), 수동 업데이트·롤백 결정, 정리 후보 승인, 복구 연습 | 수동 업데이트·롤백 명령 | 마이그레이션, 백업, 로그·디스크 정리, 상태 점검, 자가 장애 티켓, 조건을 통과한 "낮음" 수정의 반영·롤백 |
| 전환 | 티켓 작성, 완료 여부 판단 | 스크립트 중지 | 프로젝트 감지, 락 확인, 대기 |

## 4. 환경 설정 파일

모든 파일은 `/home/hennylim/.config/devserver/`에 두고 권한 600이다. 더 넓으면 서버가 시작하지 않는다(SEC-29).

| 파일 | 만드는 주체 | 내용 |
|---|---|---|
| `server.env` | `devserver init`이 생성, 관리자가 편집 | 기동 설정과 서버 비밀값 |
| `claude.env` | 관리자(5.6절) | `CLAUDE_CODE_OAUTH_TOKEN` 또는 `ANTHROPIC_API_KEY` 중 1개 |
| `master.key` | `devserver init`이 생성 | 32바이트 난수(SEC-28) |
| `keys/<slug>/` | 관리자 또는 웹 업로드 | `upload.jks`, `play-sa.json` |

`server.env`(형식 `KEY=값`, 따옴표 없음. 서버가 직접 읽으며 systemd `EnvironmentFile`로 넣지 않는다):

| 키 | 값 예 | 필수 | 생성 |
|---|---|---|---|
| `PORT` | `8720` | O | `init` |
| `DATA_ROOT` | `/home/hennylim/.local/share/devserver` | O | `init` |
| `PUBLIC_ORIGIN` | `https://dev.devcarrot26.com` | O | `init` |
| `CLIENT_IP_HEADER` | `x-forwarded-for`(Caddy), `cf-connecting-ip`(터널) | O | `init`은 `x-forwarded-for` |
| `LOG_LEVEL` | `info` | O | `init` |
| `SESSION_SECRET` | 32바이트 난수(base64) | O | `init` |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Web Push 키 쌍 | O | `init` |
| `VAPID_SUBJECT` | `mailto:<관리자 주소>` | O | 관리자 |
| `SYSTEM_REPO_PATH` | `/home/hennylim/project/dev-agent-claude` | O | `init` |
| `SLACK_BOT_TOKEN` + `SLACK_CHANNEL`, 또는 `SLACK_WEBHOOK_URL` | H-9의 값(발송 전용) | X | 관리자 |
| `PLAY_SERVICE_ACCOUNT_FILE` | `/home/hennylim/.config/devserver/keys/play-sa.json`(`~/.config/devserver/` 아래만 허용) | 릴리즈 | 관리자 |
| `BUNDLETOOL_JAR` | `/home/hennylim/tools/bundletool.jar` | 릴리즈 | 관리자 |

- 값을 바꾼 뒤에는 `sudo systemctl restart devserver`가 필요하다. 웹에서는 바꾸지 않는다.
- 모델, 동시 실행 수, 보존 기간 같은 운영 설정은 파일이 아니라 웹의 전역·프로젝트 설정이다(02 9절).

## 5. 설치 절차

### 5.1 OS 준비 [명령]

```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y git gh bubblewrap rsync curl openssl util-linux build-essential \
  unattended-upgrades ufw caddy polkitd
sudo dpkg-reconfigure -plow unattended-upgrades          # 보안 업데이트 자동 적용(RR-4)
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target   # INH-35
sudo timedatectl set-ntp true
```

Node.js 22는 `sudo apt install -y nodejs npm`으로 설치하고 `node -v`가 `v22`가 아니면 NodeSource 등 22.x를 제공하는 공식 배포 경로를 쓴다. 서버의 unit은 `/usr/bin/node`를 사용한다.

journal 용량 제한:

```bash
sudo mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=500M\nMaxRetentionSec=30day\n' \
  | sudo tee /etc/systemd/journald.conf.d/devserver.conf
sudo systemctl restart systemd-journald
```

**확인**: `node -v` → `v22.*`, `bwrap --version`, `systemctl is-enabled sleep.target` → `masked`, `timedatectl show -p NTPSynchronized` → `yes`(TOTP는 시각이 30초 이상 틀리면 실패한다).

### 5.2 샌드박스 확인 [명령]

Ubuntu는 AppArmor로 비특권 user namespace를 제한한다. `bwrap`이 동작하는지 먼저 확인한다.

```bash
sysctl kernel.apparmor_restrict_unprivileged_userns
bwrap --unshare-user --unshare-pid --die-with-parent --cap-drop ALL \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --proc /proc --dev /dev --tmpfs /tmp /usr/bin/true && echo OK
```

**확인**: `OK`가 출력된다. `Permission denied`나 `setting up uid map` 오류면 `ls /etc/apparmor.d/ | grep bwrap`으로 `bwrap`용 프로필(현재 호스트는 `bwrap-userns-restrict`)을 확인하고 `sudo apparmor_parser -r /etc/apparmor.d/<프로필>`로 다시 읽는다. 프로필이 없으면 `apparmor-profiles` 패키지를 설치한다. 시스템 전체 제한(sysctl)을 끄는 방법은 쓰지 않는다.

### 5.3 도구 설치 [명령]

```bash
curl -fsSL https://claude.ai/install.sh -o /tmp/claude-install.sh   # 내용을 확인한 뒤 실행
bash /tmp/claude-install.sh
```

Android·Flutter 프로젝트를 다루면 JDK(`sudo apt install -y openjdk-17-jdk`), Flutter SDK(`~/sdk/flutter`), Android SDK(`~/android-sdk`, 라이선스 동의는 [사람]), `bundletool` JAR(`~/tools/bundletool.jar`, 공식 GitHub 릴리즈)을 설치한다. Gradle은 snap을 쓰지 않고 프로젝트의 `./gradlew`를 쓴다(11 V-5).

**확인**: `~/.local/bin/claude --version`, (해당 시) `~/sdk/flutter/bin/flutter doctor`, `java -jar ~/tools/bundletool.jar version`.

### 5.4 GitHub 로그인 [사람]

```bash
gh auth login            # GitHub.com → HTTPS → 브라우저 인증
gh auth setup-git
git config --global user.name  "<이름>"
git config --global user.email "<주소>"
```

**확인**: `gh auth status`가 로그인 상태이고, 대상 저장소에서 `GIT_TERMINAL_PROMPT=0 git ls-remote origin`이 암호를 묻지 않고 성공한다.

### 5.5 서버 설치와 초기화 [명령]

`<태그>`는 배포할 서버 버전의 Git 태그(`devserver-vX.Y.Z`)다.

```bash
mkdir -p ~/apps/devserver/releases
git clone --depth 1 --branch <태그> https://github.com/<소유자>/dev-agent-claude.git \
  ~/apps/devserver/releases/<태그>
cd ~/apps/devserver/releases/<태그>
npm ci && npm run build
ln -sfn ~/apps/devserver/releases/<태그> ~/apps/devserver/current
sudo ln -sfn /home/hennylim/apps/devserver/current/apps/server/bin/devserver /usr/local/bin/devserver
devserver init
```

`devserver init`은 기본 프로젝트의 저장소 경로를 `SYSTEM_REPO_PATH`에 적는다(기본 `/home/hennylim/project/dev-agent-claude`). 다른 경로를 쓰면 서버를 시작하기 전에 `server.env`를 고친다. 개발 저장소는 실행본과 별도로 clone해 둔다.

```bash
[ -d ~/project/dev-agent-claude/.git ] || \
  git clone https://github.com/<소유자>/dev-agent-claude.git ~/project/dev-agent-claude
git -C ~/project/dev-agent-claude branch --show-current     # main
```

`devserver init`은 [자동]으로 설정·데이터 폴더(700), `server.env`(600), `master.key`(600), 세션 키, VAPID 키를 만든다. 이미 있는 파일은 덮어쓰지 않는다. 이어서 `server.env`의 `VAPID_SUBJECT`와 필요한 선택 값을 편집한다.

**확인**: `stat -c '%a %n' ~/.config/devserver ~/.config/devserver/*`에서 폴더 700, 파일 600이고, `grep '^SYSTEM_REPO_PATH=' ~/.config/devserver/server.env`의 경로가 Git 저장소다.

### 5.6 `claude` 토큰 [사람]

```bash
claude setup-token       # 브라우저 인증 후 출력된 토큰을 복사
install -m 600 /dev/null ~/.config/devserver/claude.env
nano ~/.config/devserver/claude.env    # CLAUDE_CODE_OAUTH_TOKEN=<토큰>
```

토큰은 명령 인자나 `echo`로 넣지 않는다(셸 기록에 남음). 토큰 방식이 동작하지 않으면 `ANTHROPIC_API_KEY`를 쓴다(11 V-2).

**확인**: `devserver check`의 `claude` 항목이 통과한다(실제 토큰으로 1회 호출하므로 사용량이 소모된다).

`devserver check`는 도구 버전, `gh` 로그인, `claude` 인증, 파일 권한, 샌드박스 자가 점검(11 5.5절), 디스크 여유를 항목별 `통과`/`실패(사유)`로 출력하고 실패가 있으면 종료 코드 1이다(INH-37). 서비스 중에는 웹의 시스템 화면이 같은 항목을 보여 준다.

### 5.7 systemd 서비스 [명령]

저장소의 `deploy/devserver.service`를 `/etc/systemd/system/devserver.service`로 복사한다. 내용:

```ini
[Unit]
Description=개발 자동화 서버
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=notify
NotifyAccess=all
WatchdogSec=60
User=hennylim
Group=hennylim
WorkingDirectory=/home/hennylim/apps/devserver/current
ExecStart=/usr/bin/node apps/server/dist/main.js
Environment=NODE_ENV=production
Environment=HOME=/home/hennylim
Environment=DEVSERVER_CONFIG_DIR=/home/hennylim/.config/devserver
Environment=PATH=/home/hennylim/.local/bin:/home/hennylim/sdk/flutter/bin:/home/hennylim/android-sdk/platform-tools:/usr/local/bin:/usr/bin:/bin
Environment=JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64
Environment=ANDROID_HOME=/home/hennylim/android-sdk
Environment=ANDROID_SDK_ROOT=/home/hennylim/android-sdk
Restart=always
RestartSec=5
TimeoutStopSec=30
KillMode=control-group
NoNewPrivileges=yes
InaccessiblePaths=-/run/docker.sock
PrivateTmp=yes
ProtectSystem=full
UMask=0077

[Install]
WantedBy=multi-user.target
```

- `JAVA_HOME`은 `readlink -f "$(command -v javac)"`에서 `/bin/javac`를 뺀 값으로 바꾼다.
- `~/.local/bin/claude`는 `~/.local/share/claude/versions/<버전>`을 가리키는 링크다. 샌드박스는 이 두 경로를 읽기 전용으로 마운트해야 한다(11 5.2절의 "도구"). `~/.local/share/devserver`는 함께 마운트하지 않는다.
- 샌드박스 안의 run은 설치 폴더를 쓸 수 없지만 관리자의 대화형 `claude` 사용은 자동 업데이트할 수 있다. `~/.claude/settings.json`의 `env`에 `"DISABLE_AUTOUPDATER": "1"`을 넣고 버전은 8.3절로만 올린다(적용 여부는 **확인 필요**).

```bash
sudo install -m 644 ~/apps/devserver/current/deploy/devserver.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now devserver
```

**확인**:

```bash
systemctl is-active devserver                                   # active
curl -fsS -H 'Host: dev.devcarrot26.com' http://127.0.0.1:8720/healthz    # ok
ss -ltn | grep 8720                                             # 127.0.0.1:8720 만
journalctl -u devserver -n 50 --no-pager                        # fatal 없음
```

`Host` 헤더 없이 호출하면 421이 정상이다(SEC-10). 샌드박스 자가 점검이 서비스 안에서만 실패하면 11 V-4에 따라 `PrivateTmp`·`ProtectSystem`만 해제해 본다. `NoNewPrivileges`와 `InaccessiblePaths`는 해제하지 않는다.

### 5.8 도메인·TLS·방화벽

6절을 수행한다.

### 5.9 관리자 계정 [명령] → [사람]

```bash
devserver admin create        # 사용자 이름과 12~128자 암호를 대화형으로 입력
```

브라우저에서 `https://dev.devcarrot26.com`에 로그인해 TOTP를 등록하고 복구 코드 10개를 보관한다(SEC-2). 설정에서 `projectsRoot`, `allowedRoots`를 확인하고, 스마트폰은 홈 화면에 추가한 뒤 "알림 켜기"를 누른다(iOS·iPadOS는 16.4 이상, 홈 화면 앱에서만 푸시 동작).

**확인**: 시스템 화면의 점검 항목이 모두 통과하고, 시험 알림이 PC와 스마트폰에 도착한다. Slack을 설정했으면 시험 알림이 채널에도 도착한다.

**기본 프로젝트 확인** [자동 등록] → [사람]: 서버는 기동 때 `SYSTEM_REPO_PATH`를 삭제할 수 없는 프로젝트로 1번만 등록한다(03 8.1절). 마법사는 없다.

| 확인 | 통과 기준 | 실패 시 |
|---|---|---|
| 프로젝트 목록 | `dev-agent-claude`(접두어 `DEV`)에 "기본 프로젝트" 배지, 상태 `active`, 삭제·보관 버튼 없음 | `setup` 상태면 경로·Git 저장소를 고치고 "다시 점검". 목록에 없으면 `action_required` 알림의 사유(`slug`·접두어 충돌, 실행본과 경로 겹침)를 해결하고 재시작 |
| 설정의 명령 | `npm ci`, `npm run lint`, `npm test`, `npm run build` | 값을 입력(재인증). 하나라도 비면 자동 반영이 되지 않음(AA-8) |
| 원격 | `git -C ~/project/dev-agent-claude ls-remote origin` 성공 | 5.4절 |

### 5.10 백업 설정과 비밀 보관 [사람]

1. 설정의 `backup.externalDir`에 다른 디스크의 폴더를 지정한다(권한 700, 소유자 `hennylim`). 비우면 "외부 백업 없음" 경고가 남는다.
2. 설정 묶음을 암호화해 호스트 밖에 보관한다: `tar -C ~/.config/devserver -cz server.env claude.env $(cd ~/.config/devserver && ls -d keys 2>/dev/null) | openssl enc -aes-256-cbc -pbkdf2 -salt -out ~/devserver-config.tar.gz.enc`. 옮긴 뒤 호스트의 묶음 파일은 지운다.
3. `master.key`는 위 묶음에 넣지 않고 다른 보관처에 따로 저장한다(SEC-30). 내용 확인은 `base64 ~/.config/devserver/master.key`.
4. `devserver admin backup`을 실행한다.

**확인**: `devserver admin restore-check <백업 파일>`이 `integrity_check ok`를 출력하고, `externalDir`에 같은 파일과 `manifest.json`이 있다.

### 5.11 설치 완료 점검

선택 구성 요소를 설치하려면 5.12·5.13절을 먼저 끝낸 뒤 점검한다.

| # | 항목 | 통과 기준 |
|---|---|---|
| 1 | 재부팅(`sudo reboot`) | 로그인 없이 60초 안에 `/healthz`가 `ok` |
| 2 | 강제 종료(`sudo systemctl kill -s KILL devserver`) | 60초 안에 자동 복구(NFR-16) |
| 3 | 외부 접속(휴대전화 데이터 통신) | 인증서 경고 없이 로그인 화면 |
| 4 | 외부 포트 검사 | 80·443(과 선택한 SSH)만 열림(SEC-9). 터널 방식은 열린 포트 없음 |
| 5 | 샌드박스 | `devserver check` 통과, 검증 명령 `cat ~/.config/devserver/server.env`가 실패(SEC-17) |
| 6 | 서비스 권한 | 검증 명령 `sudo -n true`, `docker ps`가 실패(SEC-16) |
| 7 | 시험 프로젝트 1개 | 온보딩 → 티켓 → AI run → 질문 알림 → 웹에서 답변 → commit·push까지 완료 |
| 8 | 기본 프로젝트 | 5.9절의 표 3개 항목 통과 |
| 9 | 업데이트·감시(5.12절 설치 시) | 시스템 화면의 `updater` 상태 정상, 5.12절 확인 통과. 미설치면 "수동 업데이트" 안내가 보임 |
| 10 | 권한 도우미(5.13절 설치 시) | 시스템 화면의 `rootd` 상태 정상, 5.13절 확인 통과. 미설치면 설치 안내가 보임 |

### 5.12 업데이트·감시 프로세스 [명령] (선택, 자동 반영에 필요)

설치하지 않으면 자동 반영과 "반영 승인" 버튼이 꺼지고 업데이트는 8.1절로만 한다. 서버 중단 알림(21 9절)도 없다.

| unit | 실행 계정 | 하는 일 |
|---|---|---|
| `devserver-updater.path` | — | `<dataRoot>/update/request.json`이 생기면 서비스를 시작 |
| `devserver-updater.service` | `hennylim` | 빌드, 시험 기동, 백업, 전환, 점검, 관찰, 롤백(21 8절) |
| `devserver-monitor.timer`·`.service` | `hennylim` | 1분마다 `/healthz` 확인, 연속 3회 실패면 Slack 알림(21 9절) |

실행 파일의 소스는 저장소의 `deploy/updater/`, unit과 polkit 규칙은 `deploy/`에 있다(02 6.1절). 실행 파일은 `/usr/bin/node`로 실행하는 의존성 없는 JavaScript다. 설치 전에 내용을 읽고, `User=`와 polkit 규칙의 계정 이름이 서버 실행 계정과 같은지 확인한다.

```bash
cd ~/apps/devserver/current/deploy
sudo install -d -o root -g root -m 755 /usr/local/lib/devserver-updater
sudo install -o root -g root -m 644 updater/*.js /usr/local/lib/devserver-updater/
sudo install -o root -g root -m 644 devserver-updater.service devserver-updater.path \
  devserver-monitor.service devserver-monitor.timer /etc/systemd/system/
sudo install -o root -g root -m 644 49-devserver-updater.rules /etc/polkit-1/rules.d/
sudo systemctl daemon-reload
sudo systemctl enable --now devserver-updater.path devserver-monitor.timer
```

unit의 핵심 값(전체는 `deploy/`의 파일):

```ini
# devserver-updater.path
[Path]
PathExists=/home/hennylim/.local/share/devserver/update/request.json
Unit=devserver-updater.service
[Install]
WantedBy=paths.target

# devserver-updater.service
[Service]
Type=oneshot
User=hennylim
ExecStart=/usr/bin/node /usr/local/lib/devserver-updater/updater.js
NoNewPrivileges=yes
UMask=0077
TimeoutStartSec=infinity

# devserver-monitor.timer
[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
[Install]
WantedBy=timers.target
```

`devserver-monitor.service`도 `Type=oneshot`, `User=hennylim`이며 `monitor.js`를 실행한다. updater는 처리한 `request.json`을 지워 `.path`가 다시 시작하지 않게 하고, 재부팅 뒤 남아 있으면 `status.json`을 읽어 이어 간다(21 8.3절).

polkit 규칙(`49-devserver-updater.rules`)은 `devserver.service`의 세 동작만 허용한다(SEC-41):

```js
polkit.addRule(function (action, subject) {
  if (action.id == "org.freedesktop.systemd1.manage-units" &&
      subject.user == "hennylim" &&
      action.lookup("unit") == "devserver.service" &&
      ["start", "stop", "restart"].indexOf(action.lookup("verb")) >= 0) {
    return polkit.Result.YES;
  }
});
```

- 업데이트 빌드의 캐시는 `<dataRoot>/cache/_updater/`이며 AI·명령 샌드박스와 공유하지 않는다.
- 이 파일들은 자동 반영으로 갱신되지 않는다. `deploy/updater/`가 바뀐 버전을 반영한 뒤에는 위 명령을 다시 실행한다(8.1절).

**확인**:

```bash
systemctl is-active devserver-updater.path devserver-monitor.timer   # active 2줄
systemctl list-timers devserver-monitor.timer                       # 다음 실행이 1분 이내
stat -c '%U %a %n' /usr/local/lib/devserver-updater/*               # root 644
systemctl restart devserver          # sudo 없이 성공
systemctl restart ssh                # 거부되어야 함(인증 요구 또는 Access denied)
journalctl -u devserver-monitor -n 5 --no-pager
```

`systemctl restart ssh`의 인증 창이 뜨면 취소한다. unit 단위 제한이 동작하지 않으면(11 V-7) 이 절의 파일을 8.4절 명령으로 제거하고 수동 업데이트를 쓴다.

### 5.13 권한 도우미 `devserver-rootd` [명령] (선택)

root 권한이 필요한 정리(`/tmp`, apt 캐시, journal, Docker, snap)에만 쓴다. 설치하지 않으면 해당 항목은 `건너뜀(권한 도우미 없음)`이고 나머지 정리는 동작한다(20 6절). 소스는 `deploy/rootd/`이며 root로 실행되므로 설치 전에 내용을 직접 읽는다.

```bash
cd ~/apps/devserver/current/deploy
sudo install -d -o root -g root -m 755 /usr/local/lib/devserver-rootd
sudo install -o root -g root -m 644 rootd/*.js /usr/local/lib/devserver-rootd/
sudo install -o root -g root -m 644 devserver-rootd.socket devserver-rootd.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now devserver-rootd.socket
```

```ini
# devserver-rootd.socket
[Socket]
ListenStream=/run/devserver-rootd.sock
SocketUser=root
SocketGroup=hennylim
SocketMode=0660
[Install]
WantedBy=sockets.target

# devserver-rootd.service (소켓 활성화, 저장소·실행본의 파일을 실행하지 않음)
[Service]
User=root
ExecStart=/usr/bin/node /usr/local/lib/devserver-rootd/rootd.js
```

**확인**:

```bash
systemctl is-active devserver-rootd.socket                  # active
stat -c '%U:%G %a' /run/devserver-rootd.sock                # root:hennylim 660
stat -c '%U %a %n' /usr/local/lib/devserver-rootd/*         # root 644
```

이어서 웹의 시스템 화면 "다시 확인"에서 `rootd` 정상, 디스크 정리 화면의 "미리보기"(삭제 없음)에서 A3의 임시 파일·A4 항목이 `건너뜀(권한 도우미 없음)`이 아님을 확인한다. 요청 기록은 `journalctl -u devserver-rootd`다. 제거는 `sudo systemctl disable --now devserver-rootd.socket` 후 위에서 설치한 파일을 지운다.

## 6. 도메인 연결

### 6.1 방식 비교와 권장안

| 항목 | A. 포트포워딩 + Caddy | B. Cloudflare Tunnel |
|---|---|---|
| 필요 조건 | 공인 IPv4, 공유기 80·443 포워딩 | `devcarrot26.com`의 네임서버를 Cloudflare로 이전, Cloudflare 계정 |
| 열린 인바운드 포트 | 80, 443 | 없음 |
| TLS 종료 | 이 호스트(Caddy) | Cloudflare(요청 내용이 사업자에게 평문으로 보임) |
| 유동 IP·CGNAT | 유동 IP는 DNS 갱신 필요, CGNAT는 불가 | 영향 없음 |
| 외부 의존 | DNS, 인증서 발급 기관 | Cloudflare 전체 |
| 공격 표면 | 호스트 IP 노출, 직접 스캔 대상 | IP 숨김 |

**권장: A.** 02·11의 기본 구성이며 TLS가 이 호스트에서 끝난다. 아래 중 하나면 **B**를 쓴다.

1. 공유기의 WAN IP가 `curl -4 -s https://ifconfig.me`의 결과와 다르다(CGNAT 또는 이중 NAT이며 상위 장비를 설정할 수 없음).
2. 회선 사업자가 80·443 인바운드를 막는다.
3. 공유기 설정 권한이 없다.

공인 IP가 유동이면 A를 쓰되, DNS 사업자의 DDNS(API 갱신, 5분 주기)를 설정한다. DDNS를 지원하지 않으면 B를 쓴다. 개방 가능 여부는 **확인 필요**(C9, 11 V-6)이며 설치 때 위 기준으로 판정한다.

### 6.2 방식 A: DNS, 포트포워딩, Caddy

1. **[사람]** DNS에 `A` 레코드 `dev` → 공인 IPv4, TTL 300을 추가한다. `AAAA`는 외부에서 IPv6로 80·443에 도달할 수 있을 때만 추가한다(잘못된 `AAAA`는 인증서 발급 실패 원인). 도메인에 `CAA` 레코드가 있으면 Caddy가 쓰는 발급 기관(`letsencrypt.org`, `sectigo.com`)을 허용한다.
2. **[사람]** 호스트의 내부 IP를 DHCP 예약으로 고정하고, 공유기에서 TCP 80·443을 그 IP로 포워딩한다. 8720은 포워딩하지 않는다.
3. **[명령]** 방화벽. 원격 SSH로 작업 중이면 SSH 허용 규칙을 `enable`보다 먼저 넣는다. `<LAN>`은 예: `192.168.0.0/24`.

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow from <LAN> to any port 22 proto tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

4. **[명령]** `/etc/caddy/Caddyfile`을 아래 내용으로 바꾼다(저장소의 `deploy/Caddyfile`).

```caddyfile
{
	admin off
	servers {
		protocols h1 h2
	}
}

dev.devcarrot26.com {
	header Strict-Transport-Security "max-age=31536000"
	reverse_proxy 127.0.0.1:8720 {
		flush_interval -1
	}
}
```

```bash
sudo caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile
sudo systemctl enable caddy
sudo systemctl restart caddy     # admin off 이므로 reload는 동작하지 않는다
```

`protocols h1 h2`는 UDP 443(HTTP/3)을 열지 않기 위한 설정이다(SEC-9). 인증서 발급·갱신과 HTTP→HTTPS 전환은 [자동]이다.

**확인**:

```bash
dig +short dev.devcarrot26.com                       # 공인 IP
curl -sI http://dev.devcarrot26.com | head -3        # 308, Location: https://...
curl -fsS https://dev.devcarrot26.com/healthz        # ok
journalctl -u caddy -n 50 --no-pager                 # certificate obtained
```

내부망에서만 접속이 안 되면 공유기의 NAT loopback 미지원이다. 휴대전화 데이터 통신으로 확인하고, 내부에서는 공유기 DNS에 `dev.devcarrot26.com` → 호스트 내부 IP를 등록한다.

### 6.3 방식 B: Cloudflare Tunnel

1. **[사람]** `devcarrot26.com`을 Cloudflare에 추가하고 등록기관의 네임서버를 바꾼다. 기존 DNS 레코드(메일 `MX`·`TXT` 포함)가 모두 옮겨졌는지 확인한 뒤 바꾼다.
2. **[명령]** Cloudflare 공식 저장소에서 `cloudflared`를 설치한다.

```bash
sudo mkdir -p --mode=0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg \
  | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' \
  | sudo tee /etc/apt/sources.list.d/cloudflared.list
sudo apt update && sudo apt install -y cloudflared
```

3. **[사람/명령]**

```bash
cloudflared tunnel login
cloudflared tunnel create devserver
cloudflared tunnel route dns devserver dev.devcarrot26.com     # CNAME 자동 생성
```

4. **[명령]** `sudo mkdir -p /etc/cloudflared` 후 `/etc/cloudflared/config.yml`을 만들고, 자격 파일을 `/etc/cloudflared/`(root, 600)로 복사한 뒤 서비스를 등록한다.

```yaml
tunnel: <터널 ID>
credentials-file: /etc/cloudflared/<터널 ID>.json
ingress:
  - hostname: dev.devcarrot26.com
    service: http://127.0.0.1:8720
  - service: http_status:404
```

```bash
sudo install -d -m 755 /etc/cloudflared
sudo install -m 600 ~/.cloudflared/<터널 ID>.json /etc/cloudflared/
sudo cloudflared service install
sudo systemctl enable --now cloudflared
```

5. **[사람]** Cloudflare에서 "Always Use HTTPS", 최소 TLS 1.2, HSTS(`max-age=31536000`)를 켜고, `/api/*`는 캐시하지 않는다(SEC-10·14).
6. **[명령]** `server.env`의 `CLIENT_IP_HEADER=cf-connecting-ip`로 바꾸고 서버를 재시작한다. Caddy는 `sudo systemctl disable --now caddy`, 방화벽의 80·443 허용은 제거한다.

**확인**: `curl -fsS https://dev.devcarrot26.com/healthz` → `ok`, 티켓 상세를 열어 둔 상태에서 실행 로그(SSE)가 3초 안에 갱신된다(터널의 SSE 지연은 **확인 필요**).

## 7. 상태 확인과 일상 운영

| 작업 | 명령·화면 |
|---|---|
| 시작·중지·상태(INH-34) | `sudo systemctl start\|stop\|restart devserver`, `systemctl status devserver` |
| 로그 | 웹 시스템 화면, `journalctl -u devserver -f`, `<dataRoot>/logs/server/`, `journalctl -u devserver-updater`·`-monitor`·`-rootd` |
| 자원·디스크 정리·자가 장애 | 웹 시스템 화면의 해당 탭(13). 정리는 "미리보기" 후 "지금 정리" |
| 환경 진단 | `devserver check`, 웹 시스템 화면 "다시 확인" |
| 배정 중지·재개 | `devserver admin dispatch pause\|resume`, `devserver admin dispatch status`(실행 중 작업 수 출력) |
| 계정 복구 | `devserver admin reset-password \| reset-2fa \| unlock`(SEC-7) |
| 키 교체 | `devserver admin rotate-key` 후 `master.key`를 다시 보관 |
| 백업 | `devserver admin backup`, `devserver admin restore-check <파일>` |

| 주기 | [사람] 점검 |
|---|---|
| 매주 | 시스템 화면의 경고(디스크, 백업, 인증서) 0건, 반영 승인 대기·정리 후보 확인 |
| 매월 | OS 업데이트 후 재부팅 필요 여부(`/var/run/reboot-required`), 활성 세션 목록 |
| 분기 | `restore-check`와 14 7.2절 A의 복구 연습(NFR-20), 토큰 만료일 확인 |

DB 복구와 새 호스트 복구는 14 7.2절을 따른다. 새 호스트는 5.1~5.5에서 서버를 시작하지 않은 상태로, `devserver init` 대신 보관한 설정 파일과 `master.key`를 복원한다.

## 8. 업데이트와 롤백

| 경로 | 대상 | 시작 | 상세 |
|---|---|---|---|
| 자동 반영 | 서버가 만든 "낮음" 등급 자가 장애 티켓의 수정 중 21 7.1절 AA-1~AA-8 전부 통과 | [자동] | 8.0절 |
| 승인 반영 | 위 조건을 통과하지 못한 자가 장애 티켓의 수정 | [사람] 웹에서 "반영 승인"(재인증) | 8.0절 |
| 수동 업데이트 | 일반 티켓의 수정, 새 버전 배포, 업데이트 프로세스 미설치 | [명령] | 8.1절 |

### 8.0 자동 반영 경로 [자동]

일반 티켓을 기본 브랜치에 머지해도 실행 중인 서버는 바뀌지 않는다. 자가 장애 티켓만 머지(`done`) 뒤 `applyState`에 따라 반영한다. 5.12절 설치가 필요하다.

1. 서버가 반영을 판정하고, 통과 또는 승인이면 태그 `devserver-vX.Y.Z`(patch +1, 그 이름이 다른 commit에 있으면 더 올림)를 만들고 `request.json`을 쓴다.
2. `devserver-updater`가 `releases/<태그>`에 빌드(15분) → 시험 기동 `--smoke`(2분) → 배정 일시정지와 실행 작업 대기(30분) → 백업 → `current` 전환·재시작 → 120초 상태 점검(`devserver check --local` 포함) → 10분 관찰을 한다(단계별 제한 시간은 21 8.2절).
3. 전환 전 실패는 운영에 영향이 없고(`failed`), 전환 후 실패는 이전 release로 자동 롤백한다(`rolled_back`, 마이그레이션이 있었으면 DB도 복원).

- `--smoke`는 작업 배정·알림·외부 호출을 끈 시험 기동 모드다. `devserver check --local`은 파일 권한·샌드박스·디스크만 검사하고 `claude`·`gh`를 호출하지 않는다.
- 자동 반영을 끄려면 설정 `selfHeal.autoApply=false`(재인증). 24시간에 롤백 2회면 서버가 스스로 끈다.
- 진행 확인: 티켓의 운영 반영 화면, `journalctl -u devserver-updater -f`, `<dataRoot>/update/status.json`.
- unit·Caddyfile·`deploy/`가 바뀐 수정은 updater가 설치 파일을 갱신하지 않는다. 반영 승인 뒤 5.7·5.12·5.13·6.2절의 복사를 관리자가 다시 한다.

### 8.1 수동 업데이트 [명령]

`readlink current`의 태그보다 새 태그를 쓴다. 시작 전에 시스템 화면에서 `applyState`가 `queued`·`applying`인 반영이 없는지 확인한다.

```bash
cd ~/apps/devserver
readlink current                                   # 이전 버전 기록
git clone --depth 1 --branch <새 태그> https://github.com/<소유자>/dev-agent-claude.git releases/<새 태그>
(cd releases/<새 태그> && npm ci && npm run build)   # 실패하면 여기서 중단(운영에 영향 없음)
devserver admin dispatch pause
devserver admin dispatch status                    # 실행 중 0개가 될 때까지 반복
devserver admin backup
ln -sfn "$PWD/releases/<새 태그>" current
sudo systemctl restart devserver
```

unit·Caddyfile·`deploy/`가 바뀐 버전이면 5.7·5.12·5.13·6.2절의 복사를 다시 하고 `daemon-reload` 한다.

**확인**: `/healthz`가 `ok`, `devserver check` 통과, 시스템 화면의 버전이 새 태그. 확인 후 `devserver admin dispatch resume`. 반영 대기 중이던 자가 장애 티켓의 commit이 새 태그에 포함되면 서버가 `applied`로 닫는다.

- 급하면 0개를 기다리지 않고 재시작할 수 있다. 실행 중 run은 `interrupted`가 되고 재시작 후 이어 간다(02 8.3절).
- `releases/`는 최근 3개를 남긴다.

### 8.2 수동 롤백 [명령]

자동 롤백은 8.0절의 점검·관찰 중에만 한다. 그 뒤에 발견한 문제는 아래로 되돌리거나 웹의 "되돌리기 티켓 만들기"를 쓴다(수동 롤백 API는 없다). 먼저 `devserver admin dispatch pause`를 실행한다.

| 상황 | 절차 |
|---|---|
| 새 버전에 DB 마이그레이션이 없음 | `cd ~/apps/devserver` → `ln -sfn "$PWD/releases/<이전 태그>" current` → `sudo systemctl restart devserver` → 확인 후 `devserver admin dispatch resume` |
| 마이그레이션이 있었음(전진 적용만 지원, 07) | `sudo systemctl stop devserver` → `current`를 이전 태그로 → `db/`를 `db.broken-<UTC시각>/`으로 옮기고 `backups/`의 `pre-migrate-*`를 복원(14 7.2절 A) → 배정 일시정지 상태로 시작 → 14 7.3절 대조 → 재개 |

두 번째 경우 업데이트 이후에 만든 티켓·코멘트는 사라진다. 새 버전에서 작업을 이미 처리했다면 롤백보다 수정 버전 배포를 우선한다.

### 8.3 도구 업데이트

`claude`, `gh`, Node, Flutter를 올릴 때는 배정을 일시정지하고 실행 중 0개를 확인한 뒤 올린다. 이어서 `devserver check`를 통과시키고 시험 프로젝트에서 티켓 1건을 끝낸 다음 재개한다. 실패하면 `claude`는 `claude install 2.1.341`처럼 이전 버전을 지정해 되돌린다(명령 지원은 `claude install --help`로 **확인 필요**).

### 8.4 업데이트·감시 제거 [명령]

```bash
sudo systemctl disable --now devserver-updater.path devserver-monitor.timer
sudo rm /etc/systemd/system/devserver-updater.{service,path} /etc/systemd/system/devserver-monitor.{service,timer} \
  /etc/polkit-1/rules.d/49-devserver-updater.rules
sudo rm -r /usr/local/lib/devserver-updater
sudo systemctl daemon-reload
```

## 9. 기존 스크립트 방식에서 전환

### 9.1 원칙

- 스크립트 3개는 수정·삭제하지 않고 장애 대비 수단으로 남긴다(X9). `./install.bash` 설치본(`~/dev_tools/`)을 유지한다.
- 한 프로젝트의 작업 지시 창구는 한 시점에 **서버 또는 스크립트 하나**다.
- 서버는 `plan.md`, `spec-plan.md`, `task/`를 옮기거나 고치지 않는다(08 11절). 미완료 작업은 관리자가 티켓으로 옮긴다.

### 9.2 전환 순서

프로젝트를 **하나씩** 옮긴다. 첫 프로젝트에서 티켓 3건이 `done`이 된 뒤 다음 프로젝트를 옮긴다.

| 순서 | 구분 | 작업 | 확인 |
|---|---|---|---|
| 1 | [사람] | `task/open/`에 새 파일 추가를 중단한다. | — |
| 2 | [명령] | 프로젝트 폴더에서 `loop_task.bash --status`로 확인하고, 현재 작업이 끝난 뒤 `loop_task.bash --stop`. `--tmux` 실행분은 `tmux ls`로 확인 | `--status`가 미실행, `pgrep -af 'run_plan\|generate_spec\|loop_task'`에 이 프로젝트 없음 |
| 3 | [명령] | 자동 시작(cron, 사용자 systemd, `nohup` 스크립트) 제거 | `crontab -l`에 없음 |
| 4 | [사람] | 미커밋 변경을 검토해 commit하고 push한다. `git worktree list`로 남은 worktree 확인 | `git status --porcelain`이 비어 있음 |
| 5 | [사람] | 웹에서 "기존 폴더 가져오기"(03 6절). 감지 화면의 `plan.md`·`task/` 미완료 개수를 기록한다. | 프로젝트가 `active` |
| 6 | [사람] | 설정: `verifyCommand`(스크립트의 `--verify` 값), 모델, `onConflict`, Slack 진행 알림 채널(답변은 웹에서만), `worktreeCopyFiles`(`.env` 등) | 설정 화면의 유효 값 |
| 7 | [사람] | 남은 작업을 티켓으로 만든다(9.3절). | 기록한 미완료 건수와 대응 |
| 8 | [자동]+[사람] | 첫 티켓을 실행해 결과를 검토한다. | 티켓 `done`, 원격에 반영 |

### 9.3 남은 작업의 이관

| 기존 상태 | 이관 방법 |
|---|---|
| `task/open/*.md` | 파일마다 티켓 1개. 내용을 설명에 붙여 넣고 원본을 첨부한다. 수정 시각 순으로 만들어 FIFO를 지킨다. 유형: 결함은 `issue`, 기존 기능 확장은 `enhancement`, 새 개발은 `new_dev` |
| `task/in-progress/*.md` + 미완료 `plan.md` | 요구 문서를 설명에, `plan.md`를 첨부한다. `impl_plan`이 `- [ ]` 항목만 계획에 반영한다(08 11절). 또는 스크립트로 끝낸 뒤 전환한다. 남은 항목이 3개 이하면 끝내고 전환한다. |
| 미완료 `spec-plan.md` | 남은 문서 목록을 `enhancement` 티켓 설명에 적고 `spec-plan.md`를 첨부한다. |
| `task/close/*.md` | 이관하지 않는다. |
| `decisions.md`, `spec/`, `CLAUDE.md` | 그대로 사용한다. |
| `.claude-*-logs/` | 이관하지 않는다. 필요한 기간만 보관한다. |

티켓을 만든 뒤 `task/`의 원본은 `task/close/`로 옮겨 두 번 처리되지 않게 한다.

### 9.4 병행 운영 규칙

| ID | 규칙 |
|---|---|
| PR-1 | 전환한 프로젝트에서는 `loop_task.bash` 데몬을 켜지 않는다. |
| PR-2 | 전환하지 않은 프로젝트는 스크립트를 계속 쓸 수 있다. 서로 다른 폴더의 서버 작업과 동시 실행해도 되지만 사용량 한도는 공유한다(C4). 서버는 스크립트의 한도 도달을 알지 못하고 자신의 run에서 감지한다. |
| PR-3 | 전환한 프로젝트에서 부득이 스크립트를 수동 실행하려면 먼저 웹에서 해당 프로젝트의 실행 중 티켓이 없는지 확인한다. 서버는 락을 감지해 대기한다(08 3.5절). |
| PR-4 | `LOG_DIR`·`RUN_PLAN_LOG_DIR`로 로그 폴더를 바꿔 실행하지 않는다. 서버가 락을 감지하지 못한다. |
| PR-5 | 스크립트를 한 번도 실행하지 않은 폴더(락 파일 없음)에서는 서버 작업 중 첫 스크립트 실행을 막지 못한다. 배정을 일시정지한 뒤 실행한다. |
| PR-6 | 스크립트 작업이 끝나면 commit·push까지 하고 서버에 넘긴다. 서버는 외부의 미커밋 변경을 commit하지 않는다. |
| PR-7 | 서버의 티켓 브랜치(`ticket/<키>`, 하위 티켓 포함)와 worktree(`<dataRoot>/worktrees/`)를 손으로 바꾸거나 지우지 않는다. |

### 9.5 서버 장애 시 스크립트로 이어가기

**복구 시도를 먼저 한다.** `sudo systemctl restart devserver` 후 14 4.5절로 원인을 확인한다. 30분(NFR-20) 안에 복구되지 않거나 급한 수정이 있으면 아래로 전환한다.

1. **[명령]** 서버를 멈춰 두 실행기가 겹치지 않게 한다: `sudo systemctl disable --now devserver`. `pgrep -af claude`로 서버가 띄운 프로세스가 없는지 확인한다.
2. **[명령]** 진행 중이던 티켓의 상태를 확인한다. DB를 열 수 없어도 Git으로 알 수 있다.

```bash
cd /home/hennylim/project/<slug>
git worktree list                                  # ticket/<키> 의 worktree 경로
git -C <worktree 경로> status --short              # 미커밋 변경
git log --oneline main..ticket/<키>                # 이미 commit된 항목
```

3. **[사람]** 어디서 이어갈지 정한다. 기본 브랜치명이 `main`이 아니면 바꿔 읽는다.

| 선택 | 방법 |
|---|---|
| 하던 티켓을 이어감 | `cd <worktree 경로>`에서 실행한다(그 브랜치가 이미 checkout되어 있다). 미커밋 변경을 검토해 commit하거나 버린 뒤, 남은 작업만 적은 요구 문서를 `-i`로 준다. |
| 새 급한 작업 | 프로젝트 폴더에서 `git switch -c hotfix/<이름>` 후 실행한다. |

4. **[명령]** 서버에는 `plan.md`가 없으므로(계획 원본은 DB) 요구 문서로 새로 만든다. 요구 문서는 저장소 밖(`~/req.md`)에 둔다.

```bash
~/dev_tools/run_plan.bash --check-env
~/dev_tools/run_plan.bash -i ~/req.md
```

스크립트는 호스트의 `claude` 로그인(`~/.claude`)을 쓰며 서버의 샌드박스(SEC-17) 밖에서 실행된다. 신뢰할 수 없는 첨부·저장소를 대상으로 할 때는 `PERMISSION_STRATEGY=auto`로 실행한다.

5. **[사람]** 검증 후 직접 commit·머지·push한다(`git merge --no-ff`). `--auto-commit`은 `plan.md`까지 commit하므로 쓰지 않는다. `git status`를 보고 `plan.md`와 `.claude-plan-logs/`를 뺀 파일만 `git add`한다.
6. **[사람]** 서버 복구 후: `devserver admin dispatch pause` → `sudo systemctl enable --now devserver` → 스크립트로 끝낸 티켓은 취소하고 "스크립트로 처리, commit `<해시>`" 코멘트를 남긴다 → 반영 안 된 티켓만 재개 → `dispatch resume`. 서버가 중단 작업을 자동 재개하므로 **pause를 먼저** 해야 중복 구현을 막는다. 서버가 멈춘 상태에서도 `dispatch pause`는 DB에 기록할 수 있어야 한다.

호스트 자체가 고장이면 다른 Ubuntu 장비에서 저장소를 clone하고 `claude`·`gh` 로그인, `./install.bash` 후 4~5단계를 수행한다. push하지 않은 commit은 14 7.1절의 bundle 백업에서 복원한다.

## 10. 서버가 자기 저장소를 개발할 때의 주의점

서버 저장소 `dev-agent-claude`는 설치 때 기본 프로젝트로 자동 등록된다(5.9절, 21 2절). 관리자의 일반 티켓과 서버가 만드는 자가 장애 티켓이 이 프로젝트에서 실행된다. 설치 완료 점검(5.11절) 전에는 일반 티켓을 만들지 않는다. 자가 장애 티켓을 원하지 않으면 `selfHeal.enabled=false`(재인증)로 끈다.

| ID | 주의점 | 규칙 |
|---|---|---|
| SD-1 | 실행본 보호 | `~/apps/devserver/`는 `allowedRoots` 밖에 두고 import하지 않는다. 개발 저장소에서 서비스를 실행하지 않는다. |
| SD-2 | 반영 조건 | 머지는 배포가 아니다. 사람 확인 없는 반영은 21 7.1절 AA-1~AA-8을 전부 통과한 "낮음" 자가 장애 수정뿐이고, 그 밖에는 승인(8.0절) 또는 수동 업데이트(8.1절)다. 서버 프로세스가 자신을 재시작·중지하는 `verifyCommand`·`buildCommand`·hook은 설정하지 않는다(재시작은 `devserver-updater`만). |
| SD-3 | 보안 경계 코드 | 보호 영역(21 7.2절: 인증, 샌드박스, 비밀값, 마이그레이션, 업데이트·감지, `deploy/` 등)을 바꾼 티켓은 자동 반영하지 않으며, 배포 전에 관리자가 diff를 직접 검토한다. |
| SD-4 | 포트·데이터 분리 | 시험은 `PORT=0`(임의 포트)과 `/tmp` 아래 `DATA_ROOT`를 쓴다. 샌드박스는 호스트 네트워크를 공유하므로(11 RR-2) 시험이 `127.0.0.1:8720`에 요청하지 않게 한다. 수동 개발 모드는 `8721`과 `~/.local/share/devserver-dev`를 쓴다. |
| SD-5 | 중첩 샌드박스 | 검증 명령은 `bwrap` 안에서 실행되므로 `bwrap`을 쓰는 통합 시험은 실패할 수 있다(**확인 필요**). 해당 시험은 `verifyCommand`에서 제외하고 업데이트 전에 호스트에서 실행한다. |
| SD-6 | 마이그레이션 | 스키마 변경 티켓은 이전 백업을 복사한 시험 DB에 적용해 본 뒤 배포한다(승인 반영은 21 8.2절 3단계가 수행). |
| SD-7 | 장애 대비 | 새 버전이 기동하지 못하면 웹으로 고칠 수 없다. 8.2절 롤백 후 필요하면 9.5절로 스크립트를 써서 고친다. |
| SD-8 | 스크립트 보존 | Bash 스크립트 3개를 바꾸는 티켓은 만들지 않는다(X9). 장애 대비 수단은 `~/dev_tools/`의 설치본이며 `--link` 설치는 쓰지 않는다. |

## 11. 설치 문제 해결

| 증상 | 원인 후보 | 조치 |
|---|---|---|
| 서비스가 재시작 반복 | 설정·권한·마이그레이션 | 14 4.5절의 `server.boot` 단계 확인 |
| 서비스가 `activating`에서 멈추고 재시작 | `Type=notify` 통지 누락 | journal 확인, `systemd-notify` 호출과 `NotifyAccess=all` 확인 |
| `ai_blocked` | 토큰 만료, `claude` 경로·옵션 | 5.6절 재발급, unit의 `PATH`, `devserver check` |
| 인증서 발급 실패 | DNS 전파, 80 미개방, 잘못된 `AAAA`·`CAA` | `journalctl -u caddy`, 6.2절 1~3 |
| 421 | `Host` 불일치 | `PUBLIC_ORIGIN`, Caddyfile의 도메인 |
| 로그인 후 저장이 403 | `Origin` 불일치(SEC-12) | `PUBLIC_ORIGIN`을 접속 주소와 일치 |
| 모든 IP가 같게 기록됨 | 클라이언트 IP 헤더 | `CLIENT_IP_HEADER` 값 |
| 빌드만 실패 | 샌드박스의 SDK 읽기 전용 | 11 V-3 |
| 티켓이 "자원 대기"에서 시작하지 않음 | 가용 메모리·부하·디스크 | 시스템 화면의 자원 탭, 2.1절의 상한 조정 |
| "반영 승인" 버튼이 없음 | updater 미설치·비활성 | 5.12절 확인 |
| 반영이 `queued`에서 진행 안 됨 | `.path` 비활성, 실행 작업 대기 | `systemctl status devserver-updater.path`, `journalctl -u devserver-updater` |
| 정리 항목이 `건너뜀(권한 도우미 없음)` | rootd 미설치, 소켓 그룹 불일치 | 5.13절 확인 |

## 12. 확인 필요 항목

| ID | 항목 | 확인 시점 | 실패 시 |
|---|---|---|---|
| DM-1 | 공인 IP, 80·443 개방(C9) | 설치 전 | 6.3절 터널 |
| DM-2 | 서비스 제한 안에서 `bwrap` 동작(11 V-4) | 5.7절 | `PrivateTmp`·`ProtectSystem`만 해제 |
| DM-3 | `setup-token` 만료 주기(11 V-2) | 5.6절 | `ANTHROPIC_API_KEY` |
| DM-4 | `claude` 자동 업데이트 차단 방법과 버전 지정 설치 | 5.7·8.3절 | 서버가 버전 변경을 감지해 점검 결과에 표시 |
| DM-5 | 터널 경유 SSE 지연 | 6.3절 | 방식 A 사용 |
| DM-6 | polkit의 unit·동작 단위 제한(11 V-7) | 5.12절 | 업데이트 프로세스를 제거하고(8.4절) 수동 업데이트 |
| DM-7 | 병렬 실행의 실제 메모리 사용량(19 6.2절) | 첫 병렬 실행 때 시스템 화면 | `maxConcurrentRuns=1`로 낮춤 |
| DM-8 | 의존성 없는 JavaScript의 권한 도우미가 `SO_PEERCRED`(SEC-42 ②)를 읽을 방법. Node 표준 API에는 없음 | 도우미 구현 착수 전 | SEC-42를 충족할 때까지 도우미를 설치하지 않음(5.13절 항목은 `건너뜀`) |
