import { useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isApiError } from '../api/errors';
import { qk } from '../api/query-keys';
import type { CancelPreview, TicketSummary } from '../api/types';
import { useSession } from '../auth/session';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ConflictNotice } from '../components/ConflictNotice';
import { Dialog } from '../components/Dialog';
import { ErrorState } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';

// 13 4절 5항·5.4절: 취소는 `cancel-preview`의 영향 수치를 보여 주고 확인받는다.
// 칸반의 취소 열 드롭·카드 메뉴·티켓 상세가 같은 창을 쓴다.

export function CancelFlow(props: {
  ticket: Pick<TicketSummary, 'key' | 'status' | 'waitingFor' | 'holdReason'>;
  onClose: () => void;
  onDone?: () => void;
}): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const key = props.ticket.key;
  const preview = useQuery({
    queryKey: ['tickets', 'cancel-preview', key],
    queryFn: () => client.get<CancelPreview>(`/tickets/${encodeURIComponent(key)}/cancel-preview`),
    gcTime: 0,
  });

  if (preview.isLoading) return null;
  if (preview.isError)
    return (
      <Dialog title={ko.tickets.cancelTitle} onClose={props.onClose}>
        <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
      </Dialog>
    );
  const p = preview.data;
  if (!p) return null;
  if (!p.cancelable) {
    return (
      <Dialog title={ko.tickets.cancelTitle} onClose={props.onClose}>
        <p role="alert">{p.blockReason ?? ko.tickets.cancelBlocked}</p>
      </Dialog>
    );
  }
  const branchCount = Array.isArray(p.branches) ? p.branches.length : Number(p.branches);

  const confirm = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await client.post(
        `/tickets/${encodeURIComponent(key)}/actions/cancel`,
        {
          expected: {
            status: props.ticket.status,
            waitingFor: props.ticket.waitingFor,
            holdReason: props.ticket.holdReason,
          },
        },
        { idempotency: true },
      );
      toast.success(ko.tickets.cancelDone(key));
      void qc.invalidateQueries({ queryKey: qk.tickets });
      props.onDone?.();
      props.onClose();
    } catch (e) {
      setError(e);
      void qc.invalidateQueries({ queryKey: qk.tickets });
    } finally {
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      title={`${key} ${ko.tickets.cancelTitle}`}
      impact={ko.tickets.cancelImpact(p.subtaskCount, branchCount, p.uncommittedCount)}
      confirmLabel={ko.tickets.cancelConfirm}
      danger
      busy={busy}
      onConfirm={() => void confirm()}
      onClose={props.onClose}
    >
      {isApiError(error) && error.isConflict ? (
        <ConflictNotice error={error} />
      ) : error ? (
        <ErrorState error={error} />
      ) : null}
    </ConfirmDialog>
  );
}
