// 실서비스 확인 ACC-WF-1 (17 4절): 시험 전용 private 저장소에 "/hello 응답 추가" 요구를
// 실제 `claude`·`gh`로 신규 개발 티켓(spec→승인→계획→구현→가이드→머지)으로 끝까지 돌린다.
// 사람이 실행한다: LIVE_REPO=<owner/repo> LIVE_CONFIRM=yes npm run test:live
// 안전장치: LIVE_CONFIRM=yes 없이는 건너뛰고, 데이터 루트는 /tmp 아래 새 폴더이며 끝나면 지운다.
// 시험 저장소의 삭제는 사람이 한다(기본은 삭제하지 않고 안내만 한다).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCliAdapter } from '../../src/adapters/ai/index.js';
import { SystemClock } from '../../src/adapters/host/clock.js';
import { UlidGen } from '../../src/adapters/host/id-gen.js';
import { SystemProcessTable } from '../../src/adapters/host/process-table.js';
import { SystemSpawner } from '../../src/adapters/process/spawn.js';
import type { ServerEnv } from '../../src/config/index.js';
import { createProject, getTicket, listComments, type RepoDeps } from '../../src/db/repos/index.js';
import { createAdminAccount } from '../../src/http/auth/account.js';
import { totpCode } from '../../src/http/auth/totp.js';
import { startServer } from '../../src/main.js';

const REPO = process.env.LIVE_REPO ?? '';
const CONFIRM = process.env.LIVE_CONFIRM === 'yes';
const ORIGIN = 'https://dev.example.test';
const HOST = 'dev.example.test';
const PASSWORD = 'live-test-password-9';
const MAX_WAIT_MS = Number(process.env.LIVE_MAX_MINUTES ?? '45') * 60_000;

const tool = (cmd: string): boolean =>
  spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0;
const ghAuthed = (): boolean =>
  spawnSync('gh', ['auth', 'status'], { encoding: 'utf8' }).status === 0;

/** 사전 점검: 하나라도 빠지면 이유를 담은 오류로 멈춘다(실제 호출 전). */
export function preflight(): string[] {
  const problems: string[] = [];
  if (!/^[\w.-]+\/[\w.-]+$/.test(REPO)) problems.push('LIVE_REPO=<owner/repo> 형식이 필요합니다.');
  if (!tool('claude')) problems.push('`claude` CLI를 찾을 수 없습니다.');
  if (!tool('gh')) problems.push('`gh` CLI를 찾을 수 없습니다.');
  else if (!ghAuthed()) problems.push('`gh auth login`이 필요합니다.');
  if (!tool('git')) problems.push('`git`을 찾을 수 없습니다.');
  return problems;
}

describe.skipIf(!CONFIRM)('실서비스 ACC-WF-1: 신규 개발 티켓이 done까지 (시험 저장소 대상)', () => {
  it('요구 티켓 → spec 승인 → 구현·가이드 → 머지 → done, 승인 전 구현 run 0건', async () => {
    const problems = preflight();
    expect(problems, problems.join('\n')).toEqual([]);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devserver-live-'));
    try {
      const dir = path.join(root, 'proj');
      const clone = spawnSync('gh', ['repo', 'clone', REPO, dir], { encoding: 'utf8' });
      expect(clone.status, clone.stderr).toBe(0);

      const env: ServerEnv = {
        PORT: 8720,
        DATA_ROOT: path.join(root, 'data'),
        PUBLIC_ORIGIN: ORIGIN,
        CLIENT_IP_HEADER: 'x-forwarded-for',
        LOG_LEVEL: 'info',
        SESSION_SECRET: Buffer.alloc(32, 7).toString('base64'),
        VAPID_PUBLIC_KEY: 'pub',
        VAPID_PRIVATE_KEY: 'priv',
        VAPID_SUBJECT: 'mailto:live@example.invalid',
        SYSTEM_REPO_PATH: path.join(root, 'sys'),
      };
      const clock = new SystemClock();
      const ai = new ClaudeCliAdapter({
        spawner: new SystemSpawner(new SystemProcessTable()),
        clock,
        baseEnv: { PATH: process.env.PATH ?? '', HOME: os.homedir() },
        isRoot: process.getuid?.() === 0,
      });
      const s = await startServer({
        env,
        port: 0,
        clock,
        dbFile: path.join(root, 'live.db'),
        watchdogMs: null,
        masterKey: Buffer.alloc(32, 9),
        milestone: 'M2',
        ai,
        homeDir: path.join(root, 'home'),
        releaseDir: path.join(root, 'home', 'apps', 'devserver'),
      });
      try {
        const repo: RepoDeps = { db: s.db.db, clock, ids: new UlidGen(clock) };
        await createAdminAccount(repo, { username: 'admin', password: PASSWORD });
        const project = createProject(repo, {
          slug: 'live',
          ticketPrefix: 'LIVE',
          name: 'Live',
          stack: 'node',
          folderPath: dir,
          status: 'active',
          createdVia: 'onboarding',
        });

        const cookies = new Map<string, string>();
        let csrf = '';
        const call = async (method: string, url: string, payload?: unknown) => {
          const headers: Record<string, string> = {
            host: HOST,
            'x-forwarded-for': '10.0.0.1',
            'user-agent': 'live',
            'idempotency-key': crypto.randomUUID(),
          };
          if (cookies.size > 0)
            headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
          if (method !== 'GET') headers.origin = ORIGIN;
          if (csrf) headers['x-csrf-token'] = csrf;
          const res = await s.app.inject({
            method: method as 'GET',
            url: `/api/v1${url}`,
            headers,
            payload: payload as object | undefined,
          });
          const raw = res.headers['set-cookie'];
          for (const ck of Array.isArray(raw) ? raw : raw ? [raw] : []) {
            const [pair = ''] = ck.split(';');
            const i = pair.indexOf('=');
            cookies.set(pair.slice(0, i), pair.slice(i + 1));
          }
          return res;
        };
        const l = (
          await call('POST', '/auth/login', { username: 'admin', password: PASSWORD })
        ).json<{
          challengeToken: string;
        }>();
        const secret = (
          await call('POST', '/auth/totp/enroll', { challengeToken: l.challengeToken })
        ).json<{ secret: string }>().secret;
        const v = await call('POST', '/auth/totp/verify', {
          challengeToken: l.challengeToken,
          code: totpCode(secret, clock.now()),
        });
        csrf = v.json<{ csrfToken: string }>().csrfToken;

        const created = await call('POST', `/projects/${project.id}/tickets`, {
          type: 'new_dev',
          title: '/hello 응답 추가',
          description: '`GET /hello`가 `hello`를 돌려주는 작은 기능을 추가한다.',
        });
        expect(created.statusCode, created.body).toBeLessThan(300);
        const ticketId = created.json<{ id: string }>().id;

        const implRuns = (): number =>
          (
            s.db.sqlite
              .prepare(
                "SELECT COUNT(*) AS n FROM jobs WHERE ticket_id = ? AND kind IN ('implement','guide')",
              )
              .get(ticketId) as { n: number }
          ).n;

        const deadline = Date.now() + MAX_WAIT_MS;
        let approved = false;
        for (;;) {
          const t = getTicket(repo, ticketId);
          if (t?.status === 'done') break;
          if (!approved && t?.status === 'spec_approval') {
            // 승인 전에는 구현 run이 하나도 없어야 한다.
            expect(implRuns()).toBe(0);
            const ap = s.db.sqlite
              .prepare(
                "SELECT id, commit_sha FROM approvals WHERE ticket_id = ? AND state = 'pending'",
              )
              .get(ticketId) as { id: string; commit_sha: string } | undefined;
            if (ap) {
              const ok = await call('POST', `/approvals/${ap.id}/approve`, {
                commitSha: ap.commit_sha,
              });
              expect(ok.statusCode, ok.body).toBe(200);
              approved = true;
            }
          }
          if (t?.waitingFor === 'action' || t?.waitingFor === 'answer') {
            const last = listComments(repo, ticketId)
              .slice(-3)
              .map((c) => c.body);
            throw new Error(
              `사람 개입이 필요해 멈췄습니다(${t.status}/${t.waitingFor}): ${last.join(' | ')}`,
            );
          }
          if (Date.now() > deadline) throw new Error(`시간 초과: 상태 ${t?.status}`);
          await new Promise((r) => setTimeout(r, 5_000));
        }

        expect(approved).toBe(true);
        expect(getTicket(repo, ticketId)?.resolution).toBe('completed');
        // 머지 결과: 기본 브랜치의 가이드 문서(터미널 접속 없이 완료)
        const pull = spawnSync('git', ['pull', '--ff-only'], { cwd: dir, encoding: 'utf8' });
        expect(pull.status, pull.stderr).toBe(0);
        expect(fs.existsSync(path.join(dir, 'docs', 'install.md'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'docs', 'usage.md'))).toBe(true);
      } finally {
        await s.stop();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      console.warn(`시험 저장소 ${REPO}는 사람이 삭제합니다(예: gh repo delete ${REPO}).`);
    }
  });
});
