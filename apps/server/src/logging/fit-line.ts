// 14 2.1절: 한 줄은 최대 16KB. 초과분은 자르고 `truncated: true`를 더한다.

export const MAX_LOG_LINE_BYTES = 16 * 1024;

const PROTECTED = new Set([
  'time',
  'level',
  'event',
  'module',
  'appVersion',
  'bootId',
  'truncated',
]);

const byteLen = (s: string): number => Buffer.byteLength(s, 'utf8');

/** 객체를 JSON 한 줄로 만들되 최대 바이트를 넘으면 가장 큰 필드부터 줄인다. */
export function fitLogLine(obj: Record<string, unknown>, maxBytes = MAX_LOG_LINE_BYTES): string {
  let s = JSON.stringify(obj);
  if (byteLen(s) <= maxBytes) return s;

  const o: Record<string, unknown> = { ...obj, truncated: true };
  for (let i = 0; i < 500; i++) {
    s = JSON.stringify(o);
    if (byteLen(s) <= maxBytes) return s;

    // 줄일 후보: 보호 필드가 아닌 최상위 값과 err 안의 문자열
    let best: { container: Record<string, unknown>; key: string; size: number } | null = null;
    const consider = (container: Record<string, unknown>, key: string): void => {
      const size = byteLen(JSON.stringify(container[key]) ?? '');
      if (size > 32 && (best === null || size > best.size)) best = { container, key, size };
    };
    for (const key of Object.keys(o)) {
      if (PROTECTED.has(key)) continue;
      const v = o[key];
      if (key === 'err' && v !== null && typeof v === 'object') {
        for (const k of Object.keys(v)) consider(v as Record<string, unknown>, k);
      } else {
        consider(o, key);
      }
    }
    if (best === null) break;
    const { container, key } = best as { container: Record<string, unknown>; key: string };
    const v = container[key];
    if (typeof v === 'string' && v.length > 64) {
      container[key] = `${v.slice(0, Math.floor(v.length / 2))}…`;
    } else {
      container[key] = '[생략]';
    }
  }
  // 어떤 이유로도 줄지 않으면 보호 필드만 남긴다.
  const minimal: Record<string, unknown> = { truncated: true };
  for (const k of PROTECTED) if (k in obj) minimal[k] = obj[k];
  return JSON.stringify(minimal);
}
