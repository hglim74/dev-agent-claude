import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCliAdapter } from '../../src/adapters/ai/index.js';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { SystemProcessTable } from '../../src/adapters/host/process-table.js';
import { SystemSpawner } from '../../src/adapters/process/spawn.js';
import { openDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  createProject,
  listActionItems,
  listMeetingMessages,
  type RepoDeps,
} from '../../src/db/repos/index.js';
import { EventBus, type AppEvent } from '../../src/events/bus.js';
import type { ModuleLogger } from '../../src/logging/index.js';
import { MeetingService } from '../../src/workflows/meeting-service.js';
import { getTestRoot } from '../harness/test-root.js';

// DEV-32: 가짜 claude 실제 프로세스로 발언 → run → 메시지 3건·action item 저장과 실패 규칙을 확인한다.

const fakeClaude = path.resolve(import.meta.dirname, '../fakes/bin/claude');
let n = 0;

const log: ModuleLogger = {
  fatal: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
};

function resultLine(extra: Record<string, unknown>): string {
  return `${JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: '00000000-0000-4000-8000-000000000001',
    num_turns: 1,
    total_cost_usd: 0.01,
    usage: { input_tokens: 10, output_tokens: 5 },
    ...extra,
  })}\n`;
}

interface Call {
  structured?: unknown;
  result?: string;
  writeFiles?: Record<string, string>;
}

async function setup(calls: Call[], opts: { snapshotDir?: boolean } = {}) {
  const dir = path.join(getTestRoot().root, `meeting-int-${++n}`);
  const project = path.join(dir, 'project');
  mkdirSync(project, { recursive: true });
  const scenarioCalls = calls.map((c, i) => {
    const file = `r${i}.jsonl`;
    writeFileSync(
      path.join(dir, file),
      resultLine({
        result: c.result ?? '',
        ...(c.structured !== undefined ? { structured_output: c.structured } : {}),
      }),
    );
    return { result: file, ...(c.writeFiles ? { writeFiles: c.writeFiles } : {}) };
  });
  const scenario = path.join(dir, 'scenario.json');
  writeFileSync(scenario, JSON.stringify({ calls: scenarioCalls }));
  const clock = new FakeClock(1000);
  const ai = new ClaudeCliAdapter({
    spawner: new SystemSpawner(new SystemProcessTable()),
    clock,
    command: fakeClaude,
    baseEnv: {
      PATH: process.env.PATH ?? '',
      HOME: dir,
      CLAUDE_FAKE_SCENARIO: scenario,
      CLAUDE_FAKE_LOG: path.join(dir, 'calls.jsonl'),
    },
    isRoot: false,
  });
  const h = openDb({ file: ':memory:' });
  await runMigrations(h);
  const repo: RepoDeps = { db: h.db, clock, ids: new SequentialIdGen() };
  const projectId = createProject(repo, {
    slug: 'shop',
    ticketPrefix: 'SHOP',
    name: 'Shop',
    stack: 'node',
    folderPath: project,
    status: 'active',
    createdVia: 'onboarding',
  }).id;
  const bus = new EventBus({ now: () => clock.now() });
  const events: AppEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const service = new MeetingService({
    repo,
    bus,
    ai,
    clock,
    log,
    logsRoot: path.join(dir, 'logs'),
    ...(opts.snapshotDir
      ? { snapshot: async (cwd: string) => readdirSync(cwd).sort().join('\n') }
      : {}),
  });
  return { service, repo, projectId, events, dir, project };
}

const SUMMARY = {
  decisions: [{ text: '결제 먼저', evidence: [1] }],
  openIssues: [],
  actionItems: [
    {
      title: '결제 오류 수정',
      description: '결제 실패 처리',
      suggestedType: 'issue',
      suggestedPriority: 'high',
      evidence: [1],
    },
  ],
};

describe('MeetingService + 가짜 claude [FR-MTG]', () => {
  it('발언 → 세 역할 순차 응답 → 메시지 3건 저장·SSE 이벤트', async () => {
    const s = await setup([
      { structured: { reply: '기획 의견' } },
      { structured: { reply: '개발 의견' } },
      { structured: { reply: '품질 의견' } },
    ]);
    const room = s.service.createRoom(s.projectId, { title: '결제', agenda: '의제' });
    const res = s.service.postMessage(room.id, { body: '결제를 어떻게 할까요?' });
    expect(res.queued).toBe(false);
    expect(res.replies).toHaveLength(3);
    await s.service.idle();

    const msgs = listMeetingMessages(s.repo, room.id, { limit: 50 }).items;
    expect(msgs.map((m) => m.speaker)).toEqual(['admin', 'planner', 'dev', 'qa']);
    expect(msgs.slice(1).map((m) => [m.status, m.body])).toEqual([
      ['done', '기획 의견'],
      ['done', '개발 의견'],
      ['done', '품질 의견'],
    ]);
    const types = s.events.map((e) => e.type);
    expect(types).toContain('meeting.message.created');
    expect(types.filter((t) => t === 'meeting.message.completed')).toHaveLength(3);
    expect(types).toContain('meeting.run.updated');
  });

  it('정리 run은 action item 후보를 저장한다', async () => {
    const s = await setup([
      { structured: { reply: 'a' } },
      { structured: { reply: 'b' } },
      { structured: { reply: 'c' } },
      { structured: SUMMARY },
    ]);
    const room = s.service.createRoom(s.projectId, { title: '결제', agenda: '' });
    s.service.postMessage(room.id, { body: '논의' });
    await s.service.idle();
    s.service.requestSummary(room.id);
    await s.service.idle();
    const items = listActionItems(s.repo, room.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: '결제 오류 수정', state: 'candidate' });
  });

  it('출력 형식 오류(본문 없음)는 자동 재시도 없이 해당 응답만 실패한다', async () => {
    const s = await setup([
      { structured: { reply: '기획 의견' } },
      { structured: {}, result: '' },
      { structured: { reply: '품질 의견' } },
    ]);
    const room = s.service.createRoom(s.projectId, { title: 't', agenda: '' });
    s.service.postMessage(room.id, { body: '질문' });
    await s.service.idle();
    const msgs = listMeetingMessages(s.repo, room.id, { limit: 50 }).items;
    const byRole = Object.fromEntries(msgs.map((m) => [m.speaker, m.status]));
    expect(byRole.planner).toBe('done');
    expect(byRole.dev).toBe('failed');
    const calls = readFileSync(path.join(s.dir, 'calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .filter((l) => l.includes('callIndex'));
    // 실패한 응답을 자동으로 다시 부르지 않는다: 세 번만 호출
    expect(calls.length).toBeLessThanOrEqual(3);
  });

  it('프로젝트 파일이 바뀌면 응답을 버리고 실패 처리한다', async () => {
    const s = await setup(
      [
        { structured: { reply: '기획 의견' }, writeFiles: { 'hack.txt': 'x' } },
        { structured: { reply: '개발 의견' } },
        { structured: { reply: '품질 의견' } },
      ],
      { snapshotDir: true },
    );
    const room = s.service.createRoom(s.projectId, { title: 't', agenda: '' });
    s.service.postMessage(room.id, { body: '질문' });
    await s.service.idle();
    const planner = listMeetingMessages(s.repo, room.id, { limit: 50 }).items.find(
      (m) => m.speaker === 'planner',
    );
    expect(planner?.status).toBe('failed');
    expect(planner?.body).not.toContain('기획 의견');
  });
});
