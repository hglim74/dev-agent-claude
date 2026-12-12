import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { ko } from '../messages/ko';

// 13 11절 대화상자: 포커스를 가두고 Esc로 닫으며 닫은 뒤 원래 버튼으로 돌아간다.
// 모바일에서는 CSS가 하단 시트로 보여 준다(8.1절).

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export interface DialogProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** 기본 포커스(셀렉터). 없으면 "닫기" 버튼 */
  initialFocus?: string;
  /** 영향 수치 등 설명(aria-describedby) */
  description?: ReactNode;
  role?: 'dialog' | 'alertdialog';
}

export function Dialog(props: DialogProps): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descId = useId();
  const { onClose, initialFocus } = props;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const root = ref.current;
    if (root) {
      const target =
        (initialFocus ? root.querySelector<HTMLElement>(initialFocus) : null) ??
        root.querySelector<HTMLElement>('[data-dialog-close]') ??
        root.querySelector<HTMLElement>(FOCUSABLE);
      target?.focus();
    }
    return () => {
      if (opener && document.contains(opener)) opener.focus();
    };
  }, [initialFocus]);

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== 'Tab') return;
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="dialog-backdrop">
      <div
        ref={ref}
        className="dialog"
        role={props.role ?? 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={props.description ? descId : undefined}
        onKeyDown={onKeyDown}
      >
        <h2 id={titleId} className="dialog-title">
          {props.title}
        </h2>
        {props.description ? (
          <div id={descId} className="dialog-desc">
            {props.description}
          </div>
        ) : null}
        <div className="dialog-body">{props.children}</div>
        <div className="dialog-footer">
          <button type="button" className="btn" data-dialog-close onClick={onClose}>
            {ko.dialog.close}
          </button>
          {props.footer}
        </div>
      </div>
    </div>
  );
}
