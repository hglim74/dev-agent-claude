# 설치 요약

원문은 `spec/operations/15-deployment-migration.md` 5절이다. 값이 다르면 spec이 우선한다.
**[명령]** 은 호스트에서 실행하는 명령, **[사람]** 은 에이전트가 대신할 수 없는 작업이다.
에이전트는 `sudo`가 필요한 시스템 설치를 실행하지 않는다(`deploy/install-helper.sh`는 명령을 출력만 한다).

| 순서 | 구분 | 작업 | 확인 |
|---|---|---|---|
| 1 | 명령 | 서버 설치: 태그 clone → `npm ci && npm run build` → `current` 링크 → `devserver` 링크 | `devserver check` |
| 2 | 명령 | `devserver init`(설정 폴더 700, `server.env`·`master.key` 600, 세션·VAPID 키) | `stat -c '%a %n' ~/.config/devserver/*` |
| 3 | 사람 | `server.env`의 `VAPID_SUBJECT`·`PUBLIC_ORIGIN`·선택 값 편집, GitHub 로그인, `claude setup-token`(`claude.env`) | |
| 4 | 명령 | `deploy/devserver.service`를 `/etc/systemd/system/`에 설치·시작 | `systemctl is-active devserver` |
| 5 | 사람 | DNS·포트포워딩·방화벽, `deploy/Caddyfile.example`을 `/etc/caddy/Caddyfile`로 | `curl -fsS https://<도메인>/healthz` |
| 6 | 명령 | `devserver admin create` → 웹에서 TOTP 등록·복구 코드 보관 | 로그인 |
| 7 | 사람 | `backup.externalDir` 지정, 설정 묶음 암호화 보관, `master.key` 별도 보관 | 아래 백업 확인 |
| 8 | 명령 | `devserver admin backup` | `devserver admin restore-check <백업 폴더>`가 `integrity_check ok` |
| 9 | 사람 | 5.11절 점검(재부팅·강제 종료·외부 접속·포트 검사·시험 프로젝트) | |

설치 뒤 신규 개발을 시작하는 방법은 `docs/usage.md`를 본다.

## 백업·복구 (14 7절)

- DB: UTC 0·6·12·18시, SQLite online backup. 첨부·산출물·git bundle: 매일 18:00 UTC. 위치 `backup.dir`(기본 `<dataRoot>/backups/`).
- `master.key`·`server.env`·`claude.env`는 자동 백업에 넣지 않는다(관리자가 따로 보관).
- 같은 호스트 복구(절차 A): `sudo systemctl stop devserver` → `devserver admin restore <백업 폴더>`(이전 `db/`는 `db.broken-<시각>/`으로 보존, 배정은 멈춘 상태) → `sudo systemctl start devserver` → 화면에서 대조 후 배정 재개.
- 새 호스트(절차 B): 서버만 설치(시작 안 함) → 보관한 설정·`master.key` 복원 → `restore` → 프로젝트 `git clone` → `gh auth login`·`claude setup-token`.
- 분기마다 `restore-check`와 절차 A 연습을 한다.

## 운영 명령

`devserver check` · `devserver admin dispatch status|pause|resume` · `devserver admin backup|restore|restore-check` · `devserver admin create|reset-password|reset-2fa|unlock`.
