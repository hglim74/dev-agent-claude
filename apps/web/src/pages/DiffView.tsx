import { useState } from 'react';
import type { ReactNode } from 'react';
import { ko } from '../messages/ko';
import { parsePatch, splitRows } from './spec-model';
import type { PatchLine, SpecDiffFile } from './spec-model';

// 13 5.14절·5.9절: diff는 폭 1024px 이상에서 좌우, 미만은 통합 보기. 파일별로 접는다.

const MARK = { add: '+', del: '−', ctx: ' ', hunk: '', meta: '' } as const;

function Line(props: { l: PatchLine; onPick?: (l: PatchLine) => void }): ReactNode {
  const { l } = props;
  if (l.kind === 'hunk' || l.kind === 'meta') {
    return <div className={`diff-line diff-${l.kind}`}>{l.text}</div>;
  }
  const no = l.newNo ?? l.oldNo;
  return (
    <div className={`diff-line diff-${l.kind}`}>
      <button
        type="button"
        className="diff-no"
        disabled={!props.onPick || l.newNo === null}
        onClick={() => props.onPick?.(l)}
        aria-label={`${ko.approval.commentOnLine} ${no ?? ''}`}
      >
        {no ?? ''}
      </button>
      <span className="diff-mark">{MARK[l.kind]}</span>
      <span className="diff-text">{l.text}</span>
    </div>
  );
}

export function DiffFileView(props: {
  file: SpecDiffFile;
  split?: boolean;
  /** 줄 번호를 눌러 코멘트를 시작한다(승인 화면) */
  onPickLine?: (path: string, l: PatchLine) => void;
  defaultOpen?: boolean;
}): ReactNode {
  const f = props.file;
  const [open, setOpen] = useState(props.defaultOpen ?? true);
  const lines = parsePatch(f.patch);
  const pick = props.onPickLine ? (l: PatchLine): void => props.onPickLine?.(f.path, l) : undefined;
  return (
    <section className="diff-file" aria-label={f.path}>
      <button
        type="button"
        className="diff-file-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> <code>{f.path}</code>
        {f.oldPath && f.oldPath !== f.path ? (
          <span className="muted"> ← {f.oldPath}</span>
        ) : null}{' '}
        <span className="muted">{ko.spec.lines(f.linesAdded, f.linesDeleted)}</span>
      </button>
      {open ? (
        lines.length === 0 ? (
          <p className="muted">{ko.spec.diffEmpty}</p>
        ) : props.split ? (
          <div className="diff-split">
            {splitRows(lines).map((r, i) => (
              <div className="diff-row" key={i}>
                <div className="diff-cell">{r.left ? <Line l={r.left} /> : null}</div>
                <div className="diff-cell">
                  {r.right ? <Line l={r.right} onPick={pick} /> : null}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="diff-unified">
            {lines.map((l, i) => (
              <Line key={i} l={l} onPick={pick} />
            ))}
          </div>
        )
      ) : null}
    </section>
  );
}

/** 폭에 따라 좌우/통합을 정하는 `split` 값의 초기 추정 */
export function useWideDefault(): boolean {
  return (
    typeof globalThis.matchMedia === 'function' &&
    globalThis.matchMedia('(min-width: 1024px)').matches
  );
}

export function DiffList(props: {
  files: SpecDiffFile[];
  onPickLine?: (path: string, l: PatchLine) => void;
}): ReactNode {
  const [split, setSplit] = useState(useWideDefault);
  if (props.files.length === 0) return <p className="muted">{ko.spec.diffEmpty}</p>;
  return (
    <div className="diff-list">
      <div className="diff-tools" role="group" aria-label={ko.spec.diffTitle}>
        <button
          type="button"
          className="btn btn-small"
          aria-pressed={!split}
          onClick={() => setSplit(false)}
        >
          {ko.spec.diffUnified}
        </button>{' '}
        <button
          type="button"
          className="btn btn-small"
          aria-pressed={split}
          onClick={() => setSplit(true)}
        >
          {ko.spec.diffSplit}
        </button>
      </div>
      {props.files.map((f) => (
        <DiffFileView
          key={f.path}
          file={f}
          split={split}
          {...(props.onPickLine ? { onPickLine: props.onPickLine } : {})}
        />
      ))}
    </div>
  );
}
