import { ko } from '../messages/ko';

// 13 4절 8항: 시각은 기기 시간대 `MM-DD HH:mm`, 24시간 이내는 "3분 전".

const pad = (n: number): string => String(n).padStart(2, '0');

export function formatDateTime(at: number): string {
  const d = new Date(at);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatClock(at: number, now: number): string {
  const d = new Date(at);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return Math.abs(at - now) < 24 * 3600_000 ? hm : formatDateTime(at);
}

export function formatRelative(at: number, now: number): string {
  const diff = now - at;
  if (diff < 0 || diff >= 24 * 3600_000) return formatDateTime(at);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return ko.time.justNow;
  if (min < 60) return ko.time.minutesAgo(min);
  return ko.time.hoursAgo(Math.floor(min / 60));
}

/** 100 이상은 `99+`(3절) */
export function badgeCount(n: number): string {
  return n >= 100 ? '99+' : String(n);
}
