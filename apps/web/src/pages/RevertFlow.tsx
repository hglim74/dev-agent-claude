import { useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { useSession } from '../auth/session';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ErrorState } from '../components/states';
import { useToast } from '../components/Toast';
import { ko } from '../messages/ko';

// 09 8절·12 8.3절: `done`인 개발 티켓의 "변경 되돌리기" — 이유를 받아 연관된 `issue` 티켓을 만든다.

interface BranchInfo {
  state: string;
  mergeCommitSha: string | null;
}

/** 머지 기록이 있는 `done` 티켓에서만 버튼을 보인다. */
export function RevertButton(props: { ticketKey: string }): ReactNode {
  const { client } = useSession();
  const [open, setOpen] = useState(false);
  const info = useQuery({
    queryKey: ['tickets', 'branch', props.ticketKey],
    queryFn: () => client.get<BranchInfo>(`/tickets/${encodeURIComponent(props.ticketKey)}/branch`),
    retry: false,
  });
  const sha = info.data?.mergeCommitSha ?? null;
  if (!sha) return null;
  return (
    <>
      <button type="button" className="btn" onClick={() => setOpen(true)}>
        {ko.ticketDetail.revert}
      </button>
      {open ? (
        <RevertDialog ticketKey={props.ticketKey} sha={sha} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function RevertDialog(props: { ticketKey: string; sha: string; onClose: () => void }): ReactNode {
  const { client } = useSession();
  const toast = useToast();
  const navigate = useNavigate();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const valid = reason.trim().length > 0 && reason.length <= 10_000;

  const confirm = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const t = await client.post<{ key: string }>(
        `/tickets/${encodeURIComponent(props.ticketKey)}/revert`,
        { mergeCommitSha: props.sha, reason: reason.trim() },
        { idempotency: true },
      );
      toast.success(ko.ticketDetail.revertDone(t.key));
      props.onClose();
      void navigate(`/t/${encodeURIComponent(t.key)}`);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      title={ko.ticketDetail.revertTitle}
      impact={ko.ticketDetail.revertIntro(props.sha.slice(0, 12))}
      confirmLabel={ko.ticketDetail.revertConfirm}
      busy={busy || !valid}
      onConfirm={() => void confirm()}
      onClose={props.onClose}
    >
      <label>
        {ko.ticketDetail.revertReason}
        <textarea
          value={reason}
          maxLength={10_000}
          rows={4}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      {error ? <ErrorState error={error} /> : null}
    </ConfirmDialog>
  );
}
