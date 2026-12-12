import { describe, expect, it } from 'vitest';
import { selectPauseTargets, type PauseCandidate } from './pause-select.js';

function c(id: string, over: Partial<PauseCandidate> = {}): PauseCandidate {
  return {
    jobId: id,
    kind: 'implement',
    resource: 'ai',
    releaseTicket: false,
    stage: 'claude',
    priority: 'medium',
    startedAt: 0,
    promoted: false,
    protectedUntilAt: null,
    ...over,
  };
}

const sel = (list: PauseCandidate[], cause: Parameters<typeof selectPauseTargets>[1]['cause']) =>
  selectPauseTargets(list, { cause, now: 1000, runningAiBuild: list.length }).map((x) => x.jobId);

describe('정지 대상 선정 (19 7.1절)', () => {
  it('예: high A(40분), medium B(10분), medium C(3분)이면 C → B 순, A는 남긴다', () => {
    const A = c('A', { priority: 'high', startedAt: 100 });
    const B = c('B', { startedAt: 900 });
    const C = c('C', { startedAt: 980 });
    expect(sel([A, B, C], 'memory')).toEqual(['C']);
    expect(sel([A, B], 'memory')).toEqual(['B']);
    // A는 마지막 순위라 AI가 A뿐일 때(최소 1개 보장) 정지하지 않는다.
    expect(sel([A], 'memory')).toEqual([]);
  });
  it('AI 작업이 build·test 명령보다 먼저 정지 대상이다', () => {
    const ai = c('ai', { startedAt: 1 });
    const build = c('b', { kind: 'build', resource: 'build', stage: 'command', startedAt: 999 });
    const other = c('ai2', { startedAt: 2 });
    expect(sel([build, ai, other], 'load')).toEqual(['ai2']);
  });
  it('승격된 작업은 마지막 순위, 일반 작업이 먼저', () => {
    const p = c('p', { promoted: true, startedAt: 999 });
    const n = c('n', { startedAt: 1 });
    expect(sel([p, n], 'memory')).toEqual(['n']);
  });
  it('claude 실행 중인 것이 verifyCommand 단계보다 먼저', () => {
    const v = c('v', { stage: 'verify', startedAt: 999 });
    const cl = c('cl', { stage: 'claude', startedAt: 1 });
    expect(sel([v, cl], 'memory')).toEqual(['cl']);
  });
  it('우선순위가 낮은 것(low → urgent)이 먼저, 같으면 늦게 시작한 것이 먼저', () => {
    const lo = c('lo', { priority: 'low', startedAt: 1 });
    const hi = c('hi', { priority: 'urgent', startedAt: 999 });
    const md = c('md', { priority: 'medium', startedAt: 500 });
    expect(sel([hi, md, lo], 'memory')).toEqual(['lo']);
    const x = c('x', { startedAt: 10 });
    const y = c('y', { startedAt: 20 });
    expect(sel([x, y], 'memory')).toEqual(['y']);
  });
});

describe('정지 금지·보호·최소 1개 (19 7.1절·8.2절·8.3절)', () => {
  it.each(['merge', 'merge_sub', 'version', 'deploy', 'claude_init', 'import_claude_md'])(
    '%s 작업은 어떤 사유로도 정지하지 않는다',
    (kind) => {
      const list = [c('k', { kind, resource: 'ai' }), c('o', { startedAt: 5 }), c('o2')];
      for (const cause of ['memory', 'memory_emergency', 'disk'] as const) {
        expect(sel(list, cause)).not.toContain('k');
      }
    },
  );
  it('릴리즈 티켓의 build·test는 정지하지 않고 일반 build·test는 정지할 수 있다', () => {
    const rel = c('rel', {
      kind: 'build',
      resource: 'build',
      stage: 'command',
      releaseTicket: true,
    });
    const norm = c('norm', { kind: 'test', resource: 'build', stage: 'command' });
    expect(sel([rel, norm, c('ai1'), c('ai2')], 'disk')).not.toContain('rel');
    expect(sel([rel, norm, c('ai1'), c('ai2')], 'disk')).toContain('norm');
  });
  it('실행 중 AI가 1개뿐이면 메모리·부하로는 멈추지 않는다(비상·디스크는 예외)', () => {
    const only = [c('only')];
    expect(sel(only, 'memory')).toEqual([]);
    expect(sel(only, 'load')).toEqual([]);
    expect(sel(only, 'memory_emergency')).toEqual(['only']);
    expect(sel(only, 'disk')).toEqual(['only']);
  });
  it('AI 1개 + build 1개면 build만 정지할 수 있다', () => {
    const ai = c('ai');
    const b = c('b', { kind: 'build', resource: 'build', stage: 'command' });
    expect(sel([ai, b], 'memory')).toEqual(['b']); // AI는 1개뿐이라 남기고 명령만 멈춘다
  });
  it('재개 직후 보호 시간 안의 작업은 메모리·부하 정지에서 제외, 비상·디스크는 예외', () => {
    const prot = c('prot', { protectedUntilAt: 2000, startedAt: 999 });
    const a = c('a', { startedAt: 1 });
    const b = c('b', { startedAt: 2 });
    expect(sel([prot, a, b], 'memory')).toEqual(['b']);
    expect(sel([prot, a, b], 'disk')).toContain('prot');
    expect(sel([prot], 'memory_emergency')).toEqual(['prot']);
  });
  it('디스크는 후보 전부를 멈추고, 비상은 표본마다 1개, 메모리·부하는 1개', () => {
    const list = [c('a', { startedAt: 1 }), c('b', { startedAt: 2 }), c('c', { startedAt: 3 })];
    expect(sel(list, 'disk')).toEqual(['c', 'b', 'a']);
    expect(sel(list, 'memory_emergency')).toEqual(['c']);
    expect(sel(list, 'memory')).toHaveLength(1);
  });
});
