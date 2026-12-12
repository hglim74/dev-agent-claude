import type { Db } from '../client.js';

// db 계층은 adapters를 import할 수 없으므로(02 6.2절) Clock·IdGen은 구조적 모양만 받는다.
export interface RepoDeps {
  db: Db;
  clock: { now(): number };
  ids: { next(): string };
}
