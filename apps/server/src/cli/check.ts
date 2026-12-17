import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SystemToolProbe, type ToolProbe } from '../adapters/host/tool-probe.js';
import { buildSandboxSelfCheckInput } from '../adapters/sandbox/self-check-input.js';
import { runSandboxSelfCheck, execFileExec } from '../adapters/sandbox/self-check.js';
import type { SelfCheckResult } from '../adapters/sandbox/self-check.js';
import { judgeBuildInfo, readBuildInfo, type BuildInfo } from '../build-info.js';
import { loadMasterKey } from '../config/secrets/master-key.js';
import { loadServerEnv, type ServerEnv } from '../config/server-env.js';
import type { AdminIo } from './admin.js';

// 15 5.11절 점검 항목 중 호스트에서 명령으로 확인할 수 있는 것(5·6번 + 설정·도구). 재부팅·외부 접속 등 사람 항목은 하지 않는다.

export interface CheckDeps {
  homeDir?: string;
  tools?: ToolProbe;
  loadEnv?: () => ServerEnv;
  loadKey?: () => unknown;
  sandbox?: (env: ServerEnv) => Promise<SelfCheckResult>;
  /** 명령이 성공(종료 0)하면 true. SEC-16: `sudo -n true`·`docker ps`는 실패해야 통과 */
  runs?: (command: string, args: string[]) => Promise<boolean>;
  /** `--local`(21 8.2절 7단계): 파일 권한·샌드박스·디스크만 본다. `claude`·`gh`를 부르지 않는다. */
  local?: boolean;
  /** 빌드 정보 읽기(시험용 교체) */
  buildInfo?: () => BuildInfo;
  /** 작업 폴더 git HEAD(없으면 null, 시험용 교체) */
  headCommit?: () => Promise<string | null>;
  /** 디스크 여유(바이트) 읽기(시험용 교체) */
  freeBytes?: (dir: string) => number;
}

/** `--local` 점검의 디스크 최소 여유(십진 1 GB). 20절의 기준보다 느슨한 "쓸 수 있는가" 확인이다. */
export const LOCAL_MIN_FREE_BYTES = 1_000_000_000;

function defaultFreeBytes(dir: string): number {
  const s = fs.statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

async function defaultRuns(command: string, args: string[]): Promise<boolean> {
  const r = await execFileExec(command, args, 5000);
  return r.code === 0 && r.spawnErrorCode === undefined;
}

async function defaultHeadCommit(): Promise<string | null> {
  // dist(apps/server/dist) 기준 저장소 루트
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const r = await execFileExec('git', ['-C', root, 'rev-parse', 'HEAD'], 5000);
  const out = r.stdout.trim();
  return r.code === 0 && /^[0-9a-f]{40}$/.test(out) ? out : null;
}

async function defaultSandbox(env: ServerEnv, home: string): Promise<SelfCheckResult> {
  const built = buildSandboxSelfCheckInput({ dataRoot: env.DATA_ROOT, homeDir: home });
  try {
    return await runSandboxSelfCheck(built.input);
  } finally {
    built.cleanup();
  }
}

export async function runCheck(io: AdminIo, d: CheckDeps = {}): Promise<number> {
  const home = d.homeDir ?? os.homedir();
  let failed = 0;
  const report = (ok: boolean, name: string, detail = ''): void => {
    if (!ok) failed++;
    io.out(`[${ok ? '통과' : '실패'}] ${name}${detail ? ` — ${detail}` : ''}`);
  };
  let env: ServerEnv | null = null;
  try {
    env = (d.loadEnv ?? (() => loadServerEnv()))();
    report(true, 'server.env 읽기·권한(600)');
  } catch (e) {
    report(false, 'server.env 읽기·권한(600)', (e as Error).message);
  }
  try {
    (d.loadKey ?? (() => loadMasterKey()))();
    report(true, 'master.key(32바이트, 권한)');
  } catch (e) {
    report(false, 'master.key(32바이트, 권한)', (e as Error).message);
  }
  {
    const j = judgeBuildInfo(
      (d.buildInfo ?? (() => readBuildInfo()))(),
      await (d.headCommit ?? defaultHeadCommit)(),
    );
    report(j.ok, '빌드 정보', j.detail);
  }
  if (env) {
    report(
      fs.existsSync(path.join(env.SYSTEM_REPO_PATH, '.git')),
      'SYSTEM_REPO_PATH가 Git 저장소',
      env.SYSTEM_REPO_PATH,
    );
    try {
      fs.mkdirSync(env.DATA_ROOT, { recursive: true, mode: 0o700 });
      fs.accessSync(env.DATA_ROOT, fs.constants.W_OK);
      report(true, 'DATA_ROOT 쓰기 가능');
    } catch (e) {
      report(false, 'DATA_ROOT 쓰기 가능', (e as Error).message);
    }
  }
  if (!d.local) {
    for (const t of await (d.tools ?? new SystemToolProbe()).check()) {
      report(t.ok, `도구 ${t.name}`, t.version ?? t.message ?? '');
    }
  } else if (env) {
    try {
      const free = (d.freeBytes ?? defaultFreeBytes)(env.DATA_ROOT);
      report(free >= LOCAL_MIN_FREE_BYTES, 'DATA_ROOT 디스크 여유', `${free} 바이트`);
    } catch (e) {
      report(false, 'DATA_ROOT 디스크 여유', (e as Error).message);
    }
  }
  if (env) {
    const sb = await (d.sandbox ?? ((e) => defaultSandbox(e, home)))(env);
    report(sb.ok, '샌드박스(SEC-17: 비밀 파일이 보이지 않음)', sb.reason ?? '');
  }
  const runs = d.runs ?? defaultRuns;
  report(!(await runs('sudo', ['-n', 'true'])), '서비스 권한: sudo -n true 실패(SEC-16)');
  report(!(await runs('docker', ['ps'])), '서비스 권한: docker ps 실패(SEC-16)');
  io.out(failed === 0 ? '모든 점검을 통과했습니다.' : `${failed}개 항목이 실패했습니다.`);
  return failed === 0 ? 0 : 1;
}
