// 빌드 결과(dist)가 어느 커밋의 것인지 `dist/build-info.json`에 기록한다.
// git이 없거나 실패해도 빌드는 실패시키지 않고 `unknown`으로 쓴다. 외부 실행은 인자 배열로 한다.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outFile = process.argv[2] ?? path.join(root, 'apps', 'server', 'dist', 'build-info.json');

function git(args) {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

const commit = git(['rev-parse', 'HEAD']) || 'unknown';
const status = commit === 'unknown' ? null : git(['status', '--porcelain']);
const info = {
  commit,
  builtAt: new Date().toISOString(),
  dirty: status === null ? null : status.length > 0,
};
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, `${JSON.stringify(info, null, 2)}\n`);
process.stdout.write(`build-info: ${info.commit}${info.dirty ? ' (dirty)' : ''}\n`);
