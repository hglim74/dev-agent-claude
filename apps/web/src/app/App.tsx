import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { BrowserRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiClient } from '../api/client';
import { isApiError } from '../api/errors';
import type { EventSourceFactory } from '../api/sse';
import { SessionProvider } from '../auth/session';
import { ToastProvider } from '../components/Toast';
import { ProjectSelectionProvider } from './project-context';
import { AppRoutes } from './routes';

export function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        refetchOnWindowFocus: false,
        // 4xx(인증·검증·없음)는 다시 시도해도 같다.
        retry: (count, err) =>
          !(isApiError(err) && err.status >= 400 && err.status < 500) && count < 2,
      },
    },
  });
}

export interface AppProps {
  client?: ApiClient;
  queryClient?: QueryClient;
  /** 시험에서 라우터를 교체한다(MemoryRouter 등). */
  router?: (children: ReactNode) => ReactNode;
  createEventSource?: EventSourceFactory;
}

export function App(props: AppProps): ReactNode {
  const queryClient = useMemo(() => props.queryClient ?? makeQueryClient(), [props.queryClient]);
  const client = useMemo(() => props.client ?? new ApiClient(), [props.client]);
  const wrap = props.router ?? ((c: ReactNode) => <BrowserRouter>{c}</BrowserRouter>);
  return (
    <QueryClientProvider client={queryClient}>
      {wrap(
        <SessionProvider client={client}>
          <ToastProvider>
            <ProjectSelectionProvider>
              <AppRoutes createEventSource={props.createEventSource} />
            </ProjectSelectionProvider>
          </ToastProvider>
        </SessionProvider>,
      )}
    </QueryClientProvider>
  );
}
