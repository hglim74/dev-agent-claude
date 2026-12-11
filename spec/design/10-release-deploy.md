# 10. 릴리즈 빌드 및 Google Play 배포 자동화 설계

이 문서는 릴리즈 티켓의 버전 결정, 빌드, 산출물 보관, 최종 시험, 배포 승인, Google Play 배포, 사람이 해야 하는 단계의 안내를 정의한다. 용어와 ID는 `spec/01-overview.md`, 설정 키 `deploy.*`는 `spec/requirements/03-projects.md` 7절, 상태·전이(`T-REL-*`, `holdReason`, `APR-2`)는 `spec/requirements/05-workflows.md` 7절, 테이블은 `spec/design/07-data-model.md` 3.8절, 작업·명령 실행은 `spec/design/08-agent-engine.md`, 브랜치·태그·머지·push는 `spec/design/09-git-github.md`, 병렬 실행·빌드 슬롯·자원 일시정지는 `spec/design/19-scheduling-resources.md`, 디스크 정리는 `spec/operations/20-disk-cleanup.md`, 서버 자신의 운영 반영은 `spec/operations/21-self-healing.md`를 따른다. 원문 항목 R15.4.1, R16.2와 R19·R21~R24의 릴리즈 부분을 다룬다.

비밀값 암호화·접근 차단(Step 11), API(Step 12), 화면(Step 13), 로그·백업(Step 14)은 각 담당 문서가 정의한다.

**확인 필요** 표시는 공식 문서나 실제 계정으로 확인하지 못한 Google Play 정책·API 제약이다. 구현 착수 시 확인하고 결과를 이 문서에 반영한다(11절).

## 1. 기능 요구사항

| ID | 기능 | 수용 동작 | 절 |
|---|---|---|---|
| FR-REL-1 | 릴리즈 생성 | 버전, 트랙, 단계적 출시 비율, 출시 노트를 입력받아 검증한다. | 3 |
| FR-REL-2 | 버전 반영·태그 | 프로젝트 유형별 버전 파일만 바꿔 commit하고 로컬 태그를 만든다. | 4 |
| FR-REL-3 | 릴리즈 빌드 | 태그 commit에서 빌드하고 산출물의 서명·앱 ID·버전을 검사한다. | 5 |
| FR-REL-4 | 산출물 보관 | 산출물과 SHA-256을 티켓 worktree 밖에 보관한다. | 6 |
| FR-REL-5 | 최종 시험 | 태그 commit에서 `testCommand`를 실행하고 결과를 남긴다. | 7.1 |
| FR-REL-6 | 배포 승인 | 승인 판단에 필요한 정보를 보여 주고, 사람의 승인 없이는 배포하지 않는다. | 7.2 |
| FR-REL-7 | Play 업로드·트랙 배포 | Google Play Developer API로 AAB를 올리고 트랙에 반영한다. | 8 |
| FR-REL-8 | 단계적 출시 | 비율 확대·중단·재개·완료를 관리자의 버튼으로만 실행한다. | 8.5 |
| FR-REL-9 | 중복 배포 방지 | 재실행 전에 원격을 조회하고, 확인할 수 없으면 사람에게 묻는다. | 8.4 |
| FR-REL-10 | 서명 키·서비스 계정 | 저장소 밖에 보관하고 AI와 로그에 노출하지 않는다. | 9 |
| FR-REL-11 | 수동 단계 안내 | 자동화할 수 없는 단계마다 가이드 문서를 티켓에 만들고 재개 조건을 검사한다. | 10 |
| FR-REL-12 | 배포 어댑터 | Google Play 이외 대상을 같은 인터페이스로 추가할 수 있다. | 12 |
| FR-REL-13 | 대상 commit 고정 | 다른 티켓이 병렬로 머지되어도 빌드·시험·승인·업로드의 대상은 태그 commit과 그 산출물 하나다. | 7.3 |
| FR-REL-14 | 빌드·배포 보호 | 실행 중인 릴리즈 작업은 자원 부족으로 멈추지 않고, 산출물·서명 키는 디스크 정리가 지우지 않는다. | 5.3, 6, 9.1 |

## 2. 전체 단계와 자동·사람 구분

| ID | 단계 | 티켓 상태 | 구분 | 사람이 하는 일 / 재개 조건 |
|---|---|---|---|---|
| RS-01 | 릴리즈 티켓 생성 | `open` | 사람 | 3절 입력 → 저장하면 자동 시작 |
| RS-02 | 사전 점검 | `versioning` | 자동 | 실패 시 9.4절 안내 → "재시도" |
| RS-03 | 버전 반영·태그 | `versioning` | 자동 | — |
| RS-04 | 릴리즈 빌드·산출물 검사 | `building` | 자동 | — |
| RS-05 | 최종 시험 | `testing` | 자동 | — |
| RS-06 | 배포 승인 | `release_approval` | 사람 | G-APR(10.4절) → "승인" 또는 "반려" |
| RS-07 | 머지·태그 push | `merging` | 자동 | 다른 머지가 실행 중이면 대기(`merge_queue`). push 실패 시 `push_failed`(09 6.3절) |
| RS-08 | 업로드·트랙 반영 | `deploying` | 자동 | — |
| RS-09 | 반영 확인 | `deploying` | 자동 | 조회할 수 없으면 G-VERIFY |
| RS-10 | 콘솔 작업(최초 등록, 등록정보, 설문, 심사 등) | `manual_step` | 사람 | 10.3절의 가이드별 재개 조건 |
| RS-11 | 단계적 출시 조절 | `done` 이후 | 사람(버튼) → 자동 실행 | 8.5절 |

자동 단계에는 `claude`를 쓰지 않는다. 릴리즈에서 AI가 하는 일은 실패 원인 분석(`failure_analysis`, 파일 변경 없음)뿐이며, 그 역할은 `release_engineer`다(05 7절, 18).

## 3. 릴리즈 생성 입력 (FR-REL-1)

| 입력 | 필수 | 규칙 | 기본값 |
|---|---|---|---|
| 제목 | O | 04 2.2절 | `릴리즈 <versionName>` |
| `versionName` | O | `^(0\|[1-9]\d*)\.(0\|[1-9]\d*)\.(0\|[1-9]\d*)$`. 같은 이름의 태그가 없어야 함 | 현재 버전의 patch + 1. 현재 버전을 못 읽으면 빈 값 |
| `versionCode` | `flutter`·`android`만 | 정수, 4.2절 | 4.2절의 제안값 |
| 트랙 | `google_play`만 | `internal`·`alpha`(비공개)·`beta`(공개)·`production` | `deploy.track` |
| 출시 비율 | X | `production`만. 0 초과 100 이하 %, 100은 전체 출시 | 100 |
| 출시 노트 | `google_play`만 | 언어별 1~500자(글자 수 상한은 **확인 필요**). `ko-KR` 필수, 다른 언어 추가 가능 | 생성 시점의 `<기본>`에 직전 릴리즈 태그 이후 머지된 티켓의 제목 목록(500자에서 자름) |

- 같은 프로젝트에 종료되지 않은 릴리즈 티켓이 있으면 생성을 거부한다(05 7절).
- `deploy.target=none`이면 트랙·비율·출시 노트를 받지 않는다. 버전 파일이 없는 `other` 프로젝트는 `versionName`만 받아 태그만 만든다.
- 입력값은 `deploy.*` 스냅샷과 함께 `releases.config_json`에 저장한다(A4). 입력값은 `open`, `release_rework`, 태그를 만들기 전의 `versioning` 실패 상태에서만 바꿀 수 있다.
- 생성과 "다시 시작" 때는 직전 릴리즈 태그 이후의 빌드 관련 파일 변경 목록을 보여 주고 확인과 재인증을 받는다(`spec/operations/11-security.md` SEC-35).
- A4의 "시작 시"는 **시도(`attempt_no`)의 시작**이다. "다시 시작"과 태그를 만들기 전의 "재시도"는 프로젝트의 현재 `deploy.*`를 다시 읽고, 태그를 만든 뒤의 "재시도"는 저장한 값을 쓴다.

## 4. 버전 결정·반영·태그 (FR-REL-2)

### 4.1 유형별 버전 파일

| 유형 | `deploy.versionFile` | 읽고 바꾸는 값 | 예 |
|---|---|---|---|
| `flutter` | `pubspec.yaml` | 최상위 `version: <versionName>+<versionCode>` 1줄 | `version: 1.2.0+12` |
| `android` | `app/build.gradle.kts` 또는 `app/build.gradle` | `defaultConfig`의 `versionName`, `versionCode` 리터럴 | `versionCode = 12`, `versionName = "1.2.0"` |
| `node` | `package.json` | `version` 필드. `package-lock.json`이 있으면 루트 버전도 함께 | `"version": "1.2.0"` |
| `other` | 지정한 파일 또는 없음 | 파일 첫 줄이 버전 값 하나인 텍스트 파일(예: `VERSION`)만 지원 | `1.2.0` |

- 해당 값만 바꾸고 다른 줄, 주석, 들여쓰기, 줄바꿈 문자는 유지한다. 빌드 스크립트를 실행해 값을 읽지 않는다.
- 대상 값이 0개 또는 2개 이상이거나 리터럴이 아니면(변수, `flutter.versionCode` 참조 등) T-C-06이다. 안내: "버전 파일에 리터럴 값을 두거나 `deploy.versionFile`을 고치세요". `buildTypes`·`productFlavors`의 버전 재정의는 지원하지 않는다.
- `flutter` 프로젝트의 `android/app/build.gradle(.kts)`에 `versionCode`·`versionName` 리터럴이 있어 `pubspec.yaml` 값을 무시하는 경우는 5.2절의 산출물 검사에서 불합격한다.

### 4.2 `versionCode` 규칙

1. 제안값 = `max(파일의 값, 같은 프로젝트의 releases.version_code 최댓값, 조회한 원격 최댓값) + 1`.
2. 원격 최댓값은 Play의 번들 목록(`edits.bundles.list`)과 트랙의 `versionCodes`에서 읽는다. 조회할 수 없으면 제외하고 화면에 "원격 버전 미확인"을 표시한다.
3. `google_play`에서 입력값이 원격 최댓값 이하이면 거부한다. Play는 한 번 올린 `versionCode`를 다시 받지 않는다고 본다(승인 후 반려·취소로 업로드하지 않은 값은 재사용 가능).
4. 허용 범위는 1~2,100,000,000이다(상한은 **확인 필요**).

### 4.3 commit·태그

- `versioning` 작업(`jobs.kind='version'`)이 사전 점검(9.4절) → 파일 변경 → `chore(release): 버전 1.2.0 [SHOP-30]` commit → 로컬 주석 태그 `v1.2.0` 순으로 한다(09 3.2·3.3절, T-REL-02).
- 파일의 값이 이미 목표값이면 파일을 바꾸지 않고 현재 HEAD에 태그만 만든다.
- 태그의 원격 push는 배포 승인 후 `merging`에서만 한다(T-REL-08).
- `releases`에 `version_name`, `version_code`, `tag_name`, `tag_commit_sha`를 저장한다.
- "다시 시작"은 미push 태그를 지우고 `attempt_no`를 1 늘린 뒤 처음부터 한다(09 7.2절). 같은 `versionName`을 다시 쓸 수 있다.

## 5. 릴리즈 빌드 (FR-REL-3)

### 5.1 실행

- `building` 작업(`jobs.kind='build'`, `resource='build'`, `command_runs.kind='deploy_build'`)이 티켓 worktree를 태그 commit에 detach하고 `deploy.buildCommand`(`deploy.target=none`이면 `buildCommand`)를 `bash -c`로 실행한다. 제한 시간은 `commandTimeoutMinutes`다.
- Android 우선 지원: `flutter build appbundle --release`, `./gradlew bundleRelease`. 업로드 형식은 AAB만 지원한다(APK 업로드는 초기 버전에서 제외).
- 빌드 전에 worktree의 기존 `deploy.artifactPath` 파일을 지워 이전 산출물이 섞이지 않게 한다. 이 경로가 Git 추적 파일이면 지우지 않고 T-C-06이다.
- 빌드 전에 worktree 안의 `build/`, `app/build/`, `android/build/`, `android/app/build/` 중 Git 추적 파일이 0개인 폴더를 지운다. 이전 시도의 중간 산출물을 재사용하지 않기 위해서다.
- 서명 값은 9.2절의 방법으로 **이 명령에만** 전달한다. SEC-35의 확인은 생성 시점의 `<기본>` 기준이므로, 그 뒤 브랜치 생성(T-REL-01) 전에 다른 티켓이 빌드 관련 파일을 바꿔 머지했으면 서명 값을 주지 않고 T-C-06이다. 이때 "재시도"는 같은 결과이므로 "다시 시작"에서 변경 목록을 다시 확인한다.
- 자동 재시도는 없다(08 7.3절). 실패하면 로그 끝 200줄을 코멘트에 남기고 `failure_analysis`를 1회 등록한다. 유일한 예외는 19 9절의 캐시 락 실패(`Timeout waiting to lock`) 30초 후 1회 재실행이다.

### 5.2 산출물 검사

`deploy.target=google_play`는 아래를 모두 통과해야 `testing`으로 간다.

| ID | 검사 | 방법 | 실패 예시 메시지 |
|---|---|---|---|
| AC-1 | 파일 존재, 크기 1바이트 이상, 수정 시각이 빌드 시작 이후 | 파일 정보 | "산출물이 없습니다: build/app/outputs/bundle/release/app-release.aab" |
| AC-2 | 서명되어 있고 인증서 SHA-256이 등록한 업로드 키와 일치 | `jarsigner -verify`, `keytool -printcert -jarfile` | "디버그 키로 서명되었습니다" |
| AC-3 | 앱 ID = `deploy.packageName` | `bundletool dump manifest` | "앱 ID 불일치: com.example.shop" |
| AC-4 | `versionCode`·`versionName` = 릴리즈 입력값 | 같음 | "versionCode 11, 요청 12" |
| AC-5 | worktree의 추적 파일이 바뀌지 않음 | `git status --porcelain` | 바뀐 파일은 09 5.2절 6단계 방식으로 patch 저장 후 되돌리고 경고 |

- `bundletool`(JAR)은 호스트에 별도 설치한다. 서버 설정 `server.env`의 `BUNDLETOOL_JAR`로 지정하며, 없으면 RS-02 사전 점검에서 불합격이다.
- `deploy.target=none`은 AC-5만 검사하고, `deploy.artifactPath`가 있으면 그 파일을 6절에 따라 보관한다.

### 5.3 병렬 실행 중의 빌드와 자원 (FR-REL-14)

릴리즈 중에도 같은 프로젝트와 다른 프로젝트의 티켓은 계속 실행·머지된다. 서버는 개발 티켓의 배정이나 머지를 릴리즈 때문에 막지 않는다.

| 항목 | 규칙 |
|---|---|
| 빌드 슬롯 | `build`·`test` 작업은 `maxConcurrentBuilds`(기본 1)의 슬롯을 잡는다. 없으면 `queue.blockedBy=build_slot`(`빌드 순서 대기`)이다. |
| 격리 | 릴리즈 티켓 전용 worktree와 샌드박스를 쓴다. 산출물 폴더를 다른 worktree와 공유·링크하지 않는다. |
| 시험 포트 | `testCommand`와 배포 빌드에도 19 9절의 `DEVSERVER_PORT_BASE`·`DEVSERVER_PORT_COUNT`·`PORT`를 전달한다. |
| `exclusiveTests=true` | `deploy.buildCommand`도 `testCommand`와 같이 그 프로젝트에서 한 번에 1개만 실행한다. |
| Gradle | 배포 빌드에는 `GRADLE_OPTS=-Dorg.gradle.daemon=false -Dorg.gradle.caching=false`를 전달한다. 서명 값을 가진 데몬을 남기지 않고, 다른 티켓이 만든 빌드 캐시 결과를 쓰지 않는다(V-10). |
| 의존성 캐시 | `<dataRoot>/cache/<slug>/`는 같은 프로젝트의 AI·명령도 쓸 수 있다(11 5.2절). 받은 의존성의 변조는 7.3절의 보장 범위 밖의 남는 위험이다. |

**자원 일시정지 금지**: 릴리즈 티켓의 `version`·`build`·`test`·`merge`·`deploy` 작업은 **실행을 시작한 뒤에는** 메모리·부하·디스크 부족(비상 정지 포함)을 이유로 멈추지 않는다. 일시정지 대상은 19 7.1절 순서의 다른 작업에서 고른다.

- 개발 티켓의 `build`·`test` 작업은 기존대로 일시정지 대상이다. 릴리즈의 `failure_analysis`(AI)도 대상이다.
- 시작 전에는 19 6.3절의 배정 조건을 똑같이 적용한다. 예: `E=2.1GiB`면 릴리즈 빌드는 `자원 대기`로 기다린다.
- 자원 부족으로 명령이 실패하면(OOM 종료, `ENOSPC`) T-C-06이며 "재시도"가 같은 태그 commit에서 처음부터 빌드한다. 부분 산출물은 보관·승인하지 않는다.
- 관리자의 "일시정지"·"취소"는 05 10절대로 할 수 있다.

## 6. 산출물 보관 (FR-REL-4)

| 항목 | 값 |
|---|---|
| 위치 | `<dataRoot>/artifacts/<slug>/<티켓키>/<attempt_no>/` |
| 파일 | AAB, `release.json`(버전, commit, SHA-256, 빌드 명령, 도구 버전, 빌드 시각), 있으면 난독화 매핑(`build/app/outputs/mapping/release/mapping.txt` 또는 `app/build/outputs/mapping/release/mapping.txt`) |
| DB | `releases.artifact_path`(`dataRoot` 기준 상대 경로), `artifact_sha256` |
| 권한 | 폴더 700, 파일 600. 웹 다운로드는 로그인한 관리자만 |

- 승인·업로드는 worktree가 아니라 **보관 사본**을 쓴다. 업로드 직전에 SHA-256을 다시 계산해 승인 값과 비교한다.

| 릴리즈 결과 | 보관 기간 |
|---|---|
| `done` | 프로젝트별 최근 10개 릴리즈는 계속 보관, 그보다 오래된 것은 완료 90일 후 파일 삭제 |
| `canceled`, 이전 `attempt_no` | 30일 후 파일 삭제 |
| 프로젝트 삭제 | 07 6절의 물리 삭제 때 함께 삭제 |

**디스크 정리 보호**: `<dataRoot>/artifacts/` 전체(AAB, `release.json`, 매핑 파일)는 20의 자동 삭제 허용 목록에도 삭제 후보에도 넣지 않는다. 여유 공간이 2GB 미만이어도, 관리자 승인으로도 정리 화면에서 지울 수 없다. 삭제는 위 표의 보존 기간 만료와 프로젝트 삭제뿐이며, 디스크가 부족해도 기간을 줄이지 않는다. 종료되지 않은 릴리즈 티켓의 worktree와 프로젝트 캐시는 진행 중 프로젝트로 보호된다(20 3.1절).

파일을 지워도 `releases` 행과 SHA-256은 남기고 화면에 "산출물 만료"를 표시한다. 매핑 파일의 Play 업로드(`edits.deobfuscationfiles`)는 파일이 있을 때 8.3절에서 함께 하며, 실패는 경고만 남긴다.

## 7. 최종 시험과 배포 승인

### 7.1 최종 시험 (FR-REL-5)

- `testing` 작업(`jobs.kind='test'`)이 태그 commit의 worktree에서 `testCommand`를 실행한다. 종료 코드 0이면 `release_approval`(T-REL-04).
- 빈 값이면 실행하지 않고 승인 요청에 "시험 명령 없음" 경고를 표시한다.
- 실패하면 승인 요청을 만들지 않는다. 일시적 오류는 "재시도", 코드 수정이 필요하면 이슈 티켓 처리 후 "다시 시작"한다.
- 실기기·에뮬레이터 시험은 서버가 자동 실행하지 않는다. 필요하면 `testCommand`에 포함하거나, 관리자가 `internal` 트랙 배포 후 기기에서 확인하고 승격 릴리즈를 만든다(8.6절).

### 7.2 배포 승인 요청 (FR-REL-6)

승인 요청(`approvals.kind='release'`, `commit_sha`=태그 commit, `version_name`, `artifact_sha256`) 코멘트에는 아래를 모두 담는다.

| 항목 | 예 |
|---|---|
| 앱 ID, 버전 | `com.example.shop`, `1.2.0 (12)` |
| 트랙, 출시 비율 | `production`, 10% |
| 대상 commit, 태그 | `a1b2c3d`, `v1.2.0` |
| 산출물 | 파일명, 크기, SHA-256, 서명 인증서 SHA-256, 다운로드 링크 |
| 포함 변경 | 머지 commit이 태그 commit의 조상이고 직전 릴리즈 태그의 조상이 아닌 티켓 목록과 commit 수(`done` 시각이 아니라 Git 이력으로 판정) |
| 빌드·시험 결과 | 명령, 종료 코드, 소요 시간, 로그 링크, "시험 명령 없음" 경고 |
| 출시 노트 | 언어별 전문 |
| 경고 | 이 빌드에 없는 기본 브랜치 commit 수, 원격 버전 미확인, 직전 단계적 출시가 진행·중단 상태 |
| 예정된 사람 단계 | 최초 등록 여부, 마지막으로 확인한 스토어 항목(10.5절) |
| 되돌릴 수 없음 | "업로드한 versionCode는 다시 쓸 수 없고, 이미 받은 사용자의 앱은 되돌릴 수 없습니다" |

**승인 없는 배포 금지**

1. 사람의 승인 없이 배포는 **어떤 경로로도 실행되지 않는다**. AI, 코멘트 본문, `onConflict=auto`, 설정, 재시작 복구, "재시도", 자가 장애의 자동 반영(13절)은 승인을 대신할 수 없다(APR-2, KPI-6).
2. Slack은 발송 전용이다(04 6.1절). 승인 요청·수동 단계 알림은 요약(500자 이내)과 웹 링크만 보낸다. 승인은 로그인한 관리자의 웹 "승인" 버튼뿐이며 감사 로그에 남는다. 배포 승인·승격과 출시 비율 확대·재개·전체 출시에는 재인증이 필요하다(11 7절). 출시 중단은 긴급 조치라 재인증하지 않는다.
3. 서버는 `merging`·`deploying` 진입 시와 Play 쓰기 호출(업로드, 트랙 변경, edit commit) 직전에 `approvals`에서 `state='approved'`이고 버전·commit·SHA-256이 일치하는 행을 확인한다. 없으면 호출하지 않고 T-C-06이며 감사 로그에 `result='denied'`를 남긴다.
4. 대상이 달라지면 요청을 만료한다(T-REL-06).
5. 8.5절의 단계적 출시 조절은 버튼 확인 1회가 그 변경에 대한 승인이며 감사 로그에 전후 값을 남긴다.
6. `claude` 프로세스는 서비스 계정 키와 서명 키를 받지 않는다(9.3절).

### 7.3 병렬 실행 중 대상 commit 고정 (FR-REL-13)

대상 commit `T`는 `releases.tag_commit_sha`(버전 태그가 가리키는 commit)다. `<기본>`이 얼마나 앞서 가도 한 시도(`attempt_no`) 안에서 `T`는 바뀌지 않는다.

| ID | 시점 | 확인 | 어긋나면 |
|---|---|---|---|
| PIN-1 | 빌드 직전·직후, 시험 직전 | worktree HEAD = 로컬 태그의 commit = `T`. 직전에는 `git status --porcelain`도 빈 값(직후의 추적 파일 변경은 AC-5) | T-C-06, 산출물을 보관·승인하지 않음 |
| PIN-2 | 산출물 보관 | 임시 이름으로 복사한 뒤 이름을 바꿔 확정하고 `release.json`에 `T`와 SHA-256 기록. 확정한 파일은 덮어쓰지 않는다. 승인 요청 전의 "재시도"로 다시 빌드하면 새 파일과 SHA-256으로 통째로 교체한다 | T-C-06 |
| PIN-3 | 승인 요청·승인 | `approvals.commit_sha=T`, `artifact_sha256`=보관 파일의 값 | 요청 만료(T-REL-06) |
| PIN-4 | `merging` | 로컬 태그 = `T`이고 `ticket/<키>`가 `T`를 포함 | T-C-06 |
| PIN-5 | Play 쓰기 호출 직전 | 7.2절 3항 | 호출하지 않음 |

**다른 티켓의 머지 처리**

| 상황 | 처리 | 승인 |
|---|---|---|
| 브랜치 생성 후 다른 티켓이 `<기본>`에 머지 | 릴리즈 브랜치에 가져오지 않는다. 산출물에 포함하지 않으며 다음 릴리즈 대상이다 | 유지 |
| 승인 대기 중 다른 머지 | 승인 화면이 열릴 때마다 `git rev-list --count T..<기본>`으로 "이 빌드에 없는 commit 수"를 다시 계산해 표시 | 유지(만료 사유 아님) |
| 그 변경도 넣고 싶음 | 관리자가 "반려" → "다시 시작". 새 `T`로 빌드·시험·승인을 다시 한다 | 만료 |
| 릴리즈 `merge` 차례에 `<기본>`이 앞서 있음 | 최신 `D`에 `--no-ff`로 머지(09 5.0절). 머지 commit `M`은 배포 대상이 아니며 다시 빌드·시험하지 않는다. 태그는 `T`에 그대로 둔다 | 유지 |
| 머지 충돌 | 수정 티켓 없이 T-C-06. "다시 시작" 또는 "취소"(09 5.3절) | "다시 시작"이면 만료 |
| 그 사이 원격 `<기본>` 변경으로 push 거부 | 09 6.3절 "다시 머지". `T`와 산출물은 같다 | 유지 |

예: `SHOP-30`이 `T=a1b2c3d`로 승인 대기 중일 때 `SHOP-31`의 수정이 `main`에 머지된다. 승인하면 `a1b2c3d`에서 만든 AAB가 올라가고 `v1.2.0`도 `a1b2c3d`를 가리킨다. `main`에는 두 변경이 모두 있으며, `SHOP-31`은 `v1.2.0`의 "포함 변경"에 없다.

확인 시나리오: 빌드·승인 대기·머지의 각 시점에 다른 티켓의 머지를 주입해도, 업로드한 파일의 SHA-256 = 승인 값이고 태그 commit = `approvals.commit_sha`여야 한다.

## 8. Google Play 배포 (FR-REL-7)

### 8.1 트랙

| 설정 값 | 콘솔 명칭 | API 트랙 이름 | 용도 |
|---|---|---|---|
| `internal` | 내부 테스트 | `internal`(API 문서의 `qa` 표기와의 관계는 **확인 필요**) | 기본값. 빠른 기기 확인 |
| `alpha` | 비공개 테스트 | `alpha` | 지정한 테스터 |
| `beta` | 공개 테스트 | `beta` | 누구나 참여 |
| `production` | 프로덕션 | `production` | 전체 사용자 |

- 사용자 정의 비공개 트랙, 폼 팩터 트랙(`wear:production` 등)은 초기 버전에서 제외한다.
- 2023-11-13 이후 만든 **개인** 개발자 계정은 프로덕션 신청 전에 테스터 12명 이상이 14일 연속 참여한 비공개 테스트가 필요하다. 신청·승인은 사람이 콘솔에서 한다(G-ACCESS). 요건은 바뀔 수 있으므로 착수 시 **확인 필요**.

### 8.2 어댑터 구현

- `adapters/deploy/google-play/`가 Google Play Developer API v3(`androidpublisher`, OAuth 범위 `https://www.googleapis.com/auth/androidpublisher`)를 서비스 계정으로 호출한다. fastlane이나 Gradle 게시 플러그인은 쓰지 않는다.
- 모든 호출은 `command_runs.kind='deploy'`에 메서드, 상태 코드, 오류 사유를 기록한다. 토큰과 키 내용은 기록하지 않는다.
- HTTP 429·5xx·네트워크 오류는 10초, 60초, 300초 뒤 최대 3회 다시 시도한다. 단, `edits.commit`은 자동으로 반복하지 않고 8.4절의 조회를 먼저 한다. 그 밖의 4xx는 바로 실패다.
- 호출 할당량은 **확인 필요**.

### 8.3 업로드 절차

| 순서 | 호출 | `releases.deploy_state` |
|---|---|---|
| 1 | 승인 확인(7.2절), 산출물 SHA-256 재확인 | `not_started` |
| 2 | `edits.insert` → `editId`를 `remote_ref`에 저장 | `not_started` |
| 3 | `edits.bundles.upload`(재개 가능 업로드). 응답의 `versionCode`·`sha256`을 보관 값과 비교(`sha256` 응답 필드는 **확인 필요**) | `uploading` → `uploaded` |
| 4 | 매핑 파일이 있으면 `edits.deobfuscationfiles.upload` | `uploaded` |
| 5 | `edits.tracks.update`: 해당 트랙에 `versionCodes`, `name`(=`versionName`), `releaseNotes`, `status`, `userFraction` | `uploaded` |
| 6 | `edits.validate` | `uploaded` |
| 7 | `edits.commit` | 응답 성공 후 8.4절 확인 |

트랙 반영 값:

| 상황 | `status` | `userFraction` |
|---|---|---|
| 전체 출시(비율 100) | `completed` | 생략 |
| 단계적 출시(`production`, 비율 < 100) | `inProgress` | 비율 ÷ 100(0 초과 1 미만) |
| 게시 전 앱(최초 심사 전, API가 draft만 허용) | `draft` | 생략. 이후 G-DRAFT |

- 커밋 전의 변경은 사용자에게 반영되지 않는다. 실패하면 edit을 버리고(`edits.delete`, 실패 무시) 처음부터 다시 한다. edit의 유효 시간과, 콘솔에서 동시에 변경하면 edit이 무효가 되는지는 **확인 필요**.
- `edits.commit`에는 `changesInReviewBehavior=ERROR_IF_IN_REVIEW`를 지정한다. 심사 중인 변경을 서버가 취소하지 않으며, `CHANGES_ALREADY_IN_REVIEW`면 G-REVIEW로 대기한다.
- commit이 "자동으로 심사에 보낼 수 없다"는 오류를 내면 `changesNotSentForReview=true`로 1회 다시 commit하고 G-REVIEW("콘솔에서 심사 제출")를 만든다(오류 조건·문구는 **확인 필요**).
- 게시 전 앱이라 draft만 허용된다는 오류가 나면 `draft`로 1회 다시 반영한다(해당 오류 문구와 조건은 **확인 필요**).

### 8.4 반영 확인과 중복 방지 (FR-REL-9)

**확인**: 새 edit을 만들어 `edits.tracks.get`으로 대상 트랙에 해당 `versionCode`와 기대한 `status`가 있는지 보고, 조회용 edit은 삭제한다. 있으면 `deploy_state='verified'`, `verified_at` 저장, `done`(T-REL-12).

- 확인은 commit 직후, 실패하면 30초, 2분, 10분 뒤 다시 한다. 모두 실패하면 `deploy_state='unknown'`, G-VERIFY.
- `done`은 "API 상 트랙에 반영됨"을 뜻한다. 심사 통과와 스토어 노출 완료를 뜻하지 않으며 완료 코멘트에 그렇게 적는다. 심사 상태를 API로 조회할 수 있는지는 **확인 필요**(할 수 없다고 가정한다). 관리형 게시를 켜면 API의 `status`가 실제 노출과 다를 수 있다.

**재실행**(재시도, 서버 중단 후 재개)은 항상 원격 조회부터 한다.

| 원격 상태 | 처리 |
|---|---|
| 트랙에 해당 `versionCode`와 기대 `status`가 있음 | 다시 올리지 않고 확인 완료 |
| 번들은 있으나 트랙에 없음 | 산출물 SHA-256 일치를 확인하고 5단계부터(번들을 다시 올리지 않음) |
| 번들 없음 | 2단계부터 |
| 같은 `versionCode`의 다른 산출물이 있음 | T-C-06. `deploying`에서는 "다시 시작"이 없으므로 "취소" 후 더 큰 `versionCode`로 새 릴리즈 티켓 |
| 조회 실패 | 자동 재실행하지 않음. `action` / `failed`, 관리자가 "재시도" 또는 콘솔 확인 후 G-VERIFY |

**오류 분류**

| 오류 | 처리 |
|---|---|
| 401·403(키 폐기, 권한 부족) | T-C-06, 9.4절 안내 → "재시도" |
| 앱을 찾을 수 없음(404) | G-APP(`manual_step`) |
| `versionCode` 중복 | 위 재실행 표로 판정 |
| 서명 인증서 불일치 | G-KEY(`manual_step`) |
| 정책 설문·등록정보 누락으로 commit 거부 | 거부 사유를 담은 G-FORMS |
| 그 밖의 4xx | T-C-06, 오류 원문(비밀값 가림) 표시 |

### 8.5 단계적 출시 (FR-REL-8)

- 대상은 `production`에 `inProgress`로 올린 릴리즈다. 릴리즈 티켓은 첫 비율 반영을 확인하면 `done`이 되고, 이후 조절은 같은 티켓의 "출시 관리"에서 한다. 버튼 1회마다 `deploy` 작업 1건을 만들고 티켓 상태는 `done`으로 유지한다.
- 권장 단계는 10% → 25% → 50% → 100%이며 각 단계 사이 24시간 이상을 화면에 안내한다. **자동으로 비율을 올리지 않는다.**

| 버튼 | 반영 값 | 조건 |
|---|---|---|
| 비율 확대 | `inProgress`, 더 큰 `userFraction` | 현재 비율보다 커야 함(축소는 제공하지 않음) |
| 출시 중단 | `halted` | `inProgress` |
| 재개 | `inProgress` | `halted` |
| 전체 출시 | `completed` | `inProgress` 또는 `halted` |

- 실행 전에 트랙을 조회해 콘솔에서 이미 바뀌었으면 실행하지 않고 현재 값을 표시한다.
- 중단은 새로 받는 사용자만 막는다. 결함 수정은 이슈 티켓 → 새 릴리즈로 한다.
- 비정상 종료율·ANR에 따른 자동 중단은 초기 버전에서 제외한다.

### 8.6 트랙 승격

이미 올린 `versionCode`를 상위 트랙에 올리려면 새 릴리즈 티켓 대신 완료한 릴리즈의 "승격" 버튼을 쓴다. 대상 트랙·비율·출시 노트를 입력받아 7.2절과 같은 승인 요청(새 `approvals` 행)을 만들고, 승인 후 번들 업로드 없이 8.3절 5~7단계와 8.4절을 수행한다. 티켓의 `status`(`done`)와 `waitingFor`(`none`)는 바꾸지 않고, 승인 버튼은 "출시 관리"에 표시하며 승인 요청 알림을 보낸다. 진행·실패는 코멘트와 알림으로 남긴다. 번들이 Play에 없으면 승격을 거부한다.

## 9. 서명 키와 서비스 계정 (FR-REL-10)

### 9.1 보관

Play App Signing을 사용해 앱 서명 키는 Google이 보관하고, 서버는 **업로드 키**만 쓴다.

| 비밀값 | 위치 | `secret_refs` |
|---|---|---|
| 업로드 키 저장소(`.jks`) | `/home/hennylim/.config/devserver/keys/<slug>/upload.jks`(폴더 700, 파일 600) | `name='android_keystore'`, `storage='file'` |
| 키 저장소 암호, 키 별칭, 키 암호 | DB 암호문(11 SEC-28) | `name='android_store_password'`·`'android_key_alias'`·`'android_key_password'`, `storage='db'` |
| Play 서비스 계정 JSON 키 | `server.env`의 `PLAY_SERVICE_ACCOUNT_FILE`(전역) 또는 `…/keys/<slug>/play-sa.json`(프로젝트, 우선) | `name='play_service_account'`, `storage='env'` 또는 `'file'` |

- **디스크 정리 보호**: 키 저장소와 서비스 계정 키는 `~/.config/devserver/` 아래에만 둔다. 이 위치는 20 3.2절 P4의 보호 대상이라 자동 삭제와 삭제 후보에서 항상 빠진다. `PLAY_SERVICE_ACCOUNT_FILE`이 이 폴더 밖을 가리키면 사전 점검(9.4절)에서 불합격이다.
- 이 파일들은 프로젝트 폴더, worktree, 로그, `dataRoot`의 산출물 폴더에 두지 않는다. `worktreeCopyFiles`에 `*.jks`, `*.keystore`, `*service-account*.json`, `key.properties`를 지정하면 거부한다.
- 화면은 "설정됨/미설정"과 인증서 SHA-256 지문만 보여 준다. 저장한 비밀값을 다시 내려받는 기능은 없다.
- 업로드 키의 백업은 관리자의 책임이며 설정 화면에 안내한다. 분실 시 콘솔의 업로드 키 재설정을 쓴다(G-KEY, 절차는 **확인 필요**).

### 9.2 빌드에 전달

서버는 `deploy_build` 명령의 환경 변수로만 아래를 전달한다.

`ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`

프로젝트의 Gradle 설정이 이 변수를 읽어야 한다(예: `storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")`). 설정이 없으면 AC-2에서 불합격하며, "서명 설정 추가" 이슈 티켓 초안을 제안한다. 서버가 소스를 직접 고치지 않는다. 암호를 명령 인자에 넣지 않고, 빌드 로그에서 암호 값을 `***`로 가린다.

### 9.3 접근 제한

- `claude`, `setupCommand`, `verifyCommand`, `testCommand`, `buildCommand`에는 서명 변수와 서비스 계정 경로를 전달하지 않는다.
- Play API 호출은 서버 프로세스 안에서만 한다.
- 키 파일은 샌드박스로 `claude` 실행에서 가리고 배포 빌드에만 읽게 한다(11 5.2절, 남는 위험은 11 9절). `deploy.buildCommand`는 태그 commit의 코드를 서명 값과 함께 실행하므로, 승인 요청의 "포함 변경"에 빌드 스크립트(`*.gradle*`, `gradle/`, `pubspec.yaml`) 변경 여부를 따로 표시한다.

### 9.4 서비스 계정 요구와 사전 점검

관리자가 할 일(G-SA 가이드): Google Cloud 프로젝트에서 Google Play Android Developer API 사용 설정 → 서비스 계정 생성·JSON 키 발급 → Play Console "사용자 및 권한"에서 서비스 계정 이메일 초대 → 대상 앱에 "앱 정보 보기", "테스트 트랙 출시", 프로덕션을 쓰면 "프로덕션 출시" 권한 부여(권한 명칭과 최소 조합은 **확인 필요**). 계정 전체 관리자 권한은 주지 않는다.

RS-02 사전 점검(프로젝트 설정 화면의 "연결 확인"과 동일):

| 항목 | 방법 |
|---|---|
| 설정 | `deploy.packageName`·`buildCommand`·`artifactPath`·`versionFile`이 있음 |
| 도구 | 빌드 도구(`flutter` 또는 `gradlew`), JDK, `bundletool` |
| 서명 | 키 파일을 읽을 수 있고 암호·별칭으로 `keytool -list` 성공 |
| 서비스 계정 | 키 파일이 `~/.config/devserver/` 아래에 있음. 토큰 발급 → `edits.insert` 후 `edits.delete` 성공. 404면 최초 등록 전으로 판정해 점검은 통과시키고 승인 요청에 표시(G-APP) |

## 10. 수동 단계 가이드 (FR-REL-11)

### 10.1 동작 규칙

1. 사람 작업이 필요하면 `release_manual_steps`에 행(`instructions`=아래 템플릿, `verify_hint`)을 만들고 같은 내용을 `system` 코멘트로 남긴 뒤 `manual_step` + `action`/`manual_step`으로 두고 알린다(T-REL-10).
2. 한 번에 여러 가지가 필요하면 순서 번호를 붙여 한 문서에 담고, 행은 항목별로 만든다.
3. 관리자의 "완료 알림"은 `admin` 코멘트(확인 메모, 선택)를 만들고 `completed_at`, `completed_by`를 기록한 뒤 `deploying`으로 돌아간다(T-REL-11).
4. 서버가 확인할 수 있는 항목은 다시 확인하고, 실패하면 확인 결과를 덧붙여 다시 대기한다. 확인할 수 없는 항목은 "관리자 확인으로 처리"를 코멘트에 남긴다.
5. 일시정지·취소는 05 10절을 따른다. 사람이 콘솔에서 한 작업은 서버가 되돌리지 않는다.

배포 승인 전(`release_approval` 이전)에 사람 작업이 필요한 경우(G-SA, G-SIGN)는 `manual_step` 상태를 쓰지 않고 `action`/`failed`에 같은 템플릿의 코멘트를 남기며 "재시도"가 재개 조건이다.

### 10.2 템플릿

```markdown
## [수동 단계 {{guideId}}] {{제목}}  ({{티켓키}} · {{앱 ID}} {{versionName}} ({{versionCode}}))

### 왜 필요한가
{{자동화하지 못하는 이유 또는 발생한 오류}}

### 할 일
1. {{콘솔 메뉴 경로와 입력값}} (링크: https://play.google.com/console)
2. …

### 필요한 자료
- {{파일 다운로드 링크, 출시 노트, SHA-256 등}}

### 확인 방법
- 직접 확인: {{콘솔에서 보여야 하는 상태}}
- 서버 확인: {{완료 알림 후 서버가 조회하는 항목 / "서버가 확인할 수 없음"}}

### 완료 후 다음 절차
"완료 알림"을 누르세요. {{서버가 이어서 하는 일}}
문제가 있으면 의견을 남기고 "일시정지" 또는 "취소"를 선택하세요.
```

### 10.3 가이드 목록과 재개 조건

| ID | 발생 조건 | 할 일 | 재개 조건(서버 확인) |
|---|---|---|---|
| G-NEW | 릴리즈를 시작할 때(RS-01, 생성 폼의 도움말) | 3절의 버전·트랙·비율·출시 노트 입력 | 저장 시 3절·4.2절 검증 통과 |
| G-APR | 배포 승인 요청(RS-06) | 10.4절 | "승인"(대상 버전·commit·SHA-256 일치) |
| G-ROLLOUT | 단계적 출시 중(RS-11, "출시 관리" 화면 안내) | 콘솔의 비정상 종료·ANR·리뷰 확인 후 8.5절 버튼 선택 | 버튼 확인 1회(트랙 현재 값이 화면과 같음) |
| G-SA | 서비스 계정 미설정·401·403 | 9.4절 설정, 키 파일 등록 | "재시도" 후 `edits.insert` 성공 |
| G-SIGN | 업로드 키 미설정 | 키 생성(`keytool -genkeypair`)·등록, 백업 | "재시도" 후 `keytool -list` 성공 |
| G-APP | 앱이 Play에 없음 | 콘솔에서 앱 만들기, 앱 서명 설정, 보관한 AAB를 내부 테스트에 **직접 업로드**(최초 업로드의 API 가능 여부는 **확인 필요**, 불가로 가정), 서비스 계정 권한 부여 | 완료 알림 + `edits.insert` 성공. 이후 8.4절 재실행 표로 이어 감 |
| G-LISTING | 최초 출시 또는 10.5절 확인 만료 | 앱 이름·설명·아이콘·스크린샷·그래픽 이미지·카테고리·연락처·개인정보처리방침 URL | 완료 알림(서버가 확인할 수 없음) |
| G-FORMS | 최초 출시 또는 설문 누락 거부 | 앱 콘텐츠(콘텐츠 등급, 대상 연령, 광고, 데이터 보안, 앱 액세스 등), 국가·가격 | 완료 알림. 이후 commit이 다시 거부되면 재생성 |
| G-ACCESS | `production`인데 프로덕션 액세스 없음 | 비공개 테스트 요건 충족 후 액세스 신청, 승인 대기(수일 이상 걸릴 수 있음) | 완료 알림 + 트랙 반영 성공 |
| G-DRAFT | `draft`로 반영 | 콘솔에서 버전 검토 후 출시 시작 | 완료 알림 + 트랙 조회에서 `status≠draft`. 조회 불가면 관리자 확인 |
| G-REVIEW | 심사 중 변경 있음, 자동 심사 제출 불가, 심사 반려 | 심사 결과 대기 / 콘솔에서 심사 제출 / 반려 사유 해결 | 완료 알림 + 8.4절 확인(반영 전이면 8.3절 재실행). 코드 수정이 필요한 반려는 "취소" 후 이슈 티켓 |
| G-KEY | 서명 인증서 불일치·키 분실 | 올바른 키 등록 또는 업로드 키 재설정 요청 | 완료 알림 후 산출물 인증서가 등록 키와 같으면 업로드 재실행. 다시 빌드해야 하면 "취소" 후 새 티켓 |
| G-VERIFY | 반영을 조회할 수 없음 | 콘솔에서 트랙의 버전·상태 확인 | 완료 알림. 조회가 되면 8.4절, 계속 안 되면 관리자 확인으로 `done`(T-REL-12) |

심사 반려 통지는 서버가 감지할 수 없다고 가정한다. `done` 이후에 반려되면 관리자가 이슈 티켓을 만들거나 콘솔에서 처리한다.

### 10.4 G-APR(배포 승인 시 확인 사항)

승인 요청 코멘트에 아래를 함께 넣는다: ① 대상 버전·트랙·비율 ② 산출물 다운로드 후 기기 확인(선택) ③ 출시 노트 오탈자 ④ 콘솔의 미처리 정책 경고 ⑤ 승인하면 머지·태그 push·업로드가 이어서 실행됨. 재개 조건은 "승인"이며, "반려"는 `release_rework`다(T-REL-07).

### 10.5 자동화할 수 없는 항목

| 항목 | 자동화 | 서버 처리 |
|---|---|---|
| 개발자 계정 등록·본인 확인·결제 | 불가 | 온보딩 문서에 안내(릴리즈 단계 아님) |
| 앱 최초 등록과 최초 업로드 | 불가로 가정(**확인 필요**) | G-APP |
| 스토어 등록정보 | API(`edits.listings`, `edits.images`)가 있으나 초기 버전 범위에서 제외 | G-LISTING |
| 콘텐츠 등급·데이터 보안 등 정책 설문 | 불가로 가정(API 지원 범위 **확인 필요**) | G-FORMS |
| 심사 결과 대기·반려 대응 | 불가 | G-REVIEW |
| 프로덕션 액세스 신청 | 불가 | G-ACCESS |
| 테스터 목록·참여 링크 배포 | 초기 버전 범위에서 제외 | G-ACCESS에 안내 |

- G-LISTING·G-FORMS는 앱의 첫 릴리즈에서 G-APP과 함께 만든다. 완료하면 날짜를 감사 로그(`action='release.store_checked'`)에 남기고, 이후 릴리즈는 만들지 않는다. 마지막 확인이 365일을 넘으면 승인 요청에 "스토어 정보·정책 설문 재확인 권장"만 표시한다.
- 기존에 콘솔에서 운영하던 앱(원격에 번들이 있음)은 G-LISTING·G-FORMS를 만들지 않는다.

## 11. 확인 필요 항목과 확인 방법

| ID | 항목 | 확인 방법 | 확인 전 가정 |
|---|---|---|---|
| V-1 | 신규 앱의 최초 업로드 API 가능 여부, draft 전용 제한과 오류 문구 | 시험용 앱으로 호출 | 불가, 수동(G-APP) |
| V-2 | 개인 계정의 비공개 테스트 요건 | Play Console 도움말 | 12명·14일 |
| V-3 | edit 유효 시간, 콘솔 동시 변경의 영향 | API 문서·실측 | 업로드마다 새 edit |
| V-4 | `internal`의 API 트랙 이름 | `edits.tracks.list` | `internal` |
| V-5 | 심사 상태 조회, 심사 제출 불가 오류 조건 | API 문서 | 조회 불가 |
| V-6 | 서비스 계정 최소 권한 조합 | 최소 권한으로 사전 점검·업로드 | 9.4절 |
| V-7 | `versionCode` 상한, 출시 노트 길이, 할당량, 번들 응답의 `sha256` | API 문서 | 2,100,000,000 / 500자 / 429 재시도 / 없으면 비교 생략 |
| V-8 | 정책 설문의 API 지원 범위, 업로드 키 재설정 절차 | Play Console 도움말 | 수동 |
| V-9 | 대상 API 수준 등 업로드 거부 정책 | 업로드 오류, 정책 공지 | 거부 사유를 그대로 표시하고 이슈 티켓 제안 |
| V-10 | `GRADLE_OPTS`의 `-Dorg.gradle.caching=false`가 `flutter`·`gradlew` 빌드에 적용되는지(Google Play 제약이 아닌 빌드 도구 확인) | `--info` 빌드 로그에 `FROM-CACHE`가 없는지 확인 | 적용됨. 적용되지 않으면 서버 생성 init 스크립트로 끈다 |

## 12. 비 Android 배포 어댑터 확장 지점 (FR-REL-12)

버전 처리와 배포를 두 인터페이스로 나눈다. 상태 머신, 승인, 산출물 보관, 가이드 템플릿은 어댑터와 무관하게 공통이다.

```ts
interface VersionAdapter {                       // adapters/version/
  read(worktree: string): Promise<{ versionName: string; versionCode?: number }>;
  write(worktree: string, next: { versionName: string; versionCode?: number }): Promise<string[]>; // 바꾼 파일
}

interface DeployAdapter {                        // adapters/deploy/<id>/
  id: string;                                    // deploy.target 값
  preflight(ctx: ReleaseContext): Promise<CheckResult[]>;
  buildEnv(ctx: ReleaseContext): Promise<Record<string, string>>;   // 빌드에만 전달할 비밀 변수
  inspectArtifact(ctx: ReleaseContext, file: string): Promise<CheckResult[]>;
  queryRemote(ctx: ReleaseContext): Promise<RemoteState>;           // present | partial | absent | unknown
  deploy(ctx: ReleaseContext, artifact: string): Promise<DeployResult>; // done | manual(guide) | failed
}
```

| 규칙 | 내용 |
|---|---|
| EX-1 | `deploy`는 서버가 승인을 확인한 뒤에만 호출한다. 어댑터는 승인 검사를 생략할 수 없다. |
| EX-2 | 재실행 전에 `queryRemote`를 호출한다. `unknown`이면 자동 실행하지 않는다. |
| EX-3 | 사람 단계는 `manual` 결과(10.2절 템플릿, `verify_hint`)로만 표현한다. |
| EX-4 | 새 대상은 `deploy.target` enum(`packages/shared`)과 `releases.deploy_target`·`track` `CHECK`를 마이그레이션으로 늘려 추가한다. |

- 초기 구현은 `google_play`와 `none`(배포 없음: 머지·태그까지)이다. `none`은 AAB 검사·Play 호출·콘솔 가이드를 모두 생략한다.
- Apple App Store, 서버 배포 등은 범위 제외(`spec/01-overview.md` X3)다.

## 13. 서버 자신의 운영 반영과의 구분

자가 장애 수정을 이 서비스에 반영하는 절차(21 7·8절)는 이 문서의 릴리즈와 별개다. 21의 "낮음" 등급 자동 반영은 Google Play의 "승인 없는 배포 금지"(7.2절)에 예외를 만들지 않는다.

| 구분 | 릴리즈·Google Play 배포(이 문서) | 서버 운영 반영(21) |
|---|---|---|
| 대상 | 관리자가 만든 `release` 티켓의 프로젝트 | 기본 프로젝트(이 서비스)의 자가 장애 수정. 기본 프로젝트는 릴리즈 티켓을 만들 수 없다 |
| 승인 | 항상 필요(APR-2, `approvals.kind='release'`) | AA-1~AA-8을 모두 통과하면 불필요, 아니면 `approvals.kind='apply'` |
| 태그 | `v<versionName>` | `devserver-vX.Y.Z`(09 3.4절) |
| 상태 | 티켓 상태(`versioning`~`done`) | `applyState` |
| 설정 | `deploy.*` | `selfHeal.*`(`selfHeal.autoApply`는 Play 배포에 영향 없음) |

- 운영 반영은 실행 중 작업이 0개가 될 때까지 기다리고 강제 중단하지 않으므로(21 8.2절 4단계) 실행 중인 릴리즈 빌드·업로드를 끊지 않는다. 대기 중 새 릴리즈 작업은 `dispatch_paused`로 기다린다.
- 서버가 재시작되어도 DB의 배포 승인 기록은 유지된다. 업로드 재개는 8.4절의 원격 조회부터 한다.
