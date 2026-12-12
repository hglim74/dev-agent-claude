// 13 3절 검색창 규칙: 티켓키가 정확하면 상세, 7자 이상 16진수면 commit 조회(프로젝트 선택 시),
// 그 밖의 2자 이상은 `/tickets?q=`.
const TICKET_KEY = /^[A-Za-z][A-Za-z0-9]{1,9}-\d+$/;
const HEX = /^[0-9a-fA-F]{7,40}$/;

export function resolveSearch(input: string, projectSlug: string | null): string | null {
  const q = input.trim();
  if (q.length < 2) return null;
  if (TICKET_KEY.test(q)) return `/t/${encodeURIComponent(q.toUpperCase())}`;
  if (HEX.test(q) && projectSlug)
    return `/p/${encodeURIComponent(projectSlug)}/spec/history?commit=${q.toLowerCase()}`;
  return `/tickets?q=${encodeURIComponent(q)}`;
}
