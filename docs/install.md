# 설치 요약

원문은 `spec/operations/15-deployment-migration.md` 5절이다. 값이 다르면 spec이 우선한다.
**[명령]** 은 호스트에서 실행하는 명령, **[사람]** 은 에이전트가 대신할 수 없는 작업이다.
에이전트는 `sudo`가 필요한 시스템 설치를 실행하지 않는다(`deploy/install-helper.sh`는 명령을 출력만 한다).

## 설치 스크립트 `install_devserver.bash`

사람이 아래 표의 1~8단계와 5.12절(선택)을 한 번에 진행할 때 쓰는 대화형 설치 도우미다. 서버를 실행할 일반 계정으로 실행한다(root 금지, 필요한 곳에서만 `sudo`).

```bash
./install_devserver.bash              # 처음부터(끝난 단계는 건너뛰고 이어서)
./install_devserver.bash --list       # 15개 단계와 완료 여부
./install_devserver.bash --dry-run    # 명령은 출력만(설정 질문은 진행)
./install_devserver.bash --from-step domain   # 특정 단계부터 다시
./install_devserver.bash --only configure     # 설정값만 다시 입력
```

- 첫 단계 `configure`에서 사용자만 아는 값(저장소·배포 태그, 도메인, 관리자 이메일, git 작성자, 외부 접속 방식 A/B와 SSH 허용 대역, claude 인증 방식, Slack, Android 도구·Play 서비스 계정 키, updater 설치 여부)을 하나씩 묻고, 질문마다 값을 얻는 방법을 보여 준다. 기본값이 있는 항목은 Enter로 넘긴다.
- 답변(비밀값 제외)은 `~/.config/devserver/install-answers.env`(600), 진행 기록은 `install-state`에 남는다. 토큰·Webhook URL은 화면에 표시하지 않고 받아 `server.env`·`claude.env`에만 쓴다.
- `deploy/`의 unit·Caddyfile·polkit 규칙은 실행 계정·홈·도메인·포트·`DATA_ROOT`로 바꾼 뒤 내용을 보여 주고 확인을 받아 설치한다. 설치 루트는 updater가 가정하는 `~/apps/devserver`로 고정이다.
- DNS 레코드·공유기 포트포워딩·Cloudflare 설정·TOTP 등록·비밀 보관처럼 사람이 할 일은 안내를 보여 주고 Enter를 기다린다.

### 공인 IP가 없을 때: 방식 B(Cloudflare Tunnel)

서비스용 공인 IP가 없으면(CGNAT·이중 NAT, 회사·모바일 회선, 80·443 차단, 공유기 권한 없음) 방식 A는 쓸 수 없고 방식 B를 쓴다. `configure`는 "서비스용 공인 IP를 쓸 수 있나요?"를 먼저 묻고, 아니오면 B를 기본값으로 제안한다.

- **공인 IP가 필요 없다.** `cloudflared`가 이 호스트에서 Cloudflare로 나가는 연결만 맺고 외부 요청은 그 연결로 들어온다. 공유기 포트포워딩과 인바운드 포트가 필요 없다.
- **DNS는 A 레코드가 아니다.** `cloudflared tunnel route dns devserver <도메인>`이 `<터널ID>.cfargotunnel.com`을 가리키는 CNAME(프록시 켬)을 만든다. 같은 이름의 기존 A/AAAA/CNAME이 있으면 생성이 실패하므로 먼저 지운다. 실패하면 대시보드 → DNS → Records에서 직접 추가한다.
- **도메인을 Cloudflare Registrar에서 샀으면** 네임서버가 이미 Cloudflare이고 사이트도 등록되어 있다. spec 6.3절 1번(사이트 추가·네임서버 변경)은 건너뛴다. 다른 등록기관 도메인은 무료 플랜으로 사이트를 추가하고 네임서버를 바꾼다(네임서버를 두고 CNAME만 연결하는 방식은 Business 플랜 전용).
- 스크립트의 `domain` 단계 순서: [B-1] 레코드 정리 → [B-2] `cloudflared` 설치(공식 apt 저장소) → [B-3] `cloudflared tunnel login`(브라우저에서 도메인 선택·승인)·`tunnel create devserver`·`route dns` → [B-4] `/etc/cloudflared/config.yml`·자격 파일(600)·서비스 등록 → [B-4a] ufw(인바운드 기본 차단, SSH는 내부망만, 80·443 열지 않음) → [B-5] Cloudflare 보안 설정(Always Use HTTPS, 최소 TLS 1.2, HSTS, `/api/*` 캐시 우회).
- `server_init` 단계가 `CLIENT_IP_HEADER=cf-connecting-ip`로 기록하고, Caddy는 쓰지 않는다(켜져 있으면 끌지 묻는다).
- TLS는 Cloudflare에서 끝나므로 요청 내용이 Cloudflare에 평문으로 보인다(spec 6.1절).
- 확인: `curl -fsS https://<도메인>/healthz` → `ok`, 문제 시 `journalctl -u cloudflared -n 50 --no-pager`.

| 순서 | 구분 | 작업 | 확인 |
|---|---|---|---|
| 1 | 명령 | 서버 설치: 태그 clone → `npm ci && npm run build` → `current` 링크 → `devserver` 링크 | `devserver check` |
| 2 | 명령 | `devserver init`(설정 폴더 700, `server.env`·`master.key` 600, 세션·VAPID 키) | `stat -c '%a %n' ~/.config/devserver/*` |
| 3 | 사람 | `server.env`의 `VAPID_SUBJECT`·`PUBLIC_ORIGIN`·선택 값 편집, GitHub 로그인, `claude setup-token`(`claude.env`) | |
| 4 | 명령 | `deploy/devserver.service`를 `/etc/systemd/system/`에 설치·시작 | `systemctl is-active devserver` |
| 5 | 사람 | 방식 A: DNS·포트포워딩·방화벽, `deploy/Caddyfile.example`을 `/etc/caddy/Caddyfile`로 / 방식 B(공인 IP 없음): Cloudflare Tunnel(위 절) | `curl -fsS https://<도메인>/healthz` |
| 6 | 명령 | `devserver admin create` → 웹에서 TOTP 등록·복구 코드 보관 | 로그인 |
| 7 | 사람 | `backup.externalDir` 지정, 설정 묶음 암호화 보관, `master.key` 별도 보관 | 아래 백업 확인 |
| 8 | 명령 | `devserver admin backup` | `devserver admin restore-check <백업 폴더>`가 `integrity_check ok` |
| 9 | 사람 | 5.11절 점검(재부팅·강제 종료·외부 접속·포트 검사·시험 프로젝트) | |

설치 뒤 신규 개발을 시작하는 방법은 `docs/usage.md`를 본다.

미팅룸은 별도 설치·설정이 필요 없다. 서버가 시작할 때 마이그레이션 `0002_meeting_rooms`를 자동 적용하므로 기존 설치는 `current`를 새 버전으로 바꾸고 서버를 다시 시작하면 된다. 미팅룸 사용법은 `docs/usage.md`의 "미팅룸으로 회의하기"를 본다.

## 백업·복구 (14 7절)

- DB: UTC 0·6·12·18시, SQLite online backup. 첨부·산출물·git bundle: 매일 18:00 UTC. 위치 `backup.dir`(기본 `<dataRoot>/backups/`).
- `master.key`·`server.env`·`claude.env`는 자동 백업에 넣지 않는다(관리자가 따로 보관).
- 같은 호스트 복구(절차 A): `sudo systemctl stop devserver` → `devserver admin restore <백업 폴더>`(이전 `db/`는 `db.broken-<시각>/`으로 보존, 배정은 멈춘 상태) → `sudo systemctl start devserver` → 화면에서 대조 후 배정 재개.
- 새 호스트(절차 B): 서버만 설치(시작 안 함) → 보관한 설정·`master.key` 복원 → `restore` → 프로젝트 `git clone` → `gh auth login`·`claude setup-token`.
- 분기마다 `restore-check`와 절차 A 연습을 한다.

## 운영 명령

`devserver check` · `devserver admin dispatch status|pause|resume` · `devserver admin backup|restore|restore-check` · `devserver admin create|reset-password|reset-2fa|unlock`.
