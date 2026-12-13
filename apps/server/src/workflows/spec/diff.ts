// 06 6.2절: 줄 단위 diff. 서버는 통합(unified) patch와 줄 수를 만들고, 줄 안의 변경 강조·좌우 보기는 화면이 한다.

export type DiffOp = { t: 'eq' | 'add' | 'del'; line: string };

/** 비교할 칸 수(n×m)가 이 값을 넘으면 공통 앞뒤만 떼고 가운데는 통째 교체로 본다 */
const LCS_CELL_LIMIT = 4_000_000;

const splitLines = (s: string): string[] => {
  if (s === '') return [];
  const lines = s.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
};

export function diffLines(oldText: string, newText: string): DiffOp[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const out: DiffOp[] = a.slice(0, start).map((line) => ({ t: 'eq', line }));
  const ma = a.slice(start, endA);
  const mb = b.slice(start, endB);
  if (ma.length > 0 && mb.length > 0 && ma.length * mb.length <= LCS_CELL_LIMIT) {
    out.push(...lcsDiff(ma, mb));
  } else {
    for (const line of ma) out.push({ t: 'del', line });
    for (const line of mb) out.push({ t: 'add', line });
  }
  for (const line of a.slice(endA)) out.push({ t: 'eq', line });
  return out;
}

function lcsDiff(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  // dp[i][j] = a[i..], b[j..]의 LCS 길이(행 단위 Uint32Array)
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] =
        a[i] === b[j]
          ? (dp[i + 1]![j + 1] as number) + 1
          : Math.max(dp[i + 1]![j] as number, dp[i]![j + 1] as number);
    }
  }
  const out: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ t: 'eq', line: a[i] as string });
      i++;
      j++;
    } else if ((dp[i + 1]![j] as number) >= (dp[i]![j + 1] as number)) {
      out.push({ t: 'del', line: a[i++] as string });
    } else {
      out.push({ t: 'add', line: b[j++] as string });
    }
  }
  while (i < n) out.push({ t: 'del', line: a[i++] as string });
  while (j < m) out.push({ t: 'add', line: b[j++] as string });
  return out;
}

export function countChanges(ops: readonly DiffOp[]): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const o of ops) {
    if (o.t === 'add') added++;
    else if (o.t === 'del') deleted++;
  }
  return { added, deleted };
}

/** 통합 diff(문맥 3줄). 변경이 없으면 빈 문자열 */
export function unifiedPatch(
  oldPath: string | null,
  newPath: string,
  oldText: string,
  newText: string,
  context = 3,
): string {
  const ops = diffLines(oldText, newText);
  const changed = ops.map((o, i) => (o.t === 'eq' ? -1 : i)).filter((i) => i >= 0);
  if (changed.length === 0) return '';
  // 변경 주변 문맥 구간을 합쳐 hunk를 만든다.
  const ranges: Array<[number, number]> = [];
  for (const idx of changed) {
    const from = Math.max(0, idx - context);
    const to = Math.min(ops.length, idx + context + 1);
    const last = ranges[ranges.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else ranges.push([from, to]);
  }
  // 각 op 앞까지의 옛/새 줄 번호
  const oldAt: number[] = [];
  const newAt: number[] = [];
  let o = 0;
  let n = 0;
  for (const op of ops) {
    oldAt.push(o);
    newAt.push(n);
    if (op.t !== 'add') o++;
    if (op.t !== 'del') n++;
  }
  const lines = [`--- ${oldPath === null ? '/dev/null' : `a/${oldPath}`}`, `+++ b/${newPath}`];
  for (const [from, to] of ranges) {
    const slice = ops.slice(from, to);
    const oldCount = slice.filter((x) => x.t !== 'add').length;
    const newCount = slice.filter((x) => x.t !== 'del').length;
    const oldStart = oldCount === 0 ? oldAt[from]! : oldAt[from]! + 1;
    const newStart = newCount === 0 ? newAt[from]! : newAt[from]! + 1;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const x of slice) lines.push(`${x.t === 'eq' ? ' ' : x.t === 'add' ? '+' : '-'}${x.line}`);
  }
  return `${lines.join('\n')}\n`;
}
