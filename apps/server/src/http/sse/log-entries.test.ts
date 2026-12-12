import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../../../test/harness/test-root.js';
import { MAX_ENTRY_CHARS, parsePlainLine, parseStreamLine } from './log-entries.js';
import { parseLogPositions } from './run-log.js';
import { readLinesFrom, tailStart } from './log-tail.js';

describe('parseStreamLine', () => {
  it('assistant 텍스트·도구 호출·도구 결과·시스템·결과를 항목으로 바꾼다', () => {
    const j = (o: unknown) => JSON.stringify(o);
    expect(
      parseStreamLine(
        j({
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: '숨김' },
              { type: 'text', text: '안녕' },
              { type: 'tool_use', name: 'Read', input: { file_path: '/a' } },
            ],
          },
        }),
        7,
      ),
    ).toEqual([
      { at: 7, kind: 'text', text: '안녕', toolName: null, truncated: false },
      { at: 7, kind: 'tool', text: '{"file_path":"/a"}', toolName: 'Read', truncated: false },
    ]);
    expect(
      parseStreamLine(
        j({
          type: 'user',
          message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'ok' }] }] },
        }),
        1,
      ),
    ).toMatchObject([{ kind: 'tool_result', text: 'ok' }]);
    expect(parseStreamLine(j({ type: 'system', subtype: 'init' }), 1)).toMatchObject([
      { kind: 'system', text: 'init' },
    ]);
    expect(
      parseStreamLine(j({ type: 'result', subtype: 'success', result: '완료' }), 1),
    ).toMatchObject([{ kind: 'system', text: 'success: 완료' }]);
    expect(parseStreamLine(j({ type: 'unknown' }), 1)).toEqual([]);
  });

  it('JSON이 아니면 output, 빈 줄은 무시, 8,000자 초과는 truncated', () => {
    expect(parseStreamLine('not json', 1)).toMatchObject([{ kind: 'output', text: 'not json' }]);
    expect(parseStreamLine('  ', 1)).toEqual([]);
    const [e] = parsePlainLine('x'.repeat(MAX_ENTRY_CHARS + 5), 'stderr', 1);
    expect(e?.text).toHaveLength(MAX_ENTRY_CHARS);
    expect(e?.truncated).toBe(true);
  });
});

describe('로그 위치', () => {
  it('parseLogPositions: 파일 수에 맞는 정수만 받는다', () => {
    expect(parseLogPositions('10.20', 2)).toEqual([10, 20]);
    expect(parseLogPositions('10', 2)).toEqual([10, 0]);
    expect(parseLogPositions('10', 1)).toEqual([10]);
    expect(parseLogPositions('1.2', 1)).toBeNull();
    expect(parseLogPositions('x', 1)).toBeNull();
    expect(parseLogPositions(undefined, 1)).toBeNull();
  });

  it('readLinesFrom·tailStart: 줄 경계 위치, 반쪽 줄 보류, 멀티바이트 안전', async () => {
    const dir = path.join(getTestRoot().root, 'logtail');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'a.log');
    fs.writeFileSync(f, '가나\nb\npar');
    const r1 = await readLinesFrom(f, 0, false);
    expect(r1.lines).toEqual([
      { text: '가나', end: 7 },
      { text: 'b', end: 9 },
    ]);
    expect(r1.position).toBe(9);
    const r2 = await readLinesFrom(f, r1.position, true);
    expect(r2.lines).toEqual([{ text: 'par', end: 12 }]);
    expect((await readLinesFrom(path.join(dir, 'none'), 0, true)).lines).toEqual([]);

    fs.writeFileSync(f, Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n') + '\n');
    expect(await tailStart(f, 3)).toBe(Buffer.byteLength('l0\nl1\nl2\nl3\nl4\nl5\nl6\n'));
    expect(await tailStart(f, 50)).toBe(0);
  });
});
