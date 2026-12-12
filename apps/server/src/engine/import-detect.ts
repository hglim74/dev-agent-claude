import fs from 'node:fs';
import path from 'node:path';
import { SLUG_RE, type ProjectStack } from '@devserver/shared';
import type { GitCli } from '../adapters/git/index.js';
import { parseRemoteUrl } from '../adapters/git/gh-cli.js';
import type { LockProbe } from '../adapters/process/flock.js';
import { isInside, realPathLoose } from '../config/server-env.js';
import { SCRIPT_LOCK_RELPATHS } from './script-lock.js';

// 03 6절 import: 경로 검사(6.2절 1단계, SEC-11·24)와 자동 감지(6.3절). 둘 다 읽기 전용이다(ND-1):
// 파일 읽기와 읽기 전용 git 명령만 쓰고, 폴더 안 심볼릭 링크는 따라가지 않는다.

export class ImportPathError extends Error {
  constructor(
    readonly code: 'path_denied' | 'folder_registered' | 'parent_is_repo',
    message: string,
  ) {
    super(message);
  }
}

export interface ImportPathContext {
  /** 실제 경로로 해석한 허용 루트 */
  allowedRoots: readonly string[];
  dataRoot: string;
  /** 실행 중인 서버의 설치 폴더(실행본·시스템 저장소) */
  installDirs: readonly string[];
  /** 삭제되지 않은 프로젝트의 폴더 경로 */
  registeredFolders: readonly string[];
}

/**
 * 1단계 폴더 선택 검사. 실제 경로(링크 해석)가 `allowedRoots` 안인지, 읽기·쓰기 가능한지, 등록된 프로젝트와
 * 같거나 포함 관계가 아닌지, `dataRoot`·worktree가 아닌지, 서버 설치 폴더를 포함하지 않는지(SEC-24).
 * 통과하면 실제 경로를 돌려준다. 아무것도 쓰지 않는다.
 */
export function checkImportPath(input: string, ctx: ImportPathContext): string {
  if (input.includes('\0') || !path.isAbsolute(input)) {
    throw new ImportPathError('path_denied', '절대 경로를 입력하세요.');
  }
  let real: string;
  try {
    real = fs.realpathSync(input);
  } catch {
    throw new ImportPathError('path_denied', '폴더를 찾을 수 없습니다.');
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(real);
  } catch {
    throw new ImportPathError('path_denied', '폴더를 읽을 수 없습니다.');
  }
  if (!st.isDirectory()) throw new ImportPathError('path_denied', '폴더가 아닙니다.');
  if (!ctx.allowedRoots.some((r) => real !== r && isInside(r, real))) {
    throw new ImportPathError(
      'path_denied',
      '허용 루트(allowedRoots) 안의 폴더만 가져올 수 있습니다(링크는 실제 경로로 판정합니다).',
    );
  }
  const data = realPathLoose(ctx.dataRoot);
  if (isInside(data, real) || isInside(real, data)) {
    throw new ImportPathError('path_denied', '서버 데이터 폴더(dataRoot)와 겹치는 폴더입니다.');
  }
  for (const d of ctx.installDirs) {
    if (isInside(real, realPathLoose(d))) {
      throw new ImportPathError('path_denied', '실행 중인 서버의 설치 폴더를 포함합니다.');
    }
  }
  try {
    fs.accessSync(real, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    throw new ImportPathError('path_denied', '폴더를 읽고 쓸 수 없습니다(권한 확인).');
  }
  // worktree(`.git`이 파일)는 프로젝트 폴더가 될 수 없다.
  try {
    const g = fs.lstatSync(path.join(real, '.git'));
    if (g.isFile())
      throw new ImportPathError('path_denied', 'Git worktree 폴더는 가져올 수 없습니다.');
  } catch (e) {
    if (e instanceof ImportPathError) throw e;
  }
  for (const f of ctx.registeredFolders) {
    const rf = realPathLoose(f);
    if (isInside(rf, real) || isInside(real, rf)) {
      throw new ImportPathError(
        'folder_registered',
        '이미 등록된 프로젝트와 같거나 포함 관계인 폴더입니다.',
      );
    }
  }
  return real;
}

// ───────── 자동 감지 ─────────

export interface DetectDeps {
  git: GitCli;
  lockProbe: LockProbe;
}

export interface DetectedCommands {
  setupCommand: string;
  verifyCommand: string;
  testCommand: string;
  buildCommand: string;
  'deploy.buildCommand': string;
}

export interface ImportDetection {
  git: { isRepo: boolean; hasCommit: boolean; toplevel: string | null } | null;
  originUrl: string | null;
  github: { owner: string; repo: string } | null;
  defaultBranch: string | null;
  workingState: {
    uncommittedCount: number;
    currentBranch: string | null;
    branches: string[];
    worktrees: string[];
  } | null;
  stack: ProjectStack | null;
  commands: DetectedCommands | null;
  appId: string | null;
  version: string | null;
  claudeMd: { exists: boolean; lines: number } | null;
  spec: { docCount: number; planDone: number; planOpen: number } | null;
  plan: { done: number; open: number } | null;
  decisions: boolean | null;
  tasks: { open: number; inProgress: number; close: number } | null;
  runningScripts: string[] | null;
}

export interface ImportDetectResult {
  path: string;
  detected: ImportDetection;
  errors: { item: string; reason: string }[];
  suggested: { name: string; slug: string; ticketPrefix: string };
}

const MAX_READ = 1024 * 1024;
const CHECKBOX_DONE = /^\s*[-*]\s+\[[xX]\]/;
const CHECKBOX_OPEN = /^\s*[-*]\s+\[ \]/;

/** 폴더 안의 일반 파일만(링크는 따라가지 않음) 읽는다. 없거나 일반 파일이 아니면 null */
export function readRegular(root: string, rel: string): string | null {
  const abs = path.join(root, rel);
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > MAX_READ) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

function regularExists(root: string, rel: string): boolean {
  try {
    return fs.lstatSync(path.join(root, rel)).isFile();
  } catch {
    return false;
  }
}

function countCheckboxes(text: string): { done: number; open: number } {
  let done = 0;
  let open = 0;
  for (const line of text.split('\n')) {
    if (CHECKBOX_DONE.test(line)) done++;
    else if (CHECKBOX_OPEN.test(line)) open++;
  }
  return { done, open };
}

function countMd(dir: string, depth = 0, budget = { n: 5000 }): number {
  if (depth > 8 || budget.n <= 0) return 0;
  let n = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    budget.n--;
    if (e.isDirectory()) n += countMd(path.join(dir, e.name), depth + 1, budget);
    else if (e.isFile() && e.name.endsWith('.md')) n++;
  }
  return n;
}

function countTaskDir(root: string, sub: string): number {
  try {
    return fs
      .readdirSync(path.join(root, 'task', sub), { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md')).length;
  } catch {
    return 0;
  }
}

/** 6.3절 스택 판정: pubspec.yaml → gradle → package.json 순(하위 폴더는 보지 않는다) */
export function detectStack(root: string): ProjectStack | null {
  if (regularExists(root, 'pubspec.yaml')) return 'flutter';
  if (
    ['settings.gradle', 'settings.gradle.kts', 'build.gradle', 'build.gradle.kts'].some((f) =>
      regularExists(root, f),
    )
  ) {
    return 'android';
  }
  if (regularExists(root, 'package.json')) return 'node';
  return null;
}

/** 03 7.3절 import 열: 스택별 명령(`node`는 해당 script가 있을 때만) */
export function commandsFor(
  stack: ProjectStack,
  pkgScripts: Record<string, unknown>,
): DetectedCommands {
  const empty: DetectedCommands = {
    setupCommand: '',
    verifyCommand: '',
    testCommand: '',
    buildCommand: '',
    'deploy.buildCommand': '',
  };
  switch (stack) {
    case 'flutter':
      return {
        setupCommand: 'flutter pub get',
        verifyCommand: 'flutter analyze',
        testCommand: 'flutter test',
        buildCommand: 'flutter build apk --debug',
        'deploy.buildCommand': 'flutter build appbundle --release',
      };
    case 'android':
      return {
        ...empty,
        verifyCommand: './gradlew lint',
        testCommand: './gradlew test',
        buildCommand: './gradlew assembleDebug',
        'deploy.buildCommand': './gradlew bundleRelease',
      };
    case 'node':
      return {
        ...empty,
        setupCommand: 'npm ci',
        verifyCommand: typeof pkgScripts['lint'] === 'string' ? 'npm run lint' : '',
        testCommand: typeof pkgScripts['test'] === 'string' ? 'npm test' : '',
        buildCommand: typeof pkgScripts['build'] === 'string' ? 'npm run build' : '',
      };
    default:
      return empty;
  }
}

/** 기본 폴더 이름에서 `slug` 형식에 맞는 제안 값을 만든다 */
export function suggestIdentity(folderName: string): {
  name: string;
  slug: string;
  ticketPrefix: string;
} {
  let slug = folderName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  if (!SLUG_RE.test(slug)) slug = `project-${slug}`.replace(/-+$/g, '').slice(0, 40);
  if (!SLUG_RE.test(slug)) slug = 'project';
  const letters = slug.replace(/[^a-z0-9]/g, '').toUpperCase();
  let prefix = (/^[A-Z]/.test(letters) ? letters : `P${letters}`).slice(0, 4);
  if (prefix.length < 2) prefix = 'PRJ';
  return { name: folderName.slice(0, 60) || slug, slug, ticketPrefix: prefix };
}

/** 6.3절 자동 감지. 개별 항목 실패는 `errors`에 사유를 남기고 계속한다. */
export async function detectImport(deps: DetectDeps, root: string): Promise<ImportDetectResult> {
  const errors: { item: string; reason: string }[] = [];
  const d: ImportDetection = {
    git: null,
    originUrl: null,
    github: null,
    defaultBranch: null,
    workingState: null,
    stack: null,
    commands: null,
    appId: null,
    version: null,
    claudeMd: null,
    spec: null,
    plan: null,
    decisions: null,
    tasks: null,
    runningScripts: null,
  };
  const guard = async (item: string, fn: () => Promise<void> | void): Promise<void> => {
    try {
      await fn();
    } catch (e) {
      if (e instanceof ImportPathError) throw e;
      errors.push({ item, reason: (e as Error).message.slice(0, 200) });
    }
  };
  const git = async (args: string[]): Promise<{ ok: boolean; out: string }> => {
    const r = await deps.git.run(root, args, { allowFailure: true });
    return { ok: r.code === 0, out: r.stdout.trim() };
  };

  await guard('git', async () => {
    const top = await git(['rev-parse', '--show-toplevel']);
    if (!top.ok) {
      d.git = { isRepo: false, hasCommit: false, toplevel: null };
      return;
    }
    const same = realPathLoose(top.out) === realPathLoose(root);
    if (!same) {
      throw new ImportPathError(
        'parent_is_repo',
        `상위 폴더(${top.out})가 Git 저장소입니다. 이 폴더는 등록할 수 없습니다.`,
      );
    }
    const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD']);
    d.git = { isRepo: true, hasCommit: head.ok, toplevel: top.out };
  });

  const isRepo = d.git?.isRepo === true;
  if (isRepo) {
    await guard('originUrl', async () => {
      const o = await git(['remote', 'get-url', 'origin']);
      if (o.ok && o.out !== '') {
        d.originUrl = o.out;
        d.github = parseRemoteUrl(o.out);
      }
    });
    await guard('defaultBranch', async () => {
      const sym = await git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
      if (sym.ok && sym.out.startsWith('refs/remotes/origin/')) {
        d.defaultBranch = sym.out.slice('refs/remotes/origin/'.length);
        return;
      }
      for (const b of ['main', 'master']) {
        if ((await git(['show-ref', '--verify', '--quiet', `refs/heads/${b}`])).ok) {
          d.defaultBranch = b;
          return;
        }
      }
      const cur = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
      if (cur.ok && cur.out !== '') d.defaultBranch = cur.out;
    });
    await guard('workingState', async () => {
      const st = await deps.git.run(
        root,
        ['status', '--porcelain', '-z', '--untracked-files=all'],
        {
          allowFailure: true,
        },
      );
      const cur = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
      const br = await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
      const wt = await git(['worktree', 'list', '--porcelain']);
      d.workingState = {
        uncommittedCount: st.stdout.split('\0').filter((x) => x.length >= 4).length,
        currentBranch: cur.ok && cur.out !== '' ? cur.out : null,
        branches: br.out === '' ? [] : br.out.split('\n'),
        worktrees: wt.out
          .split('\n')
          .filter((l) => l.startsWith('worktree '))
          .map((l) => l.slice('worktree '.length)),
      };
    });
  }
  if (d.defaultBranch === null) d.defaultBranch = isRepo ? null : 'main';

  let pkgScripts: Record<string, unknown> = {};
  await guard('stack', () => {
    d.stack = detectStack(root);
    const pkg = readRegular(root, 'package.json');
    if (pkg !== null) {
      try {
        const j = JSON.parse(pkg) as { scripts?: Record<string, unknown> };
        pkgScripts = j.scripts && typeof j.scripts === 'object' ? j.scripts : {};
      } catch {
        errors.push({ item: 'commands', reason: 'package.json을 해석하지 못했습니다.' });
      }
    }
  });
  await guard('commands', () => {
    d.commands = commandsFor(d.stack ?? 'other', pkgScripts);
  });
  await guard('appId', () => {
    for (const rel of [
      'android/app/build.gradle',
      'android/app/build.gradle.kts',
      'app/build.gradle',
      'app/build.gradle.kts',
    ]) {
      const t = readRegular(root, rel);
      const m = t?.match(/applicationId\s*(?:=\s*)?["']([^"'\n]+)["']/);
      if (m?.[1]) {
        d.appId = m[1];
        break;
      }
    }
    const pub = readRegular(root, 'pubspec.yaml');
    const v = pub?.match(/^version:\s*(\S+)/m);
    if (v?.[1]) d.version = v[1];
  });
  await guard('claudeMd', () => {
    const t = readRegular(root, 'CLAUDE.md');
    d.claudeMd = { exists: t !== null, lines: t === null ? 0 : t.split('\n').length };
  });
  await guard('spec', () => {
    const plan = readRegular(root, 'spec-plan.md');
    const c = plan === null ? { done: 0, open: 0 } : countCheckboxes(plan);
    d.spec = {
      docCount: countMd(path.join(root, 'spec')),
      planDone: c.done,
      planOpen: c.open,
    };
  });
  await guard('plan', () => {
    const t = readRegular(root, 'plan.md');
    d.plan = t === null ? null : countCheckboxes(t);
  });
  await guard('decisions', () => {
    d.decisions = regularExists(root, 'decisions.md');
  });
  await guard('tasks', () => {
    d.tasks = {
      open: countTaskDir(root, 'open'),
      inProgress: countTaskDir(root, 'in-progress'),
      close: countTaskDir(root, 'close'),
    };
  });
  await guard('runningScripts', () => {
    d.runningScripts = SCRIPT_LOCK_RELPATHS.filter(
      (rel) => deps.lockProbe.probe(path.join(root, rel)) === 'busy',
    ).map((rel) => path.basename(rel, '.lock'));
  });

  return {
    path: root,
    detected: d,
    errors,
    suggested: suggestIdentity(path.basename(root)),
  };
}
