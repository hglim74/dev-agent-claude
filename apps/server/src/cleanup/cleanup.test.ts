import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FsDeleter, SystemDeleter } from '../adapters/host/delete.js';
import {
  FakeRootdClient,
  NoRootdClient,
  RootdUnavailableError,
  SocketRootdClient,
  validateRootdCommand,
} from '../adapters/host/rootd-client.js';
import { getTestRoot } from '../../test/harness/test-root.js';
import { inspectTree, isCanonicalPath, isInside, isP4File } from './fs-inspect.js';
import { mountsInside, parseMountPoints } from './mounts.js';
import { FakeOpenPaths, ProcOpenPaths } from './proc-open.js';
import { CleanupReserve, isDiskFullError } from './reserve.js';
import { describeRule } from './scan.js';
import { toItemDto, toRunDto } from './dto.js';

let n = 0;
const tmp = (): string => {
  const d = path.join(getTestRoot().root, `cleanup-unit-${++n}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

describe('fs-inspect', () => {
  it('P4 파일 이름 패턴', () => {
    for (const f of [
      'a.jks',
      'x.KEYSTORE',
      'c.p12',
      'd.pem',
      'e.key',
      'key.properties',
      '.env',
      '.env.prod',
      'adbkey',
      'adbkey.pub',
    ]) {
      expect(isP4File(f), f).toBe(true);
    }
    for (const f of ['a.txt', 'monkey.js', 'envfile', 'keys.md'])
      expect(isP4File(f), f).toBe(false);
  });

  it('크기·최신 수정 시각·P4·.git·링크(따라가지 않음)·하위 폴더 건너뛰기', async () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'sub', '.git'), { recursive: true });
    fs.writeFileSync(path.join(d, 'sub', 'a.bin'), '12345');
    fs.writeFileSync(path.join(d, 'sub', 'cert.pem'), '1');
    fs.writeFileSync(path.join(d, 'sub', 'cert2.pem'), '1');
    fs.symlinkSync('/etc', path.join(d, 'link'));
    fs.mkdirSync(path.join(d, 'skipme'));
    fs.writeFileSync(path.join(d, 'skipme', 'big'), 'xxxxxxxxxx');
    const t = await inspectTree(d, { skipNames: new Set(['skipme']) });
    expect(t.bytes).toBe(7);
    expect(t.files).toBe(4);
    expect(t.p4).toBe('sub/cert.pem');
    expect(t.hasGit).toBe(true);
    expect(t.crossDevice).toBe(false);
    expect(t.partial).toBe(false);
    // 단일 파일
    const f = await inspectTree(path.join(d, 'sub', 'cert.pem'));
    expect(f).toMatchObject({ bytes: 1, files: 1, p4: 'cert.pem' });
    const g = await inspectTree(path.join(d, 'sub', 'a.bin'));
    expect(g.p4).toBeNull();
  });

  it('마감 시각·항목 수 상한을 넘으면 partial', async () => {
    const d = tmp();
    for (let i = 0; i < 5; i++) fs.mkdirSync(path.join(d, `d${i}`));
    const late = await inspectTree(d, { deadlineAt: 1, now: () => 2 });
    expect(late.partial).toBe(true);
    const capped = await inspectTree(d, { maxEntries: 1 });
    expect(capped.partial).toBe(true);
  });

  it('isCanonicalPath·isInside', async () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'real'));
    fs.symlinkSync(path.join(d, 'real'), path.join(d, 'ln'));
    expect(await isCanonicalPath(path.join(d, 'real'))).toBe(true);
    expect(await isCanonicalPath(path.join(d, 'ln'))).toBe(false);
    expect(await isCanonicalPath(path.join(d, 'none'))).toBe(false);
    expect(isInside('/a/b', '/a/b')).toBe(true);
    expect(isInside('/a/b', '/a/b/c')).toBe(true);
    expect(isInside('/a/b', '/a/bc')).toBe(false);
    expect(isInside('/a/b', '/a')).toBe(false);
  });
});

describe('mountinfo', () => {
  it('마운트 지점을 읽고(8진수 이스케이프 포함) 항목 안의 것만 돌려준다', async () => {
    const text =
      '1 0 0:1 / / rw - ext4 a b\n2 1 0:2 / /home/u/my\\040dir rw - ext4 a b\n3 1 0:3 / /mnt/x rw - ext4 a b\nbad\n';
    expect(parseMountPoints(text)).toEqual(['/', '/home/u/my dir', '/mnt/x']);
    const d = tmp();
    const f = path.join(d, 'mountinfo');
    fs.writeFileSync(f, text);
    expect(await mountsInside(f, '/home/u')).toEqual(['/home/u/my dir']);
    expect(await mountsInside(f, '/home/u/my dir')).toEqual(['/home/u/my dir']);
    expect(await mountsInside(f, '/opt')).toEqual([]);
    expect(await mountsInside(path.join(d, 'none'), '/x')).toBeNull();
  });
});

describe('ProcOpenPaths', () => {
  it('cwd·exe·fd·maps가 항목 안을 가리키면 사용 중이다', async () => {
    const proc = tmp();
    const item = path.join(tmp(), 'item');
    fs.mkdirSync(item);
    const mk = (pid: number, comm: string): string => {
      const base = path.join(proc, String(pid));
      fs.mkdirSync(path.join(base, 'fd'), { recursive: true });
      fs.writeFileSync(path.join(base, 'comm'), `${comm}\n`);
      return base;
    };
    mk(1, 'idle');
    const a = mk(10, 'cwdproc');
    fs.symlinkSync(item, path.join(a, 'cwd'));
    const b = mk(11, 'exeproc');
    fs.symlinkSync(`${item}/bin/tool (deleted)`, path.join(b, 'exe'));
    const c = mk(12, 'fdproc');
    fs.symlinkSync(path.join(item, 'f'), path.join(c, 'fd', '3'));
    fs.symlinkSync('socket:[1]', path.join(c, 'fd', '4'));
    const m = mk(13, 'mapproc');
    fs.writeFileSync(path.join(m, 'maps'), `7f00-7f01 r-xp 0 08:01 5 ${item}/lib.so\nnoslash\n`);
    fs.mkdirSync(path.join(proc, 'self'));
    const probe = new ProcOpenPaths(proc);
    expect(await probe.inUse(path.join(item, 'nothing-here'))).toBeNull();
    const hit = await probe.inUse(item);
    expect(hit).not.toBeNull();
    // 각 경로별로 하나씩 확인
    fs.rmSync(path.join(proc, '10'), { recursive: true });
    expect((await probe.inUse(item))?.comm).toBe('exeproc');
    fs.rmSync(path.join(proc, '11'), { recursive: true });
    expect((await probe.inUse(item))?.comm).toBe('fdproc');
    fs.rmSync(path.join(proc, '12'), { recursive: true });
    expect(await probe.inUse(item)).toMatchObject({ comm: 'mapproc', pid: 13 });
    fs.rmSync(path.join(proc, '13'), { recursive: true });
    expect(await probe.inUse(item)).toBeNull();
    expect([...(await probe.runningComms())]).toEqual(['idle']);
    // /proc이 없으면 아무도 없다
    const none = new ProcOpenPaths(path.join(proc, 'nope'));
    expect(await none.inUse(item)).toBeNull();
    expect((await none.runningComms()).size).toBe(0);
  });

  it('FakeOpenPaths는 항목 안의 경로만 사용 중으로 본다', async () => {
    const f = new FakeOpenPaths();
    f.busy.set('/a/b/c', { comm: 'x', pid: 1 });
    expect(await f.inUse('/a/b')).toMatchObject({ pid: 1 });
    expect(await f.inUse('/a/b/c/d')).toBeNull();
  });
});

describe('삭제 어댑터', () => {
  it('SystemDeleter: 절대 경로만, 셸 없이 rm -rf', async () => {
    const d = tmp();
    const target = path.join(d, 'victim');
    fs.mkdirSync(path.join(target, 'x'), { recursive: true });
    fs.writeFileSync(path.join(target, 'x', 'f'), '1');
    const del = new SystemDeleter();
    expect(await del.remove('relative/path')).toMatchObject({ ok: false });
    expect(await del.remove('/')).toMatchObject({ ok: false });
    expect(await del.remove(`${d}/a\0b`)).toMatchObject({ ok: false });
    expect(await del.remove(target)).toEqual({ ok: true });
    expect(fs.existsSync(target)).toBe(false);
    // 없는 경로도 rm -rf는 성공
    expect(await del.remove(target)).toEqual({ ok: true });
  });

  it('FsDeleter: 실패 주입과 기록', async () => {
    const d = tmp();
    const a = path.join(d, 'a');
    fs.mkdirSync(a);
    const del = new FsDeleter();
    del.failFor.add(a);
    expect((await del.remove(a)).ok).toBe(false);
    del.failFor.clear();
    expect((await del.remove(a)).ok).toBe(true);
    expect(del.removed).toEqual([a]);
  });
});

describe('권한 도우미 클라이언트(20 6절)', () => {
  it('명령 인자를 검증한다(임의 인자·형식 위반 거부)', () => {
    expect(validateRootdCommand({ cmd: 'apt-clean' })).toBeNull();
    expect(validateRootdCommand({ cmd: 'open-paths', path: '/x' })).toBeNull();
    expect(validateRootdCommand({ cmd: 'open-paths', path: 'x' })).not.toBeNull();
    expect(validateRootdCommand({ cmd: 'open-paths', path: '/x\0' })).not.toBeNull();
    expect(
      validateRootdCommand({ cmd: 'docker-rm-image', id: `sha256:${'0'.repeat(64)}` }),
    ).toBeNull();
    expect(validateRootdCommand({ cmd: 'docker-rm-image', id: 'sha256:xyz' })).not.toBeNull();
    expect(validateRootdCommand({ cmd: 'docker-rm-volume', name: 'a_b-1.x' })).toBeNull();
    expect(validateRootdCommand({ cmd: 'docker-rm-volume', name: '-bad; rm' })).not.toBeNull();
    expect(validateRootdCommand({ cmd: 'snap-remove', name: 'core20', revision: '12' })).toBeNull();
    expect(
      validateRootdCommand({ cmd: 'snap-remove', name: 'core20', revision: '1;2' }),
    ).not.toBeNull();
    expect(
      validateRootdCommand({ cmd: 'snap-remove', name: 'Bad Name', revision: '1' }),
    ).not.toBeNull();
  });

  it('도우미가 없으면 NoRootdClient·소켓 없음 모두 not_installed/Unavailable', async () => {
    const no = new NoRootdClient();
    expect(await no.status()).toBe('not_installed');
    await expect(no.call()).rejects.toBeInstanceOf(RootdUnavailableError);
    const sock = new SocketRootdClient(path.join(tmp(), 'none.sock'), 500);
    expect(await sock.status()).toBe('not_installed');
    await expect(sock.call({ cmd: 'apt-clean' })).rejects.toBeInstanceOf(RootdUnavailableError);
    expect(await sock.call({ cmd: 'docker-rm-image', id: 'bad' })).toMatchObject({ ok: false });
  });

  it('소켓으로 한 줄 JSON을 주고받는다(정상·깨진 응답·무응답)', async () => {
    const dir = tmp();
    const file = path.join(dir, 'rootd.sock');
    let mode: 'ok' | 'garbage' | 'silent' = 'ok';
    const seen: string[] = [];
    const server = net.createServer((c) => {
      c.on('data', (d) => {
        seen.push(d.toString().trim());
        if (mode === 'ok') c.write(`${JSON.stringify({ ok: true, freedBytes: 7 })}\n`);
        else if (mode === 'garbage') c.write('not json\n');
      });
    });
    await new Promise<void>((r) => server.listen(file, r));
    try {
      const cli = new SocketRootdClient(file, 300);
      expect(await cli.call({ cmd: 'apt-clean' })).toEqual({ ok: true, freedBytes: 7 });
      expect(JSON.parse(seen[0]!)).toEqual({ cmd: 'apt-clean' });
      expect(await cli.status()).toBe('ok');
      mode = 'garbage';
      await expect(cli.call({ cmd: 'journal-vacuum' })).rejects.toBeInstanceOf(
        RootdUnavailableError,
      );
      expect(await cli.status()).toBe('error');
      mode = 'silent';
      await expect(cli.call({ cmd: 'tmp-clean' })).rejects.toThrow('응답 없음');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('FakeRootdClient: 호출 기록·사용 중 경로·검증 실패', async () => {
    const f = new FakeRootdClient();
    f.busyPaths.add('/data/x');
    expect(await f.call({ cmd: 'open-paths', path: '/data/x/y' })).toMatchObject({
      data: { inUse: true },
    });
    expect(await f.call({ cmd: 'open-paths', path: '/other' })).toMatchObject({
      data: { inUse: false },
    });
    expect(await f.call({ cmd: 'docker-rm-volume', name: '!' })).toMatchObject({ ok: false });
    expect(f.calls).toHaveLength(2);
    f.available = false;
    expect(await f.status()).toBe('not_installed');
    await expect(f.call({ cmd: 'apt-clean' })).rejects.toBeInstanceOf(RootdUnavailableError);
  });
});

describe('예약 파일·분류·DTO', () => {
  it('예약 파일을 만들고 지운다(없으면 만든다, 이미 있으면 그대로)', async () => {
    const d = tmp();
    const r = new CleanupReserve(d, 3000);
    expect(await r.exists()).toBe(false);
    expect(await r.ensure()).toBe(true);
    expect(fs.statSync(r.file).size).toBe(3000);
    expect(await r.ensure()).toBe(true);
    expect(await r.release()).toBe(true);
    expect(await r.release()).toBe(false);
    expect(await new CleanupReserve(d, 0).ensure()).toBe(true);
    expect(isDiskFullError({ code: 'SQLITE_FULL' })).toBe(true);
    expect(isDiskFullError({ code: 'ENOSPC' })).toBe(true);
    expect(isDiskFullError(new Error('x'))).toBe(false);
    expect(isDiskFullError(null)).toBe(false);
  });

  it('분류별 영향 문구와 삭제 가능 여부', () => {
    for (const rule of [
      'downloads',
      'large_file',
      'unregistered_build',
      'local_repo',
      'android_avd',
      'docker_image',
      'docker_volume',
      'snap_revision',
    ] as const) {
      expect(describeRule(rule)).toMatchObject({ removable: true });
      expect(describeRule(rule).impact.length).toBeGreaterThan(5);
    }
    expect(describeRule('docker_volume').impact).toContain('데이터가 사라질 수 있습니다');
    expect(describeRule('unremovable')).toMatchObject({ removable: false });
    expect(describeRule('A6')).toEqual({ removable: false, impact: '' });
  });

  it('DTO: 허용 목록 항목은 removable=true·영향 문구 없음', () => {
    const base = {
      id: 'i',
      runId: 'r',
      rule: 'A6',
      path: '/p',
      projectId: null,
      sizeBytes: 1,
      modifiedAt: null,
      inode: null,
      state: 'deleted',
      reason: null,
      renamedPath: null,
      approvedBy: null,
      approvedAt: null,
      createdAt: 1,
      updatedAt: 2,
    } as const;
    expect(toItemDto({ ...base })).toMatchObject({ removable: true, impact: '' });
    expect(toItemDto({ ...base, rule: 'unremovable', state: 'candidate' })).toMatchObject({
      removable: false,
    });
    expect('renamedPath' in toItemDto({ ...base })).toBe(false);
    expect(
      toRunDto({
        id: 'r',
        triggerKind: 'auto',
        autoDelete: 0,
        startFreeGb: 1,
        endFreeGb: null,
        targetGb: 20,
        freedBytes: 0,
        result: null,
        scannedAt: null,
        scanPartial: 1,
        startedAt: 1,
        endedAt: null,
      }),
    ).toMatchObject({ autoDelete: false, scanPartial: true });
  });
});
