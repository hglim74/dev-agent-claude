import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { ko } from '../messages/ko';
import { onNeedRefresh, applyUpdate } from '../pwa';
import { DRAFT_FLUSH_EVENT } from './drafts';

// 13 7절: 새 버전이 설치되면 "새 버전이 있습니다 [새로고침]"만 보여 주고 자동 새로고침은 하지 않는다.
// 새로고침 전에 4절 7항의 임시 저장을 한다(`DRAFT_FLUSH_EVENT`를 듣는 폼이 저장).
export function UpdatePrompt(): ReactNode {
  const [needed, setNeeded] = useState(false);
  useEffect(() => onNeedRefresh(() => setNeeded(true)), []);
  if (!needed) return null;
  return (
    <div className="banner banner-update" role="status" aria-live="polite">
      <span>{ko.pwa.newVersion}</span>
      <button
        type="button"
        className="btn btn-small"
        onClick={() => {
          window.dispatchEvent(new Event(DRAFT_FLUSH_EVENT));
          void applyUpdate();
        }}
      >
        {ko.pwa.reload}
      </button>
    </div>
  );
}
