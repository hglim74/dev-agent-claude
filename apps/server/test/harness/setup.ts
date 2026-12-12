import fs from 'node:fs';
import path from 'node:path';
import { afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import { installNetGuard } from './net-guard.js';
import { createTestHome, sanitizeEnv } from './env-guard.js';
import { installFsGuard } from './fs-guard.js';
import { createTempSystemRepo } from './system-repo.js';
import { assertFakeBinaries, prependFakeBin } from './fakes-guard.js';
import { disposeTestRoot, getTestRoot } from './test-root.js';

// Vitest 공통 setup (17 3.3·3.4절 NB-1·2·3·5·7). 운영 main.ts에는 모의 전환 환경 변수를 두지 않는다(TP-2).

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const { root, realHome } = getTestRoot();
const originalRmSync = fs.rmSync; // 가드 설치 전 원본
afterAll(() => disposeTestRoot(originalRmSync));

// NB-7: 운영 저장소·실행본 경로(실제 HOME 기준)를 먼저 계산한 뒤 환경을 바꾼다.
const forbidden = [
  REPO_ROOT,
  '/home/hennylim/project/dev-agent-claude',
  path.join(realHome, 'apps', 'devserver'),
];

installNetGuard(); // NB-1
const testHome = createTestHome(root);
sanitizeEnv(process.env, testHome); // NB-2
process.env.DATA_ROOT = path.join(root, 'data'); // TP-4
process.env.PORT = '0';
process.env.SYSTEM_REPO_PATH = createTempSystemRepo(root, forbidden); // NB-7
installFsGuard(root); // NB-5
prependFakeBin(process.env); // NB-3
assertFakeBinaries(process.env);
