// 12 1.5절: 목록 항목의 `etag` 필드는 `ETag` 헤더와 같은 값(따옴표 포함)이다.
// http 계층의 `makeEtag`와 같은 규칙을 workflows에서 쓰기 위한 사본(역방향 import 금지).
export function makeEtagValue(value: string | number): string {
  return `"${String(value).replace(/"/g, '')}"`;
}
