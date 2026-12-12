import { describe, expect, it } from 'vitest';
import { LinuxResourceProbe, parseLoadAvg1, parseMemAvailableGiB } from './probe-linux.js';

const MEMINFO =
  'MemTotal:       12582912 kB\nMemFree:          100000 kB\nMemAvailable:    3145728 kB\nSwapFree: 999 kB\n';

describe('probe-linux 파서', () => {
  it('MemAvailable만 읽는다(스왑·MemFree는 쓰지 않는다)', () => {
    expect(parseMemAvailableGiB(MEMINFO)).toBeCloseTo(3);
    expect(parseMemAvailableGiB('MemFree: 1 kB\n')).toBeNull();
  });
  it('loadavg의 첫 값을 읽고 형식이 틀리면 null', () => {
    expect(parseLoadAvg1('0.62 0.40 0.30 1/234 5678\n')).toBeCloseTo(0.62);
    expect(parseLoadAvg1('garbage')).toBeNull();
  });
});

describe('LinuxResourceProbe', () => {
  const ok = {
    readFile: (p: string) =>
      Promise.resolve(p.endsWith('meminfo') ? MEMINFO : '6.0 3.0 1.0 1/1 1\n'),
    statfs: (p: string) =>
      Promise.resolve(
        p === '/small' ? { bavail: 1000, bsize: 1e6 } : { bavail: 50000, bsize: 1e6 },
      ),
    cpuCount: () => 12,
  };
  it('부하는 1분 평균 ÷ 논리 CPU 수, 디스크는 경로 중 가장 작은 값', async () => {
    const r = await new LinuxResourceProbe(ok).read(['/big', '/small']);
    expect(r.memoryGiB).toBeCloseTo(3);
    expect(r.load).toBeCloseTo(0.5);
    expect(r.diskFreeGb).toBeCloseTo(1);
    expect(r.failed).toEqual([]);
  });
  it('EACCES 등 읽기 오류는 그 값만 null로 두고 failed에 남긴다', async () => {
    const eacces = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    const probe = new LinuxResourceProbe({
      ...ok,
      readFile: (p: string) =>
        p.endsWith('meminfo') ? Promise.reject(eacces) : Promise.resolve('0.1 0 0 1/1 1'),
    });
    const r = await probe.read(['/big']);
    expect(r.memoryGiB).toBeNull();
    expect(r.load).not.toBeNull();
    expect(r.failed).toEqual(['memory']);
  });
  it('statfs가 한 경로라도 실패하면 디스크 값은 null(작은 쪽을 놓칠 수 있으므로)', async () => {
    const probe = new LinuxResourceProbe({
      ...ok,
      statfs: (p: string) => (p === '/bad' ? Promise.reject(new Error('EIO')) : ok.statfs(p)),
    });
    const r = await probe.read(['/big', '/bad']);
    expect(r.diskFreeGb).toBeNull();
    expect(r.failed).toContain('disk');
  });
});
