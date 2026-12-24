# 03. 기능 요구사항: 프로젝트 관리, 온보딩, import, 설정

이 문서는 프로젝트의 생명주기(생성, 온보딩, import, 변경, 보관, 삭제)와 프로젝트 설정을 정의한다. 용어와 ID(`C1`~`C10`, `INH-xx`, `R01`~, `UC-x`)는 `spec/01-overview.md`, 경로·설정 계층·프로세스 모델은 `spec/02-architecture.md`를 따른다. 원문 항목 R04, R06, R07, R12, R12.1, R15.1.1(a~d)을 다루며, 기본 프로젝트(R24, C13)의 프로젝트 관리 제약과 페르소나·병렬 실행·디스크 정리·자가 수정의 설정 키(R20~R24)를 포함한다. 이 키들의 동작 규칙은 `spec/design/18-agent-personas.md`, `spec/design/19-scheduling-resources.md`, `spec/operations/20-disk-cleanup.md`, `spec/operations/21-self-healing.md`(이하 18~21)를 따른다.

티켓(Step 4), 상태 전이(Step 5), 저장 구조(Step 7), 실행 규칙(Step 8), Git·GitHub 상세(Step 9), 배포(Step 10), 인증·비밀값(Step 11), API(Step 12), 화면(Step 13), 기존 `task/`·`plan.md` 전환(Step 15)은 각 담당 문서가 정의한다.

## 1. 프로젝트 상태

| 상태 | 값 | 의미 | 티켓 생성 | AI 작업 배정 |
|---|---|---|---|---|
| 설정 중 | `setup` | 온보딩·import를 끝내지 않음. 기본 프로젝트는 저장소를 쓸 수 없는 상태(8.1절) | 불가(시스템의 설정 티켓만) | 설정 작업만 |
| 사용 중 | `active` | 정상 | 가능 | 가능 |
| 보관 | `archived` | 읽기 전용 | 불가 | 불가 |
| 삭제됨 | `deleted` | 목록·검색에서 숨김 | 불가 | 불가 |

전이: `setup` → `active`(마법사 완료), `setup` → `deleted`(마법사 취소), `active` ↔ `archived`, `active`·`archived` → `deleted`. `deleted`에서 되돌리는 기능은 없다. 기본 프로젝트의 전이는 `setup` → `active`뿐이다(FR-PRJ-17).

**설정 티켓**: 온보딩·import를 시작하면 서버가 시스템 전용 유형 `setup`의 티켓 1개를 자동 생성한다. 마법사의 단계 결과, 실패, `claude` run은 모두 이 티켓의 코멘트와 run으로 남긴다(KPI-1, R11). 관리자는 이 유형의 티켓을 직접 만들 수 없다. `spec/01-overview.md` 용어집의 4개 유형은 관리자가 요청하는 유형이며, `setup`은 그 밖의 시스템 유형이다.

## 2. 기능 요구사항

| ID | 기능 | 수용 동작 |
|---|---|---|
| FR-PRJ-1 | 프로젝트 생성 | 생성 방법으로 "새로 만들기"(온보딩, 4절)와 "기존 폴더 가져오기"(import, 6절)를 고를 수 있다. 프로젝트마다 전용 폴더 1개, Git 저장소 1개를 가진다(R04). `slug`는 다른 프로젝트(`deleted` 포함, 4.3절의 취소 건은 제외), 실제 폴더 경로는 `deleted`가 아닌 프로젝트와 중복되면 거부하고, 한 프로젝트 폴더 안에 다른 프로젝트 폴더를 둘 수 없다. |
| FR-PRJ-2 | 목록 조회 | 이름, 상태, 스택, 폴더 경로, GitHub 저장소, 미완료 티켓 수, 응답 대기 수, 마지막 활동 시각을 표시한다. 기본은 `setup`·`active`만 보이며 "보관 포함" 필터로 `archived`를 본다. 이름·slug 부분 일치로 검색한다. |
| FR-PRJ-3 | 상세 조회 | FR-PRJ-2 항목에 더해 폴더 점검 결과(FR-PRJ-14), 유효 설정과 출처 계층(7절)을 보여 준다. |
| FR-PRJ-4 | 기본 정보 변경 | 표시 이름(1~60자), 설명(0~500자), 스택은 변경할 수 있다. `slug`와 폴더 경로는 변경할 수 없다(worktree·로그·첨부 경로의 기준이므로). 티켓키 접두어의 변경 가능 여부는 Step 4를 따른다. 변경 전후 값이 감사 기록에 남는다. |
| FR-PRJ-5 | 설정 변경 | 7절의 항목을 웹에서 바꾼다. 항목마다 "상위 값 상속"으로 되돌릴 수 있다. 검증에 실패한 값이 하나라도 있으면 전체를 저장하지 않고 항목별 오류를 표시한다. |
| FR-PRJ-6 | GitHub 원격 연결 변경 | `origin` URL을 새 저장소로 바꾸거나, 원격이 없는 프로젝트에 저장소를 생성·연결한다. `git ls-remote` 성공 후에만 저장하며 실패하면 기존 값을 유지한다. 실행 중 작업이 있으면 거부한다. |
| FR-PRJ-7 | 보관·해제 | 실행 중 작업이 0개일 때만 보관한다. 실행 중이면 "중지 후 보관"을 선택하게 한다. 대기·예약 작업은 보류하고 해제하면 다시 대기열에 넣는다. 폴더와 GitHub 저장소는 바꾸지 않는다. |
| FR-PRJ-8 | 삭제 | 3절의 절차를 따른다. 기본 선택은 "서버 등록만 삭제"이며 로컬 폴더와 GitHub 저장소는 남는다. |
| FR-PRJ-9 | 온보딩 마법사 | 4절의 6단계를 순서대로 수행한다. 브라우저를 닫거나 서버가 재시작되어도 마지막 완료 단계 다음부터 이어 간다(UC-1). |
| FR-PRJ-10 | 표준 폴더 생성 | 5절의 트리를 만들고 첫 commit을 남긴다. 이미 있는 파일은 덮어쓰지 않는다. |
| FR-PRJ-11 | `claude` 초기화 | 프로젝트 폴더에서 `claude`를 구동해 `CLAUDE.md`를 작성한다. 성공 = 종료 코드 0 + `CLAUDE.md`가 비어 있지 않고 템플릿에서 바뀜. 건너뛸 수 있다. |
| FR-PRJ-12 | GitHub 저장소 생성 | 소유자, 저장소 이름, 공개 범위(기본 private)를 받아 생성하고 `origin` 등록과 첫 push까지 한다. 건너뛰면 원격 없는 프로젝트가 되고 화면에 "원격 미연결"을 표시한다. |
| FR-PRJ-13 | 기존 폴더 import | 6절의 절차로 폴더를 옮기지 않고 등록한다(UC-6). 자동 감지한 값은 미리 채우고, 감지하지 못한 값만 필수 입력으로 요구한다. |
| FR-PRJ-14 | 폴더 점검 | 상세 화면 진입 시와 "다시 점검" 버튼으로 폴더 존재, Git 저장소, 기본 브랜치, `origin`, 미커밋 파일 수, 기존 스크립트의 락 보유 여부를 확인한다. 폴더나 저장소가 없으면 경고를 표시하고 작업을 배정하지 않는다. |
| FR-PRJ-15 | 마법사 취소 | `setup` 상태의 온보딩·import를 취소한다. 4.3절·6.4절의 되돌리기 범위를 화면에 보여 주고 확인을 받는다. |
| FR-PRJ-16 | 기본 프로젝트 자동 등록 | 서버 기동 때 이 서비스의 소스 저장소(`SYSTEM_REPO_PATH`)를 시스템 프로젝트(`is_system=true`)로 등록한다. 여러 번 기동해도 1개다. 마법사와 설정 티켓은 없다(8.1절). |
| FR-PRJ-17 | 기본 프로젝트 삭제·보관 금지 | 삭제, 보관, 마법사 취소, `slug`·`is_system` 변경 요청은 `409 system_project`로 거부하고 화면에 해당 버튼을 보이지 않는다. 재인증을 해도 허용하지 않는다. |
| FR-PRJ-18 | 기본 프로젝트 고정 값 | 8.2절 "고정" 항목의 변경 요청은 `409 system_project`로 거부하며 요청의 다른 항목도 저장하지 않는다. 화면에는 읽기 전용으로 "기본 프로젝트 고정 값"을 표시한다. |
| FR-PRJ-19 | 기본 프로젝트 변경 허용 범위 | 8.2절 "변경 가능" 항목만 바꾼다. 명령 4개와 `commandTimeoutMinutes`, `worktreeCopyFiles`의 프로젝트 값 변경은 재인증을 추가로 요구한다. |

## 3. 삭제 절차 (FR-PRJ-8)

### 3.1 삭제 대상 선택

| 대상 | 기본 선택 | 선택 시 처리 | 실패 시 |
|---|---|---|---|
| 서버 등록(티켓·설정·이력) | 필수(해제 불가) | 프로젝트를 `deleted`로 바꾸고 대기·예약 작업을 취소한다. 기록의 물리 삭제 시점은 Step 7. | 상태를 바꾸지 않고 오류 표시 |
| 로컬 폴더 | 해제 | 폴더를 `<dataRoot>/trash/<slug>-<UTC시각>/`으로 옮긴다. 30일 후 완전 삭제한다. | 폴더를 그대로 두고 서버 등록 삭제도 중단 |
| GitHub 저장소 | 해제 | `gh repo delete <owner>/<repo> --yes`. 복구는 서버가 지원하지 않는다. | 서버 등록·폴더 삭제 결과는 유지하고 "저장소 삭제 실패"와 수동 삭제 URL을 표시 |

`gh repo delete`에는 `delete_repo` 권한 범위가 필요하다. 권한이 없으면 체크박스를 비활성화하고 `gh auth refresh -s delete_repo` 또는 GitHub 웹에서의 삭제 방법을 안내한다.

### 3.2 확인과 차단 조건

1. 실행 중 작업이 있으면 삭제를 시작할 수 없다("중지" 후 가능).
2. 확인 창에 삭제 대상의 절대 경로, 저장소 이름, 미커밋 파일 수, push하지 않은 commit 수, 머지하지 않은 티켓 브랜치 수를 표시한다.
3. 관리자가 `slug`를 정확히 다시 입력해야 삭제 버튼이 활성화된다.
4. 로컬 폴더나 GitHub 저장소를 선택한 경우에는 Step 11의 재인증을 추가로 요구한다.
5. 폴더가 `allowedRoots` 밖이거나, `allowedRoots`·`dataRoot` 자체이거나, 실행 중인 서버의 설치 폴더를 포함하면 로컬 폴더 삭제를 거부한다.
6. 기존 스크립트가 폴더의 락을 잡고 있으면 로컬 폴더 삭제를 거부한다.

어느 대상을 선택하든 해당 프로젝트의 worktree는 정리한다. 미커밋 변경이 없으면 `git worktree remove`로 지우고, 있으면 `<dataRoot>/trash/`로 옮긴 뒤 `git worktree prune`을 실행한다.

실행 순서는 사전 검사 → worktree 정리 → 폴더 이동 → 서버 등록 삭제 → GitHub 삭제다. 선택 대상과 각 결과는 감사 기록에 남긴다.

## 4. 온보딩 마법사 (FR-PRJ-9)

### 4.1 공통 규칙

- 단계 상태는 `대기`, `진행 중`, `완료`, `실패`, `건너뜀`이며 DB에 저장한다(AP-2).
- 각 단계는 "실행"을 눌러야 수행한다. 재시도해도 결과가 중복되지 않아야 한다(이미 만든 폴더·commit·저장소는 확인 후 재사용).
- 서버는 이번 온보딩이 **직접 만든 것**(폴더, 파일, commit, 저장소)을 기록하고, 되돌리기는 이 목록에만 적용한다.
- 완료한 3·4·5단계의 결과를 바꾸려면 마법사를 끝낸 뒤 설정 화면에서 한다. 2단계를 완료하면 1단계의 `slug`는 바꿀 수 없다.
- 마법사 시작 전에 서버 상태 점검(`git`, `gh auth status`, `claude --version`)을 실행해, 실패한 도구가 필요한 단계에 경고를 표시한다.

### 4.2 단계별 정의

| 단계 | 입력 | 처리 | 실패 시: 재시도 / 롤백 | 건너뛰기 |
|---|---|---|---|---|
| 1. 기본 정보 | 표시 이름, `slug`(형식은 `spec/02-architecture.md` 7절, 이름에서 자동 제안), 설명, 스택(`flutter`·`android`·`node`·`other`), 티켓키 접두어(형식은 Step 4) | 형식·중복 검사, `<projectsRoot>/<slug>`가 없거나 빈 폴더인지 확인. 통과하면 `setup` 프로젝트와 설정 티켓 생성 | 항목별 오류 표시 후 입력 수정. 만든 것이 없으므로 롤백 없음 | 불가 |
| 2. 표준 폴더 생성 | 없음(생성될 트리 미리보기 확인) | 5절 파일 생성 → `git init -b main` → commit `chore: 프로젝트 초기 구조` | 원인(권한, 디스크, Git 사용자 미설정 등) 표시. 이번 시도에서 만든 파일·`.git`만 삭제하고 재시도 | 불가 |
| 3. `claude` 초기화 | 만들 제품 설명(20~4000자), 기술 제약(선택, 0~2000자), 사용 모델(선택) | 입력을 담은 한국어 프롬프트로 `claude` run 1회(자동 재시도는 `maxRetries`). `CLAUDE.md`만 commit `docs: CLAUDE.md 초기화`. `CLAUDE.md` 외의 변경은 되돌림 | `CLAUDE.md`를 템플릿 상태로 복원하고 run 로그 링크 표시. 재시도 가능. 사용량 한도면 해제 시각을 표시하고 자동 재개(INH-21) | 가능(템플릿 `CLAUDE.md` 유지) |
| 4. GitHub 저장소 | 소유자(`gh` 로그인 계정 또는 소속 조직), 저장소 이름(기본 `slug`), 공개 범위(기본 private) | `gh repo create <owner>/<name> --private --source <폴더> --remote origin`(public 선택 시 `--public`) 후 push를 따로 실행(`spec/operations/11-security.md` SEC-25) | 이름 중복: 다른 이름 입력. 인증·권한 오류: 호스트에서 `gh auth login` 안내. 생성 성공 후 push 실패: 저장소는 유지하고 재시도에서 push만 수행 | 가능(원격 미연결) |
| 5. 기타 설정 | 7절 항목 중 검증·빌드·테스트·준비 명령, 모델, 권한 전략, 충돌 처리, 예산, 알림, 배포 대상. 명령은 7.3절의 스택별 제안값을 보여 주고 "제안 적용"을 눌러야 채워짐 | 타입·범위 검사 후 프로젝트 설정 저장. 명령은 저장만 하고 실행하지 않음(소스가 아직 없음) | 항목별 오류 표시. 저장 전 상태 유지 | 가능(모두 기본값) |
| 6. 확인·완료 | "완료" 버튼 | 폴더 점검(FR-PRJ-14) 후 `active`로 전환, 설정 티켓 종료, 첫 개발 요구 티켓 작성 화면 링크 제공 | 점검 실패 항목과 해결 방법 표시. `setup` 유지 | 불가 |

### 4.3 취소 시 되돌리기 (FR-PRJ-15)

| 만든 것 | 처리 |
|---|---|
| 프로젝트 레코드 | `deleted`로 전환. 같은 `slug`를 다시 써야 하므로 `setup`에서 취소한 레코드는 `slug` 중복 검사에서 제외한다(FR-PRJ-1의 예외). 설정 티켓과 run 로그는 보존 |
| 서버가 만든 폴더 | `<dataRoot>/trash/`로 이동(3.1절과 같음). 원래 있던 빈 폴더라면 서버가 만든 파일만 삭제 |
| GitHub 저장소 | 자동 삭제하지 않는다. "저장소도 삭제"(기본 해제)를 선택하면 3.1절의 규칙으로 삭제 |

## 5. 표준 개발 폴더 템플릿 (FR-PRJ-10)

```text
<projectsRoot>/<slug>/          예: /home/hennylim/project/shop-app/
├── CLAUDE.md
├── README.md
├── decisions.md
├── .gitignore
├── spec/
│   └── README.md
└── docs/
    ├── install.md
    └── usage.md
```

| 경로 | 용도 | 초기 내용 |
|---|---|---|
| `CLAUDE.md` | `claude`가 매 run에서 읽는 프로젝트 지침 | 개요, 기술 스택, 빌드·테스트 명령, 컨벤션(한국어, Conventional Commits), 폴더 구조의 빈 절 |
| `README.md` | 사람용 소개 | 표시 이름, 설명, `spec/`·`docs/` 링크 |
| `decisions.md` | 의사결정 누적 기록(INH-25) | `# 의사결정 기록` 제목 1줄 |
| `.gitignore` | 커밋 제외 | 아래 공통 목록 + 스택별 항목 |
| `spec/README.md` | spec 문서의 읽는 순서 인덱스(INH-18) | "아직 작성된 문서가 없습니다." |
| `docs/install.md` | 설치 가이드 | 제목만. 작성·갱신 규칙은 Step 6 |
| `docs/usage.md` | 사용 가이드 | 제목만. 작성·갱신 규칙은 Step 6 |

- `.gitignore` 공통: `.env`, `.env.*`, `!.env.example`, `*.jks`, `*.keystore`, `key.properties`, `*service-account*.json`, `.claude-plan-logs/`, `.claude-spec-logs/`, `.claude-loop-task-logs/`, `.claude/settings.local.json`
- 스택별 추가: `flutter` = `build/`, `.dart_tool/`, `android/local.properties` / `android` = `build/`, `.gradle/`, `local.properties` / `node` = `node_modules/`, `dist/` / `other` = 없음
- 템플릿은 소스 골격(`flutter create` 등)을 만들지 않는다. 소스는 첫 개발 요구 티켓의 구현에서 만든다.
- 템플릿 원본은 서버 코드에 포함하며, 템플릿이 바뀌어도 기존 프로젝트는 수정하지 않는다.

## 6. 기존 프로젝트 import (FR-PRJ-13)

### 6.1 비파괴 원칙

| ID | 원칙 |
|---|---|
| ND-1 | 6.2절 4단계의 "실행"을 누르기 전에는 대상 폴더에 아무것도 쓰지 않는다. 감지는 읽기 전용 명령과 파일 읽기만 쓴다. |
| ND-2 | 폴더를 이동·이름 변경하지 않는다. |
| ND-3 | 기존 파일을 덮어쓰거나 삭제하지 않는다. 예외는 `.gitignore` 끝에 줄을 덧붙이는 것뿐이며 diff를 보여 주고 선택받는다. |
| ND-4 | 브랜치 전환, `reset`, `stash`, `clean`, rebase, 기존 `origin` 변경을 하지 않는다. |
| ND-5 | 기존의 미커밋 변경은 commit하지 않는다. 서버가 commit할 때는 자신이 추가·수정한 경로만 지정한다. 기본 브랜치가 아닌 브랜치가 checkout되어 있으면 commit하지 않고 파일만 둔 뒤 알린다. |
| ND-6 | 취소하면 서버 등록을 지우고, 서버가 이번에 추가한 파일만(내용이 그대로일 때) 제거한다. 서버가 `git init`한 `.git`은 서버의 commit 외에 다른 commit이 없을 때만 제거한다. 생성한 GitHub 저장소는 4.3절과 같이 처리한다. |

### 6.2 단계별 정의

| 단계 | 입력 | 처리 | 실패 시 |
|---|---|---|---|
| 1. 폴더 선택 | `allowedRoots` 아래의 폴더(목록에서 선택 또는 절대 경로 입력) | 실제 경로(링크 해석)가 `allowedRoots` 안인지, 읽기·쓰기 가능한지, 등록된 프로젝트와 같거나 포함 관계가 아닌지, `dataRoot`·worktree가 아닌지, 실행 중인 서버의 설치 폴더를 포함하지 않는지(SEC-24) 확인 | 사유를 표시하고 다시 선택. 만든 것 없음 |
| 2. 자동 감지 | 없음 | 6.3절 항목 감지 | 개별 항목 실패는 "감지 실패(사유)"로 표시하고 계속. 폴더를 읽을 수 없으면 1단계로 |
| 3. 확인·부족 정보 입력 | 감지값 수정, 필수값: 표시 이름, `slug`(폴더명에서 제안), 스택, 티켓키 접두어, 기본 브랜치. 선택값: 설명, 7절 설정 | 형식·중복 검사. 통과하면 `setup` 프로젝트와 설정 티켓 생성(DB에만 기록) | 항목별 오류 표시, 입력값 유지 |
| 4. 선택적 보완 | 아래 6.4절 항목 체크(필수 조건 외 모두 기본 해제), 추가·수정될 파일 미리보기 확인 | 선택한 항목만 실행 | 실패 항목만 재시도 또는 해제. 성공한 항목은 유지 |
| 5. 확인·완료 | "등록" 버튼 | 폴더 점검(FR-PRJ-14) 후 `active` 전환, 설정 티켓 종료 | `setup` 유지, 실패 사유 표시 |

import에서는 `slug`가 폴더 이름과 달라도 된다. 폴더 경로는 원래 위치를 저장한다.

### 6.3 자동 감지 항목과 원천

| 감지 항목 | 원천 | 판정 규칙 | 없을 때 |
|---|---|---|---|
| Git 저장소·commit 유무 | `git rev-parse --show-toplevel`, `git rev-parse HEAD` | 최상위 경로가 선택 폴더와 같아야 함. 상위 폴더가 저장소면 등록 거부 | 6.4절 `git init` 필수 |
| 원격 저장소 | `git remote get-url origin` | `github.com`의 SSH·HTTPS URL에서 `owner/repo` 추출 | 원격 미연결(GitHub가 아닌 원격은 값만 표시하고 `gh` 기능 비활성) |
| 기본 브랜치 | `git symbolic-ref refs/remotes/origin/HEAD` → 로컬 `main` → `master` → 현재 브랜치 | 앞에서부터 첫 성공값. 원문의 "main 머지"는 이 기본 브랜치로 머지하는 것으로 적용 | `main` |
| 작업 상태 | `git status --porcelain`, `git branch`, `git worktree list` | 미커밋 파일 수, 현재 브랜치, 브랜치·worktree 목록 | — |
| 스택 | 루트의 `pubspec.yaml` → `settings.gradle(.kts)`·`build.gradle(.kts)` → `package.json` | 앞에서부터 첫 일치(`flutter` → `android` → `node`). 하위 폴더는 검사하지 않음 | `other`, 직접 선택 |
| 명령 | 스택, `package.json`의 `scripts`, `gradlew` 존재 | 7.3절 표의 값. `node`는 해당 script가 있을 때만 | 빈 값 |
| 앱 ID·버전 | `android/app/build.gradle(.kts)` 또는 `app/build.gradle(.kts)`의 `applicationId`, `pubspec.yaml`의 `version` | 문자열 리터럴만 읽음. 빌드 스크립트를 실행하지 않음 | 배포 설정에서 직접 입력 |
| 프로젝트 지침 | `CLAUDE.md` | 존재 여부와 줄 수 | 6.4절에서 생성 제안 |
| spec | `spec/**/*.md`, `spec-plan.md` | 문서 수, `spec-plan.md`의 완료·미완료 항목 수 | "spec 없음" |
| 구현 계획 | `plan.md` | 기존 스크립트와 같은 체크박스 패턴으로 완료·미완료 수 | 표시 안 함 |
| 의사결정 | `decisions.md` | 존재 여부. 이후 run이 참조(INH-25) | 표준 파일 추가 제안 |
| 작업 큐 | `task/open/`, `task/in-progress/`, `task/close/`의 `*.md` | 폴더별 파일 수 | 표시 안 함 |
| 실행 중 스크립트 | `.claude-plan-logs/run_plan.lock`, `.claude-spec-logs/generate_spec.lock`, `.claude-loop-task-logs/loop_task.lock` | `flock` 보유 | — |

- 미완료 `plan.md`·`task/` 문서는 import에서 티켓으로 바꾸지 않고 개수만 알린다. 전환 방법은 Step 15.
- 실행 중 스크립트가 있어도 등록할 수 있다. 4단계의 쓰기 작업은 막고, 스크립트가 끝날 때까지 작업을 배정하지 않는다(INH-29).

### 6.4 선택적 보완 항목

| 항목 | 표시 조건 | 처리 | 필수 여부 |
|---|---|---|---|
| `git init` 및 첫 commit | Git 저장소가 아니거나 commit이 없음 | `.gitignore` 보강 → commit될 파일 목록 미리보기 → `git init -b main`(저장소가 없을 때) → commit. 목록에 `.gitignore` 공통 목록의 비밀 파일 패턴이 남아 있으면 commit하지 않음 | **필수**(거부하면 등록 불가) |
| 표준 파일 추가 | 5절의 파일 중 없는 것이 있음 | 없는 파일만 추가 | 선택 |
| `.gitignore` 보강 | 5절 공통 목록 중 빠진 줄이 있음 | 빠진 줄만 끝에 추가. 이미 추적 중인 파일은 목록으로 경고만 함 | 선택(`git init` 시에는 필수) |
| `CLAUDE.md` 생성(AI) | `CLAUDE.md` 없음 | `claude`에 읽기 도구(`Read`, `Glob`, `Grep`)만 제공해(`--tools`) 폴더를 분석시키고, 결과 텍스트를 서버가 새 `CLAUDE.md`로 저장. 관리자가 미리보기에서 수정 가능. 도구 제한의 상세 인자는 Step 8 | 선택 |
| GitHub 저장소 생성 | `origin` 없음 | 4.2절 4단계와 동일(현재 기본 브랜치 push) | 선택 |

보완으로 추가한 파일은 ND-5에 따라 commit `chore: devserver import`로 남긴다. GitHub push는 "GitHub 저장소 생성"을 선택한 경우에만 한다.

## 7. 프로젝트 설정 (FR-PRJ-5, R06, R15.1.1.d)

계층과 상속 규칙은 `spec/02-architecture.md` 9절을 따른다. "계층" 열의 G=전역, P=프로젝트, T=티켓이다.

### 7.1 변경 적용 시점

| 코드 | 적용 시점 |
|---|---|
| A1 | 저장 이후 시작하는 run부터(실행 중 run은 시작 시 스냅샷 유지) |
| A2 | 이후 새로 만드는 worktree·티켓 브랜치부터 |
| A3 | 저장 직후의 다음 알림부터 |
| A4 | 이후 시작하는 릴리즈 시도부터(진행 중 시도는 시작 시 값 유지. 시도의 정의는 10 3절) |
| A5 | 저장 직후의 다음 작업 배정·생성 요청부터 |
| A6 | 저장 이후 새로 만드는 AI 세션부터(이어하기 run은 기존 세션의 내용 유지, 18 7절) |
| A7 | 저장 직후의 다음 판정부터(자원 표본 5초 주기, 정리 회차의 항목 판정, 장애 감지, 반영 판정) |

### 7.2 설정 항목표

| 키 | 설명 | 타입·허용 값 | 기본값 | 계층 | 적용 |
|---|---|---|---|---|---|
| `model` | 구현·문서 작업 모델 | 문자열 또는 없음(1~100자) | 없음(CLI 기본) | G P T | A1 |
| `planModel` | 계획 수립 모델 | 문자열 또는 없음 | 없음(`model` 사용) | G P T | A1 |
| `fallbackModel` | 대체 모델 | 문자열 또는 없음 | 없음 | G P T | A1 |
| `permissionStrategy` | 권한 전략(INH-02) | `bypass`·`auto`·`acceptEdits`·`allowed` | `bypass`(SEC-22에서 확정) | G P | A1 |
| `allowedTools` | `allowed` 전략의 도구 | 문자열 배열(1개 이상) | `["Bash","Read","Edit","Write"]` | G P | A1 |
| `maxTurns.plan` / `.step` / `.spec` | 최대 턴 | 정수 1~500 | 60 / 25 / 30 | G P T | A1 |
| `maxBudgetUsd` | 호출당 예산 | 0 초과 숫자 또는 없음 | 없음 | G P T | A1 |
| `maxRetries` | 추가 재시도 횟수 | 정수 0~10 | 2 | G P T | A1 |
| `maxSteps.impl` / `.spec` | 확인 없이 진행하는 최대 항목 수(INH-09) | 정수 1~200 | 30 / 20 | G P | A1 |
| `maxLimitWaits` | 작업당 한도 대기 횟수 | 정수 0~100(0=대기하지 않음) | 24 | G P | A1 |
| `onConflict` | 충돌 처리(INH-22) | `ask`·`pause`·`auto` | `ask` | G P T | A1 |
| `specCrossCheck` | spec 문서 간 충돌 검사(INH-17) | boolean | `true` | G P T | A1 |
| `specOptimize` | spec 최종 최적화(INH-18) | boolean | `true` | G P T | A1 |
| `setupCommand` | 새 worktree의 의존성 설치 | 문자열(0~2000자) | 7.3절 | P | A2 |
| `verifyCommand` | run마다 성공 판정에 쓰는 검증(INH-07) | 문자열(0~2000자) | 7.3절 | P | A1 |
| `testCommand` | 머지 전·릴리즈 최종 시험의 전체 테스트 | 문자열(0~2000자) | 7.3절 | P | A1 |
| `buildCommand` | 머지 전 빌드 확인(배포용 아님) | 문자열(0~2000자) | 7.3절 | P | A1 |
| `commandTimeoutMinutes` | 위 4개 명령과 배포 빌드의 제한 시간 | 정수 1~240 | 30 | G P | A1 |
| `worktreeCopyFiles` | worktree에 복사할 Git 제외 파일 | 상대 경로 배열(`..`·절대 경로 거부) | `[]` | P | A2 |
| `git.defaultBranch` | 머지 대상 브랜치 | 존재하는 브랜치 이름 | `main`(import는 감지값) | P | A2 |
| `git.mergeMode` | 머지 방식(09 11절) | `direct`·`pr`(`pr`은 GitHub 원격 필요) | `direct` | P | A2 |
| `notify.webPush` | 웹 푸시 알림 | boolean | `true` | G P | A3 |
| `notify.slack` | Slack 진행 알림 발송(발송 전용. 답글·반응은 수집하지 않으며 답변·결정·승인은 웹에서만 한다) | boolean(`server.env`에 Slack 값이 있어야 `true` 가능) | `false` | G P | A3 |
| `notify.slackChannel` | Slack 채널 ID | 문자열 또는 없음 | 없음(`server.env`의 `SLACK_CHANNEL`) | G P | A3 |
| `deploy.target` | 배포 대상 | `none`·`google_play` | `none` | P | A4 |
| `deploy.packageName` | Android 앱 ID | 문자열(`google_play`면 필수) | 감지값 | P | A4 |
| `deploy.track` | 배포 트랙 | `internal`·`alpha`·`beta`·`production` | `internal` | P | A4 |
| `deploy.buildCommand` | 배포용 빌드 | 문자열(`google_play`면 필수) | 7.3절 | P | A4 |
| `deploy.artifactPath` | 업로드할 AAB 상대 경로 | 상대 경로(`google_play`면 필수) | 7.3절 | P | A4 |
| `deploy.versionFile` | 버전을 바꿀 파일 | 상대 경로 | 7.3절 | P | A4 |
| `maxConcurrentRuns` | 전체 동시 run | 정수 1~8 | 2 | G | A5 |
| `maxConcurrentBuilds` | 전체 동시 빌드 | 정수 1~4 | 1 | G | A5 |
| `projectsRoot` | 새 프로젝트 루트 | `allowedRoots` 안의 절대 경로 | `spec/02-architecture.md` 7절 | G | A5 |
| `allowedRoots` | import·삭제 허용 루트 | 절대 경로 배열(1개 이상, `dataRoot` 미포함) | 같음 | G | A5 |
| `worktreeRoot` | worktree 루트 | `allowedRoots` 밖의 절대 경로 | 같음 | G | A2 |
| `logs.runRetentionDays` | run·명령 로그 보존 일수(14) | 정수 7~365 | 90 | G | A5 |
| `logs.serverRetentionDays` | 서버 로그 보존 일수(14) | 정수 7~180 | 30 | G | A5 |
| `logs.maxTotalGb` | 로그 총량 상한(14) | 정수 1~100 | 10 | G | A5 |
| `backup.dir` | 백업 위치(14) | 절대 경로 | `<dataRoot>/backups/` | G | A5 |
| `backup.externalDir` | 백업 복사 위치(14) | 절대 경로 또는 없음 | 없음 | G | A5 |
| `exclusiveTests` | 이 프로젝트의 AI run과 검증·시험·빌드 명령을 한 번에 1개만 실행(19 9절) | boolean | `false` | P | A5 |
| `resources.memory.assignGiB` | 새 배정에 필요한 유효 가용 메모리(19 6.1절) | 숫자 0.25~1024(GiB) | 3.0 | G | A7 |
| `resources.memory.pauseGiB` | 일시정지 기준 가용 메모리 | 숫자 0.25~1024(GiB) | 1.5 | G | A7 |
| `resources.memory.emergencyGiB` | 비상 정지 기준 가용 메모리 | 숫자 0.25~1024(GiB) | 0.75 | G | A7 |
| `resources.memory.resumeGiB` | 재개에 필요한 유효 가용 메모리 | 숫자 0.25~1024(GiB) | 4.0 | G | A7 |
| `resources.load.assign` | 새 배정 허용 부하(1분 부하 ÷ 논리 CPU 수) 상한 | 숫자 0.1~10 | 0.75 | G | A7 |
| `resources.load.pause` | 일시정지 기준 부하 | 숫자 0.1~10 | 1.5 | G | A7 |
| `resources.load.resume` | 재개 허용 부하 상한 | 숫자 0.1~10 | 0.6 | G | A7 |
| `resources.disk.assignGb` | 새 배정에 필요한 디스크 여유 | 숫자 1~500(GB) | 5 | G | A7 |
| `resources.disk.pauseGb` | 일시정지 기준 디스크 여유 | 숫자 1~500(GB) | 2 | G | A7 |
| `resources.disk.resumeGb` | 재개·배정 중단 해제 디스크 여유 | 숫자 1~500(GB) | 6 | G | A7 |
| `personas.<식별자>.instructions` | 페르소나별 추가 지침. 식별자는 18 2절의 12개와 미팅 역할 3개(`meeting_dev`·`meeting_planner`·`meeting_qa`, 18 11절). 프로젝트 값은 전역 값을 대체(18 7절) | 문자열(0~4,000자) | 빈 값 | G P | A6 |
| `cleanup.startGb` | 정리 회차를 시작하는 디스크 여유(20 2절) | 숫자 7~500(GB) | 15 | G | A7 |
| `cleanup.targetGb` | 정리 회차를 끝내는 디스크 여유 | 숫자 8~1000(GB) | 20 | G | A7 |
| `cleanup.autoDelete` | 허용 목록 자동 삭제(`false`면 미리보기·후보 보고만) | boolean | `true` | G | A7 |
| `cleanup.excludePaths` | 추가 보호 경로 | 절대 경로 배열 | `[]` | G | A7 |
| `selfHeal.enabled` | 자가 장애 티켓 생성(`false`면 `incidents` 기록과 "긴급·높음" 알림만, 21 8.5절) | boolean | `true` | G | A7 |
| `selfHeal.autoApply` | "낮음" 수정의 자동 반영(`false`로 바꾸면 `queued` 전 항목도 승인 대기) | boolean | `true` | G | A7 |
| `selfHeal.maxTicketsPerHour` | 1시간 새 자가 장애 티켓 상한 | 정수 1~20 | 3 | G | A7 |
| `selfHeal.maxTicketsPerDay` | 24시간 새 자가 장애 티켓 상한 | 정수 1~100 | 10 | G | A7 |

`allowedRoots`는 `/`, 홈 전체, `~/.config`, `~/.ssh`, `dataRoot`를 포함하거나 그 하위일 수 없다(SEC-24).

여러 키를 함께 검사하는 조건이며, 하나라도 어긋나면 400으로 전체를 저장하지 않는다.

| 조건 | 근거 |
|---|---|
| `resources.memory`: `emergencyGiB < pauseGiB < assignGiB < resumeGiB` | 19 6.1절 |
| `resources.load`: `resume < assign < pause` | 19 6.1절 |
| `resources.disk`: `pauseGb < assignGb < resumeGb` | 19 6.1절 |
| `resources.disk.resumeGb < cleanup.startGb < cleanup.targetGb` | 20 2절 |

`cleanup.*`와 `selfHeal.*`의 변경은 재인증이 필요하다(20 2절, 21 8.5절). `selfHeal.autoApply`는 자동 롤백이 24시간 안에 2회면 서버가 `false`로 바꾼다(21 6.2절). `SYSTEM_REPO_PATH`는 `server.env`의 기동 설정이며 이 표의 키가 아니다.

- 비밀값(Slack 토큰·Webhook URL, Google Play 서비스 계정 키, 서명 키)은 이 표의 설정이 아니다. 화면에는 "설정됨/미설정"만 표시한다(`spec/02-architecture.md` 9.1절, 관리 방법은 Step 10·11).
- `deploy.*`의 트랙 값과 버전 갱신 방법은 Step 10에서 확정한다. Google Play의 트랙 제약은 **확인 필요**.
- 명령 설정은 호스트에서 `bash -c`로 실행되므로(`spec/02-architecture.md` 6.2절) 관리자만 바꿀 수 있고, 변경 전후 값을 감사 기록에 남긴다. AI는 설정을 바꿀 수 없다.
- 빈 명령은 해당 검사를 생략한다는 뜻이며, 티켓 결과에 "검증 명령 없음"처럼 생략 사실을 표시한다.

### 7.3 스택별 명령 기본값

아래 값의 적용 방식은 생성 경로에 따라 다르다. 이후 스택을 바꿔도 저장된 명령은 자동으로 바꾸지 않는다.

| 경로 | `setup`·`verify`·`test`·`build` 명령 | `deploy.*` |
|---|---|---|
| 온보딩 | 소스가 아직 없으므로 저장 기본값은 빈 값. 아래 값은 제안으로만 표시하고 관리자가 "제안 적용"을 눌러야 저장 | 아래 값을 저장 |
| import | 아래 값을 3단계 입력란에 채우고(`node`는 해당 script가 있을 때만) 관리자가 확인해 저장 | 아래 값을 저장 |

| 키 | `flutter` | `android` | `node` | `other` |
|---|---|---|---|---|
| `setupCommand` | `flutter pub get` | 빈 값 | `npm ci` | 빈 값 |
| `verifyCommand` | `flutter analyze` | `./gradlew lint` | `npm run lint` | 빈 값 |
| `testCommand` | `flutter test` | `./gradlew test` | `npm test` | 빈 값 |
| `buildCommand` | `flutter build apk --debug` | `./gradlew assembleDebug` | `npm run build` | 빈 값 |
| `deploy.buildCommand` | `flutter build appbundle --release` | `./gradlew bundleRelease` | 빈 값 | 빈 값 |
| `deploy.artifactPath` | `build/app/outputs/bundle/release/app-release.aab` | `app/build/outputs/bundle/release/app-release.aab` | 빈 값 | 빈 값 |
| `deploy.versionFile` | `pubspec.yaml` | `app/build.gradle.kts`(없으면 `app/build.gradle`) | `package.json` | 빈 값 |

`verifyCommand`가 빈 프로젝트에서 개발 요구 티켓의 구현이 끝나면, 그 티켓에 "검증 명령을 설정하세요" 코멘트를 1회 남긴다.

## 8. 기본(시스템) 프로젝트 (FR-PRJ-16~19, R24, C13)

이 서비스의 소스 저장소를 프로젝트 1개로 등록한 것이다. 장애 감지, 티켓 생성, 반영 절차는 21이 정하며 이 절은 프로젝트 관리 규칙만 정한다.

### 8.1 자동 등록

| 상황(서버 기동 시) | 처리 |
|---|---|
| `is_system=true` 행이 있음 | 새로 만들지 않고 저장소 점검(FR-PRJ-14)만 한다. |
| 행이 없고 `SYSTEM_REPO_PATH`(기본 `/home/hennylim/project/dev-agent-claude`)가 Git 저장소 | `slug` `dev-agent-claude`, 접두어 `DEV`, `active`로 등록한다. |
| 경로가 없거나 Git 저장소가 아님 | `setup`으로 등록하고 `action_required` 알림 1회. 기동 때와 "다시 점검"에서 저장소가 확인되면 `active`로 바꾼다. |
| 같은 실제 경로의 일반 프로젝트가 이미 있음 | 그 행을 `is_system=true`로 바꾼다. 기존 `slug`·접두어·티켓은 유지하고 8.2절의 나머지 고정 값을 적용한다. `archived`였으면 `active`로 바꾼다. |
| 다른 경로의 프로젝트가 `slug` `dev-agent-claude` 또는 접두어 `DEV`를 사용 중 | 등록하지 않고 `action_required` 알림(충돌한 프로젝트 이름 포함). |
| 저장소 경로가 실행본(`~/apps/devserver/`)을 포함하거나 그 안 | 등록하지 않고 `action_required` 알림(SEC-24, 21 2절). |

- 목록·상세에 "기본 프로젝트" 배지를 표시한다.
- 등록은 대상 폴더에 파일을 쓰거나 commit하지 않는다. 5절의 표준 파일도 추가하지 않는다.
- 관리자는 일반 티켓을 만들 수 있다. 자동 반영은 서버가 만든 자가 장애 티켓에만 적용한다(21 2절).
- 디스크 정리에서는 상태와 관계없이 항상 보호한다(20 3.1절).

### 8.2 설정 범위 (FR-PRJ-18, FR-PRJ-19)

| 구분 | 항목 | 값·조건 |
|---|---|---|
| 고정 | `slug`, 티켓키 접두어, 폴더 경로 | `dev-agent-claude`, `DEV`, `SYSTEM_REPO_PATH`(경로는 `server.env`에서만 바꾼다) |
| 고정 | 스택, `git.defaultBranch`, `git.mergeMode` | `node`, `main`, `direct`(반영 조건 AA-3이 `main`의 직접 머지를 전제) |
| 고정 | `exclusiveTests` | `true` |
| 고정 | `deploy.target` 등 `deploy.*` | `none`. 운영 반영은 Play 배포가 아니라 21 8절의 업데이트 절차다. 릴리즈 티켓은 만들 수 없다. |
| 변경 가능 | 표시 이름, 설명, GitHub 원격(FR-PRJ-6) | FR-PRJ-4의 길이 제한 |
| 변경 가능(재인증) | `setupCommand`, `verifyCommand`, `testCommand`, `buildCommand`, `commandTimeoutMinutes`, `worktreeCopyFiles` | 명령 초기값 `npm ci`, `npm run lint`, `npm test`, `npm run build`. 빈 값은 저장할 수 있으나 AA-8 불충족으로 자동 반영이 되지 않음을 저장 전에 경고한다. 서버를 재시작·중지하는 명령(`systemctl … devserver`)은 거부한다(15 10절). |
| 변경 가능 | 7.2절의 그 밖의 계층 P 키(모델, 권한 전략, 턴·예산·재시도, `onConflict`, spec 옵션, 알림, `personas.*`) | 7.2절의 범위. 자가 장애 티켓은 `onConflict` 설정과 무관하게 `ask`다(21 4.1절). |
