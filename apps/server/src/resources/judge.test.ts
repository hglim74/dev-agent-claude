import { describe, expect, it } from 'vitest';
import { ResourceJudge, type JudgeInput } from './judge.js';
import type { ResourceReading } from './probe-linux.js';
import { DEFAULT_THRESHOLDS } from './thresholds.js';

// 17 2.2절 "자원 판정": 임계값 바로 위·아래 표본 2건씩, 연속 횟수, 측정 실패 시 연속 횟수 0.

function reading(over: Partial<ResourceReading> = {}): ResourceReading {
  return {
    memoryGiB: 8,
    load: 0.3,
    loadAvg1: 3.6,
    cpuCount: 12,
    diskFreeGb: 50,
    failed: [],
    ...over,
  };
}

function input(r: Partial<ResourceReading> = {}, o: Partial<JudgeInput> = {}): JudgeInput {
  return { reading: reading(r), recentStarts: 0, diskBlocked: false, ...o };
}

const judge = (): ResourceJudge => new ResourceJudge(() => DEFAULT_THRESHOLDS);

describe('배정 조건 (19 6.1절)', () => {
  it('E ≥ 3.0 경계: 3.0은 허용, 2.99는 불허', () => {
    expect(judge().ingest(input({ memoryGiB: 3.0 })).assignOk).toBe(true);
    expect(judge().ingest(input({ memoryGiB: 2.99 })).assignOk).toBe(false);
  });
  it('L < 0.75 경계: 0.74 허용, 0.75 불허', () => {
    expect(judge().ingest(input({ load: 0.74 })).assignOk).toBe(true);
    expect(judge().ingest(input({ load: 0.75 })).assignOk).toBe(false);
  });
  it('D ≥ 5GB 경계: 5 허용, 4.99 불허', () => {
    expect(judge().ingest(input({ diskFreeGb: 5 })).assignOk).toBe(true);
    expect(judge().ingest(input({ diskFreeGb: 4.99 })).assignOk).toBe(false);
  });
  it('막 시작한 AI run·빌드 1개당 1.5GiB를 뺀 유효 가용 메모리 E로 판정한다', () => {
    const j = judge().ingest(input({ memoryGiB: 5 }, { recentStarts: 1 }));
    expect(j.effectiveGiB).toBeCloseTo(3.5);
    expect(j.assignOk).toBe(true);
    const k = judge().ingest(input({ memoryGiB: 5 }, { recentStarts: 2 }));
    expect(k.effectiveGiB).toBeCloseTo(2);
    expect(k.assignOk).toBe(false);
  });
  it('모르는 값(읽기 실패)은 만족으로 보지 않는다', () => {
    expect(judge().ingest(input({ load: null })).assignOk).toBe(false);
    expect(judge().ingest(input({ memoryGiB: null })).assignOk).toBe(false);
    expect(judge().ingest(input({ diskFreeGb: null })).assignOk).toBe(false);
  });
});

describe('일시정지 조건 (19 6.1절·7.1절)', () => {
  it('메모리 M < 1.5GiB는 연속 3회(15초)째에 정지, 1.5GiB 이상이면 연속이 끊긴다', () => {
    const j = judge();
    expect(j.ingest(input({ memoryGiB: 1.49 })).pause).toBeNull();
    expect(j.ingest(input({ memoryGiB: 1.49 })).pause).toBeNull();
    const third = j.ingest(input({ memoryGiB: 1.49 }));
    expect(third.pause).toEqual({ cause: 'memory', value: 1.49, threshold: 1.5 });
    const k = judge();
    k.ingest(input({ memoryGiB: 1.49 }));
    k.ingest(input({ memoryGiB: 1.49 }));
    k.ingest(input({ memoryGiB: 1.5 })); // 경계: 1.5는 정지 조건이 아니다
    expect(k.ingest(input({ memoryGiB: 1.49 })).pause).toBeNull();
    expect(k.streaks().memPause).toBe(1);
  });
  it('부하 L > 1.5는 연속 12회(60초)째에 정지, 1.5 이하는 아니다', () => {
    const j = judge();
    for (let i = 0; i < 11; i++) expect(j.ingest(input({ load: 1.51 })).pause).toBeNull();
    expect(j.ingest(input({ load: 1.51 })).pause?.cause).toBe('load');
    const k = judge();
    for (let i = 0; i < 20; i++) expect(k.ingest(input({ load: 1.5 })).pause).toBeNull();
  });
  it('비상: M < 0.75GiB는 표본 1회로 정지, 0.75는 아니다', () => {
    expect(judge().ingest(input({ memoryGiB: 0.74 })).pause?.cause).toBe('memory_emergency');
    expect(judge().ingest(input({ memoryGiB: 0.75 })).pause).toBeNull();
  });
  it('디스크 D < 2GB는 표본 1회로 정지, 2GB는 아니다', () => {
    expect(judge().ingest(input({ diskFreeGb: 1.99 })).pause?.cause).toBe('disk');
    expect(judge().ingest(input({ diskFreeGb: 2 })).pause).toBeNull();
  });
  it('여러 사유가 겹치면 디스크 > 비상 > 메모리 > 부하 순으로 보고한다', () => {
    const j = judge().ingest(input({ memoryGiB: 0.5, diskFreeGb: 1 }));
    expect(j.pause?.cause).toBe('disk');
    expect(judge().ingest(input({ memoryGiB: 0.5 })).pause?.cause).toBe('memory_emergency');
  });
});

describe('재개 조건 (19 6.1절)', () => {
  const good = { memoryGiB: 4.0, load: 0.59, diskFreeGb: 6 };
  it('E ≥ 4.0·L < 0.6이 연속 12회, D ≥ 6GB이면 재개 가능', () => {
    const j = judge();
    for (let i = 0; i < 11; i++) expect(j.ingest(input(good)).resumeOk).toBe(false);
    expect(j.ingest(input(good)).resumeOk).toBe(true);
  });
  it('경계 바로 아래 표본 하나로 연속이 끊긴다(3.99 / 0.6 / 5.99)', () => {
    for (const bad of [{ memoryGiB: 3.99 }, { load: 0.6 }, { diskFreeGb: 5.99 }]) {
      const j = judge();
      for (let i = 0; i < 12; i++) j.ingest(input(good));
      expect(j.ingest(input({ ...good, ...bad })).resumeOk).toBe(false);
    }
  });
  it('정지와 재개 기준 사이(M=2.5GiB)를 5분 유지해도 정지도 재개도 없다(ACC-RES-2)', () => {
    const j = judge();
    for (let i = 0; i < 60; i++) {
      const r = j.ingest(input({ memoryGiB: 2.5 }));
      expect(r.pause).toBeNull();
      expect(r.resumeOk).toBe(false);
    }
  });
  it('유효 가용 메모리 E로 재개를 판정한다(막 시작한 작업의 몫을 뺀다)', () => {
    const j = judge();
    let last = j.ingest(input({ ...good, memoryGiB: 5 }, { recentStarts: 1 }));
    for (let i = 0; i < 12; i++)
      last = j.ingest(input({ ...good, memoryGiB: 5 }, { recentStarts: 1 }));
    expect(last.resumeOk).toBe(false); // E = 3.5 < 4.0
  });
});

describe('측정 실패 (ERR-RES-7)', () => {
  it('읽기에 실패한 표본은 모든 연속 횟수를 0으로 돌린다', () => {
    const j = judge();
    j.ingest(input({ memoryGiB: 1.2 }));
    j.ingest(input({ memoryGiB: 1.2 }));
    j.ingest(input({ memoryGiB: 1.2, load: null, failed: ['load'] }));
    expect(j.streaks()).toEqual({ memPause: 0, loadPause: 0, memResume: 0, loadResume: 0 });
    expect(j.ingest(input({ memoryGiB: 1.2 })).pause).toBeNull(); // 다시 1회부터
  });
  it('EACCES로 메모리만 못 읽으면 재개 연속 횟수도 0이 된다', () => {
    const j = judge();
    for (let i = 0; i < 11; i++) j.ingest(input({ memoryGiB: 8, load: 0.1 }));
    j.ingest(input({ memoryGiB: null }));
    expect(j.ingest(input({ memoryGiB: 8, load: 0.1 })).resumeOk).toBe(false);
  });
});

describe('disk_blocked (19 6.1절)', () => {
  it('5GB 미만이면 켜고, 6GB 이상에서 끄며, 사이에서는 유지한다', () => {
    const j = judge();
    expect(j.ingest(input({ diskFreeGb: 4.9 })).diskBlocked).toBe(true);
    expect(j.ingest(input({ diskFreeGb: 5.5 }, { diskBlocked: true })).diskBlocked).toBe(true);
    expect(j.ingest(input({ diskFreeGb: 5.5 }, { diskBlocked: false })).diskBlocked).toBe(false);
    expect(j.ingest(input({ diskFreeGb: 6 }, { diskBlocked: true })).diskBlocked).toBe(false);
  });
  it('디스크를 못 읽으면 직전 값을 유지한다', () => {
    expect(judge().ingest(input({ diskFreeGb: null }, { diskBlocked: true })).diskBlocked).toBe(
      true,
    );
  });
});
