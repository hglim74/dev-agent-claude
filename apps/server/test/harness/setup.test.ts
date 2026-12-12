import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { assertNotOperational } from './system-repo.js';
import { isLoopbackHost, targetHost } from './net-guard.js';
import { sanitizeEnv } from './env-guard.js';
import { getTestRoot } from './test-root.js';

describe('NB-1 loopback 외 소켓 차단', () => {
  it('외부 주소 연결 시도는 예외', () => {
    const s = new net.Socket();
    expect(() => s.connect(80, '93.184.216.34')).toThrow(/NB-1/);
    expect(() => s.connect({ port: 80, host: 'example.com' })).toThrow(/NB-1/);
    s.destroy();
  });

  it('loopback·unix 소켓은 허용 대상', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('10.0.0.1')).toBe(false);
    expect(targetHost(['/tmp/x.sock'])).toBeNull();
    expect(targetHost([{ path: '/tmp/x.sock' }])).toBeNull();
    expect(targetHost([8080])).toBe('localhost');
  });

  it('loopback 서버에는 연결된다(PORT=0)', async () => {
    const server = net.createServer((c) => c.end('ok'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as net.AddressInfo;
    const data = await new Promise<string>((resolve, reject) => {
      const c = net.connect(port, '127.0.0.1');
      c.on('data', (d) => resolve(String(d)));
      c.on('error', reject);
    });
    expect(data).toBe('ok');
    await new Promise((r) => server.close(r));
  });
});

describe('NB-2 환경', () => {
  it('HOME은 시험 루트 아래, 자격 증명 변수는 없음', () => {
    const { root } = getTestRoot();
    expect(process.env.HOME?.startsWith(root + path.sep)).toBe(true);
    expect(os.homedir().startsWith(root)).toBe(true);
    for (const k of Object.keys(process.env)) {
      if (k === 'CLAUDE_FAKE_SCENARIO') continue;
      expect(k).not.toMatch(/^(ANTHROPIC_|CLAUDE_|SLACK_)/);
    }
    expect(process.env.GH_TOKEN).toBeUndefined();
    expect(process.env.PORT).toBe('0');
  });

  it('sanitizeEnv는 CLAUDE_FAKE_SCENARIO만 남긴다', () => {
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: 'x',
      CLAUDE_CODE_X: 'y',
      CLAUDE_FAKE_SCENARIO: '{}',
      GH_TOKEN: 't',
      SLACK_BOT_TOKEN: 's',
      KEEP_ME: '1',
    };
    const removed = sanitizeEnv(env, '/tmp/h');
    expect(removed.sort()).toEqual([
      'ANTHROPIC_API_KEY',
      'CLAUDE_CODE_X',
      'GH_TOKEN',
      'SLACK_BOT_TOKEN',
    ]);
    expect(env.CLAUDE_FAKE_SCENARIO).toBe('{}');
    expect(env.KEEP_ME).toBe('1');
    expect(env.HOME).toBe('/tmp/h');
  });
});

describe('NB-5 삭제·이동 가드', () => {
  it('홈 폴더 경로를 삭제 대상으로 넣으면 예외', async () => {
    const realHome = getTestRoot().realHome;
    await expect(fsp.rm(realHome, { recursive: true, force: true })).rejects.toThrow(/NB-5/);
    expect(() => fs.rmSync(path.join(realHome, 'x'), { force: true })).toThrow(/NB-5/);
    expect(() => fs.unlinkSync('/etc/hostname-not-real')).toThrow(/NB-5/);
    expect(() =>
      fs.renameSync(path.join(getTestRoot().root, 'a'), '/tmp/devserver-outside'),
    ).toThrow(/NB-5/);
  });

  it('시험 루트 안에서는 삭제·이동 가능, 밖을 가리키는 링크도 링크만 삭제', async () => {
    const { root } = getTestRoot();
    const dir = path.join(root, 'work');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    fs.renameSync(path.join(dir, 'a.txt'), path.join(dir, 'b.txt'));
    await fsp.rm(path.join(dir, 'b.txt'));
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.rmSync(dir, { recursive: true });
  });

  it('rm 콜백 변형도 검사', () => {
    expect(() => fs.rm('/usr/share/nothing', () => undefined)).toThrow(/NB-5/);
  });
});

describe('NB-7 SYSTEM_REPO_PATH', () => {
  it('임시 Git 저장소이며 운영 경로와 겹치지 않음', () => {
    const repo = process.env.SYSTEM_REPO_PATH!;
    expect(repo.startsWith(getTestRoot().root + path.sep)).toBe(true);
    const head = execFileSync('git', ['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD'])
      .toString()
      .trim();
    expect(head).toBe('main');
  });

  it('운영 저장소와 같거나 그 안이면 중단', () => {
    const prod = '/home/hennylim/project/dev-agent-claude';
    expect(() => assertNotOperational(prod, [prod])).toThrow(/NB-7/);
    expect(() => assertNotOperational(path.join(prod, 'sub'), [prod])).toThrow(/NB-7/);
    expect(() => assertNotOperational('/tmp/devserver-test-x/repo', [prod])).not.toThrow();
  });
});
