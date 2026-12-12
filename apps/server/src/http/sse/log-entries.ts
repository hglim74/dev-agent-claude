// 12 10.3절: `claude`의 stream-json·stderr·명령 출력을 `log.entry`로 바꾼다. 클라이언트는 stream-json을 해석하지 않는다.

export const LOG_ENTRY_KINDS = [
  'text',
  'tool',
  'tool_result',
  'stderr',
  'output',
  'system',
] as const;
export type LogEntryKind = (typeof LOG_ENTRY_KINDS)[number];

/** 항목당 글자 수 상한(전체는 내려받기로 받는다). */
export const MAX_ENTRY_CHARS = 8000;

export interface LogEntry {
  at: number;
  kind: LogEntryKind;
  text: string;
  toolName: string | null;
  truncated: boolean;
}

function entry(
  at: number,
  kind: LogEntryKind,
  rawText: string,
  toolName: string | null = null,
): LogEntry {
  const truncated = rawText.length > MAX_ENTRY_CHARS;
  return {
    at,
    kind,
    text: truncated ? rawText.slice(0, MAX_ENTRY_CHARS) : rawText,
    toolName,
    truncated,
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function blocksOf(message: unknown): unknown[] {
  if (!isObj(message)) return [];
  const c = message.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (isObj(b) && typeof b.text === 'string' ? b.text : ''))
      .filter((t) => t !== '')
      .join('\n');
  }
  return '';
}

/** stream-json 한 줄 → 항목 0개 이상. JSON이 아니면 원문 그대로 `output`. */
export function parseStreamLine(line: string, at: number): LogEntry[] {
  const trimmed = line.trim();
  if (trimmed === '') return [];
  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return [entry(at, 'output', trimmed)];
  }
  if (!isObj(obj)) return [entry(at, 'output', trimmed)];
  const out: LogEntry[] = [];
  switch (obj.type) {
    case 'assistant':
      for (const b of blocksOf(obj.message)) {
        if (!isObj(b)) continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text !== '') {
          out.push(entry(at, 'text', b.text));
        } else if (b.type === 'tool_use') {
          const name = typeof b.name === 'string' ? b.name : 'tool';
          out.push(entry(at, 'tool', JSON.stringify(b.input ?? {}), name));
        }
      }
      break;
    case 'user':
      for (const b of blocksOf(obj.message)) {
        if (isObj(b) && b.type === 'tool_result') {
          out.push(entry(at, 'tool_result', toolResultText(b.content)));
        }
      }
      break;
    case 'system': {
      const sub = typeof obj.subtype === 'string' ? obj.subtype : 'system';
      out.push(entry(at, 'system', sub));
      break;
    }
    case 'result': {
      const sub = typeof obj.subtype === 'string' ? obj.subtype : 'result';
      const text = typeof obj.result === 'string' ? `${sub}: ${obj.result}` : sub;
      out.push(entry(at, 'system', text));
      break;
    }
    default:
      break;
  }
  return out;
}

export function parsePlainLine(line: string, kind: 'stderr' | 'output', at: number): LogEntry[] {
  return line === '' ? [] : [entry(at, kind, line)];
}
