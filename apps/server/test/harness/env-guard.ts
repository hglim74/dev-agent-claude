import { mkdirSync } from 'node:fs';
import path from 'node:path';

// NB-2: HOME을 임시 폴더로 두고 외부 서비스 자격 증명 환경 변수를 지운다.

const REMOVE = [/^ANTHROPIC_/, /^CLAUDE_/, /^GH_TOKEN$/, /^SLACK_/];
const KEEP = new Set(['CLAUDE_FAKE_SCENARIO']);

export function sanitizeEnv(env: NodeJS.ProcessEnv, testHome: string): string[] {
  const removed: string[] = [];
  for (const key of Object.keys(env)) {
    if (!KEEP.has(key) && REMOVE.some((re) => re.test(key))) {
      delete env[key];
      removed.push(key);
    }
  }
  env.HOME = testHome;
  return removed;
}

export function createTestHome(testRoot: string): string {
  const home = path.join(testRoot, 'home');
  mkdirSync(home, { recursive: true });
  return home;
}
