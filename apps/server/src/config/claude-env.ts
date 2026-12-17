import fs from 'node:fs';
import path from 'node:path';
import type { Masker } from './secrets/mask.js';
import { fileModeIssue } from './secrets/permissions.js';

// 11 5.2절·SEC-29·SEC-32: `<configDir>/claude.env`(`KEY=값`, 보통 `CLAUDE_CODE_OAUTH_TOKEN`)를 읽는다.
// process.env에 넣지 않고 어댑터의 기본 `claudeEnv`로만 넘긴다. 오류 문구와 로그에 값을 넣지 않는다.

export class ClaudeEnvError extends Error {
  constructor(
    message: string,
    readonly issues: string[] = [],
  ) {
    super(issues.length > 0 ? `${message}: ${issues.join('; ')}` : message);
    this.name = 'ClaudeEnvError';
  }
}

/** `KEY=값` 줄 파싱. 빈 줄·`#` 주석은 건너뛰고, 줄 형식이 틀리면 줄 번호만 담아 던진다(값은 담지 않는다). */
export function parseClaudeEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const bad: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const eq = line.indexOf('=');
    const key = eq > 0 ? line.slice(0, eq).trim() : '';
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      bad.push(`${i + 1}번째 줄 형식이 KEY=값이 아닙니다`);
      return;
    }
    out[key] = line.slice(eq + 1).trim();
  });
  if (bad.length > 0) throw new ClaudeEnvError('claude.env 형식 오류', bad);
  return out;
}

export interface LoadClaudeEnvOptions {
  /** 읽은 값을 마스커에 등록한다(SEC-32) */
  masker?: Masker;
}

/**
 * `<configDir>/claude.env`를 읽는다. 파일이 없으면 `{}`, 권한이 600보다 넓거나 형식이 틀리면 던진다.
 * 값이 있는 항목은 모두 비밀로 보고 마스커에 등록한다.
 */
export function loadClaudeEnv(
  configDir: string,
  opts: LoadClaudeEnvOptions = {},
): Record<string, string> {
  const file = path.join(configDir, 'claude.env');
  if (!fs.existsSync(file)) return {};
  const issue = fileModeIssue(file);
  if (issue) throw new ClaudeEnvError('claude.env 권한 오류', [issue]);
  const env = parseClaudeEnvText(fs.readFileSync(file, 'utf8'));
  for (const v of Object.values(env)) if (v !== '') opts.masker?.addSecret(v);
  return env;
}
