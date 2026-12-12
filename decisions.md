# 의사결정 기록

## 2026-12-10 사양서 계획 수립 (기본값 판단)

- 기술 스택: 호스트에 설치된 도구 기준으로 Node.js 22 + TypeScript 서버, React 반응형 PWA, SQLite를 기본값으로 한다.
- 기존 스크립트: 서버가 동작 계약을 승계한 자체 실행 엔진을 갖고, Bash 스크립트 3개는 수정 없이 독립 도구로 존치한다.
- AI 호출: 기존 방식대로 호스트의 `claude` CLI를 사용한다.
- "구글 console": 릴리즈 빌드·배포 문맥과 Flutter/Android SDK 설치 상태로 보아 Google Play Console로 해석하고, 배포 어댑터는 확장 가능하게 둔다 (Google Cloud를 뜻했다면 Step 10 작성 전에 수정 필요).
- "github 프로젝트 생성": GitHub 저장소 생성으로 해석한다 (GitHub Projects 보드가 아니며, 티켓 관리는 서버가 담당).
- 사용자 범위: 초기 버전은 관리자 계정만 지원하고 다중 역할 권한은 범위에서 제외한다.
- 언어: UI·AI 코멘트·문서는 기존 컨벤션대로 한국어로 한다.
- (Step 1) 성공 지표 목표값(알림 60초, 360px 화면 등)은 원문에 없어 초기 인수 기준으로 정했고, 승계 매핑에서 `loop_task.bash`의 무제한 재시도는 서버에 두지 않고 재시도 상한 후 사람의 조치를 기다리는 것으로 했다.
- (Step 2) 단일 Node 프로세스(Fastify·SQLite 큐·SSE·Caddy·systemd), AI 프로세스는 서버와 함께 종료 후 세션 재개, 전체 동시 run 2개, worktree는 프로젝트 폴더 밖 서버 데이터 루트(산출물은 머지로 프로젝트에 반영), 설정의 티켓 재정의는 일부 키만 허용, 서버 코드는 이 저장소의 `apps/`·`packages/`에 둔다.
- (Step 3) 삭제는 기본 '등록만 삭제'(폴더·GitHub는 별도 선택, 폴더는 30일 휴지통), `slug`·폴더 경로 변경 불가, 템플릿은 소스 골격 없이 지침·문서만 생성, 온보딩·import의 run은 시스템 전용 `setup` 티켓에 기록(KPI-1, Step 4·5에 반영 필요), import는 비파괴이며 Git 저장소 구성은 필수, 감지한 기본 브랜치를 'main' 머지 대상으로 본다.
- (Step 4) 티켓키 접두어는 설정 티켓 생성 후 변경 불가, 하위 티켓은 구현 계획만(spec 문서 계획 제외), 코멘트는 상태 대신 `waitingFor`를 바꾸고 상태 값은 Step 5가 정의, 관리자 `note`만 편집·삭제 가능, 승인은 웹 버튼만(Slack 불가), Slack 해결 스레드는 24시간 추가 수집, 첨부 20MB·10개, 미해결 요청 24시간 후 1회 재알림.
- (Step 5) 실패·일시정지·질문은 상태가 아닌 `waitingFor`+`holdReason`으로 표현, `done`·`canceled`는 재개 불가, 칸반 드래그는 취소만, 조건부 spec 승인은 파일 추가·삭제/30줄 초과/요구사항 ID 증감/동작·데이터·보안 변경 등으로 판정, 릴리즈 태그·머지 push는 배포 승인 후이며 프로젝트당 진행 중 릴리즈 1개, 티켓 옵션 "계획 후 멈춤"·"spec 변경 시 항상 승인" 추가.
- (Step 6) 원본은 프로젝트 Git 저장소(기본 브랜치=확정본), 웹 편집은 승인 전 단계의 티켓 브랜치에서만 하고 그 밖에는 수정 요청 티켓 생성, 버전은 `vN`/`vN+M`, 티켓 머지는 `--no-ff`(Step 9에 반영 필요), 승인 상태는 DB의 경로+blob 기록, 외부·import 문서는 "현재 내용 승인" 버튼(감사 기록), 외부 미커밋 변경은 자동 commit하지 않음.
- (Step 7) ULID 키·UTC 밀리초·STRICT 테이블, 삭제된 프로젝트는 30일 후 물리 삭제(프로젝트 행·감사 로그는 유지, setup 취소 건은 보존), 알림 90일·SSE 이벤트 24시간 보관, 비밀정보 테이블은 위치 참조와 암호문만(방식은 Step 11), 마이그레이션은 Drizzle 전진 적용 + 적용 전 백업.
- (Step 8) `claude` 프로세스 1회=run 1행(이어하기도 새 run), 결정 질문은 텍스트 마커 대신 `--json-schema` 구조화 출력, 배정은 우선순위→FIFO(24시간 대기 시 승격), run 120분·무출력 30분 제한, `verifyCommand`는 구현과 소스 변경 run에만, 변경 없는 구현 항목은 빈 commit, 실행 환경 오류는 재시도 소모 없이 AI 배정 중단, 스크립트 락 파일은 있을 때만 서버가 잡음, `plan.md`는 읽기 전용 호환, 토큰은 `runs.result_json.usage`에 저장.
- (Step 9) 브랜치 `ticket/<키>`(하위 티켓은 상위 브랜치에 commit), 머지는 티켓 worktree의 detached HEAD에서 `--no-ff` 후 시험·빌드하고 기본 브랜치에 반영, 브랜치 자동 삭제는 머지·원격 반영 확인 시만(취소·미머지는 기한 없이 보존), 미push 외부 commit은 서버가 공개하지 않음, `decisions.md`는 union 머지, 설정 `git.mergeMode=direct|pr` 추가(Step 3·7 반영 필요).
- (Step 10) Play API v3를 서버가 직접 호출(fastlane 미사용), AAB만·업로드 키만 보관(Play App Signing), 서명 값은 배포 빌드 환경 변수로만 전달, 산출물은 `<dataRoot>/artifacts`에 보관(최근 10개/90일), 스토어 등록정보 자동화는 범위 제외, 단계적 출시는 버튼으로만 조절·`done` 티켓에서 "출시 관리"·"승격", 릴리즈 설정 스냅샷은 시도 단위, `bundletool` 설치 필요.
- (Step 11) AI·설정 명령·로컬 git은 `bwrap` 샌드박스 필수(계정 분리·Docker 미채택), 그 안에서 권한 전략 기본값 `bypass` 확정, TOTP 필수와 호스트 CLI 계정 생성·복구, `claude` 토큰은 `claude.env`로 분리, DB 비밀값만 AES-256-GCM(파일 비밀값은 권한 600), AI의 `.claude/`·`.mcp.json`·workflow 파일 변경 금지, 배포 승인 등 재인증과 서명 빌드 전 빌드 파일 확인 추가, 포트 개방이 안 되면 Cloudflare Tunnel (Step 2·3·7~10 반영 필요).
- (Step 12) API는 `/api/v1`·epoch 밀리초·커서 페이지네이션, 동시 수정은 `If-Match`(`updatedAt`)와 대상 확인, 멱등성은 `Idempotency-Key`(`idempotency_keys` 테이블 추가), 상태 SSE와 실행 로그 SSE(바이트 위치 재개) 분리, 비율은 0~1 소수, spec 파일 저장은 multipart (Step 7·13·14 반영 필요).
- (Step 13) 브레이크포인트 360~767/768~1199/1200px 이상, 모바일은 하단 탭·1열 칸반(드래그 없이 메뉴로 취소), 목록 기본 보기는 리스트, 푸시 권한은 버튼을 눌렀을 때만 요청, 푸시 알림에 답변·승인 버튼 없음, 오프라인은 앱 셸만 캐시, 접근성은 WCAG 2.1 AA 항목 기준, 테마는 OS 설정을 따름.
- (Step 14) 서버 로그의 웹 조회·진단 묶음을 요구에 포함, 로그 보존 run 90일·서버 30일·합계 10GB(여유 5GB 미만이면 배정 중단), 장애 티켓은 관리자 버튼으로만 생성, DB 백업 6시간·첨부 매일·외부 백업 위치는 선택(미설정 시 경고), 로그·worktree는 백업 제외, 가용성 99%·RTO 30분/4시간 (Step 2·3·7·8·11~13·15 반영 필요).
- (Step 15) 실행본(`~/apps/devserver/releases`·`current`)과 개발 저장소 분리, 도메인은 포트포워딩+Caddy 권장(CGNAT·포트 차단 시 Cloudflare Tunnel), 업데이트는 태그 단위 수동·롤백은 마이그레이션 시 DB 복원, 장애 시 스크립트는 `--auto-commit` 없이 실행, `devserver init`·`check`·`admin dispatch status`와 `server.env`의 `PUBLIC_ORIGIN`·`CLIENT_IP_HEADER` 추가 (Step 2·11·14·17 반영 필요).
- (Step 16) 예외 ID `ERR-*`·수용 기준 `ACC-*` 도입, 인수는 `ACC-*` 전부+KPI-1~7 통과, 같은 작업의 실행 환경 오류가 연속 3회면 `action`/`failed`(무한 반복 방지), 대기 사유에 `disk_blocked` 추가 (Step 8·12·17 반영 필요).
- (Step 17) 마일스톤 M0~M4(MVP=M1은 이슈 `no_change`·`no_action` 흐름까지, M2 spec·신규 개발, M3 워크플로우 확장·첫 프로젝트 전환, M4 릴리즈·인수), 미지원 티켓 유형은 생성 거부, 시험은 가짜 `claude`·`gh` 실행 파일+bare 저장소+가짜 HTTP 서버를 코드 주입으로 사용, 커버리지 핵심 분기 90%·전체 라인 75%, 인수의 Play 확인은 `internal` 트랙까지 (Step 2 반영 필요).
- (문서 간 검사) "다른 문서에 반영할 항목"을 대상 문서에 반영: DB 열·`idempotency_keys`, 설정 키(`git.mergeMode`·`logs.*`·`backup.*`), 로그·백업 API와 화면, 샌드박스·보안 규칙, 디렉터리·systemd 설정.
- (문서 간 검사) AI는 `.git`에 쓸 수 없으므로 commit은 서버만 만든다(06·08의 "AI가 직접 만든 commit" 표현 정정).
- (문서 간 검사) 스크립트 실행 감지는 PID 파일이 아니라 `loop_task.lock`의 `flock`으로 통일, 계정이 없으면 로그인 포함 API가 503.
- (최종 정리) 문서 끝의 "다른 문서에 반영할 항목" 이력 절은 삭제하고, 설정 키는 03 7.2절(티켓 재정의는 계층 T), 로그 API는 12 11.3절을 단일 출처로 하며, 칸반 드래그는 05 2.3절의 "취소"만 허용한다.

## 2026-12-11 요구사항2.md 반영 계획 (기본값 판단)

- 개정 방식: 기존 01~17은 번호·경로를 유지한 채 부분 개정하고, 새 기능은 18(페르소나)·19(병렬·자원)·20(디스크 정리)·21(자가 수정)에 단일 출처로 둔다. 기존 spec-plan.md는 `.claude-spec-logs/`에 백업되어 있다.
- Slack: 웹 서비스에서는 진행 내용 발송만 하고 답글 수신(INH-27)을 폐기한다. 기존 Bash 스크립트는 바꾸지 않는다(X9).
- 동시 실행: "티켓 하나당 하나"는 티켓당 run 1개로 해석해 기존 "프로젝트당 1개"를 대체하고, 하위 티켓도 각자 브랜치·worktree를 가지며 머지는 직렬화한다.
- 디스크 정리: "불필요하고 삭제 가능한 파일"은 다시 만들 수 있는 허용 목록만 자동 삭제하고, 그 밖의 파일은 관리자가 웹에서 승인해야 삭제한다.
- 자가 수정: 서버(AI 아님)가 티켓을 자동 생성하며, 이전 기본값 "관리자 버튼으로만 장애 티켓 생성"·"자동 반영 금지(SD-2)"는 원문 요구에 따라 대체한다.
- 자동 반영: "낮음" 등급이고 보호 영역(인증·샌드박스·비밀값·마이그레이션·업데이트 코드)을 바꾸지 않은 수정만 해당하며, 검증·상태 점검·자동 롤백을 필수로 한다.
- (개정 Step 1) 신규 지표 KPI-8~10(병렬·자원, 디스크 정리 안전성, 장애 감지 후 60초 내 티켓·알림)을 초기 인수 기준으로 추가하고, INH-29는 "개선"(락 단위를 티켓으로 변경)으로 재분류했다 (16·17의 "KPI-1~7" 갱신 필요).
- (개정 Step 2) 원문 역할 11개에 기본값 `impl_general`을 더한 고정 12개, 지시는 stdin 프롬프트의 `[역할]` 블록(CLI 옵션 추가 없음), 틀린·없는 역할은 계획 실패 없이 `impl_general`, 관리자는 하위 티켓 역할만 변경(다음 run부터 새 세션), 프로젝트 추가 지침 `personas.<id>.instructions` 4,000자 (07·08·12·13에 반영 필요).
- (개정 Step 3) 하위 티켓의 `planOrder`는 배정 순서일 뿐이며 `dependsOn`·`changeFiles`(없으면 직렬)로 병렬 판정, 요청 티켓끼리는 파일이 겹쳐도 병렬 후 머지에서 해결, 자원 일시정지는 프로세스 종료+`waitingFor=resource`(재시도 미소모), 임계값은 가용 메모리 배정 3·정지 1.5·비상 0.75·재개 4GiB, 부하/스레드 0.75·1.5·0.6, 디스크 5·2·6GB, 시험 포트 20000~21599·`exclusiveTests`, `verifyCommand`도 빌드 슬롯 사용 (02·04·05·07·08·09·11~14에 반영 필요).
- (개정 Step 4) 정리는 여유 15GB 미만에 시작해 20GB에서 종료, 진행 중 프로젝트는 미종료 티켓이 있는 것까지 넓게 보호, 빌드 산출물 자동 삭제는 서버 등록 프로젝트만(미등록 저장소는 후보), 휴지통 30일·로그 보존 기간은 단축하지 않음, root 항목은 소켓 활성화 도우미 `devserver-rootd`(SEC-16 유지), 승인 삭제는 재인증 후 즉시 삭제 (03·07·11~15·19에 반영 필요).
- (개정 Step 5) 등급은 심각도 S1~S4×중요도 I1~I3의 4단계(긴급·높음·보통·낮음)이고 판별 불가는 I2, 티켓은 `done`=머지까지이며 반영은 별도 `applyState`, 자동 반영은 시험 제외 5파일·150줄 이하·시험 추가 필수·실행 버전 바로 다음 머지만, 티켓 상한 1시간 3건/24시간 10건·수정 2세대·티켓당 run 15회·24시간 롤백 2회면 자동 반영 해제, 반영은 root 소유의 `devserver-updater`(서버 계정+polkit)와 `devserver-monitor` 타이머가 담당 (02~05·07·11~15에 반영 필요).
- (개정 Step 6) 업데이트·감시·권한 도우미의 소스는 보호 영역인 `deploy/`에 두고 `/usr/bin/node`용 의존성 없는 JavaScript로 만들며, 권한 도우미 설치 경로는 `/usr/local/lib/devserver-rootd/`로 한다. 서버 모듈 폴더는 `resources/`·`cleanup/`·`selfheal/`·`update/`로 나눈다.
- (개정 Step 7) 기본 프로젝트는 `slug`·접두어·경로·스택·`main`·`direct`·`exclusiveTests`·`deploy.*`를 고정(릴리즈 티켓 불가), 명령·`worktreeCopyFiles` 변경은 재인증, 같은 경로의 기존 프로젝트는 시스템 프로젝트로 전환, 설정 적용 시점 A6(새 세션)·A7(다음 판정) 추가, `resources.*`·`cleanup.targetGb`의 입력 범위 지정 (04·11~13에 반영 필요).
- (개정 Step 8) `origin`은 `admin`·`plan`·`system`(수정용 하위 티켓은 `plan`, `setup`은 `system`), 심각도·중요도·등급 필드는 자가 장애 티켓만, `low`의 반영 승인 요청은 앱 내만, 티켓 상한 도달 알림은 전 채널, Slack 메시지는 선택지 없이 요약 500자+웹 링크 (07·11~13에 Slack 답글 관련 항목 제거와 함께 반영 필요).
- (개정 Step 9) 자원 일시정지는 `waitingFor=resource`·`holdReason` 없음, 자가 장애 티켓은 상태 값 추가 없이 `applyState` 전이 T-APL-01~12로 표현(빌드·시험 기동·작업 종료 대기는 `queued`, 백업부터 `applying`), `failed`·`rejected`·`rolled_back`은 재승인 버튼 없이 이후 반영(`superseded`) 또는 수동 업데이트(`applied`)로 닫음.
- (개정 Step 10) 문서 편집 잠금 없이 머지에서 처리: 승인된 두 변경의 무충돌 병합은 기존대로 `auto_merged` 승인(코멘트·diff 남김), 충돌 해결은 `d..R`·`t..R` 중 하나라도 05 9.2절에 해당하면 재승인, 기본 브랜치에 못 들어간 승인 기록·취소 티켓의 기록도 `superseded_at` 처리, `merge_sub` 실행 중 웹 저장 거부 (05·07·09·12에 반영 필요).
- (개정 Step 11) 머지 직렬화는 별도 잠금 테이블 없이 `ux_jobs_running_merge`, 반영 승인은 `approvals.kind='apply'`, `incidents`는 발생 1건당 1행(90일 보관, 지문 집계 테이블 없음), `self_updates`는 영구 보관, 후보 스캔·승인은 `cleanup_items`에 저장, 자원 표본과 `queue.blockedBy`는 저장하지 않음.
- (개정 Step 12) 디스크 정리·운영 반영은 `jobs` 행이 아닌 "시스템 작업"(07의 `jobs.kind` 유지), 검증 단계에서 재개하면 새 run 없이 중단된 run에 검증 결과를 기록, `impl_plan.dependsOn`은 필수(오류면 재요청)·`role`·`changeFiles`는 오류여도 계획 성공, 자가 장애 티켓의 run 15회는 하위 티켓 합산, 이어하기 프롬프트에 시험 포트 범위를 다시 전달 (09·12·14·16에 반영 필요).
- (개정 Step 13) `merge`·`merge_sub` 밖의 공용 Git 변경 명령은 프로젝트별 뮤텍스로 직렬화, 병렬 중 서버 머지가 옮긴 `<기본>`·상위 ref는 run 실패로 보지 않음, `push_failed`는 `merge`만 막고 `merge_sub`는 계속, 되돌리기 티켓은 첫 하위 항목에서 revert하고 나머지는 그 항목에 의존, 운영 반영 태그 `devserver-vX.Y.Z`는 이름이 다른 commit에 있으면 patch를 더 늘림(21 8.2절 반영 필요).
- (개정 Step 14) 릴리즈 대상은 태그 commit으로 고정하고 다른 티켓의 머지는 막지도 승인을 만료하지도 않음, 릴리즈의 실행 중 `build`·`test`도 자원 일시정지 금지, 배포 빌드는 Gradle 빌드 캐시를 끄고 이전 빌드 폴더를 삭제, `PLAY_SERVICE_ACCOUNT_FILE`은 `~/.config/devserver/` 아래만 허용 (11·19 7.1절 반영 필요).
- (개정 Step 15) 새 통제는 SEC-37~42와 11절(문서 끝, 기존 7~10절 번호 유지)에 두고, Slack은 `chat:write` 또는 Webhook만 허용, 업데이트 빌드 캐시는 AI와 분리한 `cache/_updater/`, 권한 도우미는 `SO_PEERCRED` 확인과 `tmp-clean` 권한 낮춤 추가. 보호 영역은 21 7.2절 그대로 두고 `cleanup/`·승인 코드 미포함은 잔여 위험 RR-6으로 기록 (12·13·15의 `slackUserId`·SEC-15 참조 제거, 15·21에 캐시 반영 필요).
- (개정 Step 16) 새 API는 12의 11.4~11.6절에 두고(기존 절 번호 유지), 자원 표본은 SSE 없이 5초 조회, 정리 후보 승인은 하나라도 검사에 실패하면 전체 `409`, 수동 롤백 API는 없음(자동 롤백·되돌리기 티켓·15 8.2절), `PATCH /me`는 삭제, 반영 중 배정 재개는 `409 update_in_progress`, 보호 파일 미확인 승인은 `409 protected_files_unconfirmed` (13에 반영 필요).
- (개정 Step 17) 새 화면은 S-25 자원(`/system/resources`)·S-26 디스크 정리(`/system/cleanup`)·S-27 자가 장애(`/incidents`)·S-28 운영 반영(`/t/:t/apply`)으로 두고, 앞의 3개는 시스템 화면의 탭으로 연결한다. 반영 승인은 S-09가 아닌 S-28에서 처리하고, 전역 배너 순서에 운영 반영·디스크 부족·자원 일시정지를 추가했다.
- (개정 Step 18) 서버 밖 프로세스(updater·monitor·rootd) 로그는 journal의 LOG-9로 두고, 병렬 부하는 AI 2개+빌드 1개+SSE 5개로 정의, 새 목표 NFR-22~28(롤백 5분 이내 포함), 버튼으로 만든 서버 장애 티켓은 등급·자동 반영 없는 일반 티켓 (11 SEC-32의 LOG 범위는 변경 없음, 17의 NFR 대응표에 22~28 반영 필요).
- (개정 Step 19) 새 설치 절차는 5.12(업데이트·감시)·5.13(권한 도우미) 선택 설치로 두고 기존 절 번호를 유지한다(기본 프로젝트 확인은 5.9절 안), unit·polkit 파일은 `deploy/`·실행 소스는 `deploy/updater/`·`deploy/rootd/`, 병렬 기준 사양은 12스레드/12GiB, Node 표준 API로 `SO_PEERCRED`를 읽을 수 없는 문제는 DM-8로 남기고 해결 전에는 도우미를 설치하지 않는다.
- (개정 Step 20) 새 예외는 `ERR-PAR/RES/CLN/HEAL/APL-*`(16의 2.11~2.15절), 수용 기준은 4.10~4.14절에 두고 ERR-DUP-2는 삭제, 인수 범위는 KPI-1~10. 정리 삭제 실패는 `failed` 기록 후 남은 경로를 관리자가 처리하며, OOM 종료는 `memory.events`로 확인해 비정상 종료로 센다 (08·15 반영 검토, 17의 ERR-DUP-2·Slack 답글 항목 갱신 필요).

## 2026-12-12 요구사항2.md 재실행 계획 (기본값 판단)

- 같은 요구가 다시 입력되어, 이미 완료된 Step 1~20(백업은 `.claude-spec-logs/`)은 다시 쓰지 않고 현재 `spec/`을 기준선으로 남은 17 개정·잔여 정합·README 갱신 3단계만 계획했다.
- (개정 Step 1·17) 새 기능은 마일스톤을 자원·정리·페르소나 기본 배정=M1, 계획 역할·하위 티켓 병합=M2, 자가 장애·운영 반영=M3로 배치하고 KPI-1~10은 M4에서 재판정, 정리·반영 시험은 임시 루트(NB-5~8)에서만 실행, DM-8 미해결 시 FR-CLN-5·SEC-42는 "미판정"으로 남김 (16·21에 별도 반영 필요 없음).
- (개정 Step 2·22) 잔여 반영 항목 25건을 점검한 결과 모두 이미 반영되어 있어 spec 문서는 고치지 않고 22번 점검 기록만 작성했다. 남은 것은 DM-8(결정 대기)뿐이다.
- (개정 Step 3) README에 18~22 문서와 단일 출처 항목, R18~R24 대응표(정의 문서·절)를 추가했고 누락 항목은 없었다. 22는 점검 기록(참고)으로만 둔다.
- (문서 간 충돌 검토) spec 23개 문서를 ID 정의·절 참조(713건)·API 경로·설정 키·임계값·상한 값 기준으로 대조한 결과 충돌이 없어 문서는 고치지 않았다. DM-8(결정 대기)만 그대로 남는다.

- (2026-12-12 최종 정리) 문서 간 중복 2건을 단일 출처로 축약했다: 자동 반영 금지 보호 영역 경로표는 21 7.2절만 두고 11은 참조(SEC-40 문구 포함), `impl_plan` 추가 지시문 전문은 08 5절만 두고 18 4.2절은 참조. ID·수치·절 참조 대조에서 다른 충돌은 없었고 DM-8은 그대로 결정 대기다.

## 2026-12-12 spec 기반 구현 계획 수립 (기본값 판단)

- 구현 계획(`plan.md`)은 17 9절 작업 분해(W0-1~W4-4)를 순서대로 따르되, 한 세션 크기로 나눠 M0~M4 전체를 57단계로 계획했다. 서버 코드는 02 6.1절대로 이 저장소의 `apps/`·`packages/`·`deploy/`에 두고 Bash 스크립트와 `spec/`은 수정하지 않는다.
- 모든 단계의 완료 조건에 `npm run verify`(lint·typecheck·test:unit·test:int·커버리지)를 포함한다. 커버리지 기준은 Step 1부터 설정한다.
- 마일스톤 완료 조건 중 사람만 할 수 있는 항목(외부 회선 휴대전화 시연, 실기기 푸시, DNS·TLS·systemd 실제 설치, `test:live`, 시험 호스트의 RT-8·RT-10, Play 계정)은 에이전트가 수행하지 않는다. 각 마일스톤 게이트 단계(Step 40·46·53·57)가 자동 판정 결과와 사람 확인 목록을 `docs/acceptance/M*.md`에 남기고, 자동 판정이 통과하면 다음 마일스톤 구현으로 넘어간다(사람 확인은 사후 수행).
- W3-6 `devserver-rootd`(권한 도우미)는 DM-8 미해결이므로 계획에 넣지 않고, 디스크 정리는 "도우미 없음" 경로(ERR-CLN-5)만 구현한다. M4 인수 문서에 "미판정: DM-8"로 남긴다.
- 계약 시험(`test:contract`)은 시험 코드를 작성하고 실제 `claude` 호출이 가능하면 1회 실행해 고정 샘플을 저장한다. 불가하면 기존 스크립트 로그 문구로 만든 샘플을 "추정"으로 표시하고 사람 실행 항목으로 남긴다.
- 시스템 설치(sudo·systemd·Caddy·polkit)는 실행하지 않고 `deploy/` 파일과 `docs/install.md`만 만든다. Playwright 브라우저를 설치할 수 없으면 E2E 실행을 사람 확인 항목으로 기록한다.
- (구현 Step 1) `eslint-plugin-import`가 ESLint 10을 지원하지 않아 ESLint 9.x로 고정, TypeScript 6·Vitest 5 최신 안정판 사용. 테스트 파일이 없어도 통과하도록 `--passWithNoTests`, 미구현 `test:e2e` 등은 자리 표시 스크립트로 둠. `*.md`는 Prettier 검사 제외.
- (구현 Step 2) 시험 파일도 타입 검사하도록 `apps/server/tsconfig.json`은 `src`+`test`(noEmit), 빌드는 `tsconfig.build.json`(test 제외, NB-4)로 분리. 가드 모듈은 `test/harness/`의 net·env·fs·system-repo로 나눠 `setup.ts`가 설치하고, 시험 루트는 워커당 `/tmp/devserver-test-<난수>/` 1개(종료 시 삭제). `DiskFsRoot.create(parent)`는 가드 때문에 시험 루트 아래에서만 해제 가능.
- (구현 Step 3) 가짜 `claude`는 프롬프트의 `작업 유형: <jobKind>` 줄로 판별, 시나리오 `result`는 시나리오 파일 기준 상대 경로(또는 절대), `delayMs`·`noResponse` 필드, 소비한 항목은 호출 기록(`CLAUDE_FAKE_LOG`)의 `callIndex`로 추적. 가짜 `gh`는 `GH_FAKE_ROOT`(bare는 `repos/<이름>.git`, PR은 `prs.json`). NB-3 가드는 setup이 `test/fakes/bin`을 PATH 맨 앞에 둔 뒤 claude·gh·systemctl을 검사.
- (구현 Step 4) 계약 시험은 별도 설정 `vitest.contract.config.ts`로 분리하고 unit·int에서 제외, V-1은 `--setting-sources user`에서 CLAUDE.md 미독 확인(서버가 프롬프트에 포함 필요), DM-2는 사용자 매니저로 재현해 PrivateTmp·ProtectSystem·ProtectHome 충돌·NoNewPrivileges 통과로 기록(시스템 unit 확인은 사람 항목).
- (구현 Step 5) `packages/shared`에 `zod@4`를 추가하고 `CURRENT_MILESTONE='M1'`·유형별 지원 시작 마일스톤(setup·issue M1, new_dev·subtask M2, enhancement M3, release M4)을 상수로 두었다. `impl_plan`의 `role`·`changeFiles`는 08 6.4절대로 느슨히 받고 `normalizeImplPlan`이 정규화한다.
- (구현 Step 6) 마이그레이션 SQL(`db/migrations/0000_part1_core.sql`)이 스키마 단일 출처이고(STRICT·부분 인덱스는 drizzle-kit이 만들 수 없어 07 5-1절대로 직접 작성), `db/schema/*.ts`는 타입 있는 질의용이며 열 이름 일치는 시험이 대조한다. `ticket_events.run_id`·`plans.source_run_id`는 `runs`가 Step 7에 있어 FK 없이 만들었고(없는 부모 테이블에 대한 FK는 INSERT를 막는다) Step 7 마이그레이션이 테이블 재작성으로 `ON DELETE SET NULL` FK를 추가해야 한다. `shared`는 `customConditions`(tsc)·vitest alias로 빌드 없이 소스를 쓰고, `npm run build`는 shared를 먼저 빌드하며 마이그레이션 폴더를 `dist/db/`로 복사한다. db 계층은 adapters를 import할 수 없어 저장소 함수는 `{clock.now, ids.next}` 구조 타입만 받는다.
- (구현 Step 7) 나머지 테이블(07 3.5~3.11)은 `0001_part2_activity.sql` 하나로 추가하고 spec의 DDL을 그대로 썼다. `ticket_events.run_id`·`plans.source_run_id` FK는 같은 파일 끝에서 테이블 재작성으로 추가한다. drizzle 마이그레이터가 트랜잭션으로 감싸 `foreign_keys=OFF`가 무효이므로 `runMigrations`가 트랜잭션 밖에서 FK를 끄고 적용 뒤 `foreign_key_check` 0행을 확인한다(실패 시 기동 중단, 백업 훅이 먼저 실행됨). 새 enum은 `packages/shared/src/status.ts`에 두고(`COMMENT_KINDS`는 기존 api 정의 재사용) 시험이 DB CHECK와 대조한다. 보존 정리는 `purgeExpired`(알림 90일·이벤트 24h·incidents 90일·정리 회차 365일·멱등 키 24h·세션 7일), 첨부 30일은 파일 삭제가 따르므로 `listExpiredAttachments`/`deleteAttachmentRows`로 분리하고 프로젝트 물리 삭제·휴지통은 해당 도메인 단계에서 구현한다. `releases`는 테이블·스키마만 만들고 저장소 함수는 두지 않았다.
- (구현 Step 8) 설정 키 정의·허용 계층·값 범위는 `apps/server/src/config/schema.ts`(Zod)가 03 7.2절 표의 코드 사본이고, 계층 값이 `null`이면 상속(저장은 행 삭제)이다. 병합(`mergeLayers`)은 계층에 허용되지 않은 키를 저장돼 있어도 무시한다. `server.env`는 파일 권한이 정확히 600이 아니면(400·700 포함) 거부하고 `process.env`에 넣지 않으며, 오류 문구에는 키 이름만 쓴다. `DATA_ROOT`는 기본 허용 루트(`~/project`)와 포함 관계면 기동 거부하고, 전역 `allowedRoots` 변경은 `proposeLayerChange`가 실제 경로(심볼릭 링크 해석)로 다시 검사한다. 스냅샷 직렬화(`snapshotEffective`)는 `runs.config_json`용이며 호출은 Step 15~17의 run 시작 코드가 한다.
- (구현 Step 9) 마스킹·암호화·권한 검사는 `config/secrets/`(커버리지 기준 대상), 로깅은 `logging/`에 두었다. 로그는 pino가 만든 줄을 파싱해 객체의 문자열 값에 SEC-32를 적용하고 다시 직렬화한다(JSON 텍스트에 정규식을 쓰면 `\S+` 패턴이 따옴표·뒤 필드까지 지운다). `master.key`는 원시 32바이트이고 파일 600보다 넓거나(그룹·기타·실행 비트) 폴더가 700보다 넓으면 읽지 않는다(400은 허용, 기존 `server.env` 검사는 정확히 600 유지). 스트림 마스커의 여러 줄 개인키 블록은 END가 나올 때까지 버리며(200줄 상한 없이 메모리에 모으지 않음) `***` 1줄만 낸다. 다음 날 gzip·보존 삭제는 일일 정리 단계에서 구현한다.
- (구현 Step 10) `main.ts`의 `startServer`가 기동 순서(설정→DB 마이그레이션[적용 전 `<dataRoot>/backups/` online backup]→`supervisor.recover()`→listen `127.0.0.1`→`READY=1`→배정 시작)를, `lifecycle.ts`가 종료 순서(`STOPPING=1`→배정 중단→SIGTERM→20초 뒤 SIGKILL→중단 기록→HTTP·DB·로그 닫기)를 구현하며 큐·엔진은 `ProcessSupervisor` 인터페이스로 Step 15~17에서 연결한다(지금은 `NoopSupervisor`). `sd_notify`는 Node가 unix datagram 소켓을 못 만들어 `systemd-notify`를 인자 배열로 실행(`NOTIFY_SOCKET` 있을 때만), watchdog는 `/healthz`와 같은 검사가 통과할 때만 20초마다 통지. `/healthz`는 `Host` 검사의 예외로 루프백 이름(`127.0.0.1`·`localhost`)도 허용(`devserver-monitor`가 부름). 멱등성은 `config: { idempotent: true }` 라우트에만 적용되고 인증 단계(Step 11)가 `request.userId`를 채워야 하며, 4xx·5xx 응답과 중단된 요청은 키를 풀어 재전송을 허용한다. `Origin` 검사만 이 단계에 있고 `X-CSRF-Token`·세션·분당 600회 제한·`setup_required`는 Step 11에서 더한다.
- (구현 Step 11) 인증 계층은 `buildApp`의 `deps.auth`(마스터 키·`SESSION_SECRET`)가 있을 때만 `/api/v1`에 걸리고(운영 `main()`은 `loadMasterKey()`를 항상 넘김, 없으면 Step 10식 골격 시험용), 훅 순서는 `setup_required`(503)→세션(401)→분당 600회(429)→`X-CSRF-Token`(403)이며 로그인 계열만 `config.public`이다. Argon2id는 순수 JS가 없어 `@node-rs/argon2`(m=19456,t=2,p=1)를 추가했다. TOTP 비밀키·복구 코드 해시는 07·11 6.1절대로 `secret_refs`(`totp_secret:<userId>`·`totp_recovery:<userId>`, 재설정 대기 `totp_pending:<userId>`)에 AES-GCM으로 저장하고, 로그인 실패 횟수·기기 쿠키 해시·사용한 TOTP 구간·challenge 해시는 `server_state`(`auth.*` 키)에 둔다(등록 중 비밀키는 challenge 행에 암호화해 보관). 복구 코드는 `xxxxx-xxxxx`(소문자·혼동 문자 제외), 저장은 `SESSION_SECRET` HMAC. 계정 잠금(연속 5회)은 `__Host-ds_device` 소지 기기에는 적용하지 않고 실패는 계속 센다. CLI는 15 5.9절의 이름(`devserver admin create|reset-password|reset-2fa|unlock`)을 따랐고 plan의 `create-account`·`reset-totp`·`revoke-sessions`는 쓰지 않았다(`reset-*`은 모든 세션·기기 쿠키 폐기). `POST /auth/logout`의 "푸시 구독 삭제"는 구독이 세션·기기와 연결되는 열이 없어 푸시 단계(알림 구현)로 미뤘고, SEC-6 알림은 `onSecurityEvent`/`AuthOptions.notify` 훅까지만 두고 실제 푸시·Slack 발송은 알림 단계에서 연결한다. 열려 있는 SSE의 60초 내 종료는 `AuthService.isSessionActive`만 제공하고 SSE 단계가 호출한다. `/api/v1` 아래 미등록 경로는 인증 없이도 404다.
