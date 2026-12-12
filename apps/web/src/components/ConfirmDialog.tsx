import type { ReactNode } from 'react';
import { Dialog } from './Dialog';

// 13 4절 5항: 되돌릴 수 없는 동작은 영향 수치를 보여 주고, 기본 포커스는 "닫기"다.
// 빨간 버튼은 "삭제"·"취소"·"출시 중단"에만 쓴다.
export function ConfirmDialog(props: {
  title: string;
  impact?: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  children?: ReactNode;
}): ReactNode {
  return (
    <Dialog
      title={props.title}
      onClose={props.onClose}
      description={props.impact}
      role={props.danger ? 'alertdialog' : 'dialog'}
      footer={
        <button
          type="button"
          className={props.danger ? 'btn btn-danger' : 'btn btn-primary'}
          disabled={props.busy}
          onClick={props.onConfirm}
        >
          {props.confirmLabel}
        </button>
      }
    >
      {props.children}
    </Dialog>
  );
}
