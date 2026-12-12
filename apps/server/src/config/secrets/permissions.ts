import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// SEC-29: 파일 비밀값은 폴더 700, 파일 600. 기동 시 `server.env`·`master.key`·`claude.env`·`keys/`가
// 더 넓으면 기동을 거부하고, `~/.config/gh`·`~/.ssh`·`~/.claude`가 더 넓으면 경고한다.

export class SecretPermissionError extends Error {
  constructor(readonly issues: string[]) {
    super(`비밀 파일 권한 오류: ${issues.join('; ')}`);
    this.name = 'SecretPermissionError';
  }
}

export interface PermissionReport {
  errors: string[];
  warnings: string[];
}

const oct = (mode: number): string => (mode & 0o777).toString(8).padStart(3, '0');

/** 파일은 소유자 읽기·쓰기(600)보다 넓으면 안 된다: 그룹·기타 권한이나 실행 비트가 있으면 위반. */
export function fileModeIssue(file: string): string | null {
  const st = fs.statSync(file);
  if (!st.isFile()) return `${file}이(가) 일반 파일이 아닙니다`;
  if ((st.mode & 0o177) !== 0) {
    return `${file} 권한이 ${oct(st.mode)}입니다. 600이어야 합니다(chmod 600)`;
  }
  return null;
}

/** 폴더는 700보다 넓으면 안 된다. */
export function dirModeIssue(dir: string): string | null {
  const st = fs.statSync(dir);
  if (!st.isDirectory()) return `${dir}이(가) 폴더가 아닙니다`;
  if ((st.mode & 0o077) !== 0) {
    return `${dir} 권한이 ${oct(st.mode)}입니다. 700이어야 합니다(chmod 700)`;
  }
  return null;
}

function exists(p: string): boolean {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
}

function collect(dir: string, errors: string[]): void {
  const issue = dirModeIssue(dir);
  if (issue) errors.push(issue);
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) collect(p, errors);
    else {
      const i = fileModeIssue(p);
      if (i) errors.push(i);
    }
  }
}

export interface InspectOptions {
  /** 기본 `~/.config/devserver` */
  configDir?: string;
  homeDir?: string;
}

/** 기동 시·상태 점검의 권한 검사. 없는 선택 파일(`claude.env`, `keys/`)은 건너뛴다. */
export function inspectSecretPermissions(opts: InspectOptions = {}): PermissionReport {
  const home = opts.homeDir ?? os.homedir();
  const configDir = opts.configDir ?? path.join(home, '.config', 'devserver');
  const errors: string[] = [];
  const warnings: string[] = [];

  if (exists(configDir)) {
    const d = dirModeIssue(configDir);
    if (d) errors.push(d);
    for (const name of ['server.env', 'master.key', 'claude.env']) {
      const f = path.join(configDir, name);
      if (!exists(f)) continue;
      const i = fileModeIssue(f);
      if (i) errors.push(i);
    }
    const keys = path.join(configDir, 'keys');
    if (exists(keys)) collect(keys, errors);
  }

  for (const rel of [path.join('.config', 'gh'), '.ssh', '.claude']) {
    const dir = path.join(home, rel);
    if (!exists(dir)) continue;
    const i = dirModeIssue(dir);
    if (i) warnings.push(i);
  }
  return { errors, warnings };
}

/** 오류가 하나라도 있으면 던진다(서버는 `fatal`로 이유를 남기고 시작하지 않는다). 경고는 돌려준다. */
export function assertSecretPermissions(opts: InspectOptions = {}): string[] {
  const r = inspectSecretPermissions(opts);
  if (r.errors.length > 0) throw new SecretPermissionError(r.errors);
  return r.warnings;
}
