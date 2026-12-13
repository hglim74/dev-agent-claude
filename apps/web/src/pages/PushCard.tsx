import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isApiError } from '../api/errors';
import type { PushSubscriptionItem } from '../api/types';
import { useSession } from '../auth/session';
import { ErrorState } from '../components/states';
import { useToast } from '../components/Toast';
import {
  PUSH_ID_KEY,
  currentBrowserSubscription,
  disablePush,
  enablePush,
  pushSupport,
  readPushEnv,
} from '../lib/push';
import { ko } from '../messages/ko';
import { TimeText, useNow } from './common';

// 13 5.17·7절: 이 기기의 푸시 켜기·끄기와 구독 기기 목록. 권한은 스위치를 눌렀을 때만 묻는다.

const l = ko.push;

export function PushCard(): ReactNode {
  const { client } = useSession();
  const qc = useQueryClient();
  const toast = useToast();
  const now = useNow();
  const support = pushSupport(readPushEnv());
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const subs = useQuery({
    queryKey: ['push', 'subscriptions'],
    queryFn: () => client.get<{ items: PushSubscriptionItem[] }>('/push/subscriptions'),
  });

  useEffect(() => {
    let alive = true;
    if (support !== 'ok') return;
    void currentBrowserSubscription()
      .then((s) => alive && setOn(s !== null))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [support]);

  const refresh = (): void => void qc.invalidateQueries({ queryKey: ['push'] });

  const toggle = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      if (on) {
        await disablePush(client);
        setOn(false);
        toast.success(l.disabled);
      } else {
        const r = await enablePush(client);
        if (r === 'enabled') {
          setOn(true);
          toast.success(l.enabled);
        } else
          setNote(r === 'denied' ? l.denied : r === 'unavailable' ? l.unavailable : l.unsupported);
      }
      refresh();
    } catch (e) {
      setNote(e instanceof Error ? e.message : ko.states.networkError);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string): Promise<void> => {
    try {
      await client.delete(`/push/subscriptions/${encodeURIComponent(id)}`);
      if (localStorage.getItem(PUSH_ID_KEY) === id) {
        await disablePush(client);
        setOn(false);
      }
      refresh();
    } catch (e) {
      if (!(isApiError(e) && e.status === 404)) setNote(e instanceof Error ? e.message : '');
      else refresh();
    }
  };

  return (
    <section className="card push-card" aria-labelledby="push-title">
      <h2 id="push-title">{l.title}</h2>
      {support === 'ios_install' ? <p className="notice">{l.iosInstall}</p> : null}
      {support === 'unsupported' ? <p className="notice">{l.unsupported}</p> : null}
      {support === 'ok' ? (
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            checked={on}
            disabled={busy}
            onChange={() => void toggle()}
          />{' '}
          <span>{on ? l.on : l.off}</span>
        </label>
      ) : null}
      {note ? (
        <p className="field-error" role="alert">
          {note}
        </p>
      ) : null}
      <h3>{l.devices}</h3>
      {subs.isError ? (
        <ErrorState error={subs.error} onRetry={() => void subs.refetch()} />
      ) : (subs.data?.items.length ?? 0) === 0 ? (
        <p className="muted">{l.noDevices}</p>
      ) : (
        <ul className="plain">
          {subs.data!.items.map((s) => (
            <li key={s.id}>
              <strong>{s.deviceLabel ?? '—'}</strong>{' '}
              <span className="muted">
                {l.lastSuccess}{' '}
                {s.lastSuccessAt === null ? l.never : <TimeText at={s.lastSuccessAt} now={now} />}
              </span>{' '}
              <button type="button" className="btn btn-small" onClick={() => void remove(s.id)}>
                {l.remove}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
