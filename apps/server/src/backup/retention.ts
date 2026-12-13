import type { RetentionRule } from './types.js';

// 14 7.1절: 최근 N개 + 일별 N개 + 주별 N개. 이름은 `YYYYMMDDTHHMMSSZ`(UTC)라 사전순이 시간순이다.

const STAMP_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

export function formatStamp(epochMs: number): string {
  const d = new Date(epochMs);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

export function parseStamp(name: string): number | null {
  const m = STAMP_RE.exec(name);
  if (!m) return null;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
}

/** 월요일 시작 주의 UTC 일 번호(1970-01-05=월요일) */
function weekKey(ms: number): number {
  const day = Math.floor(ms / 86_400_000);
  return Math.floor((day - 4) / 7);
}

/** 지킬 이름 집합. 시각을 해석할 수 없는 이름은 항상 지킨다(모르는 것은 지우지 않는다). */
export function selectKeep(names: string[], rule: RetentionRule): Set<string> {
  const keep = new Set<string>();
  const parsed: { name: string; at: number }[] = [];
  for (const n of names) {
    const at = parseStamp(n);
    if (at === null) keep.add(n);
    else parsed.push({ name: n, at });
  }
  parsed.sort((a, b) => b.at - a.at);
  parsed.slice(0, rule.recent).forEach((p) => keep.add(p.name));
  const days = new Set<number>();
  for (const p of parsed) {
    const k = Math.floor(p.at / 86_400_000);
    if (days.has(k)) continue;
    if (days.size >= rule.daily) break;
    days.add(k);
    keep.add(p.name);
  }
  const weeks = new Set<number>();
  for (const p of parsed) {
    const k = weekKey(p.at);
    if (weeks.has(k)) continue;
    if (weeks.size >= rule.weekly) break;
    weeks.add(k);
    keep.add(p.name);
  }
  return keep;
}

export function selectRemove(names: string[], rule: RetentionRule): string[] {
  const keep = selectKeep(names, rule);
  return names.filter((n) => !keep.has(n));
}
