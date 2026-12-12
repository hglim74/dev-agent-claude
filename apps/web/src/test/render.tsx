import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { App } from '../app/App';
import { ApiClient } from '../api/client';
import type { EventSourceFactory, EventSourceLike } from '../api/sse';
import type { Handler } from './fake-api';
import { makeFakeFetch } from './fake-api';

export class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = [];
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  readonly listeners = new Map<string, ((ev: { data?: string; lastEventId?: string }) => void)[]>();
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, l: (ev: { data?: string; lastEventId?: string }) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), l]);
  }
  emit(type: string, data: unknown, id?: number): void {
    for (const l of this.listeners.get(type) ?? [])
      l({ data: JSON.stringify(data), lastEventId: id === undefined ? undefined : String(id) });
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
}

export const fakeEventSource: EventSourceFactory = (url) => new FakeEventSource(url);

export const SESSION = {
  user: { id: 'u1', username: 'admin', role: 'admin' as const },
  csrfToken: 'csrf-1',
  reauthUntil: null,
};

export const BASE_HANDLERS: Record<string, Handler> = {
  'GET /session': () => ({ body: SESSION }),
  'GET /projects': () => ({ body: { items: [{ id: 'p1', slug: 'shop', name: 'shop-app' }] } }),
  'GET /inbox': () => ({ body: { items: [], count: 2 } }),
  'GET /notifications': () => ({ body: { items: [], nextCursor: null, unreadCount: 3 } }),
  'GET /system/status': () => ({
    body: {
      dispatchPaused: false,
      aiBlocked: null,
      limit: null,
      resourcePaused: 0,
      disk: { freeBytes: 1, blocked: false },
    },
  }),
};

export function renderApp(
  path: string,
  handlers: Record<string, Handler> = {},
): {
  calls: ReturnType<typeof makeFakeFetch>['calls'];
  client: ApiClient;
  queryClient: QueryClient;
} {
  const { fetch, calls } = makeFakeFetch({ ...BASE_HANDLERS, ...handlers });
  const client = new ApiClient({ fetchImpl: fetch });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  FakeEventSource.instances = [];
  render(
    <App
      client={client}
      queryClient={queryClient}
      createEventSource={fakeEventSource}
      router={(c: ReactNode) => <MemoryRouter initialEntries={[path]}>{c}</MemoryRouter>}
    />,
  );
  return { calls, client, queryClient };
}
