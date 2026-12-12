// TanStack Query 키. SSE 이벤트가 어떤 키를 갱신할지 한곳에서 정한다(9절).
export const qk = {
  session: ['session'] as const,
  projects: ['projects'] as const,
  inbox: ['inbox'] as const,
  notifications: ['notifications', 'unread'] as const,
  systemStatus: ['system', 'status'] as const,
};
