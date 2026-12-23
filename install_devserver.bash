#!/usr/bin/env bash
# =============================================================================
# install_devserver.bash — 개발 자동화 웹서버(devserver) 단계별 설치 도우미
#
# 원문 절차: spec/operations/15-deployment-migration.md 5·6절, 요약 docs/install.md
#
# - 기본값이 있는 항목은 Enter로 그대로 쓰고, 사용자만 알 수 있는 값은 단계별로 묻는다.
#   질문마다 "취득 방법"(값을 어디서 어떻게 얻는지)을 함께 보여 준다.
# - 각 단계는 실행 전에 확인을 받는다(Y=실행, s=건너뜀, q=중단). sudo가 필요한 명령은
#   실행할 명령을 먼저 보여 준다.
# - 답변(비밀값 제외)은 ~/.config/devserver/install-answers.env(600)에 저장하고, 완료한
#   단계는 install-state에 기록한다. 다시 실행하면 끝난 단계는 건너뛰고 이어서 진행한다.
# - 토큰 같은 비밀값은 화면에 표시하지 않고 입력받아 server.env / claude.env(600)에만 쓴다.
#
# 서버를 실행할 계정(일반 사용자, sudo 가능)으로 실행한다. root로 실행하지 않는다.
# =============================================================================
set -euo pipefail
trap '' HUP

SCRIPT_PATH="$(readlink -f "${BASH_SOURCE[0]}")"
SCRIPT_DIR="$(dirname "$SCRIPT_PATH")"

# ----- 고정 경로(서버·updater 코드가 이 경로를 가정한다) -----
SVC_USER="$(id -un)"
SVC_HOME="$HOME"
CONFIG_DIR="$SVC_HOME/.config/devserver"
INSTALL_ROOT="$SVC_HOME/apps/devserver"          # updater(deploy/updater/lib.js)의 appRoot 기본값
ANSWERS_FILE="$CONFIG_DIR/install-answers.env"
STATE_FILE="$CONFIG_DIR/install-state"
WORK_TMP="$CONFIG_DIR/install-tmp"

# ----- 옵션 -----
DRY_RUN=0
ASSUME_YES=0
RECONFIGURE=0
FROM_STEP=""
ONLY_STEP=""

# ----- 색 -----
if [[ -t 1 ]]; then
  C_B=$'\e[1m'; C_DIM=$'\e[2m'; C_R=$'\e[31m'; C_G=$'\e[32m'; C_Y=$'\e[33m'; C_C=$'\e[36m'; C_0=$'\e[0m'
else
  C_B=""; C_DIM=""; C_R=""; C_G=""; C_Y=""; C_C=""; C_0=""
fi

# =============================================================================
# 단계 목록
# =============================================================================
STEPS=(configure os_packages sandbox tools github server_install server_init
       claude_auth check service domain updater admin backup final)
declare -A STEP_TITLE=(
  [configure]="사용자 설정값 입력(단계별 안내)"
  [os_packages]="OS 패키지·Node.js 22·절전 해제·시각 동기화·journal 제한"
  [sandbox]="bwrap 샌드박스 동작 확인"
  [tools]="claude CLI 설치(선택: Android·Flutter 도구 확인)"
  [github]="GitHub 로그인과 git 사용자 설정"
  [server_install]="서버 소스 받기·빌드·current 링크·devserver 명령 등록"
  [server_init]="devserver init(server.env·master.key)과 선택 값 기록"
  [claude_auth]="claude 인증 토큰(claude.env) 저장"
  [check]="devserver check 점검"
  [service]="systemd 서비스(devserver.service) 설치·시작"
  [domain]="도메인 연결(방식 A: Caddy+방화벽 / 방식 B: Cloudflare Tunnel)"
  [updater]="(선택) 업데이트·감시 프로세스 설치"
  [admin]="관리자 계정 생성과 TOTP 등록"
  [backup]="백업 설정과 비밀 보관"
  [final]="설치 완료 점검표"
)

usage() {
  cat <<EOF
사용법: $(basename "$0") [옵션]

개발 자동화 웹서버를 단계별로 설치합니다. 서버를 실행할 일반 계정으로 실행하세요.

옵션:
  --list               단계 목록과 완료 여부를 보여 주고 종료
  --from-step <이름|번호> 해당 단계부터 다시 진행(완료 기록 무시)
  --only <이름|번호>   해당 단계 하나만 실행
  --reconfigure        저장된 답변이 있어도 설정 질문을 다시 함
  --dry-run            명령을 실행하지 않고 출력만 함(설정 질문은 진행)
  -y, --yes            확인 질문에 기본값으로 답함(비밀값·대화형 로그인은 여전히 입력 필요)
  -h, --help           도움말

파일:
  답변(비밀값 제외)  $ANSWERS_FILE
  진행 기록          $STATE_FILE
EOF
}

# =============================================================================
# 공통 도우미
# =============================================================================
info()  { printf '%s\n' "${C_C}ℹ${C_0} $*"; }
ok()    { printf '%s\n' "${C_G}✔${C_0} $*"; }
warn()  { printf '%s\n' "${C_Y}⚠ $*${C_0}" >&2; }
err()   { printf '%s\n' "${C_R}✘ $*${C_0}" >&2; }
die()   { err "$*"; exit 1; }
hr()    { printf '%s\n' "${C_DIM}────────────────────────────────────────────────────────────${C_0}"; }

# 취득 방법 안내 상자. 인자 한 줄씩 출력.
guide() {
  printf '%s\n' "  ${C_Y}▶ 취득 방법${C_0}"
  local l
  for l in "$@"; do printf '    %s\n' "$l"; done
}

have() { command -v "$1" >/dev/null 2>&1; }

tty_read() { # tty_read <var> [read 옵션...]
  local __v=$1; shift
  if [[ -r /dev/tty ]]; then
    IFS= read -r "$@" "$__v" </dev/tty || printf -v "$__v" '%s' ""
  else
    die "대화형 입력이 필요합니다(터미널에서 실행하세요)."
  fi
}

# ask <변수> <질문> [기본값] [검사함수]
ask() {
  local __var=$1 prompt=$2 def=${3-} validator=${4-} __ask_in
  while true; do
    if (( ASSUME_YES )) && [[ -n $def ]]; then
      __ask_in=$def
      printf '  %s: %s\n' "$prompt" "$__ask_in"
    else
      printf '  %s%s: ' "${C_B}${prompt}${C_0}" "${def:+ ${C_DIM}[기본: $def]${C_0}}"
      tty_read __ask_in
      __ask_in=${__ask_in:-$def}
    fi
    if [[ -n $validator ]] && ! "$validator" "$__ask_in"; then
      (( ASSUME_YES )) && [[ -n $def ]] && die "기본값이 올바르지 않습니다: $prompt"
      continue
    fi
    printf -v "$__var" '%s' "$__ask_in"
    return 0
  done
}

# ask_secret <변수> <질문> [검사함수] — 화면에 표시하지 않음, 저장하지 않음
ask_secret() {
  local __var=$1 prompt=$2 validator=${3-} __sec_in
  while true; do
    printf '  %s: ' "${C_B}${prompt}${C_0} ${C_DIM}(입력 내용은 표시되지 않음)${C_0}"
    tty_read __sec_in -s
    printf '\n'
    if [[ -z $__sec_in ]]; then warn "값이 비었습니다."; continue; fi
    if [[ -n $validator ]] && ! "$validator" "$__sec_in"; then continue; fi
    printf -v "$__var" '%s' "$__sec_in"
    return 0
  done
}

# confirm <질문> [y|n] → 0=예
confirm() {
  local q=$1 def=${2:-y} ans hint
  [[ $def == y ]] && hint="Y/n" || hint="y/N"
  if (( ASSUME_YES )); then [[ $def == y ]]; return; fi
  while true; do
    printf '  %s [%s]: ' "$q" "$hint"
    tty_read ans
    ans=${ans:-$def}
    case ${ans,,} in
      y|yes|예|ㅛ) return 0 ;;
      n|no|아니오|ㅜ) return 1 ;;
    esac
  done
}

# choose <변수> <질문> <기본> <값1> <설명1> [<값2> <설명2> ...]
choose() {
  local __var=$1 q=$2 def=$3; shift 3
  local -a vals=() descs=()
  while (( $# )); do vals+=("$1"); descs+=("$2"); shift 2; done
  local i
  for i in "${!vals[@]}"; do
    printf '    %s) %s\n' "${C_B}${vals[$i]}${C_0}" "${descs[$i]}"
  done
  local __ch_in
  while true; do
    ask __ch_in "$q" "$def"
    for i in "${vals[@]}"; do
      if [[ $__ch_in == "$i" ]]; then printf -v "$__var" '%s' "$__ch_in"; return 0; fi
    done
    warn "다음 중 하나를 입력하세요: ${vals[*]}"
  done
}

# 명령 출력 후 실행. dry-run이면 출력만.
run() {
  printf '  %s\n' "${C_DIM}\$ $(printf '%q ' "$@")${C_0}"
  (( DRY_RUN )) && return 0
  "$@"
}
# 셸 문자열(파이프 등) 실행
run_sh() {
  printf '  %s\n' "${C_DIM}\$ $1${C_0}"
  (( DRY_RUN )) && return 0
  bash -c "$1"
}

# server.env 형식(KEY=값) 파일에 키를 넣거나 바꾼다. 권한 600 유지. 값은 화면에 출력하지 않는다.
env_set() {
  local file=$1 key=$2 val=$3
  if (( DRY_RUN )); then
    printf '  %s\n' "${C_DIM}(dry-run) ${file}: ${key}=… 기록${C_0}"
    return 0
  fi
  local tmp found=0 line
  tmp="$(umask 077; mktemp "${file}.XXXXXX")"
  if [[ -f $file ]]; then
    while IFS= read -r line || [[ -n $line ]]; do
      if [[ $line == "${key}="* ]]; then
        printf '%s=%s\n' "$key" "$val" >>"$tmp"; found=1
      else
        printf '%s\n' "$line" >>"$tmp"
      fi
    done <"$file"
  fi
  (( found )) || printf '%s=%s\n' "$key" "$val" >>"$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$file"
}
env_get() { # env_get <file> <key>
  [[ -f $1 ]] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n1
}

# ----- 상태 기록 -----
step_done()  { [[ -f $STATE_FILE ]] && grep -qx "$1" "$STATE_FILE"; }
mark_done()  { (( DRY_RUN )) && return 0; step_done "$1" || echo "$1" >>"$STATE_FILE"; }

# ----- 답변 저장/불러오기 -----
ANSWER_KEYS=(REPO_URL RELEASE_REF SYSTEM_REPO_PATH DOMAIN PORT DATA_ROOT VAPID_EMAIL
             CONNECT_MODE LAN_CIDR GIT_NAME GIT_EMAIL SLACK_MODE SLACK_CHANNEL
             USE_ANDROID JAVA_HOME_DIR ANDROID_HOME_DIR FLUTTER_DIR BUNDLETOOL_JAR PLAY_SA_SRC
             INSTALL_UPDATER CLAUDE_AUTH)
load_answers() {
  [[ -f $ANSWERS_FILE ]] || return 0
  local k v
  while IFS='=' read -r k v; do
    [[ $k =~ ^[A-Z_]+$ ]] || continue
    printf -v "$k" '%s' "$v"
  done <"$ANSWERS_FILE"
}
save_answers() {
  (( DRY_RUN )) && { info "(dry-run) 답변 파일 저장 생략: $ANSWERS_FILE"; return 0; }
  local tmp k
  tmp="$(umask 077; mktemp "${ANSWERS_FILE}.XXXXXX")"
  {
    echo "# install_devserver.bash 답변(비밀값 없음). 직접 고쳐도 됩니다."
    for k in "${ANSWER_KEYS[@]}"; do printf '%s=%s\n' "$k" "${!k-}"; done
  } >"$tmp"
  chmod 600 "$tmp"; mv -f "$tmp" "$ANSWERS_FILE"
  ok "답변 저장: $ANSWERS_FILE"
}
need_answers() {
  [[ -n ${DOMAIN-} && -n ${REPO_URL-} ]] || die "설정값이 없습니다. 먼저 'configure' 단계를 실행하세요(--only configure)."
}

# ----- 검사 함수 -----
v_nonempty() { [[ -n $1 ]] || { warn "값을 입력하세요."; return 1; }; }
v_domain() {
  [[ $1 =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$ ]] ||
    { warn "도메인 형식이 아닙니다(예: dev.example.com, 소문자, https:// 없이)."; return 1; }
}
v_port() { [[ $1 =~ ^[0-9]+$ ]] && (( $1 >= 1024 && $1 <= 65535 )) || { warn "1024~65535 사이 숫자여야 합니다."; return 1; }; }
v_email() { [[ $1 =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || { warn "이메일 형식이 아닙니다."; return 1; }; }
v_abs() {
  [[ $1 == /* ]] || { warn "절대 경로여야 합니다."; return 1; }
  [[ $1 != *'#'* && $1 != *' '* ]] || { warn "경로에 공백이나 '#'는 쓸 수 없습니다."; return 1; }
}
v_data_root() {
  v_abs "$1" || return 1
  local p="${1%/}" proj="$SVC_HOME/project"
  if [[ $p == "$proj" || $p == "$proj"/* || $proj == "$p"/* ]]; then
    warn "DATA_ROOT는 ~/project 안이거나 그것을 포함할 수 없습니다(서버가 거부)."; return 1
  fi
}
v_cidr() {
  python3 -c 'import ipaddress,sys; ipaddress.ip_network(sys.argv[1], strict=False)' "$1" 2>/dev/null ||
    { warn "CIDR 형식이 아닙니다(예: 192.168.0.0/24)."; return 1; }
}
v_slack_channel() { [[ $1 =~ ^[CG][A-Z0-9]{6,}$ ]] || { warn "채널 이름이 아니라 ID(C로 시작, 예: C0123456789)를 입력하세요."; return 1; }; }
v_slack_token() { [[ $1 == xoxb-* ]] || { warn "봇 토큰은 xoxb- 로 시작합니다."; return 1; }; }
v_webhook() { [[ $1 == https://hooks.slack.com/* ]] || { warn "https://hooks.slack.com/... 형식이어야 합니다."; return 1; }; }
v_repo_url() { [[ $1 =~ ^(https://|git@) ]] || { warn "https://... 또는 git@... 주소여야 합니다."; return 1; }; }
v_file() { [[ -f $1 ]] || { warn "파일이 없습니다: $1"; return 1; }; }
v_dir() { [[ -d $1 ]] || { warn "폴더가 없습니다: $1"; return 1; }; }
v_file_or_dash() { [[ $1 == "-" ]] || { v_abs "$1" && v_file "$1"; }; }

# deploy/ 아래 템플릿(계정 hennylim·도메인 dev.devcarrot26.com 기준)을 이 호스트 값으로 바꾼다.
render_template() { # render_template <원본> <결과>
  local src=$1 dst=$2
  sed -e "s#/home/hennylim/.local/share/devserver#${DATA_ROOT}#g" \
      -e "s#/home/hennylim#${SVC_HOME}#g" \
      -e "s#hennylim#${SVC_USER}#g" \
      -e "s#dev\\.devcarrot26\\.com#${DOMAIN}#g" \
      -e "s#127\\.0\\.0\\.1:8720#127.0.0.1:${PORT}#g" \
      "$src" >"$dst"
}

deploy_dir() {
  # 설치본(current)의 deploy/를 우선, 없으면 이 스크립트 옆의 deploy/
  if [[ -d $INSTALL_ROOT/current/deploy ]]; then echo "$INSTALL_ROOT/current/deploy"
  else echo "$SCRIPT_DIR/deploy"; fi
}

show_file() { # 내용을 보여 준다
  printf '  %s\n' "${C_DIM}── $1 ──${C_0}"
  sed 's/^/    /' "$1"
  printf '  %s\n' "${C_DIM}────────${C_0}"
}

pause_for_human() { # 사람이 다른 곳에서 할 일을 끝낼 때까지 기다림
  (( ASSUME_YES )) && return 0
  printf '  %s' "${C_B}끝났으면 Enter를 누르세요${C_0} "
  local _x; tty_read _x
}

# =============================================================================
# 1. 사용자 설정값 입력
# =============================================================================
step_configure() {
  local n=0 total=10
  sub() { n=$((n+1)); echo; printf '%s\n' "${C_B}[설정 $n/$total] $1${C_0}"; }

  # 기본값 준비
  local def_repo def_lan
  def_repo="$(git -C "$SCRIPT_DIR" remote get-url origin 2>/dev/null || true)"
  def_lan="$(ip -o -4 route show scope link 2>/dev/null | awk '$1 ~ /\// && $1 !~ /^(169\.254|172\.17)\./ {print $1; exit}')"

  # 1) 저장소
  sub "서버 소스 저장소와 배포 버전"
  guide "저장소 주소: GitHub 저장소 페이지 → 초록색 [Code] 버튼 → HTTPS 주소 복사" \
        "  (이 스크립트가 들어 있는 저장소라면 'git remote get-url origin'의 값이 기본값입니다)" \
        "배포 버전: 'devserver-vX.Y.Z' 형식의 Git 태그. 목록 확인:" \
        "  git ls-remote --tags <저장소 주소> 'devserver-v*'" \
        "  태그가 아직 없으면 브랜치 이름(main)을 써도 됩니다."
  ask REPO_URL "저장소 주소" "${REPO_URL:-$def_repo}" v_repo_url
  local def_ref="${RELEASE_REF-}"
  if [[ -z $def_ref ]]; then
    def_ref="$(git ls-remote --tags --refs "$REPO_URL" 'devserver-v*' 2>/dev/null \
               | awk -F/ '{print $NF}' | sort -V | tail -n1 || true)"
    [[ -n $def_ref ]] || def_ref="main"
  fi
  ask RELEASE_REF "배포할 태그 또는 브랜치" "$def_ref" v_nonempty

  # 2) 도메인
  sub "접속 도메인(PUBLIC_ORIGIN)"
  guide "서버에 붙일 하위 도메인입니다(예: dev.example.com). 도메인을 산 등록기관/DNS 사업자" \
        "(가비아, Cloudflare, Route53 등)의 DNS 관리 화면에서 이 이름의 A 레코드를 만들 수" \
        "있어야 합니다. 도메인이 없으면 먼저 구입하세요. https:// 없이 이름만 입력합니다."
  ask DOMAIN "도메인" "${DOMAIN-}" v_domain

  # 3) 관리자 이메일
  sub "관리자 이메일(VAPID_SUBJECT, 웹 푸시 발신자 연락처)"
  guide "웹 푸시 서비스(브라우저 회사)가 문제 시 연락할 관리자 주소입니다. 본인이 받는" \
        "이메일 주소를 입력하면 'mailto:<주소>'로 저장됩니다."
  ask VAPID_EMAIL "관리자 이메일" "${VAPID_EMAIL-}" v_email

  # 4) git 사용자
  sub "git 커밋 작성자(이름·이메일)"
  guide "AI가 만든 커밋의 작성자로 기록됩니다. 보통 GitHub 계정의 이름과 이메일을 씁니다." \
        "GitHub 이메일 비공개를 켰다면 Settings → Emails의 '...@users.noreply.github.com' 주소."
  ask GIT_NAME  "git user.name"  "${GIT_NAME:-$(git config --global user.name 2>/dev/null || echo "$SVC_USER")}" v_nonempty
  ask GIT_EMAIL "git user.email" "${GIT_EMAIL:-$(git config --global user.email 2>/dev/null || echo "$VAPID_EMAIL")}" v_email

  # 5) 경로·포트
  sub "경로와 포트(대부분 기본값 그대로)"
  guide "SYSTEM_REPO_PATH: 서버가 '기본 프로젝트'로 등록하는 개발용 저장소 clone 위치." \
        "  실행본($INSTALL_ROOT)과 별도의 폴더여야 합니다." \
        "DATA_ROOT: DB·첨부·백업이 저장되는 폴더. ~/project 안에 두면 안 됩니다." \
        "PORT: 서버가 127.0.0.1에서만 듣는 내부 포트. 다른 프로그램과 겹치지 않으면 기본값." \
        "  겹치는지 확인: ss -ltn | grep :8720"
  ask SYSTEM_REPO_PATH "기본 프로젝트 저장소 경로" "${SYSTEM_REPO_PATH:-$SVC_HOME/project/dev-agent-claude}" v_abs
  ask DATA_ROOT "데이터 폴더(DATA_ROOT)" "${DATA_ROOT:-$SVC_HOME/.local/share/devserver}" v_data_root
  ask PORT "내부 포트" "${PORT:-8720}" v_port

  # 6) 도메인 연결 방식
  sub "외부 접속 방식"
  local wan=""
  wan="$(curl -4 -s --max-time 5 https://ifconfig.me 2>/dev/null || true)"
  guide "A. 포트포워딩 + Caddy: 공인 IP가 필요. 공유기에서 80·443을 이 PC로 포워딩, TLS는 이 PC에서 종료." \
        "B. Cloudflare Tunnel: 공인 IP가 필요 없음. 이 PC의 cloudflared가 Cloudflare로 '나가는' 연결만" \
        "   만들고, 외부 요청은 그 연결을 타고 들어옵니다. 공유기 포트포워딩·인바운드 포트도 필요 없음." \
        "   DNS에는 A 레코드(IP) 대신 '<터널ID>.cfargotunnel.com'을 가리키는 CNAME이 자동으로 생깁니다." \
        "   조건: 도메인의 네임서버가 Cloudflare일 것(Cloudflare에서 산 도메인은 이미 충족), 무료 플랜 가능." \
        "판정 방법(서비스용 공인 IP를 쓸 수 있는지):" \
        "  1) 이 PC가 인터넷에 나갈 때 쓰는 IP(ifconfig.me): ${wan:-조회 실패}" \
        "  2) 공유기 관리 화면(보통 http://192.168.0.1 또는 192.168.1.1) → 상태/인터넷 정보의 WAN IP" \
        "  두 값이 같고 공유기 포트포워딩 권한이 있으면 공인 IP를 쓸 수 있음(A 가능)." \
        "  다르거나(CGNAT/이중 NAT), 회사·학교·모바일 회선, 80·443 차단, 공유기 권한 없음 → B." \
        "  1)의 IP는 회선 사업자의 공유 주소일 수 있어 그 자체로는 서비스에 쓸 수 없습니다." \
        "none: 외부 연결을 지금 설정하지 않음(내부에서만 확인)."
  local def_mode="${CONNECT_MODE-}"
  if [[ -z $def_mode ]]; then
    if confirm "이 PC로 들어오는 서비스용 공인 IP(공유기 포트포워딩 가능)를 쓸 수 있나요?" n; then
      def_mode=A
    else
      def_mode=B
      info "공인 IP 없이 쓰는 방식 B(Cloudflare Tunnel)를 기본값으로 제안합니다."
    fi
  fi
  choose CONNECT_MODE "방식" "$def_mode" \
    A "포트포워딩 + Caddy + ufw 방화벽" \
    B "Cloudflare Tunnel(cloudflared)" \
    none "나중에 직접 설정"
  if [[ $CONNECT_MODE == A || $CONNECT_MODE == B ]]; then
    guide "방화벽에서 SSH(22)를 허용할 내부망 대역입니다. 확인: ip -o -4 addr show" \
          "  예) 192.168.0.23/24 이면 대역은 192.168.0.0/24. 자동 감지값: ${def_lan:-없음}"
    ask LAN_CIDR "SSH 허용 내부망(CIDR)" "${LAN_CIDR:-$def_lan}" v_cidr
  fi

  # 7) claude 인증 방식
  sub "claude 인증 방식"
  guide "oauth: Claude 구독(Pro/Max) 계정. 'claude setup-token'으로 장기 토큰을 발급(권장)." \
        "apikey: Anthropic Console(https://console.anthropic.com) → Settings → API Keys에서" \
        "        발급한 'sk-ant-...' 키. 사용량만큼 과금됩니다." \
        "토큰 값 자체는 뒤의 'claude_auth' 단계에서 입력받습니다(파일에만 저장)."
  choose CLAUDE_AUTH "방식" "${CLAUDE_AUTH:-oauth}" \
    oauth "CLAUDE_CODE_OAUTH_TOKEN (claude setup-token)" \
    apikey "ANTHROPIC_API_KEY"

  # 8) Slack
  sub "Slack 알림(선택)"
  guide "bot: 알림 + 스레드 답글 수신(양방향). 만드는 법:" \
        "  1) https://api.slack.com/apps → Create New App → From scratch" \
        "  2) OAuth & Permissions → Bot Token Scopes: chat:write, channels:history" \
        "     (비공개 채널이면 groups:history 추가)" \
        "  3) Install to Workspace → 'Bot User OAuth Token'(xoxb-...) 복사" \
        "  4) 알림 채널에서 /invite @앱이름" \
        "  5) 채널 이름 클릭 → About 탭 맨 아래 채널 ID(C0123456789) 복사" \
        "webhook: 알림만. 앱 설정 → Incoming Webhooks 켜기 → Add New Webhook → URL 복사" \
        "none: Slack 없이 웹 푸시만 사용" \
        "토큰/URL은 'server_init' 단계에서 입력받습니다(답변 파일에 저장하지 않음)."
  choose SLACK_MODE "Slack" "${SLACK_MODE:-none}" \
    none "사용 안 함" bot "Bot Token + 채널(양방향)" webhook "Incoming Webhook(알림 전용)"
  if [[ $SLACK_MODE == bot ]]; then
    ask SLACK_CHANNEL "채널 ID" "${SLACK_CHANNEL-}" v_slack_channel
  else
    SLACK_CHANNEL=""
  fi

  # 9) Android/Flutter
  sub "Android·Flutter 프로젝트 지원(선택)"
  guide "Android 앱 빌드·Google Play 배포를 서버에서 할 때만 y. 웹/Node 프로젝트만이면 n."
  if confirm "Android·Flutter 도구를 설정할까요?" "${USE_ANDROID:-n}"; then
    USE_ANDROID=y
    local def_java=""
    have javac && def_java="$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")"
    guide "JAVA_HOME: JDK 17 설치 폴더. 설치: sudo apt install -y openjdk-17-jdk" \
          "  확인: readlink -f \"\$(command -v javac)\" 에서 끝의 /bin/javac를 뺀 경로" \
          "ANDROID_HOME: Android SDK 폴더(Android Studio → Settings → Android SDK의 'SDK Location'," \
          "  또는 commandlinetools로 직접 설치한 폴더). 라이선스: sdkmanager --licenses" \
          "Flutter: https://docs.flutter.dev/get-started/install/linux 의 SDK를 푼 폴더(…/flutter)" \
          "bundletool: https://github.com/google/bundletool/releases 의 bundletool-all-*.jar"
    ask JAVA_HOME_DIR "JAVA_HOME" "${JAVA_HOME_DIR:-${def_java:-/usr/lib/jvm/java-17-openjdk-amd64}}" v_abs
    ask ANDROID_HOME_DIR "ANDROID_HOME" "${ANDROID_HOME_DIR:-$SVC_HOME/android-sdk}" v_abs
    ask FLUTTER_DIR "Flutter SDK 폴더(없으면 Enter)" "${FLUTTER_DIR:-$SVC_HOME/sdk/flutter}" v_abs
    ask BUNDLETOOL_JAR "bundletool JAR 경로(없으면 '-')" "${BUNDLETOOL_JAR:--}" v_file_or_dash
    [[ $BUNDLETOOL_JAR == "-" ]] && BUNDLETOOL_JAR=""
    guide "Google Play 서비스 계정 키(JSON). 받는 법:" \
          "  1) Google Cloud Console(https://console.cloud.google.com) → 프로젝트 선택 →" \
          "     'Google Play Android Developer API' 사용 설정" \
          "  2) IAM 및 관리자 → 서비스 계정 → 만들기 → 키 → 키 추가 → JSON → 파일 다운로드" \
          "  3) Play Console → 사용자 및 권한 → 서비스 계정 이메일 초대 → 앱 권한(릴리스) 부여" \
          "  내려받은 JSON 경로를 입력하면 ~/.config/devserver/keys/ 로 복사합니다(600)." \
          "  지금 없으면 '-' (나중에 웹 화면이나 이 단계를 다시 실행해 등록)."
    ask PLAY_SA_SRC "서비스 계정 JSON 경로(없으면 '-')" "${PLAY_SA_SRC:--}" v_file_or_dash
    [[ $PLAY_SA_SRC == "-" ]] && PLAY_SA_SRC=""
  else
    USE_ANDROID=n; JAVA_HOME_DIR=""; ANDROID_HOME_DIR=""; FLUTTER_DIR=""; BUNDLETOOL_JAR=""; PLAY_SA_SRC=""
  fi

  # 10) updater
  sub "업데이트·감시 프로세스(선택)"
  guide "설치하면 웹의 '반영 승인'으로 새 버전 빌드·전환·롤백이 자동으로 되고, 서버가 3분 이상" \
        "멈추면 Slack으로 알립니다. 설치하지 않으면 업데이트는 수동(15 8.1절)입니다." \
        "root 소유로 /usr/local/lib/devserver-updater 와 polkit 규칙을 설치합니다."
  if confirm "업데이트·감시 프로세스를 설치할까요?" "${INSTALL_UPDATER:-y}"; then INSTALL_UPDATER=y; else INSTALL_UPDATER=n; fi

  echo; hr
  printf '%s\n' "${C_B}설정 요약${C_0}"
  local k
  for k in "${ANSWER_KEYS[@]}"; do [[ -n ${!k-} ]] && printf '    %-18s %s\n' "$k" "${!k}"; done
  hr
  confirm "이 값으로 저장할까요?" y || { warn "다시 입력합니다."; step_configure; return; }
  save_answers
}

# =============================================================================
# 2. OS 패키지
# =============================================================================
node_major() { have node && node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || echo 0; }

step_os_packages() {
  local pkgs=(git gh bubblewrap rsync curl openssl util-linux build-essential unattended-upgrades polkitd python3)
  case ${CONNECT_MODE-} in A) pkgs+=(ufw caddy) ;; B) pkgs+=(ufw) ;; esac
  info "apt 패키지: ${pkgs[*]}"
  run sudo apt-get update
  run sudo apt-get install -y "${pkgs[@]}"

  if (( $(node_major) < 22 )); then
    warn "Node.js 22 이상이 필요합니다(현재: $(have node && node -v || echo 없음))."
    guide "NodeSource 공식 설치 스크립트로 22.x를 설치합니다(https://github.com/nodesource/distributions)." \
          "스크립트를 내려받아 보여 준 뒤 실행 여부를 묻습니다."
    local ns="$WORK_TMP/nodesource_setup_22.sh"
    run curl -fsSL https://deb.nodesource.com/setup_22.x -o "$ns"
    if (( ! DRY_RUN )); then
      info "내려받은 스크립트: $ns (전체 확인: less $ns)"
      head -n 30 "$ns" | sed 's/^/    /'
    fi
    if confirm "이 스크립트를 sudo로 실행하고 nodejs를 설치할까요?" y; then
      run sudo bash "$ns"
      run sudo apt-get install -y nodejs
    else
      warn "Node.js 22를 직접 설치한 뒤 이 단계를 다시 실행하세요."
      return 1
    fi
  fi
  (( DRY_RUN )) || [[ -x /usr/bin/node ]] || die "/usr/bin/node가 없습니다. systemd unit은 /usr/bin/node를 씁니다."
  ok "node $(node -v 2>/dev/null || echo '?')"

  if confirm "보안 업데이트 자동 적용(unattended-upgrades)을 설정할까요?" y; then
    run sudo dpkg-reconfigure -plow unattended-upgrades
  fi
  if confirm "절전/최대 절전을 끌까요(서버 상시 동작에 필요)?" y; then
    run sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
  fi
  run sudo timedatectl set-ntp true
  if confirm "journal 용량을 500MB/30일로 제한할까요?" y; then
    run sudo mkdir -p /etc/systemd/journald.conf.d
    run_sh "printf '[Journal]\nSystemMaxUse=500M\nMaxRetentionSec=30day\n' | sudo tee /etc/systemd/journald.conf.d/devserver.conf >/dev/null"
    run sudo systemctl restart systemd-journald
  fi
  if (( ! DRY_RUN )); then
    local ntp; ntp="$(timedatectl show -p NTPSynchronized --value 2>/dev/null || echo '?')"
    [[ $ntp == yes ]] && ok "시각 동기화: yes" || warn "시각 동기화가 아직 'yes'가 아닙니다(TOTP는 30초 이상 틀리면 실패). 잠시 뒤 다시 확인: timedatectl"
  fi
}

# =============================================================================
# 3. 샌드박스
# =============================================================================
bwrap_test() {
  bwrap --unshare-user --unshare-pid --die-with-parent --cap-drop ALL \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --proc /proc --dev /dev --tmpfs /tmp /usr/bin/true
}
step_sandbox() {
  have bwrap || die "bwrap이 없습니다. os_packages 단계를 먼저 실행하세요."
  info "kernel.apparmor_restrict_unprivileged_userns = $(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo '없음')"
  (( DRY_RUN )) && { info "(dry-run) bwrap 시험 생략"; return 0; }
  if bwrap_test 2>"$WORK_TMP/bwrap.err"; then ok "bwrap 샌드박스 OK"; return 0; fi
  warn "bwrap 실패: $(head -n1 "$WORK_TMP/bwrap.err")"
  local prof
  prof="$(ls /etc/apparmor.d/ 2>/dev/null | grep -m1 bwrap || true)"
  if [[ -n $prof ]]; then
    info "AppArmor 프로필 발견: $prof → 다시 읽습니다."
    run sudo apparmor_parser -r "/etc/apparmor.d/$prof"
  else
    guide "bwrap용 AppArmor 프로필이 없습니다. apparmor-profiles 패키지를 설치합니다." \
          "(시스템 전체 제한 sysctl을 끄는 방법은 쓰지 않습니다.)"
    run sudo apt-get install -y apparmor-profiles
    prof="$(ls /etc/apparmor.d/ 2>/dev/null | grep -m1 bwrap || true)"
    [[ -n $prof ]] && run sudo apparmor_parser -r "/etc/apparmor.d/$prof"
  fi
  bwrap_test 2>/dev/null && ok "bwrap 샌드박스 OK" || die "bwrap이 여전히 실패합니다. spec/operations/15-deployment-migration.md 5.2절을 확인하세요."
}

# =============================================================================
# 4. 도구
# =============================================================================
step_tools() {
  if [[ -x $SVC_HOME/.local/bin/claude ]]; then
    ok "claude 설치됨: $("$SVC_HOME/.local/bin/claude" --version 2>/dev/null || echo '?')"
  else
    local f="$WORK_TMP/claude-install.sh"
    guide "공식 설치 스크립트(https://claude.ai/install.sh)로 ~/.local/bin/claude 에 설치합니다." \
          "npm 전역 설치나 다른 경로는 샌드박스 마운트 규칙과 맞지 않으니 쓰지 마세요."
    run curl -fsSL https://claude.ai/install.sh -o "$f"
    (( DRY_RUN )) || { info "내려받은 스크립트: $f (전체 확인: less $f)"; head -n 20 "$f" | sed 's/^/    /'; }
    confirm "claude 설치 스크립트를 실행할까요?" y || { warn "건너뜀. 나중에 직접 설치하세요."; return 1; }
    run bash "$f"
  fi
  # 대화형 claude의 자동 업데이트 끄기(버전은 15 8.3절로만 올림)
  local st="$SVC_HOME/.claude/settings.json"
  if confirm "~/.claude/settings.json에 DISABLE_AUTOUPDATER=1을 넣을까요(권장)?" y; then
    if (( ! DRY_RUN )); then
      mkdir -p "$SVC_HOME/.claude"
      python3 - "$st" <<'PY'
import json, os, sys
p = sys.argv[1]
d = {}
if os.path.exists(p):
    with open(p) as f:
        d = json.load(f)
d.setdefault("env", {})["DISABLE_AUTOUPDATER"] = "1"
with open(p, "w") as f:
    json.dump(d, f, indent=2, ensure_ascii=False)
    f.write("\n")
PY
      ok "갱신: $st"
    fi
  fi

  if [[ ${USE_ANDROID-n} == y ]]; then
    info "Android·Flutter 도구 확인(설치는 사람이 직접 — 라이선스 동의 필요)"
    [[ -x $JAVA_HOME_DIR/bin/javac ]] && ok "JDK: $JAVA_HOME_DIR" || {
      warn "JDK 없음: $JAVA_HOME_DIR"
      confirm "openjdk-17-jdk를 apt로 설치할까요?" y && run sudo apt-get install -y openjdk-17-jdk; }
    [[ -d $ANDROID_HOME_DIR ]] && ok "Android SDK: $ANDROID_HOME_DIR" ||
      guide "Android SDK가 없습니다: $ANDROID_HOME_DIR" \
            "  https://developer.android.com/studio#command-line-tools-only 에서 commandlinetools를 받아" \
            "  $ANDROID_HOME_DIR/cmdline-tools/latest 에 풀고: sdkmanager --licenses; sdkmanager 'platform-tools'"
    [[ -x $FLUTTER_DIR/bin/flutter ]] && ok "Flutter: $FLUTTER_DIR" ||
      guide "Flutter SDK가 없습니다: $FLUTTER_DIR (Flutter 프로젝트가 없으면 무시)" \
            "  https://docs.flutter.dev/get-started/install/linux → 압축을 $FLUTTER_DIR 로 풀고 flutter doctor"
    [[ -z $BUNDLETOOL_JAR || -f $BUNDLETOOL_JAR ]] || warn "bundletool JAR 없음: $BUNDLETOOL_JAR"
  fi
}

# =============================================================================
# 5. GitHub
# =============================================================================
step_github() {
  if gh auth status >/dev/null 2>&1; then
    ok "gh 로그인 상태"
  else
    guide "다음 질문에 이렇게 답하세요: GitHub.com → HTTPS → Authenticate Git: Yes → Login with a web browser" \
          "화면에 나온 8자리 코드를 브라우저(https://github.com/login/device)에 입력합니다." \
          "이 PC에 브라우저가 없으면 다른 기기에서 그 주소를 열어도 됩니다."
    run gh auth login --hostname github.com --git-protocol https --web
  fi
  run gh auth setup-git
  run git config --global user.name "$GIT_NAME"
  run git config --global user.email "$GIT_EMAIL"
  if (( ! DRY_RUN )); then
    if GIT_TERMINAL_PROMPT=0 git ls-remote "$REPO_URL" HEAD >/dev/null 2>&1; then
      ok "저장소 접근 확인: $REPO_URL"
    else
      die "저장소에 접근할 수 없습니다: $REPO_URL (주소·권한·gh 로그인 계정을 확인하세요)"
    fi
  fi
}

# =============================================================================
# 6. 서버 설치
# =============================================================================
step_server_install() {
  need_answers
  local rel="$INSTALL_ROOT/releases/$RELEASE_REF"
  run mkdir -p "$INSTALL_ROOT/releases"
  if [[ -d $rel/.git ]]; then
    info "이미 받은 릴리스: $rel"
  else
    run git clone --depth 1 --branch "$RELEASE_REF" "$REPO_URL" "$rel"
  fi
  info "의존성 설치와 빌드(수 분 걸릴 수 있습니다)"
  run_sh "cd $(printf '%q' "$rel") && npm ci && npm run build"
  run ln -sfn "$rel" "$INSTALL_ROOT/current"
  run sudo ln -sfn "$INSTALL_ROOT/current/apps/server/bin/devserver" /usr/local/bin/devserver

  if [[ -d $SYSTEM_REPO_PATH/.git ]]; then
    ok "기본 프로젝트 저장소 있음: $SYSTEM_REPO_PATH ($(git -C "$SYSTEM_REPO_PATH" branch --show-current 2>/dev/null))"
  else
    info "기본 프로젝트(개발용) 저장소를 실행본과 별도로 clone합니다."
    run mkdir -p "$(dirname "$SYSTEM_REPO_PATH")"
    run git clone "$REPO_URL" "$SYSTEM_REPO_PATH"
  fi
}

# =============================================================================
# 7. devserver init + 선택 값
# =============================================================================
step_server_init() {
  need_answers
  local envf="$CONFIG_DIR/server.env"
  have devserver || (( DRY_RUN )) || die "devserver 명령이 없습니다. server_install 단계를 먼저 실행하세요."
  run devserver init --origin "https://$DOMAIN/" --repo "$SYSTEM_REPO_PATH" --port "$PORT" \
    --subject "mailto:$VAPID_EMAIL" --data-root "$DATA_ROOT"

  # init은 기존 server.env를 덮어쓰지 않으므로, 답변 값을 다시 맞춘다.
  info "server.env에 설정값 반영: $envf"
  env_set "$envf" PORT "$PORT"
  env_set "$envf" DATA_ROOT "$DATA_ROOT"
  env_set "$envf" PUBLIC_ORIGIN "https://$DOMAIN/"
  env_set "$envf" VAPID_SUBJECT "mailto:$VAPID_EMAIL"
  env_set "$envf" SYSTEM_REPO_PATH "$SYSTEM_REPO_PATH"
  if [[ ${CONNECT_MODE-} == B ]]; then
    env_set "$envf" CLIENT_IP_HEADER cf-connecting-ip
  else
    env_set "$envf" CLIENT_IP_HEADER x-forwarded-for
  fi

  # Slack
  case ${SLACK_MODE-none} in
    bot)
      if [[ -n $(env_get "$envf" SLACK_BOT_TOKEN) ]] && ! confirm "SLACK_BOT_TOKEN이 이미 있습니다. 바꿀까요?" n; then :; else
        guide "Slack 앱 → OAuth & Permissions → 'Bot User OAuth Token'(xoxb-...)"
        local tok; ask_secret tok "Slack Bot Token" v_slack_token
        env_set "$envf" SLACK_BOT_TOKEN "$tok"
        if (( ! DRY_RUN )) && confirm "Slack에 시험 메시지를 보내 볼까요?" y; then
          local res
          res="$(curl -s -X POST https://slack.com/api/chat.postMessage \
                 -H "Authorization: Bearer $tok" -H 'Content-Type: application/json; charset=utf-8' \
                 --data "{\"channel\":\"$SLACK_CHANNEL\",\"text\":\"devserver 설치 연결 시험\"}")"
          [[ $res == *'"ok":true'* ]] && ok "Slack 전송 성공" ||
            warn "Slack 전송 실패: $(sed -E 's/.*"error":"([^"]+)".*/\1/' <<<"$res") (not_in_channel이면 /invite @앱이름, invalid_auth면 토큰 확인)"
        fi
        unset tok
      fi
      env_set "$envf" SLACK_CHANNEL "$SLACK_CHANNEL"
      ;;
    webhook)
      if [[ -n $(env_get "$envf" SLACK_WEBHOOK_URL) ]] && ! confirm "SLACK_WEBHOOK_URL이 이미 있습니다. 바꿀까요?" n; then :; else
        guide "Slack 앱 → Incoming Webhooks → 'Webhook URL'(https://hooks.slack.com/services/...)"
        local wh; ask_secret wh "Webhook URL" v_webhook
        env_set "$envf" SLACK_WEBHOOK_URL "$wh"
        unset wh
      fi
      ;;
  esac

  # Android 관련
  if [[ ${USE_ANDROID-n} == y ]]; then
    [[ -n ${BUNDLETOOL_JAR-} ]] && env_set "$envf" BUNDLETOOL_JAR "$BUNDLETOOL_JAR"
    if [[ -n ${PLAY_SA_SRC-} ]]; then
      local dst="$CONFIG_DIR/keys/play-service-account.json"
      run install -d -m 700 "$CONFIG_DIR/keys"
      run install -m 600 "$PLAY_SA_SRC" "$dst"
      env_set "$envf" PLAY_SERVICE_ACCOUNT_FILE "$dst"
      ok "Play 서비스 계정 키 복사: $dst (원본 $PLAY_SA_SRC 는 지우거나 안전하게 보관하세요)"
    fi
  fi

  if (( ! DRY_RUN )); then
    stat -c '    %a %n' "$CONFIG_DIR" "$CONFIG_DIR"/server.env "$CONFIG_DIR"/master.key 2>/dev/null || true
  fi
}

# =============================================================================
# 8. claude 인증
# =============================================================================
step_claude_auth() {
  need_answers
  local f="$CONFIG_DIR/claude.env" key tok
  if [[ ${CLAUDE_AUTH:-oauth} == apikey ]]; then
    key=ANTHROPIC_API_KEY
    guide "https://console.anthropic.com → Settings → API Keys → Create Key → 'sk-ant-...' 복사" \
          "(키는 만들 때 한 번만 보입니다)"
  else
    key=CLAUDE_CODE_OAUTH_TOKEN
    guide "다른 터미널(또는 아래 안내 후 이 터미널)에서 다음을 실행합니다:" \
          "  claude setup-token" \
          "브라우저 인증을 마치면 'sk-ant-oat01-...' 형태의 토큰이 출력됩니다. 그 값을 복사해 붙여 넣으세요." \
          "토큰을 명령 인자나 echo로 넣지 마세요(셸 기록에 남습니다)."
    if confirm "지금 이 터미널에서 'claude setup-token'을 실행할까요?" y; then
      run "$SVC_HOME/.local/bin/claude" setup-token || warn "setup-token이 실패했습니다. 직접 실행 후 토큰을 붙여 넣으세요."
    fi
  fi
  if [[ -n $(env_get "$f" "$key") ]] && ! confirm "$key가 이미 claude.env에 있습니다. 바꿀까요?" n; then
    ok "기존 claude.env 유지"; return 0
  fi
  ask_secret tok "$key"
  (( DRY_RUN )) || { [[ -f $f ]] || install -m 600 /dev/null "$f"; }
  env_set "$f" "$key" "$tok"
  unset tok
  ok "저장: $f (600)"
}

# =============================================================================
# 9. 점검
# =============================================================================
step_check() {
  warn "devserver check는 실제 토큰으로 claude를 1회 호출합니다(사용량이 조금 소모됩니다)."
  confirm "점검을 실행할까요?" y || return 0
  if ! run devserver check; then
    err "실패 항목이 있습니다. 위 사유를 해결하고 '--only check'로 다시 점검하세요."
    guide "흔한 원인: gh 미로그인(github 단계), claude 토큰 오류(claude_auth 단계)," \
          "  파일 권한(chmod 700 ~/.config/devserver; chmod 600 ~/.config/devserver/*.env)," \
          "  샌드박스(sandbox 단계)."
    return 1
  fi
}

# =============================================================================
# 10. systemd 서비스
# =============================================================================
build_service_path() {
  local p="$SVC_HOME/.local/bin"
  if [[ ${USE_ANDROID-n} == y ]]; then
    [[ -n ${FLUTTER_DIR-} ]] && p+=":$FLUTTER_DIR/bin"
    p+=":$ANDROID_HOME_DIR/platform-tools"
  fi
  echo "$p:/usr/local/bin:/usr/bin:/bin"
}
step_service() {
  need_answers
  local src out
  src="$(deploy_dir)/devserver.service"
  out="$WORK_TMP/devserver.service"
  [[ -f $src ]] || die "템플릿이 없습니다: $src"
  render_template "$src" "$out"
  sed -i -e "s#^WorkingDirectory=.*#WorkingDirectory=${INSTALL_ROOT}/current#" \
         -e "s#^Environment=PATH=.*#Environment=PATH=$(build_service_path)#" "$out"
  if [[ ${USE_ANDROID-n} == y ]]; then
    sed -i -e "s#^Environment=JAVA_HOME=.*#Environment=JAVA_HOME=${JAVA_HOME_DIR}#" \
           -e "s#^Environment=ANDROID_HOME=.*#Environment=ANDROID_HOME=${ANDROID_HOME_DIR}#" \
           -e "s#^Environment=ANDROID_SDK_ROOT=.*#Environment=ANDROID_SDK_ROOT=${ANDROID_HOME_DIR}#" "$out"
  else
    sed -i -e '/^Environment=JAVA_HOME=/d' -e '/^Environment=ANDROID_/d' "$out"
  fi
  show_file "$out"
  confirm "이 내용으로 /etc/systemd/system/devserver.service를 설치하고 시작할까요?" y || return 1
  run sudo install -m 644 "$out" /etc/systemd/system/devserver.service
  run sudo systemctl daemon-reload
  run sudo systemctl enable --now devserver
  (( DRY_RUN )) && return 0

  info "/healthz 응답을 기다립니다(최대 60초)"
  local i
  for i in $(seq 1 30); do
    if curl -fsS -H "Host: $DOMAIN" "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
      ok "devserver 동작 중(http://127.0.0.1:$PORT/healthz → ok)"
      ss -ltn 2>/dev/null | grep ":$PORT " | sed 's/^/    /' || true
      return 0
    fi
    sleep 2
  done
  err "60초 안에 응답이 없습니다. 로그:"
  journalctl -u devserver -n 40 --no-pager | sed 's/^/    /' || true
  guide "샌드박스 점검이 서비스 안에서만 실패하면 unit의 PrivateTmp·ProtectSystem만 해제해 보세요" \
        "(NoNewPrivileges·InaccessiblePaths는 해제하지 않음)."
  return 1
}

# =============================================================================
# 11. 도메인
# =============================================================================
# 방화벽: 들어오는 연결 기본 차단, SSH는 내부망만. 인자 1이면 80·443도 허용(방식 A).
apply_ufw() {
  local web=$1
  [[ -n ${LAN_CIDR-} ]] || { warn "LAN_CIDR가 없습니다(configure에서 입력). 방화벽 설정을 건너뜁니다."; return 0; }
  if [[ -n ${SSH_CONNECTION-} ]]; then
    local cip=${SSH_CONNECTION%% *}
    if python3 -c 'import ipaddress,sys; sys.exit(0 if ipaddress.ip_address(sys.argv[1]) in ipaddress.ip_network(sys.argv[2],strict=False) else 1)' "$cip" "$LAN_CIDR" 2>/dev/null; then
      ok "현재 SSH 접속 주소 $cip 는 허용 대역 $LAN_CIDR 안입니다."
    else
      warn "현재 SSH 접속 주소 $cip 가 허용 대역 $LAN_CIDR 밖입니다. 계속하면 접속이 끊길 수 있습니다!"
      confirm "그래도 방화벽을 적용할까요?" n || return 1
    fi
  fi
  local desc="기본 차단, SSH는 $LAN_CIDR만"
  (( web )) && desc+=", 80·443 허용" || desc+=", 웹 포트도 열지 않음(터널은 나가는 연결만 사용)"
  confirm "ufw 규칙($desc)을 적용할까요?" y || return 0
  run sudo ufw default deny incoming
  run sudo ufw default allow outgoing
  run sudo ufw allow from "$LAN_CIDR" to any port 22 proto tcp
  if (( web )); then
    run sudo ufw allow 80/tcp
    run sudo ufw allow 443/tcp
  elif (( ! DRY_RUN )) && sudo ufw status 2>/dev/null | grep -qE '^(80|443)/tcp'; then
    confirm "기존 ufw의 80·443 허용 규칙을 지울까요?" y && { run sudo ufw delete allow 80/tcp; run sudo ufw delete allow 443/tcp; }
  fi
  run sudo ufw --force enable
}

domain_mode_a() {
  local pub; pub="$(curl -4 -s --max-time 5 https://ifconfig.me 2>/dev/null || echo '<공인 IP>')"
  echo
  printf '%s\n' "${C_B}[A-1] DNS 레코드 (사람)${C_0}"
  guide "DNS 사업자 관리 화면 → 레코드 추가:" \
        "  유형 A, 이름 '${DOMAIN%%.*}'(또는 전체 '${DOMAIN}'), 값 ${pub}, TTL 300" \
        "  AAAA는 외부에서 IPv6로 80·443에 도달할 수 있을 때만 추가(잘못되면 인증서 발급 실패)." \
        "  CAA 레코드가 있으면 letsencrypt.org 를 허용하세요." \
        "  반영 확인: dig +short ${DOMAIN}"
  pause_for_human
  printf '%s\n' "${C_B}[A-2] 공유기 포트포워딩 (사람)${C_0}"
  local lanip; lanip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="src"){print $(i+1); exit}}')"
  guide "공유기 관리 화면(보통 http://192.168.0.1 / 192.168.1.1, 로그인 정보는 공유기 뒷면 스티커):" \
        "  1) DHCP 고정 할당(주소 예약): 이 PC(${lanip:-내부 IP}) MAC에 IP 고정" \
        "     MAC 확인: ip link show | grep -A1 'state UP'" \
        "  2) 포트포워드: TCP 80 → ${lanip:-내부 IP}:80, TCP 443 → ${lanip:-내부 IP}:443" \
        "  ${PORT}번은 포워딩하지 마세요."
  pause_for_human

  printf '%s\n' "${C_B}[A-3] 방화벽(ufw)${C_0}"
  apply_ufw 1 || return 1

  printf '%s\n' "${C_B}[A-4] Caddy(HTTPS 역방향 프록시)${C_0}"
  local out="$WORK_TMP/Caddyfile"
  render_template "$(deploy_dir)/Caddyfile.example" "$out"
  show_file "$out"
  confirm "/etc/caddy/Caddyfile을 이 내용으로 바꿀까요(기존 파일은 .bak-시각으로 보관)?" y || return 1
  run_sh "[ -f /etc/caddy/Caddyfile ] && sudo cp -a /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-$(date +%Y%m%d%H%M%S) || true"
  run sudo install -m 644 "$out" /etc/caddy/Caddyfile
  run sudo caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile
  run sudo systemctl enable caddy
  run sudo systemctl restart caddy      # admin off 이므로 reload 불가

  (( DRY_RUN )) && return 0
  info "인증서 발급과 외부 접속을 확인합니다(DNS 반영 전이면 실패할 수 있음)"
  local i
  for i in $(seq 1 12); do
    if curl -fsS --max-time 10 "https://$DOMAIN/healthz" >/dev/null 2>&1; then
      ok "https://$DOMAIN/healthz → ok"; return 0
    fi
    sleep 5
  done
  warn "아직 https://$DOMAIN 에 접속되지 않습니다. 확인:"
  guide "dig +short $DOMAIN   # 공인 IP ${pub} 가 나와야 함" \
        "journalctl -u caddy -n 50 --no-pager   # 'certificate obtained' 확인" \
        "내부망에서만 안 되면 공유기의 NAT loopback 미지원: 휴대전화 데이터로 확인하거나" \
        "공유기 DNS에 $DOMAIN → 이 PC 내부 IP를 등록하세요." \
        "해결 후 '--only domain'으로 다시 실행할 수 있습니다."
}

domain_mode_b() {
  printf '%s\n' "${C_B}[B-1] Cloudflare에 도메인 추가 (사람)${C_0}"
  local apex; apex="$(awk -F. '{print $(NF-1)"."$NF}' <<<"$DOMAIN")"
  guide "공인 IP는 필요 없습니다. 이 단계에서 '${DOMAIN}'의 A 레코드를 만들지 마세요." \
        "  (B-3에서 cloudflared가 '${DOMAIN%%.*}' → <터널ID>.cfargotunnel.com CNAME을 자동으로 만듭니다)" \
        "▷ 도메인을 Cloudflare Registrar에서 샀다면: 네임서버가 이미 Cloudflare이고 사이트도 등록돼 있습니다." \
        "   1)·3)·4)는 건너뛰고, 대시보드 → '${apex}' → DNS → Records에서 2)의 '${DOMAIN%%.*}' 레코드 정리만 하면 됩니다." \
        "▷ 다른 등록기관에서 샀다면 아래를 모두 진행합니다." \
        "1) https://dash.cloudflare.com 가입/로그인 → Add a domain(또는 'Onboard a domain') → '${apex}' → Free 플랜" \
        "2) Cloudflare가 기존 DNS 레코드를 가져옵니다. 메일(MX·TXT) 등 쓰던 레코드가 모두 있는지 확인하고," \
        "   '${DOMAIN%%.*}' 이름의 기존 A/AAAA/CNAME 레코드가 있으면 지웁니다(있으면 B-3의 CNAME 생성이 실패)." \
        "3) Cloudflare가 알려 준 네임서버 2개(…ns.cloudflare.com)를 복사 →" \
        "   도메인을 산 등록기관(가비아, 후이즈, Namecheap 등) 관리 화면 → 네임서버 설정 → 그 2개로 교체" \
        "4) Cloudflare 화면에 'Active'가 뜰 때까지 기다립니다(수 분~최대 24시간)." \
        "   확인: dig +short NS ${apex}  → ...ns.cloudflare.com 이 나오면 완료"
  pause_for_human

  printf '%s\n' "${C_B}[B-2] cloudflared 설치${C_0}"
  if ! have cloudflared; then
    run sudo mkdir -p --mode=0755 /usr/share/keyrings
    run_sh "curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null"
    run_sh "echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' | sudo tee /etc/apt/sources.list.d/cloudflared.list >/dev/null"
    run sudo apt-get update
    run sudo apt-get install -y cloudflared
  else
    ok "cloudflared 설치됨"
  fi

  printf '%s\n' "${C_B}[B-3] 터널 만들기${C_0}"
  if [[ ! -f $SVC_HOME/.cloudflared/cert.pem ]]; then
    guide "출력되는 URL을 브라우저로 열고 '${apex}'를 선택해 승인합니다."
    run cloudflared tunnel login
  fi
  local tid=""
  (( DRY_RUN )) || tid="$(cloudflared tunnel list -o json 2>/dev/null | python3 -c 'import json,sys
for t in json.load(sys.stdin) or []:
    if t.get("name")=="devserver": print(t["id"]); break' 2>/dev/null || true)"
  if [[ -z $tid ]]; then
    run cloudflared tunnel create devserver
    (( DRY_RUN )) || tid="$(cloudflared tunnel list -o json | python3 -c 'import json,sys
for t in json.load(sys.stdin) or []:
    if t.get("name")=="devserver": print(t["id"]); break')"
  fi
  (( DRY_RUN )) && tid="<터널 ID>"
  [[ -n $tid ]] || die "터널 ID를 찾지 못했습니다(cloudflared tunnel list 확인)."
  ok "터널 ID: $tid"
  # 기존 터널을 재사용하면 인증 JSON이 이 호스트에 없을 수 있음(tunnel create 때만 생성됨)
  if (( ! DRY_RUN )) && [[ ! -f $SVC_HOME/.cloudflared/${tid}.json ]]; then
    warn "터널 인증 파일이 없습니다: $SVC_HOME/.cloudflared/${tid}.json (다른 곳에서 만든 터널)"
    run cloudflared tunnel token --cred-file "$SVC_HOME/.cloudflared/${tid}.json" devserver >/dev/null \
      || die "터널 인증 파일을 받지 못했습니다(cloudflared tunnel token --cred-file 확인)."
    ok "터널 인증 파일을 다시 받았습니다."
  fi
  # 다른 기기의 커넥터가 남아 있으면 요청이 나뉘어 간헐적으로 404가 남
  local conns=""
  (( DRY_RUN )) || conns="$(cloudflared tunnel list -o json 2>/dev/null | python3 -c 'import json,sys
for t in json.load(sys.stdin) or []:
    if t.get("name")=="devserver": print(len(t.get("connections") or [])); break' 2>/dev/null || true)"
  if [[ -n $conns && $conns != 0 ]] && ! systemctl is-active cloudflared >/dev/null 2>&1; then
    warn "이 터널에 이미 다른 커넥터가 연결되어 있습니다(cloudflared tunnel info devserver 확인)."
    guide "그 기기의 cloudflared를 끄지 않으면 요청이 나뉘어 '${DOMAIN}'이 간헐적으로 404를 냅니다." \
          "  그 기기에서: sudo systemctl disable --now cloudflared"
    pause_for_human
  fi
  if ! run cloudflared tunnel route dns devserver "$DOMAIN"; then
    warn "DNS 레코드(CNAME) 생성에 실패했습니다."
    guide "Cloudflare 대시보드 → ${apex} → DNS → Records 에서 '${DOMAIN%%.*}' 레코드를 확인합니다." \
          "  이미 같은 이름의 A/AAAA/CNAME이 있으면 지우고 '--only domain'으로 다시 실행하거나," \
          "  직접 추가: 유형 CNAME, 이름 '${DOMAIN%%.*}', 대상 '${tid}.cfargotunnel.com', 프록시(주황 구름) 켜기"
    pause_for_human
  fi

  printf '%s\n' "${C_B}[B-4] 서비스 등록${C_0}"
  local cfg="$WORK_TMP/cloudflared-config.yml"
  cat >"$cfg" <<EOF
tunnel: ${tid}
credentials-file: /etc/cloudflared/${tid}.json
ingress:
  - hostname: ${DOMAIN}
    service: http://127.0.0.1:${PORT}
  - service: http_status:404
EOF
  show_file "$cfg"
  confirm "이 설정으로 cloudflared 서비스를 등록할까요?" y || return 1
  run sudo install -d -m 755 /etc/cloudflared
  run sudo install -m 600 "$SVC_HOME/.cloudflared/${tid}.json" /etc/cloudflared/
  run sudo install -m 644 "$cfg" /etc/cloudflared/config.yml
  run sudo cloudflared service install || true
  run sudo systemctl enable --now cloudflared
  if systemctl is-active caddy >/dev/null 2>&1; then
    confirm "방식 B에서는 Caddy가 필요 없습니다. caddy를 끌까요?" y && run sudo systemctl disable --now caddy
  fi
  printf '%s\n' "${C_B}[B-4a] 방화벽(ufw) — 인바운드 포트를 하나도 열지 않음${C_0}"
  apply_ufw 0 || return 1
  run sudo systemctl restart devserver   # CLIENT_IP_HEADER=cf-connecting-ip 반영

  printf '%s\n' "${C_B}[B-5] Cloudflare 보안 설정 (사람)${C_0}"
  guide "Cloudflare 대시보드 → ${apex}:" \
        "  SSL/TLS → Edge Certificates: Always Use HTTPS 켜기, Minimum TLS Version 1.2, HSTS(max-age 31536000)" \
        "  Caching → Cache Rules: URI Path가 /api/ 로 시작하면 Bypass cache"
  pause_for_human
  (( DRY_RUN )) && return 0
  curl -fsS --max-time 15 "https://$DOMAIN/healthz" >/dev/null 2>&1 && ok "https://$DOMAIN/healthz → ok" ||
    warn "아직 접속되지 않습니다. 'journalctl -u cloudflared -n 50' 확인 후 '--only domain'으로 다시 실행하세요."
}

step_domain() {
  need_answers
  case ${CONNECT_MODE-none} in
    A) domain_mode_a ;;
    B) domain_mode_b ;;
    *) info "외부 연결 설정을 건너뜁니다(configure에서 none 선택). 나중에 spec 15 6절을 따르세요." ;;
  esac
}

# =============================================================================
# 12. updater
# =============================================================================
step_updater() {
  need_answers
  [[ ${INSTALL_UPDATER-n} == y ]] || { info "설치하지 않음(configure에서 n 선택). 업데이트는 수동입니다."; return 0; }
  local d; d="$(deploy_dir)"
  local u
  for u in devserver-updater.service devserver-updater.path devserver-monitor.service devserver-monitor.timer 49-devserver-updater.rules; do
    render_template "$d/$u" "$WORK_TMP/$u"
  done
  show_file "$WORK_TMP/49-devserver-updater.rules"
  show_file "$WORK_TMP/devserver-updater.path"
  info "실행 파일 원본: $d/updater/*.js (root로 설치되므로 내용을 직접 읽어 보세요)"
  confirm "updater·monitor 실행 파일, unit, polkit 규칙을 설치할까요?" y || return 1
  run sudo install -d -o root -g root -m 755 /usr/local/lib/devserver-updater
  run_sh "sudo install -o root -g root -m 644 $(printf '%q' "$d")/updater/*.js /usr/local/lib/devserver-updater/"
  run sudo install -o root -g root -m 644 "$WORK_TMP/devserver-updater.service" "$WORK_TMP/devserver-updater.path" \
    "$WORK_TMP/devserver-monitor.service" "$WORK_TMP/devserver-monitor.timer" /etc/systemd/system/
  run sudo install -o root -g root -m 644 "$WORK_TMP/49-devserver-updater.rules" /etc/polkit-1/rules.d/
  run sudo systemctl daemon-reload
  run sudo systemctl enable --now devserver-updater.path devserver-monitor.timer
  (( DRY_RUN )) && return 0
  systemctl is-active devserver-updater.path devserver-monitor.timer | sed 's/^/    /' || true
  info "sudo 없이 devserver 재시작이 되는지 확인합니다."
  if systemctl restart devserver --no-ask-password 2>/dev/null; then
    ok "polkit 규칙 동작(sudo 없이 restart 성공)"
  else
    warn "sudo 없이 restart가 거부됩니다. polkit 규칙 계정 이름($SVC_USER)과 polkitd 설치를 확인하세요."
  fi
}

# =============================================================================
# 13. 관리자 계정
# =============================================================================
step_admin() {
  guide "로그인할 관리자 계정을 만듭니다. 사용자 이름과 12~128자 암호를 입력하세요." \
        "암호는 비밀번호 관리자에 저장해 두세요."
  run devserver admin create || { warn "계정 생성 실패(이미 있으면 무시). 암호 재설정: devserver admin reset-password"; }
  echo
  printf '%s\n' "${C_B}웹에서 2단계 인증(TOTP) 등록 (사람)${C_0}"
  guide "1) 브라우저로 https://$DOMAIN 접속 → 방금 만든 계정으로 로그인" \
        "2) 화면의 QR 코드를 인증 앱(Google Authenticator, 1Password, Authy 등)으로 스캔 → 6자리 입력" \
        "3) 복구 코드 10개를 비밀번호 관리자나 종이에 보관(휴대폰 분실 시 유일한 복구 수단)" \
        "4) 설정 화면에서 projectsRoot, allowedRoots 확인" \
        "5) 스마트폰: 홈 화면에 추가 → 앱에서 '알림 켜기' (iOS는 16.4 이상, 홈 화면 앱에서만 푸시)" \
        "6) 프로젝트 목록에 기본 프로젝트(dev-agent-claude) 배지·상태 active 확인" \
        "로그인은 도메인(https://$DOMAIN)으로만 됩니다. 서버는 Host 헤더가 $DOMAIN 일 때만" \
        "응답하므로 domain 단계를 먼저 끝내세요."
  pause_for_human
}

# =============================================================================
# 14. 백업
# =============================================================================
step_backup() {
  printf '%s\n' "${C_B}[1] 외부 백업 폴더 (사람)${C_0}"
  guide "DB 백업을 복사할 '다른 디스크'의 폴더를 정합니다(같은 디스크면 디스크 고장 시 함께 잃음)." \
        "  디스크 확인: lsblk -o NAME,SIZE,MOUNTPOINT  /  예) /mnt/backup/devserver" \
        "  만든 뒤: mkdir -p <폴더> && chmod 700 <폴더>" \
        "  웹 → 설정 → backup.externalDir 에 그 경로를 입력합니다."
  pause_for_human

  printf '%s\n' "${C_B}[2] 설정 묶음 암호화 보관${C_0}"
  guide "server.env·claude.env(·keys/)를 암호화한 파일을 만들어 호스트 밖(USB, 클라우드)에 보관합니다." \
        "  암호는 따로 기억/보관하세요. 옮긴 뒤 호스트의 묶음 파일은 지웁니다."
  if confirm "지금 ~/devserver-config.tar.gz.enc 를 만들까요?" y; then
    local extra=""; [[ -d $CONFIG_DIR/keys ]] && extra=" keys"
    local files="server.env"; [[ -f $CONFIG_DIR/claude.env ]] && files+=" claude.env"
    run_sh "tar -C $(printf '%q' "$CONFIG_DIR") -cz ${files}${extra} | openssl enc -aes-256-cbc -pbkdf2 -salt -out $(printf '%q' "$SVC_HOME/devserver-config.tar.gz.enc") </dev/tty"
    (( DRY_RUN )) || ok "생성: $SVC_HOME/devserver-config.tar.gz.enc → 호스트 밖으로 옮긴 뒤 지우세요."
  fi

  printf '%s\n' "${C_B}[3] master.key 별도 보관 (사람)${C_0}"
  guide "master.key는 위 묶음과 '다른 곳'(예: 비밀번호 관리자 메모)에 보관합니다." \
        "  내용 보기: base64 $CONFIG_DIR/master.key"
  pause_for_human

  printf '%s\n' "${C_B}[4] 첫 백업${C_0}"
  run devserver admin backup || { warn "백업 실패"; return 1; }
  guide "확인: devserver admin restore-check <백업 폴더>  → 'integrity_check ok'" \
        "백업 폴더 위치: $DATA_ROOT/backups/ (또는 설정한 backup.dir)"
}

# =============================================================================
# 15. 완료 점검표
# =============================================================================
step_final() {
  hr
  printf '%s\n' "${C_B}설치 완료 점검표(spec 15 5.11절) — 직접 확인하세요${C_0}"
  cat <<EOF
   1. 재부팅(sudo reboot) 뒤 로그인 없이 60초 안에 https://$DOMAIN/healthz 가 ok
   2. sudo systemctl kill -s KILL devserver 뒤 60초 안에 자동 복구
   3. 휴대전화 데이터 통신으로 https://$DOMAIN 접속 시 인증서 경고 없이 로그인 화면
   4. 외부 포트 검사: 80·443(과 선택한 SSH)만 열림(터널 방식은 열린 포트 없음)
   5. devserver check 통과
   6. 시험 프로젝트 1개: 온보딩 → 티켓 → AI run → 질문 알림 → 웹 답변 → commit·push
   7. 기본 프로젝트: 배지·active, 설정의 명령(npm ci / lint / test / build) 입력됨
EOF
  [[ ${INSTALL_UPDATER-n} == y ]] && echo "   8. 웹 시스템 화면의 updater 상태 정상"
  hr
  info "사용법: docs/usage.md   운영 명령: devserver check | devserver admin --help"
  info "답변 파일: $ANSWERS_FILE  (값을 고친 뒤 '--from-step server_init' 등으로 다시 적용)"
}

# =============================================================================
# 실행기
# =============================================================================
resolve_step() { # 이름 또는 번호 → 이름
  local s=$1 i
  if [[ $s =~ ^[0-9]+$ ]]; then
    (( s >= 1 && s <= ${#STEPS[@]} )) || die "단계 번호 범위: 1~${#STEPS[@]}"
    echo "${STEPS[$((s-1))]}"; return
  fi
  for i in "${STEPS[@]}"; do [[ $i == "$s" ]] && { echo "$i"; return; }; done
  die "알 수 없는 단계: $s (--list로 확인)"
}

list_steps() {
  local i=1 s mark
  for s in "${STEPS[@]}"; do
    step_done "$s" && mark="${C_G}완료${C_0}" || mark="${C_DIM}대기${C_0}"
    printf '  %2d. %-15s %s  %s\n' "$i" "$s" "$mark" "${STEP_TITLE[$s]}"
    i=$((i+1))
  done
}

run_step() { # run_step <이름> <번호> <강제여부>
  local s=$1 idx=$2 force=$3
  echo; hr
  printf '%s\n' "${C_B}[${idx}/${#STEPS[@]}] ${STEP_TITLE[$s]}${C_0}  ${C_DIM}(${s})${C_0}"
  hr
  if [[ $s != configure ]] && step_done "$s" && (( ! force )); then
    ok "이미 완료한 단계입니다."
    confirm "다시 실행할까요?" n || return 0
  fi
  if [[ $s == configure ]]; then
    if [[ -f $ANSWERS_FILE ]] && (( ! RECONFIGURE && ! force )); then
      ok "저장된 답변을 사용합니다: $ANSWERS_FILE (다시 입력: --reconfigure)"
      return 0
    fi
  elif (( ! ASSUME_YES )); then
    local ans
    while true; do
      printf '  이 단계를 실행할까요? [Y=실행 / s=건너뜀 / q=중단]: '
      tty_read ans
      case ${ans,,} in
        ''|y) break ;;
        s) warn "건너뜀: $s"; return 0 ;;
        q) info "중단했습니다. 다시 실행하면 이 단계부터 이어집니다."; exit 0 ;;
      esac
    done
  fi
  if "step_$s"; then
    mark_done "$s"
    ok "단계 완료: $s"
  else
    err "단계 실패: $s"
    if (( ASSUME_YES )) || ! confirm "실패를 무시하고 다음 단계로 갈까요?" n; then
      info "문제를 해결한 뒤 '$(basename "$0") --from-step $s'로 이어서 진행하세요."
      exit 1
    fi
  fi
}

preflight() {
  [[ $EUID -ne 0 ]] || die "root로 실행하지 마세요. 서버를 실행할 일반 계정으로 실행하면 필요한 곳에서만 sudo를 씁니다."
  [[ -r /etc/os-release ]] && . /etc/os-release
  [[ ${ID-} == ubuntu ]] || warn "Ubuntu 기준 스크립트입니다(현재: ${PRETTY_NAME:-알 수 없음})."
  have sudo || die "sudo가 필요합니다."
  have python3 || warn "python3가 없습니다(os_packages 단계에서 설치)."
  mkdir -p "$CONFIG_DIR" "$WORK_TMP"
  chmod 700 "$CONFIG_DIR" "$WORK_TMP"
}

main() {
  local list=0
  while (( $# )); do
    case $1 in
      --list) list=1 ;;
      --from-step) FROM_STEP=${2-}; shift ;;
      --only) ONLY_STEP=${2-}; shift ;;
      --reconfigure) RECONFIGURE=1 ;;
      --dry-run) DRY_RUN=1 ;;
      -y|--yes) ASSUME_YES=1 ;;
      -h|--help) usage; exit 0 ;;
      *) usage; die "알 수 없는 옵션: $1" ;;
    esac
    shift
  done

  preflight
  load_answers
  if (( list )); then list_steps; exit 0; fi

  printf '%s\n' "${C_B}개발 자동화 웹서버 설치${C_0}  계정: $SVC_USER  설치 위치: $INSTALL_ROOT"
  (( DRY_RUN )) && warn "dry-run: 명령을 실행하지 않고 출력만 합니다."
  list_steps

  if [[ -n $ONLY_STEP ]]; then
    local s; s="$(resolve_step "$ONLY_STEP")"
    local i; for i in "${!STEPS[@]}"; do [[ ${STEPS[$i]} == "$s" ]] && break; done
    [[ $s == configure ]] && RECONFIGURE=1
    run_step "$s" $((i+1)) 1
    exit 0
  fi

  local start=0 i
  if [[ -n $FROM_STEP ]]; then
    local fs; fs="$(resolve_step "$FROM_STEP")"
    for i in "${!STEPS[@]}"; do [[ ${STEPS[$i]} == "$fs" ]] && start=$i; done
  fi
  for i in "${!STEPS[@]}"; do
    (( i < start )) && continue
    # --from-step 이후 단계는 완료 기록이 있어도 다시 실행
    if [[ -n $FROM_STEP ]]; then run_step "${STEPS[$i]}" $((i+1)) 1; else run_step "${STEPS[$i]}" $((i+1)) 0; fi
    load_answers
  done
  echo; ok "모든 단계를 마쳤습니다."
}

main "$@"
