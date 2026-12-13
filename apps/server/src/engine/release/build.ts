import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildClaudeEnv } from '../../adapters/ai/build-claude-args.js';
import type { ToolRunner } from '../../adapters/deploy/tool-runner.js';
import { inspectAndroidBundle, type InspectInput, type InspectResult } from './inspect.js';
import type { Git } from '../git/util.js';

// 10 5절·7.3절(FR-REL-3·13·14): 태그 commit에서 하는 배포 빌드.
// 이 모듈은 명령 실행 자체(`runCommand`)를 주입받는다 — 프로세스 등록·중지·시간 제한은 호출한 작업 실행기가 맡는다.

/** 10 5.3절: 서명 값을 가진 데몬을 남기지 않고, 다른 티켓이 만든 빌드 캐시 결과를 쓰지 않는다(V-10) */
export const DEPLOY_GRADLE_OPTS = '-Dorg.gradle.daemon=false -Dorg.gradle.caching=false';

/** 10 5.1절: 이전 시도의 중간 산출물을 재사용하지 않기 위해 지우는 후보 폴더 */
export const BUILD_DIR_CANDIDATES = [
  'build',
  'app/build',
  'android/build',
  'android/app/build',
] as const;

/** 10 5.3절: 캐시 락 실패는 30초 후 1회만 다시 실행한다(19 9절) */
export const CACHE_LOCK_RETRY_MS = 30_000;
const CACHE_LOCK_RE = /Timeout waiting to lock/i;

export function isCacheLockFailure(tail: string): boolean {
  return CACHE_LOCK_RE.test(tail);
}

/** 10 9.2절: 빌드 명령의 환경 변수로만 전달하는 서명 값 */
export interface SigningValues {
  keystorePath: string;
  keystorePassword: string;
  keyAlias: string;
  keyPassword: string;
}

export interface DeployEnvInput {
  base: NodeJS.ProcessEnv;
  portSlot: number | null;
  /** 없으면 서명 값을 주지 않는다(SEC-35 불일치·`deploy.target=none` 등) */
  signing?: SigningValues | null;
}

export function buildDeployEnv(input: DeployEnvInput): Record<string, string> {
  const env = buildClaudeEnv({ base: input.base, claudeEnv: {}, portSlot: input.portSlot });
  env.GRADLE_OPTS = DEPLOY_GRADLE_OPTS;
  if (input.signing) {
    env.ANDROID_KEYSTORE_PATH = input.signing.keystorePath;
    env.ANDROID_KEYSTORE_PASSWORD = input.signing.keystorePassword;
    env.ANDROID_KEY_ALIAS = input.signing.keyAlias;
    env.ANDROID_KEY_PASSWORD = input.signing.keyPassword;
  }
  return env;
}

/** 빌드 로그에서 서명 값(암호·별칭)을 `***`로 가린다(10 9.2절). 너무 짧은 값은 오탐이라 가리지 않는다. */
export function maskSigningValues(text: string, signing: SigningValues | null | undefined): string {
  if (!signing) return text;
  let out = text;
  for (const v of [signing.keystorePassword, signing.keyPassword, signing.keyAlias]) {
    if (v.length >= 4) out = out.split(v).join('***');
  }
  return out;
}

/** 로그 끝 N줄(코멘트용) */
export function lastLines(text: string, n: number): string {
  const lines = text.split('\n');
  return lines.length > n ? lines.slice(lines.length - n).join('\n') : text;
}

// ───────── 빌드 전 정리 ─────────

async function trackedCount(git: Git, cwd: string, rel: string): Promise<number> {
  const r = await git.run(cwd, ['ls-files', '-z', '--', rel], { allowFailure: true });
  return r.stdout.split('\0').filter(Boolean).length;
}

export type PrepareResult = { ok: true; removed: string[] } | { ok: false; message: string };

/**
 * 10 5.1절: 기존 `deploy.artifactPath` 파일을 지우고(Git 추적 파일이면 지우지 않고 실패),
 * 추적 파일이 0개인 `build/` 류 폴더를 지운다.
 */
export async function prepareBuildWorktree(
  git: Git,
  cwd: string,
  artifactRel: string,
): Promise<PrepareResult> {
  const removed: string[] = [];
  if (artifactRel) {
    const abs = path.resolve(cwd, artifactRel);
    if (abs !== cwd && !abs.startsWith(cwd + path.sep)) {
      return { ok: false, message: `deploy.artifactPath가 작업 폴더 밖입니다: ${artifactRel}` };
    }
    if ((await trackedCount(git, cwd, artifactRel)) > 0) {
      return {
        ok: false,
        message: `deploy.artifactPath가 Git 추적 파일이라 지울 수 없습니다: ${artifactRel}`,
      };
    }
    if (fs.existsSync(abs)) {
      fs.rmSync(abs, { force: true });
      removed.push(artifactRel);
    }
  }
  for (const rel of BUILD_DIR_CANDIDATES) {
    const abs = path.join(cwd, rel);
    let isDir = false;
    try {
      isDir = fs.lstatSync(abs).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;
    if ((await trackedCount(git, cwd, rel)) === 0) {
      fs.rmSync(abs, { recursive: true, force: true });
      removed.push(`${rel}/`);
    }
  }
  return { ok: true, removed };
}

// ───────── 대상 commit 고정(PIN-1) ─────────

export type PinResult = { ok: true } | { ok: false; message: string };

/** worktree HEAD = 로컬 태그의 commit = 기대한 commit. `requireClean`이면 `git status --porcelain`도 비어야 한다. */
export async function verifyPinned(
  git: Git,
  cwd: string,
  tag: string,
  expectedSha: string,
  opts: { requireClean: boolean },
): Promise<PinResult> {
  const head = (await git.run(cwd, ['rev-parse', 'HEAD'], { allowFailure: true })).stdout.trim();
  const tagSha = (
    await git.run(cwd, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`], {
      allowFailure: true,
    })
  ).stdout.trim();
  if (!tagSha) return { ok: false, message: `로컬 태그 ${tag}가 없습니다` };
  if (tagSha !== expectedSha) {
    return {
      ok: false,
      message: `태그 ${tag}가 대상 commit과 다릅니다(${tagSha.slice(0, 7)} ≠ ${expectedSha.slice(0, 7)})`,
    };
  }
  if (head !== expectedSha) {
    return {
      ok: false,
      message: `worktree HEAD가 대상 commit과 다릅니다(${head.slice(0, 7)} ≠ ${expectedSha.slice(0, 7)})`,
    };
  }
  if (opts.requireClean) {
    const st = await git.run(cwd, ['status', '--porcelain'], { allowFailure: true });
    if (st.stdout.trim()) {
      return { ok: false, message: '빌드 직전 worktree에 변경된 파일이 있습니다' };
    }
  }
  return { ok: true };
}

/**
 * AC-5: 추적 파일이 바뀌지 않았는지. 바뀌었으면 patch로 저장하고 되돌린 뒤 경고로 돌려준다(09 5.2절 6단계 방식).
 * 추적되지 않는 새 파일(빌드 중간물)은 바뀐 것으로 보지 않는다.
 */
export async function checkTrackedFilesUnchanged(
  git: Git,
  cwd: string,
  patchDir: string,
): Promise<{ changed: string[]; patchPath: string | null }> {
  const st = await git.run(cwd, ['status', '--porcelain', '--untracked-files=no', '-z'], {
    allowFailure: true,
  });
  const changed = st.stdout
    .split('\0')
    .filter(Boolean)
    .map((e) => e.slice(3));
  if (changed.length === 0) return { changed: [], patchPath: null };
  const diff = await git.run(cwd, ['diff', 'HEAD', '--binary'], { allowFailure: true });
  fs.mkdirSync(patchDir, { recursive: true, mode: 0o700 });
  const patchPath = path.join(patchDir, 'build-changed-tracked-files.patch');
  fs.writeFileSync(patchPath, diff.stdout, { mode: 0o600 });
  await git.run(cwd, ['checkout', 'HEAD', '--', ...changed], { allowFailure: true });
  return { changed, patchPath };
}

/** SEC-35: 빌드 결과에 영향을 주는 파일(Gradle 스크립트·`gradle/`·`pubspec.yaml`·`package.json`) */
export const BUILD_FILE_RE =
  /(^|\/)(build\.gradle(\.kts)?|settings\.gradle(\.kts)?|gradle\.properties|pubspec\.yaml|package\.json)$|(^|\/)gradle\//;

/** `<ref>`의 빌드 관련 파일 목록과 blob 해시로 만든 digest. ref가 없으면 빈 값의 digest. */
export async function computeBuildFilesDigest(git: Git, cwd: string, ref: string): Promise<string> {
  const r = await git.run(cwd, ['ls-tree', '-r', '-z', ref], { allowFailure: true });
  const entries = r.stdout
    .split('\0')
    .filter(Boolean)
    .map((e) => {
      const tab = e.indexOf('\t');
      return { meta: e.slice(0, tab).split(' '), file: e.slice(tab + 1) };
    })
    .filter((e) => BUILD_FILE_RE.test(e.file))
    .map((e) => `${e.file}\t${e.meta[2] ?? ''}`)
    .sort();
  return createHash('sha256').update(entries.join('\n')).digest('hex');
}

// ───────── 빌드 실행 ─────────

export interface CommandOutcome {
  code: number | null;
  tail: string;
  timedOut: boolean;
}

export interface ReleaseBuildInput {
  git: Git;
  /** 티켓 worktree(태그 commit에 detach된 상태) */
  cwd: string;
  tag: string;
  tagCommitSha: string;
  buildCommand: string;
  artifactRel: string;
  target: 'google_play' | 'none';
  /** 서명 값을 줄 수 있으면(SEC-35 불일치가 아니면) */
  signing: SigningValues | null;
  /** 빌드 명령 실행(프로세스 등록·시간 제한 포함). 로그의 서명 값 가리기는 이 함수가 한다. */
  runCommand: (command: string) => Promise<CommandOutcome>;
  inspect: Omit<InspectInput, 'artifactPath' | 'buildStartedAtMs' | 'displayPath'>;
  tools: ToolRunner;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** AC-5 patch 저장 폴더 */
  patchDir: string;
}

export type ReleaseBuildResult =
  | {
      ok: true;
      tail: string;
      startedAtMs: number;
      artifactAbs: string | null;
      inspect: InspectResult | null;
      warnings: string[];
    }
  | {
      ok: false;
      /** 사람이 읽는 실패 원인(코멘트용) */
      message: string;
      stage: 'pin' | 'prepare' | 'command' | 'inspect';
      tail: string;
      inspect?: InspectResult;
    };

export async function runReleaseBuild(input: ReleaseBuildInput): Promise<ReleaseBuildResult> {
  const warnings: string[] = [];
  const pin = (requireClean: boolean): Promise<PinResult> =>
    verifyPinned(input.git, input.cwd, input.tag, input.tagCommitSha, { requireClean });

  // PIN-1 직전은 빌드 폴더 정리 뒤에 본다(이전 시도의 untracked 중간물이 섞이지 않게).
  const prep = await prepareBuildWorktree(input.git, input.cwd, input.artifactRel);
  if (!prep.ok) return { ok: false, stage: 'prepare', message: prep.message, tail: '' };
  const p1 = await pin(true);
  if (!p1.ok) return { ok: false, stage: 'pin', message: p1.message, tail: '' };

  const startedAtMs = input.now();
  let outcome = await input.runCommand(input.buildCommand);
  if (outcome.code !== 0 && !outcome.timedOut && isCacheLockFailure(outcome.tail)) {
    await input.sleep(CACHE_LOCK_RETRY_MS);
    outcome = await input.runCommand(input.buildCommand);
  }
  if (outcome.timedOut) {
    return {
      ok: false,
      stage: 'command',
      message: '빌드가 제한 시간을 넘어 중단되었습니다',
      tail: outcome.tail,
    };
  }
  if (outcome.code !== 0) {
    return {
      ok: false,
      stage: 'command',
      message: `빌드 명령이 종료 코드 ${outcome.code ?? '신호'}로 끝났습니다`,
      tail: outcome.tail,
    };
  }

  // PIN-1 직후: HEAD·태그만 본다(추적 파일 변경은 AC-5).
  const p2 = await pin(false);
  if (!p2.ok) return { ok: false, stage: 'pin', message: p2.message, tail: outcome.tail };

  // AC-5
  const tracked = await checkTrackedFilesUnchanged(input.git, input.cwd, input.patchDir);
  if (tracked.changed.length > 0) {
    warnings.push(
      `AC-5: 빌드가 추적 파일을 바꿔 되돌렸습니다(${tracked.changed.slice(0, 5).join(', ')}${tracked.changed.length > 5 ? ' 외' : ''}). patch: ${tracked.patchPath}`,
    );
  }

  if (input.target !== 'google_play') {
    const abs = input.artifactRel ? path.resolve(input.cwd, input.artifactRel) : null;
    const exists = abs !== null && fs.existsSync(abs) && fs.statSync(abs).isFile();
    return {
      ok: true,
      tail: outcome.tail,
      startedAtMs,
      artifactAbs: exists ? abs : null,
      inspect: null,
      warnings,
    };
  }

  const artifactAbs = path.resolve(input.cwd, input.artifactRel);
  const inspected = await inspectAndroidBundle(
    {
      ...input.inspect,
      artifactPath: artifactAbs,
      buildStartedAtMs: startedAtMs,
      displayPath: input.artifactRel,
    },
    input.tools,
  );
  warnings.push(...inspected.warnings);
  if (!inspected.ok) {
    return {
      ok: false,
      stage: 'inspect',
      message: inspected.failures.map((f) => `${f.id}: ${f.message}`).join('\n'),
      tail: outcome.tail,
      inspect: inspected,
    };
  }
  return {
    ok: true,
    tail: outcome.tail,
    startedAtMs,
    artifactAbs,
    inspect: inspected,
    warnings,
  };
}
