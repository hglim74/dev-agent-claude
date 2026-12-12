// 13 2.2절: `next`는 `/`로 시작하고 `//`로 시작하지 않는 값만 허용한다(열린 리다이렉트 방지).
export function safeNext(next: string | null | undefined): string {
  if (!next) return '/';
  if (!next.startsWith('/') || next.startsWith('//')) return '/';
  // 역슬래시·제어 문자는 브라우저가 `/`로 바꾸거나 무시해 `//`가 될 수 있다.
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f]/.test(next)) return '/';
  return next;
}

export function loginPathFor(current: string): string {
  const next = safeNext(current);
  return next === '/' ? '/login' : `/login?next=${encodeURIComponent(next)}`;
}
