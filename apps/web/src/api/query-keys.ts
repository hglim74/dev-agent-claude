// TanStack Query 키. SSE 이벤트가 어떤 키를 갱신할지 한곳에서 정한다(9절).
export const qk = {
  session: ['session'] as const,
  projects: ['projects'] as const,
  inbox: ['inbox'] as const,
  notifications: ['notifications', 'unread'] as const,
  tickets: ['tickets'] as const,
  ticketList: (q: string) => ['tickets', 'list', q] as const,
  ticketBoard: (q: string) => ['tickets', 'board', q] as const,
  ticket: (key: string) => ['tickets', 'detail', key] as const,
  ticketExtra: (key: string, what: string) => ['tickets', 'detail', key, what] as const,
  comments: (key: string) => ['comment', 'list', key] as const,
  meetings: (project: string) => ['meeting', 'list', project] as const,
  meeting: (project: string, id: string) => ['meeting', 'room', project, id] as const,
  meetingMessages: (project: string, id: string) => ['meeting', 'messages', project, id] as const,
  meetingSummary: (project: string, id: string) => ['meeting', 'summary', project, id] as const,
  systemStatus: ['system', 'status'] as const,
};
