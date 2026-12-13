import type { LogEntry } from '../api/types';

// 13 5.8절: 화면의 항목은 최대 2,000개이며 넘으면 앞에서 지운다. 마지막 200개부터 보여 주는 일은 서버가 한다.

export const MAX_ENTRIES = 2000;

export type LogFilter = 'all' | 'text' | 'tool' | 'error';
export const LOG_FILTERS: LogFilter[] = ['all', 'text', 'tool', 'error'];

export interface LogItem {
  seq: number;
  entry: LogEntry;
}

export interface LogBuffer {
  items: LogItem[];
  nextSeq: number;
  /** 한 번이라도 앞쪽 항목을 지웠는가 */
  trimmed: boolean;
}

export const emptyBuffer = (): LogBuffer => ({ items: [], nextSeq: 1, trimmed: false });

export function appendEntry(buf: LogBuffer, entry: LogEntry, max = MAX_ENTRIES): LogBuffer {
  const items = [...buf.items, { seq: buf.nextSeq, entry }];
  const over = items.length - max;
  return {
    items: over > 0 ? items.slice(over) : items,
    nextSeq: buf.nextSeq + 1,
    trimmed: buf.trimmed || over > 0,
  };
}

/** 표시 종류 필터. `text`는 AI 응답, `tool`은 도구 호출·결과, `error`는 표준 오류다. */
export function matchesFilter(e: LogEntry, f: LogFilter): boolean {
  switch (f) {
    case 'all':
      return true;
    case 'text':
      return e.kind === 'text';
    case 'tool':
      return e.kind === 'tool' || e.kind === 'tool_result';
    case 'error':
      return e.kind === 'stderr';
  }
}

export function filterItems(items: LogItem[], f: LogFilter): LogItem[] {
  return f === 'all' ? items : items.filter((i) => matchesFilter(i.entry, f));
}

/** `log.entry` 이벤트 본문을 항목으로 읽는다. 모양이 다르면 null. */
export function parseEntryPayload(data: string | undefined): LogEntry | null {
  if (!data) return null;
  try {
    const v = JSON.parse(data) as Partial<LogEntry>;
    if (typeof v.text !== 'string' || typeof v.kind !== 'string' || typeof v.at !== 'number') {
      return null;
    }
    return {
      at: v.at,
      kind: v.kind,
      text: v.text,
      toolName: v.toolName ?? null,
      truncated: v.truncated === true,
    };
  } catch {
    return null;
  }
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}
