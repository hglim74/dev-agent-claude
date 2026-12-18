# 05. 기능 요구사항: 개발 워크플로우와 티켓 상태 머신

이 문서는 신규 개발·이슈 처리·추가 개발·릴리즈 4개 워크플로우를 티켓 상태 머신으로 확정한다. 용어와 ID(`INH-xx`, `KPI-x`)는 `spec/01-overview.md`, 작업·run·프로세스 종료는 `spec/02-architecture.md`, 설정 키는 `spec/requirements/03-projects.md`, 티켓 유형·`waitingFor`·코멘트·승인 버튼은 `spec/requirements/04-tickets.md`, 담당 페르소나는 `spec/design/18-agent-personas.md`, 병렬 실행·자원 일시정지는 `spec/design/19-scheduling-resources.md`, 자가 장애 티켓은 `spec/operations/21-self-healing.md`를 따른다. 원문 항목 R09, R10, R15, R15.1.2, R15.2.1, R15.3.1, R15.4.1, R16.2, R19~R22, R24를 다룬다.

spec 문서의 작성·개정(Step 6), 저장 구조(Step 7), 실행·판정·프롬프트(Step 8), 브랜치·머지·태그(Step 9), 버전·빌드·배포(Step 10)는 각 담당 문서가 정의한다.

## 1. 기능 요구사항

| ID | 기능 | 수용 동작 |
|---|---|---|
| FR-WF-1 | 단일 상태 머신 | 티켓 상태는 서버의 전이 함수 1곳에서만 바뀐다. 이 문서에 없는 전이는 거부한다. 모든 전이는 전·후 상태, 주체, 사건, 시각, run ID를 이력에 남긴다(2절). |
| FR-WF-2 | 칸반 매핑 | 상태를 2.3절의 7개 열로 표시한다. |
| FR-WF-3 | 신규 개발 | 4절의 흐름을 수행한다. spec 승인 없이는 계획·구현을 시작할 수 없다(KPI-6). |
| FR-WF-4 | 이슈 처리 | 5절의 흐름을 수행한다. spec 수정 필요 여부를 분석 결과로 기록한다. |
| FR-WF-5 | 추가 개발 | 6절의 흐름을 수행한다. spec 수정이 필요하면 구현보다 먼저 수정한다. |
| FR-WF-6 | 릴리즈 | 7절의 흐름을 수행한다. 배포 승인 없이는 배포할 수 없다(KPI-6). |
| FR-WF-7 | 하위·설정 티켓 | 8절의 상태 머신을 따른다. |
| FR-WF-8 | 승인 판정 | 9절의 필수·조건부 기준으로 승인 요청 여부를 정한다. |
| FR-WF-9 | 반려·재작업 | 10.1절을 따른다. |
| FR-WF-10 | 취소 | 10.2절을 따른다. |
| FR-WF-11 | 일시정지·중지·재개 | 10.3절을 따른다. |
| FR-WF-12 | 질문·한도·실패·중단 | 3절의 공통 전이를 모든 비종료 상태에 적용한다. |
| FR-WF-13 | 병렬·순차 진행 | 의존성이 없는 요청 티켓은 동시에 진행하고, 같은 상위의 하위 티켓은 계획 순서대로 하나씩 진행한다. 티켓 1개의 run은 동시에 1개다(8.1절). |
| FR-WF-14 | 자원 일시정지 | 자원 부족으로 멈춘 티켓은 상태를 유지하고 자원이 회복되면 사람 조작 없이 재개한다(3.3절). |
| FR-WF-15 | 자가 장애 흐름 | 5.1절의 흐름을 수행한다. 자동 반영과 승인 후 반영을 전이표에서 구분한다. |

## 2. 공통 상태

### 2.1 상태와 대기의 분리

- `status`는 **워크플로우의 어느 단계인가**, `waitingFor`는 **왜 멈춰 있는가**를 나타낸다.
- 질문, 한도 대기, 자원 일시정지, 실패, 사람의 일시정지는 `status`를 바꾸지 않고 `waitingFor`만 바꾼다. 따라서 해제하면 같은 단계에서 이어 간다. "실패" 상태 값은 두지 않는다.
- 승인 대기만 별도 상태(`spec_approval`, `release_approval`)이며 이때 `waitingFor=approval`이다.
- `waitingFor=action`일 때는 `holdReason`(3.2절)을 함께 저장한다. 자원 일시정지는 사람의 조치가 필요 없으므로 `waitingFor=resource`이며 `holdReason`은 비운다(3.3절).
- 아직 시작하지 않은 작업의 대기(선행 티켓, 하위 순서, 슬롯 등)는 `status`·`waitingFor`를 바꾸지 않고 `queue.blockedBy`(19 10절)로 표시한다.

**전이 주체**

| 주체 | 의미 |
|---|---|
| 사람 | 관리자가 버튼·답변·칸반 이동으로 일으킨다. |
| 시스템 | 서버가 `claude` 없이 한 일(대기열 배정, 명령 실행, Git·배포 결과)로 일으킨다. |
| AI | AI run의 결과를 **실행 엔진이 판정**해 일으킨다. `claude`가 상태를 직접 바꾸지 않는다(INH-07). |

### 2.2 상태 값

| 값 | 표시 | 의미 | 사용 유형 |
|---|---|---|---|
| `open` | 접수 | 생성됨. 대기열·선행 티켓 대기 | 모든 유형 |
| `analyzing` | 분석 중 | 원인·영향·spec 수정 필요 여부 분석 | `issue`, `enhancement` |
| `spec_writing` | spec 작성 중 | 문서 계획, 문서별 작성·검증(INH-15, INH-16) | `new_dev`, `issue`, `enhancement` |
| `spec_review` | spec AI 검토 중 | 충돌 검사와 최적화(INH-17, INH-18) | 같음 |
| `spec_approval` | spec 승인 대기 | 사람의 승인·반려 대기 | 같음 |
| `planning` | 계획 수립 중 | 구현 계획과 하위 티켓 생성(R09) | 같음 |
| `implementing` | 구현 중 | 하위 티켓 실행 | `new_dev`, `issue`, `enhancement`, `subtask` |
| `documenting` | 가이드 작성 중 | `docs/install.md`, `docs/usage.md` 작성·갱신 | `new_dev`, `enhancement` |
| `versioning` | 버전 반영 중 | 버전 변경 commit, 태그 생성 | `release` |
| `building` | 릴리즈 빌드 중 | 배포용 빌드 | `release` |
| `testing` | 최종 시험 중 | 전체 시험 | `release` |
| `release_approval` | 배포 승인 대기 | 사람의 승인·반려 대기 | `release` |
| `merging` | 머지 중 | 머지 전 확인, 기본 브랜치 머지, push, 브랜치 삭제(R10) | 요청 티켓 |
| `deploying` | 배포 중 | 업로드·트랙 배포와 결과 확인 | `release` |
| `manual_step` | 수동 단계 대기 | 사람이 외부에서 처리(R16.2) | `release` |
| `done` | 완료 | 종료 상태 | 모든 유형 |
| `canceled` | 취소 | 종료 상태 | 모든 유형 |

**상태별 담당 페르소나**: 배정 규칙의 단일 출처는 18 4.1절이다. 아래는 상태 기준 요약이며 다르면 18이 우선한다.

| 상태 | 담당 페르소나 |
|---|---|
| `open`(`setup`) | `tech_writer` |
| `analyzing` | `requirements_analyst` |
| `spec_writing` | `spec_writer`, 구조·설계 문서는 `architect` |
| `spec_review` | `reviewer_tester`(충돌 검사), `tech_writer`(최적화) |
| `planning` | `architect` |
| `implementing` | 하위 티켓의 `persona`(18 4.2절의 8개 값) |
| `documenting` | `tech_writer` |
| `versioning`·`building`·`testing`·`deploying` | 서버가 실행(페르소나 없음). 실패 분석 run만 `release_engineer` |
| `merging` | 서버가 실행. 충돌 해결 run은 해결용 하위 티켓의 `persona` |
| 요청 티켓의 `open`, `spec_approval`, `release_approval`, `manual_step`, `done`, `canceled` | 없음(AI 작업 없음) |

- `done`·`canceled`는 **종료 상태**이며 나가는 전이가 없다. 다시 작업하려면 새 티켓을 만들고 연관(`relates`)으로 연결한다. `done` 릴리즈 티켓의 "출시 관리"·"승격"(`spec/design/10-release-deploy.md` 8.5·8.6절)은 티켓 상태를 바꾸지 않는 동작이다.
- 종료 상태에는 `resolution`을 저장한다: `completed`, `no_change`(변경 없이 완료), `canceled`, `replanned`(재계획으로 취소), `parent_canceled`.

### 2.3 칸반 열 매핑 (FR-WF-2)

| 열(왼쪽부터) | 상태 |
|---|---|
| 접수 | `open` |
| 분석·설계 | `analyzing`, `spec_writing`, `spec_review`, `planning` |
| 승인 대기 | `spec_approval`, `release_approval` |
| 개발·검증 | `implementing`, `documenting`, `versioning`, `building`, `testing` |
| 반영·배포 | `merging`, `deploying`, `manual_step` |
| 완료 | `done` |
| 취소 | `canceled` |

- `waitingFor`는 열을 바꾸지 않고 카드 배지로 표시한다.
- 드래그로 허용하는 전이는 **"취소" 열로 이동**(확인 창 1회, 10.2절의 취소 가능 조건 적용)뿐이다. 승인·반려·재개는 전용 버튼으로만 한다.

## 3. 공통 전이 (FR-WF-12)

아래 전이는 4~8절의 전이표에 반복하지 않는다. "비종료 상태"는 `done`·`canceled`를 뺀 모든 상태다.

### 3.1 사건별 처리

| ID | 적용 상태 | 사건 | 결과 | 주체 | 해제 방법 |
|---|---|---|---|---|---|
| T-C-01 | AI run이 있는 상태 | 결정 질문(`onConflict=ask`) | 상태 유지, `waitingFor=answer` | AI | 답변 → `none`, 자동 재투입(04 5.2절) |
| T-C-02 | 같음 | 결정 질문(`onConflict=pause`) | 상태 유지, `action` / `question_paused` | AI | 답변 후 "재개" |
| T-C-03 | 같음 | 사용량 한도 도달 | 상태 유지, `limit` | 시스템 | 해제 시각에 자동 재개(INH-21) |
| T-C-04 | 같음 | 한도 대기 횟수가 `maxLimitWaits` 초과(0이면 첫 도달) | 상태 유지, `action` / `limit_exhausted` | 시스템 | "재시도"(대기 횟수 0으로) |
| T-C-05 | 같음 | run 실패(판정 불합격), 재시도 남음 | 상태 유지, 자동 재시도(INH-08) | 시스템 | — |
| T-C-06 | 비종료 상태 | 재시도 소진 또는 `claude` 외 작업 실패 | 상태 유지, `action` / `failed`, `error` 코멘트 | 시스템 | "재시도"(재시도 횟수 0으로) 또는 "취소" |
| T-C-07 | 비종료 상태 | 서버 중단으로 run 중단 | 상태 유지, 자동 재개(`spec/02-architecture.md` 8.3절). 연속 3회면 `action` / `interrupted` | 시스템 | "재시도" |
| T-C-08 | `new_dev`·`issue`·`enhancement`의 `spec_writing`·`implementing` | 확인 없이 진행한 항목 수가 `maxSteps`에 도달 | 상태 유지, `action` / `step_limit` | 시스템 | "계속"(항목 수 0으로, INH-09) |
| T-C-09 | 비종료 상태 | 일시정지·중지 | 상태 유지, `action` / `paused` | 사람 | "재개" |
| T-C-10 | 비종료 상태(10.2절 예외 있음) | 취소 | `canceled` | 사람 | — |
| T-C-11 | `claude` run 또는 `build`·`test`·`setupCommand`·`verifyCommand`가 실행 중인 비종료 상태(19 7.1절의 정지 금지 작업 제외) | 자원 부족 일시정지 | 상태 유지, `resource` | 시스템 | T-C-12(자동), "일시정지"(→ `action` / `paused`), "취소" |
| T-C-12 | `waitingFor=resource` | 재개 조건 충족(19 8절) | 상태 유지, `none`, 대기열 재투입 | 시스템 | — |

- 프로젝트가 `archived`이거나, 폴더 점검 실패, 기존 스크립트의 락 보유(INH-29)이면 작업을 배정하지 않는다. `status`는 바꾸지 않는다.
- 선행 티켓(`dependsOn`)이 `done`이 아니면 `open`에 머문다. 선행 티켓이 `canceled`면 `action` / `dependency_canceled`로 두고 "의존 해제" 또는 "취소"를 받는다.

### 3.2 `holdReason` 값

| 값 | 의미 | 버튼(공통으로 "취소" 포함) |
|---|---|---|
| `paused` | 사람이 일시정지·중지 | 재개 |
| `question_paused` | 질문 보류 | 답변, 재개(답변 저장 후 활성) |
| `failed` | 실패, 자동 재시도 없음 | 재시도 |
| `interrupted` | 연속 3회 중단 | 재시도 |
| `limit_exhausted` | 한도 대기 상한 | 재시도 |
| `step_limit` | 항목 수 상한 | 계속 |
| `plan_confirm` | 계획 확인 대기 | 구현 시작, 재계획 |
| `request_changed` | 승인 후 요청 내용 변경(9.4절) | 기존 spec으로 계속, spec 다시 작성 |
| `dependency_canceled` | 선행 티켓 취소 | 의존 해제 |
| `no_change_needed` | 분석 결과 변경 불필요 | 변경 없이 완료, 다시 분석 |
| `no_subtasks` | 완료한 하위 티켓 없이 모두 취소 | 재계획 |
| `release_rework` | 릴리즈를 처음부터 다시 해야 함 | 다시 시작 |
| `push_failed` | 로컬 머지 후 push 실패 | 재시도, push 없이 완료(취소 불가) |
| `manual_step` | 수동 단계(`manual_step` 상태) | 완료 알림 |

### 3.3 자원 일시정지 (FR-WF-14)

측정값·임계값·정지 대상 순서의 단일 출처는 19 5~8절이다.

| 항목 | 값 |
|---|---|
| 표현 | `status` 유지, `waitingFor=resource`, `holdReason` 없음, 작업 `waiting`(`resource`), run `interrupted`(사유 `resource`) |
| 표시 | 카드 배지 "자원 대기". 하위 티켓이 멈추면 상위 카드는 "하위 대기". "내 응답 대기"에 포함하지 않음 |
| 자동 재개 | 메모리 `E ≥ 4.0GiB`·부하 `L < 0.6`이 60초 연속이고 디스크 `D ≥ 6GB`이면 30초에 1개씩 T-C-12(기본값, 19 6.1절). 실행 중 `ai`·`build` 작업이 0개면 19 8.3절의 최소 1개 진행 보장 적용 |
| 장기 대기 | 60분 대기 시 `action_required` 알림 1회. `waitingFor`는 `resource` 그대로 |
| 횟수 | 재시도·중단·자동 해결·한도 대기 횟수를 늘리지 않음 |
| 사람의 개입 | "일시정지" → `action` / `paused`(자동 재개 없음, "재개"로 대기열 복귀 후 자원 조건 적용). "취소" → 10.2절 |

- `merge`·`merge_sub`·`version`·`deploy` 작업은 자원 때문에 중간에 끊지 않는다. 따라서 `merging`·`versioning`·`deploying` 상태의 서버 작업에는 T-C-11이 적용되지 않는다(`merging`에서 `claude` run은 없다).

## 4. 신규 개발 (FR-WF-3, `new_dev`)

```mermaid
stateDiagram-v2
    [*] --> open
    open --> spec_writing : 작업 배정
    spec_writing --> spec_review : 문서 작성 완료
    spec_review --> spec_approval : AI 검토 완료
    spec_approval --> planning : 승인
    spec_approval --> spec_writing : 반려
    planning --> implementing : 하위 티켓 생성
    implementing --> documenting : 하위 티켓 완료
    implementing --> planning : 재계획
    implementing --> spec_approval : 승인 필요한 spec 변경
    planning --> spec_writing : spec 다시 작성
    implementing --> spec_writing : spec 다시 작성
    spec_approval --> implementing : 구현 중 변경 승인
    documenting --> spec_approval : 승인 필요한 spec 변경
    documenting --> spec_writing : spec 다시 작성
    spec_approval --> documenting : 가이드 작성 중 변경 승인
    documenting --> merging : 가이드 판정 통과
    merging --> implementing : 시험·빌드 실패 또는 충돌
    merging --> done : 머지 완료
    done --> [*]
    open --> canceled
    spec_writing --> canceled
    spec_review --> canceled
    spec_approval --> canceled
    planning --> canceled
    implementing --> canceled
    documenting --> canceled
    merging --> canceled : 머지 반영 전만
    canceled --> [*]
```

| ID | 현재 → 다음 | 주체 | 전이 조건 |
|---|---|---|---|
| T-NEW-01 | `open` → `spec_writing` | 시스템 | 선행 티켓이 모두 `done`이고 작업이 배정됨. 티켓 브랜치 준비 실패는 T-C-06 |
| T-NEW-02 | `spec_writing` → `spec_review` | AI | 문서 계획의 모든 항목이 작성되고 각 파일이 비어 있지 않음(INH-16) |
| T-NEW-03 | `spec_review` → `spec_approval` | AI | `specCrossCheck`·`specOptimize` 중 켜진 검토가 순서대로 성공하고 commit됨. 둘 다 `false`면 시스템이 즉시 전이. `approval_request` 생성(대상: 문서 목록·commit 해시) |
| T-NEW-04 | `spec_approval` → `planning` | 사람 | "승인". 요청의 commit 해시가 현재 spec과 같음 |
| T-NEW-05 | `spec_approval` → `spec_writing` | 사람 | "반려" + 사유 |
| T-NEW-06 | `planning` → `implementing` | AI | 계획 검증 통과, 하위 티켓 생성(04 3절). "계획 후 멈춤"을 켠 티켓은 `plan_confirm`으로 멈추고 "구현 시작"(사람)으로 전이 |
| T-NEW-07 | `implementing` → `documenting` | 시스템 | 8.3절의 상위 완료 조건 충족 |
| T-NEW-08 | `implementing` → `planning` | 사람 | `waitingFor=action`(상위 또는 하위)이고 상위·하위 모두 실행 중 run이 없을 때 "재계획"(INH-12) |
| T-NEW-09 | `implementing`·`documenting` → `spec_approval` | 시스템 | run이 `spec/`을 바꿨고 9.2절 기준에 해당 |
| T-NEW-10 | `planning`·`implementing`·`documenting` → `spec_writing` | 사람 | `request_changed`에서 "spec 다시 작성" |
| T-NEW-11 | `documenting` → `merging` | AI | `docs/install.md`·`docs/usage.md`에 제목 외의 본문이 있고 commit됨. 미달은 T-C-05·06 |
| T-NEW-12 | `merging` → `implementing` | 시스템 | `testCommand`·`buildCommand` 실패 또는 머지 충돌. 수정용 하위 티켓 1개를 자동 추가(`persona=impl_general`). 이 자동 추가는 `auto_fix_count`가 `maxRetries` 이하일 때까지, 초과 시 T-C-06(19 4.4절) |
| T-NEW-13 | `merging` → `done` | 시스템 | 머지 전 확인 통과, 기본 브랜치 머지, 원격이 있으면 push 성공(또는 "push 없이 완료"). 브랜치 삭제 실패는 경고만 남김 |
| T-NEW-14 | `spec_approval` → `implementing`·`documenting` | 사람 | T-NEW-09로 온 요청을 "승인". 재계획 없이 원래 상태로 복귀(T-NEW-04보다 우선) |

- 구현·가이드 작성 중에 온 승인 요청을 반려하면 `spec_writing` → `spec_review` → `spec_approval`을 거치며, 그 승인 후에는 원래 상태가 아니라 `planning`으로 가서 재계획 규칙(`spec/requirements/04-tickets.md` 3절 7항)을 적용한다. `issue`·`enhancement`도 같다.
- 시작 단계는 항상 `spec_writing`이다. 프로젝트에 승인된 spec이 이미 있어도 이 요구에 맞춰 개정하고 승인을 받는다.

## 5. 이슈 처리 (FR-WF-4, `issue`)

```mermaid
stateDiagram-v2
    [*] --> open
    open --> analyzing : 작업 배정
    analyzing --> spec_writing : spec 수정 필요
    analyzing --> planning : spec 수정 불필요
    analyzing --> done : 변경 없이 완료
    spec_writing --> spec_review : 수정 완료
    spec_review --> spec_approval : 승인 필요
    spec_review --> planning : 승인 불필요
    spec_approval --> planning : 승인
    spec_approval --> spec_writing : 반려
    planning --> implementing : 하위 티켓 생성
    implementing --> planning : 재계획
    implementing --> spec_approval : 승인 필요한 spec 변경
    planning --> spec_writing : spec 다시 작성
    implementing --> spec_writing : spec 다시 작성
    spec_approval --> implementing : 구현 중 변경 승인
    implementing --> merging : 하위 티켓 완료
    merging --> implementing : 시험·빌드 실패 또는 충돌
    merging --> done : 머지 완료
    done --> [*]
    open --> canceled
    analyzing --> canceled
    spec_writing --> canceled
    spec_review --> canceled
    spec_approval --> canceled
    planning --> canceled
    implementing --> canceled
    merging --> canceled : 머지 반영 전만
    canceled --> [*]
```

**분석 결과**: `analyzing`의 run은 `원인 요약`, `영향 범위`, `spec 판정`(`change_needed`·`no_change`·`no_action`), `판정 근거`를 구조화해 반환해야 하며, 서버는 이를 `ai` 코멘트로 남긴다. 필드가 빠지면 실패(T-C-05)다.

| 판정 | 기준 |
|---|---|
| `change_needed` | spec에 적힌 동작이 틀렸거나, 수정 후 동작이 spec의 서술과 달라지거나, spec에 없는 동작 규칙을 새로 정해야 함 |
| `no_change` | 코드가 spec과 다르게 동작하는 결함이거나, 수정이 spec의 서술에 영향을 주지 않음 |
| `no_action` | 재현되지 않거나 현재 동작이 spec대로임(코드·문서 모두 바꿀 것이 없음) |

| ID | 현재 → 다음 | 주체 | 전이 조건 |
|---|---|---|---|
| T-ISS-01 | `open` → `analyzing` | 시스템 | T-NEW-01과 같음 |
| T-ISS-02 | `analyzing` → `spec_writing` | AI | 판정 `change_needed` |
| T-ISS-03 | `analyzing` → `planning` | AI | 판정 `no_change` |
| T-ISS-04 | `analyzing` → `done` | 사람 | 판정 `no_action`은 `no_change_needed`로 멈추고, "변경 없이 완료"를 누름(`resolution=no_change`). "다시 분석"은 의견 `note`를 포함해 `analyzing` 재실행 |
| T-ISS-05 | `spec_writing` → `spec_review` | AI | 대상 문서 수정·자기검증 성공 |
| T-ISS-06 | `spec_review` → `spec_approval` | AI | 검토 성공, 9.2절 기준에 해당 |
| T-ISS-07 | `spec_review` → `planning` | AI | 검토 성공, 9.2절 기준에 해당하지 않음. "승인 생략(근거)" `system` 코멘트를 남김 |
| T-ISS-08 | `spec_approval` → `planning` | 사람 | "승인"(T-NEW-04와 같은 조건) |
| T-ISS-09 | `spec_approval` → `spec_writing` | 사람 | "반려" + 사유 |
| T-ISS-10 | `planning` → `implementing` | AI | T-NEW-06과 같음. 항목 1개 가능 |
| T-ISS-11 | `implementing` → `planning` | 사람 | T-NEW-08과 같음 |
| T-ISS-12 | `implementing` → `spec_approval` | 시스템 | T-NEW-09와 같음. 분석에서 `no_change`였어도 적용 |
| T-ISS-13 | `planning`·`implementing` → `spec_writing` | 사람 | T-NEW-10과 같음 |
| T-ISS-14 | `implementing` → `merging` | 시스템 | 하위 티켓 조건은 T-NEW-07과 같음 |
| T-ISS-15 | `merging` → `implementing` | 시스템 | T-NEW-12와 같음 |
| T-ISS-16 | `merging` → `done` | 시스템 | T-NEW-13과 같음 |
| T-ISS-17 | `spec_approval` → `implementing` | 사람 | T-ISS-12로 온 요청을 "승인". 재계획 없이 복귀(T-ISS-08보다 우선) |

- 이슈에는 `documenting` 단계가 없다. 수정으로 설치·사용 방법이 바뀌면 계획에 가이드 갱신 항목을 포함한다.
- `issue`·`enhancement`의 `spec_review`는 충돌 검사는 전체 spec을 대상으로 하고, 최적화는 이번에 바꾼 문서와 `spec/README.md`만 대상으로 한다.

### 5.1 자가 장애 티켓 (FR-WF-15, `issue` + `origin=system`)

감지·병합·상한·등급·반영 절차의 단일 출처는 21이다. 티켓 상태는 5절의 이슈 흐름(T-ISS-01~17)을 그대로 쓰고 **상태 값을 늘리지 않는다**. `done`은 기본 브랜치 머지까지이며, 운영 반영은 `status=done`인 티켓의 별도 필드 `applyState`로 관리한다.

**이슈 흐름과의 차이**

| 항목 | 규칙 |
|---|---|
| 생성 | 서버 코드가 `open`으로 만든다. `onConflict=ask` 고정, "계획 후 멈춤" 해제 |
| 배정 | 자가 장애 티켓은 동시에 1건만 진행(등급 높은 순 → 생성 순). 나머지는 `open` |
| 상한 | AI run 15회 초과는 `action` / `failed`. 같은 지문의 수정 세대 3번째부터는 `open`에서 `action` / `paused`(21 6.2절) |
| 승인 지점(`done` 전) | 5절과 같음: spec 조건부 승인(9.2절), 결정 질문(T-C-01), `no_action`의 "변경 없이 완료". 등급과 무관 |
| 승인 지점(`done` 후) | 아래 표 |

**등급별 승인 지점**

| 등급 | 운영 반영 |
|---|---|
| `critical`·`high`·`medium` | 항상 관리자의 "반영 승인" |
| `low` | 21 7.1절 AA-1~AA-8을 전부 통과하면 자동 반영, 하나라도 불충족이면 "반영 승인" |

**`applyState` 전이표** (현재 값 → 다음 값. `status`는 `done` 유지)

| ID | 현재 → 다음 | 경로 | 주체 | 전이 조건 |
|---|---|---|---|---|
| T-APL-01 | (없음) → `evaluating` | 공통 | 시스템 | T-ISS-16으로 `done`이 되고 `resolution=completed`. `no_change`·`canceled`는 `applyState`를 만들지 않음 |
| T-APL-02 | `evaluating` → `queued` | **자동** | 시스템 | AA-1~AA-8 전부 통과 |
| T-APL-03 | `evaluating` → `approval_waiting` | **승인** | 시스템 | 조건 1개 이상 불충족, 또는 업데이트 프로세스 미설치 |
| T-APL-04 | `approval_waiting` → `queued` | **승인** | 사람 | "반영 승인"(재인증, 요청의 `C`·`M`이 현재와 같음) |
| T-APL-05 | `approval_waiting` → `rejected` | **승인** | 사람 | "반영 거부" + 사유 |
| T-APL-06 | `queued` → `approval_waiting` | **승인** | 시스템 | 자동 반영 건이 적용 전에 `selfHeal.autoApply=false`가 됨, 또는 실행 작업 종료 대기(30분 제한)가 1시간 간격 재시도 3회까지 모두 초과 |
| T-APL-07 | `queued` → `applying` | 공통 | 시스템 | 빌드·시험 기동 통과 후 실행 작업이 0개가 되어 백업 시작(21 8.2절 5단계). 그전의 대기·재시도 동안은 `queued` |
| T-APL-08 | `queued` → `failed` | 공통 | 시스템 | 태그·빌드·시험 기동 실패(21 8.2절 1~3단계). 운영 영향 없음 |
| T-APL-09 | `applying` → `applied` | 공통 | 시스템 | 전환, 상태 점검, 10분 관찰 통과 |
| T-APL-10 | `applying` → `failed` | 공통 | 시스템 | 백업 실패, 또는 롤백 점검 실패 |
| T-APL-11 | `applying` → `rolled_back` | 공통 | 시스템 | 전환 후 점검·관찰 실패, 이전 버전 복귀 성공 |
| T-APL-12 | `approval_waiting`·`rejected`·`failed`·`rolled_back` → `superseded`·`applied` | 공통 | 시스템 | 이 `M`이 더 새 반영에 포함되면 `superseded`, 관리자의 수동 업데이트(15 8.1절)에 포함되면 `applied` |

```mermaid
stateDiagram-v2
    [*] --> evaluating : 티켓 done
    evaluating --> queued : 자동(low, AA 전부 통과)
    evaluating --> approval_waiting : 승인 필요
    approval_waiting --> queued : 반영 승인
    approval_waiting --> rejected : 반영 거부
    queued --> approval_waiting : 자동 반영 중지·대기 초과
    queued --> applying : 업데이트 시작
    queued --> failed : 태그·빌드·시험 기동 실패
    applying --> applied : 점검·관찰 통과
    applying --> failed : 백업 또는 롤백 실패
    applying --> rolled_back : 전환 후 실패
    approval_waiting --> superseded : 다른 반영에 포함
    rejected --> superseded : 다른 반영에 포함
    failed --> superseded : 다른 반영에 포함
    rolled_back --> superseded : 다른 반영에 포함
    approval_waiting --> applied : 수동 업데이트에 포함
    rejected --> applied : 수동 업데이트에 포함
    failed --> applied : 수동 업데이트에 포함
    rolled_back --> applied : 수동 업데이트에 포함
    applied --> [*]
    superseded --> [*]
```

**종료와 이탈**: `applied`·`superseded`는 끝이다. `approval_waiting`은 승인·거부로 나간다. `rejected`·`failed`·`rolled_back`은 그 티켓에서 다시 반영하지 않으며 "되돌리기 티켓 만들기"(09 8절) 또는 후속 수정 티켓으로 해결하고, 그 commit이 반영 버전에 포함되면 T-APL-12로 닫힌다. `approval_waiting`만 "내 응답 대기"에 포함한다. 배포 워크플로우(7절)의 `release_approval`과는 무관하며 자가 반영은 `release` 티켓을 만들지 않는다.

## 6. 추가 개발 (FR-WF-5, `enhancement`)

```mermaid
stateDiagram-v2
    [*] --> open
    open --> analyzing : 작업 배정
    analyzing --> spec_writing : spec 수정 필요
    analyzing --> planning : spec 수정 불필요
    analyzing --> done : 변경 없이 완료
    spec_writing --> spec_review : 수정 완료
    spec_review --> spec_approval : 승인 필요
    spec_review --> planning : 승인 불필요
    spec_approval --> planning : 승인
    spec_approval --> spec_writing : 반려
    planning --> implementing : 하위 티켓 생성
    implementing --> planning : 재계획
    implementing --> spec_approval : 승인 필요한 spec 변경
    planning --> spec_writing : spec 다시 작성
    implementing --> spec_writing : spec 다시 작성
    spec_approval --> implementing : 구현 중 변경 승인
    implementing --> documenting : 하위 티켓 완료
    documenting --> spec_approval : 승인 필요한 spec 변경
    documenting --> spec_writing : spec 다시 작성
    spec_approval --> documenting : 가이드 작성 중 변경 승인
    documenting --> merging : 가이드 판정 통과
    merging --> implementing : 시험·빌드 실패 또는 충돌
    merging --> done : 머지 완료
    done --> [*]
    open --> canceled
    analyzing --> canceled
    spec_writing --> canceled
    spec_review --> canceled
    spec_approval --> canceled
    planning --> canceled
    implementing --> canceled
    documenting --> canceled
    merging --> canceled : 머지 반영 전만
    canceled --> [*]
```

분석 결과의 형식은 5절과 같다. 판정 기준은 `change_needed` = 새 기능·화면·API·데이터·동작 규칙이 생기거나 바뀜, `no_change` = spec에 이미 적힌 동작을 구현하거나 외부 동작이 같은 개선(리팩터링, 성능), `no_action` = 요청한 동작이 이미 구현되어 있음이다.

| ID | 현재 → 다음 | 주체 | 전이 조건 |
|---|---|---|---|
| T-ENH-01 | `open` → `analyzing` | 시스템 | T-NEW-01과 같음 |
| T-ENH-02 | `analyzing` → `spec_writing` | AI | `change_needed`. 구현 전에 spec을 먼저 수정 |
| T-ENH-03 | `analyzing` → `planning` | AI | `no_change` |
| T-ENH-04 | `analyzing` → `done` | 사람 | T-ISS-04와 같음 |
| T-ENH-05 | `spec_writing` → `spec_review` | AI | T-ISS-05와 같음 |
| T-ENH-06 | `spec_review` → `spec_approval` | AI | T-ISS-06과 같음 |
| T-ENH-07 | `spec_review` → `planning` | AI | T-ISS-07과 같음 |
| T-ENH-08 | `spec_approval` → `planning` | 사람 | "승인" |
| T-ENH-09 | `spec_approval` → `spec_writing` | 사람 | "반려" + 사유 |
| T-ENH-10 | `planning` → `implementing` | AI | T-NEW-06과 같음 |
| T-ENH-11 | `implementing` → `planning` | 사람 | T-NEW-08과 같음 |
| T-ENH-12 | `implementing`·`documenting` → `spec_approval` | 시스템 | T-NEW-09와 같음 |
| T-ENH-13 | `planning`·`implementing`·`documenting` → `spec_writing` | 사람 | T-NEW-10과 같음 |
| T-ENH-14 | `implementing` → `documenting` | 시스템 | T-NEW-07과 같음 |
| T-ENH-15 | `documenting` → `merging` | AI | 가이드가 수정·commit되었거나, "갱신 불필요" 사유(설치·설정·화면·사용법에 변화 없음)를 구조화 결과로 반환해 코멘트에 남김 |
| T-ENH-16 | `merging` → `implementing` | 시스템 | T-NEW-12와 같음 |
| T-ENH-17 | `merging` → `done` | 시스템 | T-NEW-13과 같음 |
| T-ENH-18 | `spec_approval` → `implementing`·`documenting` | 사람 | T-ENH-12로 온 요청을 "승인". 재계획 없이 원래 상태로 복귀(T-ENH-08보다 우선) |

## 7. 릴리즈 (FR-WF-6, `release`)

```mermaid
stateDiagram-v2
    [*] --> open
    open --> versioning : 작업 배정
    versioning --> building : 버전 commit·태그
    building --> testing : 빌드 성공
    building --> versioning : 다시 시작
    testing --> release_approval : 시험 통과
    testing --> versioning : 다시 시작
    release_approval --> merging : 승인
    release_approval --> versioning : 반려 또는 대상 불일치
    merging --> versioning : 다시 시작
    merging --> deploying : 머지 완료, 배포 대상 있음
    merging --> done : 머지 완료, 배포 대상 none
    deploying --> manual_step : 자동화 불가 단계
    manual_step --> deploying : 완료 알림
    deploying --> done : 배포 확인
    done --> [*]
    open --> canceled
    versioning --> canceled
    building --> canceled
    testing --> canceled
    release_approval --> canceled
    merging --> canceled : 머지 반영 전만
    deploying --> canceled : 원격 미반영 확인 시
    manual_step --> canceled
    canceled --> [*]
```

| ID | 현재 → 다음 | 주체 | 전이 조건 |
|---|---|---|---|
| T-REL-01 | `open` → `versioning` | 시스템 | 선행 티켓이 `done`이고 작업이 배정됨. 최신 기본 브랜치에서 릴리즈 브랜치 생성 |
| T-REL-02 | `versioning` → `building` | 시스템 | 버전 파일 변경 commit과 **로컬** 태그 생성 성공(R15.4.1). 중복 태그 등 실패는 T-C-06 |
| T-REL-03 | `building` → `testing` | 시스템 | `deploy.buildCommand`(`deploy.target=none`이면 `buildCommand`) 종료 코드 0, `google_play`면 `deploy.artifactPath` 파일 존재 |
| T-REL-04 | `testing` → `release_approval` | 시스템 | `testCommand` 종료 코드 0. 빈 값이면 승인 요청에 "시험 명령 없음" 경고를 표시 |
| T-REL-05 | `building`·`testing`·`merging`(머지 반영 전) → `versioning` | 사람 | 실패(`failed`) 상태에서 "다시 시작". 일시적 오류면 "재시도"로 같은 단계를 같은 commit에서 반복 |
| T-REL-06 | `release_approval` → `merging` | 사람 | "승인". 대상 버전·commit·산출물 SHA-256이 요청 시점과 같음. 다르거나 산출물이 없으면 요청을 만료하고 `versioning` / `release_rework`로 전이(시스템) |
| T-REL-07 | `release_approval` → `versioning` | 사람 | "반려" + 사유. `release_rework`로 멈추고 "다시 시작"을 기다림 |
| T-REL-08 | `merging` → `deploying` | 시스템 | 태그가 가리키는 commit을 보존해 기본 브랜치에 머지하고 브랜치·태그 push 성공, `deploy.target≠none` |
| T-REL-09 | `merging` → `done` | 시스템 | T-REL-08의 머지·push 성공, `deploy.target=none` |
| T-REL-10 | `deploying` → `manual_step` | 시스템 | API로 할 수 없는 단계가 있음. 할 일·확인 방법·이후 절차를 `system` 코멘트로 남기고 `action` / `manual_step`(R16.2) |
| T-REL-11 | `manual_step` → `deploying` | 사람 | "완료 알림". 서버가 확인에 실패하면 T-REL-10으로 다시 대기 |
| T-REL-12 | `deploying` → `done` | 시스템 | 원격 조회로 대상 트랙에 해당 버전이 반영됨을 확인. 조회할 수 없는 항목은 관리자의 "완료 알림"으로 대체(Step 10) |

- 릴리즈 티켓은 계획·하위 티켓을 만들지 않는다. `versioning`~`testing`에서 AI가 코드를 고치지 않는다. 실패하면 AI는 원인 분석 `ai` 코멘트와 이슈 티켓 작성 제안만 남긴다. 분석 run은 실패 1건당 1회이며 상태를 바꾸지 않는다.
- "다시 시작"은 미push 로컬 태그를 지우고, 릴리즈 브랜치를 최신 기본 브랜치 기준으로 다시 만든다(보존 방식은 Step 9). 그 사이에 완료된 이슈 수정이 반영된다. `release_rework` 상태의 `versioning`은 사람이 "다시 시작"을 누를 때까지 실행하지 않는다.
- 릴리즈 생성과 "다시 시작"의 빌드 파일 변경 확인·재인증은 10 3절과 SEC-35를 따른다.
- 프로젝트당 비종료 상태의 `release` 티켓은 1개만 허용한다. 두 번째 생성은 거부한다.
- 승인 대기 중 기본 브랜치에 commit이 추가되어도 요청은 유효하며, 화면에 "이 빌드에 포함되지 않은 commit N개"를 표시한다.
- `deploying`의 자동 재실행 전에는 원격 상태를 먼저 조회한다(`spec/02-architecture.md` 8.3절).

## 8. 하위 티켓과 설정 티켓 (FR-WF-7)

### 8.1 하위 티켓 (`subtask`)

```mermaid
stateDiagram-v2
    [*] --> open
    open --> implementing : 착수 조건 충족·작업 배정
    implementing --> done : 판정 통과·상위 브랜치 commit
    open --> canceled
    implementing --> canceled
    done --> [*]
    canceled --> [*]
```

| ID | 현재 → 다음 | 주체 | 전이 조건 |
|---|---|---|---|
| T-SUB-01 | `open` → `implementing` | 시스템 | 19 3.2절의 착수 조건 전부: 상위가 `implementing`·`waitingFor=none`, `dependsOn`이 모두 `done`, `planOrder`가 앞선 끝나지 않은 형제 없음, 이미 착수한 형제 없음, `maxSteps` 여유. 슬롯·자원 조건은 19 6.3절 |
| T-SUB-02 | `implementing` → `done` | 시스템 | run 성공 + `verifyCommand` 통과 + 상위 티켓의 브랜치(`ticket/<상위 키>`)에 commit(+원격이 있으면 push)(19 4.1·4.2절). 전환 전 하위 티켓(자기 브랜치가 있는 것)만 `merge_sub`로 상위 브랜치에 반영(19 4.3절) |
| T-SUB-03 | `open`·`implementing` → `canceled` | 사람·시스템 | 관리자의 취소, 재계획(`replanned`), 상위 취소(`parent_canceled`) |

- 같은 상위의 하위 티켓은 `planOrder` 순으로 하나씩만 `implementing`이 된다(FR-WF-13, 19 3.2절). 파일이 겹치는지는 보지 않는다. 서로 다른 상위(요청 티켓)의 하위 티켓은 동시에 진행할 수 있다.
- (전환 전 하위 티켓 호환) `merge_sub`는 프로젝트당 1개씩 실행한다. 순서를 기다리는 동안 상태는 `implementing`(`blockedBy=merge_queue`)이다. 머지 충돌·재검증 실패는 상태를 바꾸지 않고 같은 하위 티켓에서 해결 run을 돌리며, `auto_fix_count`가 `maxRetries`를 넘으면 T-C-06(19 4.4절).
- 질문·실패·한도·자원 일시정지는 하위 티켓의 `waitingFor`에 기록한다. 상위의 `waitingFor`는 바꾸지 않고 상위 카드에 "하위 대기"를 표시한다(응답 대기 건수의 중복 방지).
- 멈춘(질문·실패) 하위 티켓은 뒤 순서 전부를 막는다. 관리자가 답변·재시도·취소하면 진행한다. 대기 중인 하위 티켓을 취소하면 그 때문에 막힌 항목의 착수 조건을 다시 판정한다. 완료한 하위 티켓이 0개인데 모두 취소되면 상위를 `no_subtasks`로 멈춘다.

### 8.2 설정 티켓 (`setup`)

```mermaid
stateDiagram-v2
    [*] --> open
    open --> done : 마법사 완료
    open --> canceled : 마법사 취소
    done --> [*]
    canceled --> [*]
```

온보딩·import의 단계 진행, 실패, 재시도는 마법사의 단계 상태(`spec/requirements/03-projects.md` 4절·6절)로 관리하고 티켓은 `open`에 머문다. 이 티켓은 상세 화면의 "취소" 대신 마법사의 취소(FR-PRJ-15)로만 취소한다.

### 8.3 상위 티켓의 완료 조건

`implementing`을 벗어나는 전이(T-NEW-07, T-ISS-14, T-ENH-14)는 아래를 **모두** 만족할 때 일어난다.

1. 취소 건을 뺀 하위 티켓이 1개 이상이고 모두 `done`(상위 브랜치 commit 포함, 전환 전 하위는 머지 포함)이다.
2. 상위·하위에 `running`·`waiting` 작업(`implement`, `merge_sub`)이 없다.
3. 상위의 `waitingFor=none`이고 미해결 승인 요청이 없다.

예: 하위 4개 중 3개가 `done`, 1개가 `resource` 대기면 상위는 `implementing`에 남고 재개 후 그 항목이 머지되면 전이한다.

## 9. 승인 판정 (FR-WF-8)

### 9.1 필수 승인(설정으로 끌 수 없음)

| ID | 지점 | 조건 |
|---|---|---|
| APR-1 | `new_dev`의 `spec_approval` | 항상. spec 변경 diff가 비어 있어도 요청 |
| APR-2 | `release_approval` | 항상. `deploy.target=none`도 포함 |

서버는 `new_dev`의 `planning` 진입 시 유효한 승인 기록을, `release`의 `merging`·`deploying` 진입 시 승인 기록을 다시 확인하고, 없으면 전이를 거부한다. AI와 `onConflict=auto`는 승인을 대신할 수 없다. 승인 수단은 웹의 버튼뿐이다(Slack은 발송 전용, 04 6.1절).

### 9.2 조건부 승인(`issue`·`enhancement`의 spec 변경)

`spec/`이 바뀌지 않았으면 승인을 요청하지 않는다. 바뀌었고 아래 중 **하나라도** 해당하면 요청한다. `spec/README.md`의 변경은 계산에서 뺀다.

| ID | 기준 | 판정자 |
|---|---|---|
| APC-1 | spec 문서 파일의 추가·삭제·이름 변경 | 서버(git diff) |
| APC-2 | 추가 + 삭제 줄 수 합계가 30줄 초과 | 서버(git diff) |
| APC-3 | 요구사항 ID(`FR-` 형식 등)의 추가·삭제 | 서버(diff 텍스트) |
| APC-4 | 사용자에게 보이는 동작·수용 기준의 변경(예: 로그인 잠금 5회 → 3회) | AI |
| APC-5 | 데이터 구조, 외부 API 계약, 인증·권한, 개인정보, 결제, 외부 서비스 연동의 변경 | AI |
| APC-6 | `onConflict=auto`로 AI가 스스로 정한 내용이 spec에 반영됨 | 서버(run 기록) |
| APC-7 | 티켓의 "spec 변경 시 항상 승인"이 켜져 있음 | 사람(티켓 옵션) |

- 서버 판정이 해당이면 AI가 "불필요"라고 해도 요청한다. AI 판정 결과가 없거나 형식이 틀리면 해당으로 본다.
- 어느 기준에도 해당하지 않는 변경(오탈자, 표현 정리, 구현 설명 정정)은 승인을 생략하고 문서의 승인 상태를 유지한다(문서 상태는 Step 6).
- 승인 요청에는 해당한 기준 ID, 문서 목록, commit 해시, diff 링크를 넣는다.
- 구현·가이드 작성 중의 spec 변경(T-NEW-09, T-ISS-12, T-ENH-12)에는 이 기준을 적용한다(`new_dev` 포함). 승인 대기 중에는 남은 하위 티켓을 시작하지 않는다. 이미 실행 중인 하위 티켓의 run과 commit은 끝까지 진행한다. 하위 티켓의 판정은 그 하위 티켓의 run 전 HEAD부터 commit까지의 범위에 적용한다(19 4.2절). 전환 전 하위 티켓은 상위 브랜치 머지 범위 `P..M`에 적용한다.

### 9.3 선택적 확인

"계획 후 멈춤"(티켓 옵션, 기본 해제)은 `plan_confirm`으로 멈춘다. 이는 승인이 아니라 `--confirm-plan`(INH-12)의 대체다.

### 9.4 승인 후 요청 변경

spec 승인 후(승인을 생략한 경우는 `planning` 진입 후) 요청 티켓의 **설명 또는 첨부**를 바꾸면 상위·하위의 실행 중 run이 모두 끝난 뒤 `request_changed`로 멈춘다. "기존 spec으로 계속"은 승인을 유지하고, "spec 다시 작성"은 승인을 만료하고 `spec_writing`으로 보낸다. 이 전이는 `planning`·`implementing`·`documenting`에서 허용한다(T-NEW-10, T-ISS-13, T-ENH-13). 제목·우선순위·라벨 변경은 영향이 없다. `merging`에 들어간 뒤에는 설명·첨부를 바꿀 수 없다.

## 10. 반려·취소·일시정지·재개

### 10.1 반려와 재작업 (FR-WF-9)

| 대상 | 반려 시 | 재작업 입력 | 다음 |
|---|---|---|---|
| spec 승인 | `spec_writing` | 반려 사유, 해당 승인 요청 이후의 관리자 `note`, 현재 diff | `spec_review` → `spec_approval`(새 요청). `issue`·`enhancement`는 9.2절을 다시 판정하되, **한 번 반려된 티켓은 diff가 남아 있으면 반드시 다시 요청** |
| 배포 승인 | `versioning`, `release_rework` | 반려 사유 | "다시 시작" 또는 "취소" |

- 반려 횟수에는 상한이 없다. 반려는 자동 재시도 횟수를 소모하지 않는다.
- `spec_approval` 중 spec이 바뀌면(웹 편집 등) 기존 요청을 만료하고 새 commit 해시로 요청을 다시 만든다. 상태는 유지한다.
- 완료한 티켓의 결과를 바꾸려면 새 `issue`·`enhancement` 티켓을 만든다.

### 10.2 취소 (FR-WF-10)

1. 확인 창에 취소될 하위 티켓 수, 남는 브랜치, 미커밋 파일 수를 표시한다.
2. 상위·하위의 실행 중 프로세스를 모두 중지하고 대기·예약 작업(자원 일시정지 작업 포함)을 제거한다. 실행 중인 `merge_sub`는 끝난 뒤 처리한다.
3. 미해결 질문·승인 요청을 만료하고 `waitingFor=none`으로 바꾼다.
4. 완료되지 않은 하위 티켓을 `parent_canceled`로 취소한다.
5. 티켓 브랜치와 미커밋 변경은 지우지 않고 보존한다(정리는 Step 9). 이미 머지·push한 것은 되돌리지 않는다.

| 상황 | 취소 가능 여부 |
|---|---|
| `merging`, 기본 브랜치에 머지 반영 전 | 가능 |
| `merging`, 머지 반영 후 | 불가. 성공 시 다음 상태로 가고, push 실패는 `push_failed`의 "재시도"·"push 없이 완료"로 빠져나감 |
| `deploying`, 업로드 실행 중 | 불가. 결과가 나온 뒤 판단 |
| `deploying`, `waitingFor=action`이고 원격 조회로 미반영 확인 | 가능. 이미 push한 태그·머지는 남음 |
| `manual_step` | 가능. 사람이 외부에서 한 작업은 되돌리지 않음을 안내 |

`release`에서 "push 없이 완료"를 누르면 배포하지 않고 `done`이 된다.

### 10.3 일시정지·중지·재개·재시도 (FR-WF-11)

| 동작 | 실행 중 run | 결과 | 재시도 횟수 |
|---|---|---|---|
| 일시정지 | 끝까지 실행하고 결과를 반영 | 다음 작업을 배정하지 않음, `paused` | 영향 없음 |
| 중지 | 프로세스 그룹에 SIGTERM, 20초 후 SIGKILL. run은 "중단됨" | `paused`, 미커밋 변경 보존 | 소모하지 않음 |
| 재개 | — | `waitingFor=none`, 같은 상태에서 재투입(자원이 부족하면 `blockedBy=resource`로 대기). 가능하면 같은 세션(INH-13) | 유지 |
| 재시도 | — | 재개와 같음 | 0으로 초기화 |

- 요청 티켓의 일시정지·중지는 동시에 실행 중인 모든 하위 티켓에도 적용한다. 하위 티켓 1개만 일시정지·중지하면 다른 하위 티켓은 계속한다.
- `paused`인 동안 한도 해제·답변 접수가 있어도 자동 재개하지 않는다. 미해결 질문·승인 요청이 있으면 "재개" 후 `waitingFor`를 `answer`·`approval`로 되돌린다.
- `spec_approval`·`release_approval`·`manual_step`에서 일시정지하면 해당 버튼("승인"·"반려"·"완료 알림")을 비활성화하고 "재개" 후 다시 활성화한다.

## 11. 상태별 이탈 경로 점검

모든 비종료 상태에는 T-C-09(일시정지)와 T-C-10(취소)이 추가로 적용된다(취소 예외는 10.2절). T-C-11로 `resource`가 된 티켓은 T-C-12(자동 재개), 일시정지, 취소의 3개 경로로 나간다. `applyState`의 이탈 경로는 5.1절에 있다.

| 상태 | 정상 | 실패 | 반려·재작업 |
|---|---|---|---|
| `open` | 유형별 첫 단계 | 선행 취소·브랜치 준비 실패 → 대기 후 의존 해제·재시도 | — |
| `analyzing` | `spec_writing`·`planning`·`done` | T-C-06 → 재시도 | 다시 분석 |
| `spec_writing` | `spec_review` | T-C-06 → 재시도 | — |
| `spec_review` | `spec_approval`·`planning` | T-C-06 → 재시도 | — |
| `spec_approval` | `planning`, 구현 중 요청이면 `implementing`·`documenting`(승인) | 대상 변경 → 요청 재생성 | `spec_writing`(반려) |
| `planning` | `implementing` | T-C-06 → 재시도 | `spec_writing`(요청 변경) |
| `implementing` | `documenting`·`merging`, 하위는 `done` | 재시도, `planning`(재계획) | `spec_approval`·`spec_writing` |
| `documenting` | `merging` | T-C-06 → 재시도 | `spec_approval`·`spec_writing` |
| `versioning` | `building` | 재시도 | `release_rework` → 다시 시작 |
| `building` | `testing` | 재시도 | `versioning`(다시 시작) |
| `testing` | `release_approval` | 재시도 | `versioning`(다시 시작) |
| `release_approval` | `merging`(승인) | 대상 불일치 → `versioning`(`release_rework`) | `versioning`(반려) |
| `merging` | `done`·`deploying` | `implementing`(요청 개발 티켓), `release`는 재시도·`versioning`(다시 시작)·취소, push 실패는 `push_failed` | — |
| `deploying` | `done`·`manual_step` | 재시도 또는 조건부 취소 | — |
| `manual_step` | `deploying`(완료 알림) | 확인 실패 → 다시 대기 | — |
