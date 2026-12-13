import type { RepoDeps } from '../db/repos/index.js';
import {
  AccountError,
  createAdminAccount,
  resetAdminPassword,
  resetAdminTwoFactor,
  unlockAdmin,
} from '../http/auth/account.js';

// 15 5.9절·11 SEC-1·SEC-7: 계정 생성·복구는 호스트 터미널에서만 한다(`devserver admin ...`).
// 입력·출력은 주입해 시험한다. 실제 진입점은 cli/index.ts.

export interface AdminIo {
  out(line: string): void;
  err(line: string): void;
  /** 화면에 보이는 입력 */
  prompt(label: string): Promise<string>;
  /** 화면에 보이지 않는 입력(암호) */
  promptSecret(label: string): Promise<string>;
}

export const ADMIN_USAGE = `사용법: devserver admin <명령>
  create [사용자이름]          최초 관리자 계정 생성(암호는 대화형 입력, 12~128자)
  reset-password <사용자이름>  암호 초기화(모든 세션·기기 쿠키 폐기)
  reset-2fa <사용자이름>       2단계 인증 초기화(다음 로그인에서 다시 등록, 세션·기기 쿠키 폐기)
  unlock <사용자이름>          계정 잠금과 IP 차단 해제
  backup                       지금 백업(DB·첨부·산출물·git bundle, 외부 위치가 있으면 복사)
  restore <백업 폴더>          DB 복원(서버 중지 상태에서; 이전 db/는 db.broken-*로 보존, 배정은 멈춤)
  restore-check <백업 폴더>    임시 위치에 풀어 integrity_check와 행 수 확인
  dispatch status|pause|resume 배정 상태 확인·일시정지·재개`;

async function readNewPassword(io: AdminIo): Promise<string> {
  const a = await io.promptSecret('암호(12~128자): ');
  const b = await io.promptSecret('암호 확인: ');
  if (a !== b) throw new AccountError('두 암호가 일치하지 않습니다.');
  return a;
}

/** 종료 코드를 돌려 준다(0 성공, 1 실패, 2 사용법 오류). */
export async function runAdminCommand(
  args: string[],
  io: AdminIo,
  deps: RepoDeps,
): Promise<number> {
  const [cmd, name] = args;
  try {
    switch (cmd) {
      case 'create': {
        const username = name ?? (await io.prompt('사용자 이름: ')).trim();
        const password = await readNewPassword(io);
        await createAdminAccount(deps, { username, password });
        io.out(`관리자 계정을 만들었습니다: ${username}`);
        io.out('웹에서 로그인해 2단계 인증(TOTP)을 등록하고 복구 코드 10개를 보관하세요.');
        return 0;
      }
      case 'reset-password': {
        if (!name) return usage(io);
        const password = await readNewPassword(io);
        await resetAdminPassword(deps, { username: name, password });
        io.out('암호를 바꾸고 모든 세션과 기기 쿠키를 폐기했습니다.');
        return 0;
      }
      case 'reset-2fa': {
        if (!name) return usage(io);
        resetAdminTwoFactor(deps, name);
        io.out(
          '2단계 인증을 초기화하고 모든 세션과 기기 쿠키를 폐기했습니다. 다음 로그인에서 다시 등록하세요.',
        );
        return 0;
      }
      case 'unlock': {
        if (!name) return usage(io);
        unlockAdmin(deps, name);
        io.out('계정 잠금과 IP 차단을 풀었습니다.');
        return 0;
      }
      default:
        return usage(io);
    }
  } catch (e) {
    if (e instanceof AccountError) {
      io.err(`오류: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

function usage(io: AdminIo): number {
  io.err(ADMIN_USAGE);
  return 2;
}
