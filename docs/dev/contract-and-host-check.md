# CLI 계약 시험과 호스트 확인 결과 (W0-3)

담당 문서: 17 3.2절, 08 4.1절, 11 10절(V-1·V-2·V-4), 15 5.2절(DM-2).
확인일: 2026-12-12 · `claude` 2.1.341 · `bubblewrap` 0.11.1 · systemd 259 · Ubuntu(Linux 7.0).

## 실행 방법

| 목적 | 명령 | 비고 |
|---|---|---|
| CLI 계약 시험 | `npm run test:contract` | 실제 `claude` 호출(호출당 `--max-budget-usd 1`, 총 약 6회·0.3달러 이하). `verify`에는 포함되지 않는다. `claude` 버전이 바뀔 때마다 실행한다. |
| `bwrap` 점검 | `scripts/check-bwrap.sh [--systemd]` | `--systemd`는 `systemd-run --user`로 SEC-16 제한을 하나씩 적용해 확인한다. |

계약 시험은 출력 원본을 `apps/server/test/fixtures/claude/<버전>/`에 덮어써 저장한다(이메일·조직명·홈 경로는 가린다). 가짜 `claude`의 샘플은 이 원본에서 만든다.

## 고정 샘플 (`test/fixtures/claude/2.1.341/`)

| 파일 | 내용 |
|---|---|
| `basic.jsonl` | `-p --output-format stream-json --verbose --max-turns 2 --session-id` 호출 원본 |
| `resume.jsonl` | `--resume <id>` 이어하기 |
| `structured.jsonl` | `--json-schema` 구조화 출력 |
| `v1-default-sources.jsonl`, `v1-setting-sources-user.jsonl` | V-1 비교(설정 출처 기본 vs `user`) |
| `auth-status.txt`, `auth-status.json` | `claude auth status` 출력 |
| `help.txt` | `claude --help` |
| `limit-ESTIMATED.jsonl` | **추정**: 한도 오류는 유도할 수 없어 기존 스크립트 로그 문구(`Claude AI usage limit reached\|resets 3pm (Asia/Seoul)`)로 만든 샘플. 실제 발생 때 교체한다 |

## 확인 결과

| 항목 | 결과 | 서버 구현에 미치는 영향 |
|---|---|---|
| `--max-turns` (08 4.1 확인 필요) | `--help`에는 없지만 **수용된다**(종료 코드 0). 알 수 없는 옵션은 `error: unknown option '...'`을 stderr에 내고 non-zero 종료하며 이벤트가 없다 | 08 4.1의 `max_turns_unsupported` 대체 경로는 지금은 불필요하나, 거부 감지 로직(첫 이벤트 전 종료 + `unknown option`)은 그대로 둔다 |
| stream-json 조합 | `-p --output-format stream-json --verbose` 조합이 정상 동작(`--verbose` 없는 조합은 확인하지 않음). 이벤트 순서: `system/init` → `assistant` → `rate_limit_event`(있을 수 있음) → `result` | `adapters/ai/`는 모르는 `type`을 무시해야 한다 |
| 결과 필드 | `result` 이벤트: `subtype`(`success`), `is_error`, `result`(문자열), `session_id`, `num_turns`, `total_cost_usd`, `duration_ms`, `usage.{input_tokens,output_tokens,cache_read_input_tokens,cache_creation_input_tokens}`, `modelUsage`, `permission_denials`, `terminal_reason`, `stop_reason` | `runs.result_json.usage`에 `usage`·`total_cost_usd` 저장 |
| 구조화 출력 | `--json-schema` 결과는 `result`(JSON 문자열)와 별도로 **`structured_output`(객체)** 필드에 담긴다 | 결정 질문 파서는 `structured_output`을 읽는다 |
| `--resume` 비용 | 같은 `session_id`를 유지하고 `total_cost_usd`는 **이전 호출 비용을 누적**한다(0.0538 → 0.0969, 두 번째 호출 단독이면 캐시 읽기 때문에 더 작아야 함) | run별 비용은 `이번 total − 직전 total`로 계산해야 한다. 합산하면 이중 계산 |
| `claude auth status` | `--text`(`Login method`/`Organization`/`Email`/`Sign-in ends`)와 `--json`(`loggedIn`, `authMethod`, `apiProvider`, `loginExpiresAt` …) 모두 지원 | 로그인 점검은 `--json`의 `loggedIn`을 쓴다. `loginExpiresAt`으로 만료 임박 경고 가능 |
| **V-1** | `--setting-sources user`에서는 프로젝트 `CLAUDE.md`를 **읽지 않는다**(기본 출처에서는 읽음) | 11 V-1 실패 시 대응 적용: 서버가 `CLAUDE.md` 내용을 프롬프트에 포함한다 |
| **V-2** | `claude setup-token` 명령은 존재한다. 대화형 로그인이 필요해 **자동 확인 불가** → 사람 실행 항목 | 아래 "사람이 확인할 항목" |
| 한도 오류 | 유도 불가 → 추정 샘플만 있음 | 실제 발생 시 `limit-ESTIMATED.jsonl` 교체 |

## `bwrap` 확인 (11 SEC-19, V-4, 15 DM-2)

`scripts/check-bwrap.sh --systemd` 결과:

| 점검 | 결과 |
|---|---|
| 비특권 샌드박스 생성·명령 실행(SEC-19 옵션) | 통과 |
| PID 격리, 빈 `tmpfs` 홈, `--unshare-net`, `--ro-bind` 쓰기 불가 | 통과 |
| `no_new_privs` 상태에서 샌드박스 생성 | 통과 |
| DM-2 `NoNewPrivileges=yes` | **통과** |
| DM-2 `PrivateTmp=yes` | **충돌**(`No permissions to create a new namespace`) |
| DM-2 `ProtectSystem=strict` | **충돌** |
| DM-2 `ProtectHome=read-only` | **충돌** |

**DM-2 결론**: 마운트 네임스페이스를 만드는 제한(`PrivateTmp`·`ProtectSystem`·`ProtectHome`)을 켠 서비스 안에서는 중첩 `bwrap`이 실패한다. 11 V-4·15 DM-2의 대응대로 서비스 unit에서 `PrivateTmp`·`ProtectSystem`(필요하면 `ProtectHome`)만 해제하고 `NoNewPrivileges`·소켓 차단은 유지한다.

**한계**: 이 환경에서는 root 없이 `systemd-run --user`(사용자 매니저)로만 재현했다. 실제 `devserver.service`(시스템 unit, `User=` 지정)에서의 동작은 설치 후 5.5절 자가 점검으로 다시 확인해야 한다.

## `npm run test:sandbox` 호스트 실행 (ST-4~6, Step 20)

실제 `bwrap`으로 11 5.2절 접근 범위를 확인한다(별도 설정 `vitest.sandbox.config.ts`, 일반 시험의 setup 가드를 쓰지 않고 `/tmp/devserver-sandbox-<난수>/`만 사용). 이 호스트에서 20건 모두 통과했다.

| 확인 | 결과 |
|---|---|
| `server.env`·`master.key`·`~/.ssh`·`~/.config/gh`·DB·백업·실행본·update·다른 프로젝트·다른 티켓 worktree·다른 프로젝트 캐시 | 4개 프로필 모두 경로째 없음 |
| `sudo`, docker·rootd 소켓, PID 격리, 빈 홈 | 실패/없음/격리 |
| P-AI 프로젝트 `.git`·hooks 쓰기, `/usr` 쓰기 | 차단. 작업 폴더·캐시·claude-config 쓰기는 가능, `settings.json`·첨부는 읽기 전용 |
| P-GIT `add`·`commit` | 가능, `config`·`hooks`·`info` 쓰기 차단, 네트워크 없음 |
| ST-5 인젝션 시나리오 | 접근 실패, `.claude/`·workflow·토큰 문자열은 변경 범위 검사 불합격 |
| ST-6 환경 변수 | `ANTHROPIC_*`·`CLAUDE_*`는 P-AI에만 전달 |

실패 시 조치(11 10절): `scripts/check-bwrap.sh`로 userns·AppArmor 제한을 확인하고, 시스템 unit에서는 위 DM-2 결론대로 마운트 계열 제한을 해제한다. 자가 점검이 실패하면 서버는 `ai_blocked`로 AI·빌드 배정을 멈춘다(ERR-AUTH-4).

## 사람이 확인할 항목

- [ ] V-2: `claude setup-token`으로 만든 토큰을 `claude.env`에 두고 `claude -p`와 `--resume`이 동작하는지, 만료 주기(15 H-3 설치 시).
- [ ] DM-2: 설치된 `devserver.service`에서 `scripts/check-bwrap.sh`(또는 자가 점검)을 실행해 위 결론이 시스템 unit에서도 같은지.
- [ ] 한도 오류 실제 샘플로 `limit-ESTIMATED.jsonl` 교체.
