# M1 E2E 수용 시험: 자동 판정과 사람 실행 항목 (Step 39)

실행: `npm run build && npm run test:e2e` (시험 서버 프로세스 + 가짜 모의 주입, `apps/web/e2e/`).
수동 개발 서버: `npm run dev:fake` (8721 포트, 모의 실행 모드).

## 자동 판정 (Playwright, chromium)

| ID | 시험 파일 |
| --- | --- |
| ACC-WEB-1 | `acc-web-1.spec.ts` |
| ACC-WEB-2 (M1 해당분: 티켓 생성·질문 답변, 360·768·1200) | `acc-web-2.spec.ts` |
| ACC-WEB-3·4 | `acc-web-3.spec.ts`, `acc-web-4.spec.ts` |
| ACC-PRJ-2 (이름 변경·삭제, 폴더 유지) | `acc-prj-2.spec.ts` |
| ACC-TKT-1·2·4 | `acc-tkt-1/2/4.spec.ts` |
| ACC-LOG-1·2 | `acc-log-1/2.spec.ts` |
| ACC-SLK-1·2 | `acc-slk.spec.ts` |
| ACC-CLN-2 (승인 전 0건, 재인증 후 승인 항목만) | `acc-cln-2.spec.ts` |
| 반응형 4폭(360×800·768×1024·1200×800·1440×900): 가로 스크롤 0건·콘솔 오류 0건·axe critical 0건 | `responsive.spec.ts` |

초기 JS 번들: gzip 약 202KB (기준 300KB 이하).

## 사람 실행 항목 / 다른 시험으로 넘긴 항목

- **WebKit(Safari)**: 호스트에 시스템 라이브러리가 없어 기본 꺼짐. 설치 후 `E2E_WEBKIT=1 npm run test:e2e`로 360·768 폭을 시험한다.
- **ACC-PRJ-1·3·4**: 실제 `gh`·`claude` 로그인, 빈 폴더, 미커밋 Flutter 저장소가 필요해 시험 서버로 재현할 수 없다. 사람이 실행한다(온보딩 6단계 중도 재접속 포함). 서버 쪽 로직은 통합 시험이 다룬다.
- **ACC-WF-2·5**: 이슈 분석(`no_change`)·`--no-ff` 머지는 실제 엔진·git이 필요하다. 통합 시험(`apps/server`)과 M1 완료 점검(Step 40)에서 확인한다.
- **`/system/resources` 화면**: 시험 서버가 `NoopSupervisor`라 API가 없다. 화면은 단위 시험이, API는 통합 시험이 맡는다.
- **승인 단계의 ACC-WEB-2**: spec 승인 화면은 M2(Step 43)에서 시험한다.
