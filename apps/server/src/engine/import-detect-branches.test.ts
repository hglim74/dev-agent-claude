import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GitCli } from '../adapters/git/index.js';
import { FakeLockProbe } from '../adapters/process/flock.js';
import { getTestRoot } from '../../test/harness/test-root.js';
import {
  checkImportPath,
  commandsFor,
  detectImport,
  detectStack,
  ImportPathError,
  suggestIdentity,
} from './import-detect.js';

const mk = (name: string): string => {
  const d = fs.mkdtempSync(path.join(getTestRoot().root, `${name}-`));
  return fs.realpathSync(d);
};

type Reply = { code: number; stdout: string };
const fakeGit = (f: (args: string[]) => Reply): GitCli =>
  ({
    run: (_cwd: string, args: string[]) => {
      const r = f(args);
      return Promise.resolve({ ...r, stderr: '', timedOut: false });
    },
  }) as unknown as GitCli;
const ok = (stdout = ''): Reply => ({ code: 0, stdout });
const no: Reply = { code: 1, stdout: '' };

describe('checkImportPath 분기', () => {
  const root = mk('allow');
  const data = path.join(root, '..', 'data-x');
  const ctx = { allowedRoots: [root], dataRoot: data, installDirs: [], registeredFolders: [] };
  it('파일·절대경로 아님·허용 루트 밖', () => {
    const f = path.join(root, 'f.txt');
    fs.writeFileSync(f, 'x');
    expect(() => checkImportPath(f, ctx)).toThrow(/폴더가 아닙니다/);
    expect(() => checkImportPath('rel', ctx)).toThrow(ImportPathError);
    expect(() => checkImportPath(path.join(root, 'nope'), ctx)).toThrow(/찾을 수 없습니다/);
    expect(() => checkImportPath(mk('outside'), ctx)).toThrow(/허용 루트/);
  });
  it('dataRoot와 겹침', () => {
    const sub = path.join(root, 'proj');
    fs.mkdirSync(sub);
    expect(() => checkImportPath(sub, { ...ctx, dataRoot: sub })).toThrow(/dataRoot/);
    expect(() => checkImportPath(sub, { ...ctx, dataRoot: path.join(sub, 'd') })).toThrow(
      /dataRoot/,
    );
  });
  it('설치 폴더 포함·worktree·등록 폴더', () => {
    const sub = path.join(root, 'p2');
    fs.mkdirSync(path.join(sub, 'inner'), { recursive: true });
    expect(() => checkImportPath(sub, { ...ctx, installDirs: [path.join(sub, 'inner')] })).toThrow(
      /설치 폴더/,
    );
    fs.writeFileSync(path.join(sub, '.git'), 'gitdir: x');
    expect(() => checkImportPath(sub, ctx)).toThrow(/worktree/);
    fs.rmSync(path.join(sub, '.git'));
    expect(() => checkImportPath(sub, { ...ctx, registeredFolders: [sub] })).toThrow(/등록된/);
    expect(checkImportPath(sub, ctx)).toBe(sub);
  });
});

describe('스택·명령·식별자', () => {
  it('detectStack', () => {
    const d = mk('stack');
    expect(detectStack(d)).toBeNull();
    fs.writeFileSync(path.join(d, 'pubspec.yaml'), 'name: x');
    expect(detectStack(d)).toBe('flutter');
    const a = mk('stack');
    fs.writeFileSync(path.join(a, 'build.gradle'), '');
    expect(detectStack(a)).toBe('android');
    const n = mk('stack');
    fs.writeFileSync(path.join(n, 'package.json'), '{}');
    expect(detectStack(n)).toBe('node');
  });
  it('commandsFor', () => {
    expect(commandsFor('flutter', {}).setupCommand).toBe('flutter pub get');
    expect(commandsFor('android', {}).verifyCommand).toBe('./gradlew lint');
    expect(commandsFor('node', {}).testCommand).toBe('');
    expect(commandsFor('node', { lint: 'x', test: 'y', build: 'z' })).toMatchObject({
      verifyCommand: 'npm run lint',
      testCommand: 'npm test',
      buildCommand: 'npm run build',
    });
    expect(commandsFor('node', {}).buildCommand).toBe('');
    expect(commandsFor('other', {}).setupCommand).toBe('');
  });
  it('suggestIdentity', () => {
    expect(suggestIdentity('My App').slug).toBe('my-app');
    expect(suggestIdentity('123').slug).toBeTruthy();
    expect(suggestIdentity('한글').slug).toBe('project');
    expect(suggestIdentity('한글').ticketPrefix).toBe('PROJ');
    expect(suggestIdentity('9lives').ticketPrefix.startsWith('P')).toBe(true);
    expect(suggestIdentity('').name).toBe('project');
  });
});

describe('detectImport 분기', () => {
  const lock = new FakeLockProbe();
  it('git이 아닌 폴더 + 문서·작업 폴더', async () => {
    const d = mk('plain');
    fs.writeFileSync(path.join(d, 'package.json'), '{bad json');
    fs.mkdirSync(path.join(d, 'spec', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(d, 'spec', 'a.md'), '');
    fs.writeFileSync(path.join(d, 'spec', 'sub', 'b.md'), '');
    fs.writeFileSync(path.join(d, 'spec-plan.md'), '- [x] a\n- [ ] b\n');
    fs.writeFileSync(path.join(d, 'plan.md'), '- [ ] a\n');
    fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'a\nb\n');
    fs.writeFileSync(path.join(d, 'pubspec.yaml'), 'version: 1.2.3\n');
    fs.mkdirSync(path.join(d, 'android', 'app'), { recursive: true });
    fs.writeFileSync(
      path.join(d, 'android', 'app', 'build.gradle'),
      'applicationId "com.example.app"\n',
    );
    const r = await detectImport({ git: fakeGit(() => no), lockProbe: lock }, d);
    expect(r.detected.git).toMatchObject({ isRepo: false });
    expect(r.detected.defaultBranch).toBe('main');
    expect(r.detected.spec).toMatchObject({ docCount: 2, planDone: 1, planOpen: 1 });
    expect(r.detected.claudeMd).toEqual({ exists: true, lines: 3 });
    expect(r.detected.appId).toBe('com.example.app');
    expect(r.detected.version).toBe('1.2.3');
    const r2 = await detectImport({ git: fakeGit(() => no), lockProbe: lock }, mk('empty'));
    expect(r2.detected.claudeMd).toEqual({ exists: false, lines: 0 });
    expect(r2.detected.plan).toBeNull();
    expect(r2.detected.version).toBeNull();
  });
  it('저장소: 기본 브랜치 후보와 작업 상태', async () => {
    const d = mk('repo');
    fs.writeFileSync(path.join(d, 'package.json'), '{"scripts":{"lint":"x"}}');
    const base = (args: string[]): Reply | null => {
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return ok(d);
      if (args[0] === 'rev-parse') return ok('abc');
      if (args[0] === 'status') return ok('?? a.txt\0');
      if (args[0] === 'for-each-ref') return ok('main\ndev');
      if (args[0] === 'worktree') return ok('worktree /x\nHEAD y');
      return null;
    };
    const run = async (g: (a: string[]) => Reply | null) =>
      (await detectImport({ git: fakeGit((a) => g(a) ?? base(a) ?? no), lockProbe: lock }, d))
        .detected;
    const a = await run((a) =>
      a[0] === 'remote'
        ? ok('https://github.com/o/r.git')
        : a[0] === 'symbolic-ref' && a.includes('refs/remotes/origin/HEAD')
          ? ok('refs/remotes/origin/trunk')
          : a[0] === 'symbolic-ref'
            ? ok('trunk')
            : null,
    );
    expect(a.defaultBranch).toBe('trunk');
    expect(a.github).not.toBeNull();
    expect(a.workingState?.branches).toEqual(['main', 'dev']);
    const b = await run((a) =>
      a[0] === 'show-ref' && a[3] === 'refs/heads/master'
        ? ok()
        : a[0] === 'remote'
          ? ok('')
          : a[0] === 'symbolic-ref' || a[0] === 'show-ref'
            ? no
            : null,
    );
    expect(b.defaultBranch).toBe('master');
    expect(b.originUrl).toBeNull();
    const c = await run((a) =>
      a[0] === 'symbolic-ref' ? ok('feature') : a[0] === 'show-ref' ? no : null,
    );
    expect(c.defaultBranch).toBe('feature');
    expect(c.workingState?.currentBranch).toBe('feature');
    const e = await run((a) =>
      a[0] === 'for-each-ref' ? ok('') : a[0] === 'symbolic-ref' || a[0] === 'show-ref' ? no : null,
    );
    expect(e.defaultBranch).toBeNull();
    expect(e.workingState).toMatchObject({ branches: [], currentBranch: null });
  });
  it('상위 폴더가 저장소면 거부, 개별 오류는 errors에 남긴다', async () => {
    const d = mk('child');
    await expect(
      detectImport(
        {
          git: fakeGit((a) => (a[1] === '--show-toplevel' ? ok(path.dirname(d)) : no)),
          lockProbe: lock,
        },
        d,
      ),
    ).rejects.toThrow(/상위 폴더/);
    const boom = {
      run: () => Promise.reject(new Error('boom')),
    } as unknown as GitCli;
    const r = await detectImport({ git: boom, lockProbe: lock }, d);
    expect(r.errors.some((x) => x.item === 'git')).toBe(true);
  });
});
