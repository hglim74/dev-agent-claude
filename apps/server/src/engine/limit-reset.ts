// 08 8.2절(INH-20): 한도 해제 시각 계산. 위에서부터 첫 일치, 모든 경우에 여유 60초를 더한다.

export const LIMIT_MARGIN_MS = 60_000;
export const LIMIT_UNKNOWN_WAIT_MS = 15 * 60_000;

export type ResetKind = 'epoch' | 'retry_after' | 'clock' | 'unknown';

export interface ResetEstimate {
  /** 여유 60초를 더한 재개 시각(epoch ms) */
  resumeAt: number;
  kind: ResetKind;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const EPOCH_RE = /(?:usage limit reached|limit will reset at)\s*[|:]?\s*(\d{10,13})\b/i;
const RETRY_AFTER_RE =
  /retry[-\s]?after\s*:?\s*(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)?\b/i;
const CLOCK_RE =
  /resets?\s+(?:at\s+)?(?:([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i;

function unitMs(unit: string | undefined): number {
  const u = (unit ?? 's').toLowerCase();
  if (u.startsWith('h')) return 3_600_000;
  if (u.startsWith('m')) return 60_000;
  return 1000;
}

function validZone(tz: string | undefined): string | undefined {
  if (!tz) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return tz.trim();
  } catch {
    return undefined;
  }
}

interface Wall {
  y: number;
  mo: number; // 0~11
  d: number;
  h: number;
  mi: number;
}

function wallOf(ms: number, tz: string | undefined): Wall {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  });
  const g: Record<string, number> = {};
  for (const p of f.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') g[p.type] = Number(p.value);
  }
  return {
    y: g.year ?? 1970,
    mo: (g.month ?? 1) - 1,
    d: g.day ?? 1,
    h: g.hour ?? 0,
    mi: g.minute ?? 0,
  };
}

/** 그 시간대의 벽시계 시각 → epoch ms (서머타임 경계는 한 번 보정) */
function zonedToEpoch(w: Wall, tz: string | undefined): number {
  const guess = Date.UTC(w.y, w.mo, w.d, w.h, w.mi);
  const offsetAt = (ms: number): number => {
    const x = wallOf(ms, tz);
    return Date.UTC(x.y, x.mo, x.d, x.h, x.mi) - Math.floor(ms / 60_000) * 60_000;
  };
  let ms = guess - offsetAt(guess);
  ms = guess - offsetAt(ms);
  return ms;
}

function clockReset(m: RegExpExecArray, now: number): number | null {
  const tz = validZone(m[6]);
  let h = Number(m[3]);
  const mi = m[4] ? Number(m[4]) : 0;
  if (h < 1 || h > 12 || mi > 59) return null;
  h = (h % 12) + (m[5]?.toLowerCase() === 'pm' ? 12 : 0);
  const today = wallOf(now, tz);
  const monName = m[1]?.slice(0, 3).toLowerCase();
  if (monName) {
    const mo = MONTHS.indexOf(monName);
    if (mo < 0) return null;
    const w: Wall = { y: today.y, mo, d: Number(m[2]), h, mi };
    let at = zonedToEpoch(w, tz);
    if (at <= now) at = zonedToEpoch({ ...w, y: w.y + 1 }, tz);
    return at;
  }
  const w: Wall = { ...today, h, mi };
  let at = zonedToEpoch(w, tz);
  if (at <= now) at = zonedToEpoch({ ...w, d: w.d + 1 }, tz);
  return at;
}

export function computeResumeAt(text: string, now: number): ResetEstimate {
  const e = EPOCH_RE.exec(text);
  if (e?.[1]) {
    const raw = Number(e[1]);
    const at = e[1].length >= 13 ? raw : raw * 1000;
    return { resumeAt: Math.max(at, now) + LIMIT_MARGIN_MS, kind: 'epoch' };
  }
  const r = RETRY_AFTER_RE.exec(text);
  if (r?.[1]) {
    return {
      resumeAt: now + Math.round(Number(r[1]) * unitMs(r[2])) + LIMIT_MARGIN_MS,
      kind: 'retry_after',
    };
  }
  const c = CLOCK_RE.exec(text);
  if (c) {
    const at = clockReset(c, now);
    if (at !== null) return { resumeAt: at + LIMIT_MARGIN_MS, kind: 'clock' };
  }
  return { resumeAt: now + LIMIT_UNKNOWN_WAIT_MS + LIMIT_MARGIN_MS, kind: 'unknown' };
}
