# 개발 자동화 웹서버 사양서

티켓 중심의 개발 자동화 웹서버(`dev.devcarrot26.com`)의 요구사항·설계·운영·품질 문서다. 원문 요구사항은 저장소 루트의 `요구사항.md`, 작성 중 내린 판단은 `decisions.md`에 있다.

## 문서 목록

| 번호 | 문서 | 한 줄 요약 |
|---|---|---|
| 01 | [01-overview.md](01-overview.md) | 목표·범위·용어, 기존 Bash 방식에서 이어받는 항목, 원문 요구사항과 문서의 대응 |
| 02 | [02-architecture.md](02-architecture.md) | 구성 요소, 기술 스택, 디렉터리 배치, 프로세스 모델, 설정 계층 |
| 03 | [requirements/03-projects.md](requirements/03-projects.md) | 프로젝트 생성·온보딩·import·삭제와 설정 항목표 |
| 04 | [requirements/04-tickets.md](requirements/04-tickets.md) | 티켓, 코멘트, 질문·승인, 칸반·대시보드·알림 |
| 05 | [requirements/05-workflows.md](requirements/05-workflows.md) | 신규 개발·이슈·추가 개발·릴리즈의 상태와 전이 |
| 06 | [requirements/06-spec-docs.md](requirements/06-spec-docs.md) | 관리 대상 프로젝트의 `spec/` 문서, 개정·승인, commit 규칙 |
| 07 | [design/07-data-model.md](design/07-data-model.md) | DB 테이블·제약, 파일 저장 위치, 마이그레이션·보존 |
| 08 | [design/08-agent-engine.md](design/08-agent-engine.md) | 작업 배정, `claude` 실행·판정·재시도, 한도 대기, 의사결정, 복구 |
| 09 | [design/09-git-github.md](design/09-git-github.md) | 브랜치·worktree, 머지·PR, push, 되돌리기 |
| 10 | [design/10-release-deploy.md](design/10-release-deploy.md) | 버전·태그, 빌드·서명, Google Play 배포와 출시 관리 |
| 11 | [operations/11-security.md](operations/11-security.md) | 위협 모델, 인증, 샌드박스, 비밀정보, 감사 |
| 12 | [design/12-api.md](design/12-api.md) | REST API와 실시간 이벤트 |
| 13 | [design/13-ui-ux.md](design/13-ui-ux.md) | 화면 구성, 와이어프레임, 모바일, PWA·푸시 |
| 14 | [operations/14-nfr-logging.md](operations/14-nfr-logging.md) | 로깅, 상태 점검·알림, 성능, 백업·복구 |
| 15 | [operations/15-deployment-migration.md](operations/15-deployment-migration.md) | 설치, 도메인 연결, 운영·업데이트, 기존 방식에서의 전환 |
| 16 | [quality/16-errors-acceptance.md](quality/16-errors-acceptance.md) | 예외·엣지 케이스와 수용 기준 |
| 17 | [quality/17-test-roadmap.md](quality/17-test-roadmap.md) | 시험 계획, 마일스톤, 작업 분해, 위험 |

## 추천 열람 순서

처음 읽을 때는 **01 → 02 → 05 → 04 → 03 → 06**으로 무엇을 만드는지 파악한 뒤, **07 → 08 → 09 → 10 → 11 → 12 → 13**으로 설계를 읽고, **14 → 15 → 16 → 17**로 마친다.

| 목적 | 순서 |
|---|---|
| 요구 범위 검토 | 01 → 05 → 04 → 13 |
| 구현 착수 | 17(로드맵) → 02 → 07 → 해당 기능의 요구·설계 문서 → 12 → 16 |
| 설치·운영 | 15 → 11 → 14 |

## 주제별 단일 출처

같은 내용은 아래 문서에서만 정의하고 다른 문서는 참조한다. 값이 다르게 보이면 단일 출처가 우선한다.

| 주제 | 문서 |
|---|---|
| 용어 | 01 |
| 설정 키(타입·기본값·계층·적용 시점) | 03 7.2절 |
| 상태·전이·칸반 열 | 05 |
| 테이블·열 | 07 |
| 실행 판정·재시도·한도·의사결정 | 08 |
| 보안 통제, 마스킹 | 11 |
| API 경로·요청·응답 | 12 |
| 화면 | 13 |
| 로그·백업 | 14 |
| 설치, `server.env` | 15 |

## 표기 규칙

- 본문의 "Step N"은 번호가 N인 문서를, "09 5.2절"은 09번 문서의 5.2절을 뜻한다.
- **확인 필요**는 외부 도구·서비스의 제약을 아직 검증하지 못했다는 표시다.

| ID | 의미 | 정의 문서 |
|---|---|---|
| `C1`~, `X1`~, `UC-`, `KPI-`, `INH-`, `R..` | 제약, 제외 범위, 사용 사례, 성공 지표, 계승 항목, 원문 항목 | 01 |
| `FR-PRJ` / `FR-TKT` / `FR-WF` / `FR-SPEC` | 기능 요구사항 | 03 / 04 / 05 / 06 |
| `FR-ENG` / `FR-GIT` / `FR-REL` / `FR-UI` | 기능 요구사항 | 08 / 09 / 10 / 13 |
| `SEC-` | 보안 요구사항 | 11 |
| `NFR-` | 비기능 요구사항 | 14 |
| `ERR-`, `ACC-` | 예외 처리, 수용 기준 | 16 |

그 밖의 짧은 접두어(`V-` 등)는 해당 문서 안의 표 번호다. 10과 11이 각각 `V-` 표를 두므로 다른 문서에서 인용할 때는 문서 번호를 함께 적는다.
