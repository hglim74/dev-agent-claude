import { AsyncLocalStorage } from 'node:async_hooks';

// 14 2.2절: 상관관계 ID는 AsyncLocalStorage로 요청 → 작업 → run → 명령에 전파한다.

export const LOG_CONTEXT_KEYS = [
  'requestId',
  'projectId',
  'projectSlug',
  'ticketId',
  'ticketKey',
  'jobId',
  'runId',
  'commandRunId',
  'sessionId',
  'cleanupRunId',
  'cleanupItemId',
  'incidentId',
  'fingerprint',
  'updateId',
] as const;

export type LogContextKey = (typeof LOG_CONTEXT_KEYS)[number];
export type LogContext = Partial<Record<LogContextKey, string>>;

const storage = new AsyncLocalStorage<LogContext>();

export function getLogContext(): Readonly<LogContext> {
  return storage.getStore() ?? {};
}

/** 현재 컨텍스트에 patch를 덮어쓴 자식 컨텍스트 안에서 fn을 실행한다(undefined 값은 무시). */
export function runWithLogContext<T>(patch: LogContext, fn: () => T): T {
  const next: LogContext = { ...getLogContext() };
  for (const k of LOG_CONTEXT_KEYS) {
    const v = patch[k];
    if (v !== undefined) next[k] = v;
  }
  return storage.run(next, fn);
}
