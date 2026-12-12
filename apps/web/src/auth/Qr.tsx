import qrcode from 'qrcode-generator';
import type { ReactNode } from 'react';

// `otpauth://` URI를 QR(SVG)로 그린다. 값은 서버가 만든 문자열이며 `dangerouslySetInnerHTML` 없이
// 모듈 배열을 직접 그려 CSP·XSS 걱정이 없다.
export function Qr(props: { value: string; label: string }): ReactNode {
  const qr = qrcode(0, 'M');
  qr.addData(props.value);
  qr.make();
  const n = qr.getModuleCount();
  const quiet = 4;
  const size = n + quiet * 2;
  const cells: ReactNode[] = [];
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (qr.isDark(r, c))
        cells.push(<rect key={`${r}-${c}`} x={c + quiet} y={r + quiet} width={1} height={1} />);
    }
  }
  return (
    <svg
      role="img"
      aria-label={props.label}
      viewBox={`0 0 ${size} ${size}`}
      className="qr"
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      <g fill="#000">{cells}</g>
    </svg>
  );
}
