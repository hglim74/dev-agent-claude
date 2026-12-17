import os from 'node:os';
import { SystemClock, type Clock } from './adapters/host/clock.js';
import { SystemProcessTable, type ProcessTable } from './adapters/host/process-table.js';
import { createProductionAiAdapter } from './adapters/ai/production.js';
import { SystemSpawner } from './adapters/process/spawn.js';
import type { AiAdapter } from './adapters/ai/claude-adapter.js';
import { loadClaudeEnv } from './config/claude-env.js';
import { Masker, collectServerEnvSecrets, type ServerEnv } from './config/index.js';
import { defaultConfigDir } from './config/server-env.js';

// 운영 `main()`이 `startServer`에 넘기는 옵션 조립(시험 가능한 순수 함수).
// `claude.env` 오류 때는 기동을 막지 않고 AI 없이 올리되 `aiConfigError`로 `ai_blocked`(source `config`)를 켠다.

export interface ProductionStartDeps {
  clock?: Clock;
  processTable?: ProcessTable;
  homeDir?: string;
  configDir?: string;
  /** 시험용 대체(기본 `createProductionAiAdapter`) */
  createAdapter?: typeof createProductionAiAdapter;
}

export interface ProductionAiOptions {
  ai?: AiAdapter;
  /** 어댑터를 만들지 못한 사유(값 없음). 있으면 `ai`는 없다 */
  aiConfigError?: string;
}

export function buildProductionStartOptions(
  env: ServerEnv,
  deps: ProductionStartDeps = {},
): ProductionAiOptions {
  const homeDir = deps.homeDir ?? os.homedir();
  const configDir = deps.configDir ?? defaultConfigDir(deps.homeDir);
  const masker = new Masker(collectServerEnvSecrets(env));
  try {
    const claudeEnv = loadClaudeEnv(configDir, { masker });
    const ai = (deps.createAdapter ?? createProductionAiAdapter)({
      spawner: new SystemSpawner(deps.processTable ?? new SystemProcessTable()),
      clock: deps.clock ?? new SystemClock(),
      dataRoot: env.DATA_ROOT,
      homeDir,
      masker,
      claudeEnv,
    });
    return { ai };
  } catch (e) {
    return { aiConfigError: `AI 어댑터를 만들지 못했습니다: ${(e as Error).message}` };
  }
}
