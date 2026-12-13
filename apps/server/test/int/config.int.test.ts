import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { openDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  clearSetting,
  createProject,
  createTicket,
  setSetting,
  type RepoDeps,
} from '../../src/db/repos/index.js';
import {
  loadEffectiveSettings,
  parseSnapshot,
  proposeLayerChange,
  snapshotEffective,
  ticketChainIds,
} from '../../src/config/effective.js';
import { getTestRoot } from '../harness/test-root.js';

async function setup() {
  const h = openDb({ file: ':memory:' });
  await runMigrations(h);
  const deps: RepoDeps = { db: h.db, clock: new FakeClock(), ids: new SequentialIdGen() };
  const ctx = { dataRoot: path.join(getTestRoot().root, 'cfg-int', 'data'), homeDir: os.homedir() };
  const project = createProject(deps, {
    slug: 'alpha',
    ticketPrefix: 'ALP',
    name: 'Alpha',
    stack: 'node',
    folderPath: '/work/alpha',
    createdVia: 'onboarding',
  });
  const parent = createTicket(deps, {
    projectId: project.id,
    type: 'issue',
    title: '상위',
    origin: 'admin',
  });
  const child = createTicket(deps, {
    projectId: project.id,
    type: 'subtask',
    title: '하위',
    origin: 'plan',
    parentId: parent.id,
    planOrder: 1,
  });
  return { h, deps, ctx, project, parent, child };
}

describe('유효 설정 계산(DB) [FR-PRJ-5]', () => {
  it('전역→프로젝트→상위 티켓→하위 티켓 순으로 병합하고 행 삭제로 상속에 복귀한다', async () => {
    const { deps, ctx, project, parent, child } = await setup();
    setSetting(deps, { scope: 'global' }, 'maxTurns.step', 25);
    setSetting(deps, { scope: 'project', projectId: project.id }, 'maxTurns.step', 40);
    setSetting(deps, { scope: 'ticket', ticketId: parent.id }, 'maxRetries', 5);
    setSetting(deps, { scope: 'ticket', ticketId: child.id }, 'model', 'sonnet');

    expect(ticketChainIds(deps, child.id)).toEqual([parent.id, child.id]);
    const eff = loadEffectiveSettings(deps, ctx, {
      projectId: project.id,
      ticketId: child.id,
    });
    expect(eff.values['maxTurns.step']).toBe(40);
    expect(eff.sources['maxTurns.step']).toBe('project');
    expect(eff.values['maxRetries']).toBe(5);
    expect(eff.sources['maxRetries']).toBe('ticket');
    expect(eff.values['model']).toBe('sonnet');

    clearSetting(deps, { scope: 'project', projectId: project.id }, 'maxTurns.step');
    const eff2 = loadEffectiveSettings(deps, ctx, { projectId: project.id });
    expect(eff2.values['maxTurns.step']).toBe(25);
    expect(eff2.sources['maxTurns.step']).toBe('global');
  });

  it('DB에 잘못 들어간 티켓 계층의 비허용 키는 유효 값에 반영하지 않는다', async () => {
    const { deps, ctx, project, parent } = await setup();
    setSetting(deps, { scope: 'ticket', ticketId: parent.id }, 'permissionStrategy', 'allowed');
    const eff = loadEffectiveSettings(deps, ctx, { projectId: project.id, ticketId: parent.id });
    expect(eff.values['permissionStrategy']).toBe('bypass');
  });

  it('스냅샷은 직렬화 후 같은 값으로 복원되고 이후 설정 변경에 영향받지 않는다', async () => {
    const { deps, ctx, project } = await setup();
    setSetting(deps, { scope: 'project', projectId: project.id }, 'maxRetries', 7);
    const eff = loadEffectiveSettings(deps, ctx, { projectId: project.id });
    const snap = snapshotEffective(eff);
    setSetting(deps, { scope: 'project', projectId: project.id }, 'maxRetries', 1);
    const restored = parseSnapshot(snap);
    expect(restored.values['maxRetries']).toBe(7);
    expect(restored.sources['maxRetries']).toBe('project');
    expect(loadEffectiveSettings(deps, ctx, { projectId: project.id }).values['maxRetries']).toBe(
      1,
    );
    expect(snapshotEffective(restored)).toBe(snap);
  });
});

describe('설정 변경 검사 [FR-PRJ-5]', () => {
  it('유효한 변경은 통과하고 병합 결과를 돌려준다', async () => {
    const { deps, ctx, project } = await setup();
    const r = proposeLayerChange(
      deps,
      ctx,
      'project',
      { projectId: project.id },
      {
        'maxTurns.step': 40,
      },
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.effective.values['maxTurns.step']).toBe(40);
  });

  it('전역 자원 임계값이 순서를 어기면 전체를 거부한다', async () => {
    const { deps, ctx } = await setup();
    const r = proposeLayerChange(
      deps,
      ctx,
      'global',
      {},
      {
        'resources.memory.pauseGiB': 5,
        maxRetries: 3,
      },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.map((i) => i.key)).toContain('resources.memory');
  });

  it('티켓 계층에 비허용 키는 거부한다', async () => {
    const { deps, ctx, project, parent } = await setup();
    const r = proposeLayerChange(
      deps,
      ctx,
      'ticket',
      { projectId: project.id, ticketId: parent.id },
      { 'maxSteps.impl': 10 },
    );
    expect(r.ok).toBe(false);
  });

  it('allowedRoots에 dataRoot 상위를 넣으면 거부한다', async () => {
    const { deps, ctx } = await setup();
    const r = proposeLayerChange(
      deps,
      ctx,
      'global',
      {},
      {
        allowedRoots: [path.dirname(ctx.dataRoot)],
        projectsRoot: path.dirname(ctx.dataRoot),
      },
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.some((i) => i.key === 'allowedRoots')).toBe(true);
  });

  it('상속 복귀(null)로 인해 다중 키 조건이 깨지면 거부한다', async () => {
    const { deps, ctx } = await setup();
    // 저장된 전역 값: resumeGb 6→20 대신 startGb 를 올려 정합 유지
    setSetting(deps, { scope: 'global' }, 'cleanup.startGb', 30);
    setSetting(deps, { scope: 'global' }, 'cleanup.targetGb', 40);
    setSetting(deps, { scope: 'global' }, 'resources.disk.resumeGb', 25);
    const r = proposeLayerChange(deps, ctx, 'global', {}, { 'cleanup.startGb': null });
    expect(r.ok).toBe(false); // resumeGb(25) < startGb(15, 기본값) 위반
  });
});
