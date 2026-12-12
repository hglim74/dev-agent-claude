import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { ko } from '../messages/ko';
import { storeView } from './ticket-query';
import type { TicketView } from './ticket-query';

// [칸반|리스트] 전환. 필터·검색 질의는 그대로 가져간다(두 보기가 같은 조건 공유).
export function ViewSwitch(props: {
  current: TicketView;
  slug: string | null;
  params: URLSearchParams;
}): ReactNode {
  const base = props.slug ? `/p/${encodeURIComponent(props.slug)}` : '';
  // 정렬·검색 등은 칸반에서도 같은 질의 문자열에 둔다.
  const qs = props.params.toString();
  const to = (v: TicketView): string =>
    `${base}${v === 'list' ? '/tickets' : base ? '/board' : '/tickets/board'}${qs ? `?${qs}` : ''}`;
  return (
    <nav className="view-switch" aria-label={ko.tickets.viewSwitch}>
      {(['board', 'list'] as const).map((v) => (
        <Link
          key={v}
          to={to(v)}
          state={{ keepView: true }}
          className={`btn btn-small${props.current === v ? ' btn-primary' : ''}`}
          aria-current={props.current === v ? 'page' : undefined}
          onClick={() => storeView(v)}
        >
          {v === 'board' ? ko.tickets.board : ko.tickets.list}
        </Link>
      ))}
    </nav>
  );
}
