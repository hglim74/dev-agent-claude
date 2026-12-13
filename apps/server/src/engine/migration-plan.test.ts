import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeLockProbe, ScriptLockManager, SCRIPT_LOCK_RELPATHS } from './script-lock.js';
import { getTestRoot } from '../../test/harness/test-root.js';
import { analyzeMigration } from './migration-plan.js';

// Step 49(15 9절, W3-3): 전환 이관 제안(읽기 전용)과 스크립트 락 중 중복 배정 0건(RT-7 자동화분).

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(getTestRoot().root, 'mig-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function put(root: string, rel: string, text: string, mtimeSec?: number): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  if (mtimeSec !== undefined) fs.utimesSync(abs, mtimeSec, mtimeSec);
}
function snapshot(root: string): string {
  const h = createHash('sha256');
  const walk = (d: string): void => {
    for (const e of fs
      .readdirSync(d, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else
        h.update(p)
          .update(fs.readFileSync(p))
          .update(String(fs.statSync(p).mtimeMs));
    }
  };
  walk(root);
  return h.digest('hex');
}

describe('analyzeMigration (15 9.3절)', () => {
  it('open은 수정 시각 순(FIFO)으로, close는 이관하지 않고, 파일은 바꾸지 않는다', () => {
    const r = tmp();
    put(r, 'task/open/b.md', '# 두번째 요구\n본문', 2000);
    put(r, 'task/open/a.md', '# 첫번째 요구\n본문', 1000);
    put(r, 'task/close/c.md', '# 끝난 요구', 500);
    put(r, 'decisions.md', '# 의사결정 기록\n');
    const before = snapshot(r);
    const p = analyzeMigration(r);
    expect(p.suggestions.map((s) => s.title)).toEqual(['첫번째 요구', '두번째 요구']);
    expect(p.suggestions[0]?.attachments).toEqual(['task/open/a.md']);
    expect(p.tasks.closeCount).toBe(1);
    expect(p.decisionsMdExists).toBe(true);
    expect(snapshot(r)).toBe(before);
  });

  it('in-progress + 미완료 plan.md는 - [ ] 항목만 담고, 3개 이하면 스크립트로 끝내기를 권한다', () => {
    const r = tmp();
    put(r, 'task/in-progress/req.md', '# 결제 기능\n');
    put(r, 'plan.md', '- [x] Step 1: 완료\n- [ ] Step 2: 남음\n- [ ] Step 3: 남음2\n');
    const p = analyzeMigration(r);
    const s = p.suggestions[0];
    expect(s?.kind).toBe('task_in_progress');
    expect(s?.pendingItems).toEqual(['Step 2: 남음', 'Step 3: 남음2']);
    expect(s?.attachments).toEqual(['task/in-progress/req.md', 'plan.md']);
    expect(s?.preferFinishWithScript).toBe(true);
    expect(p.planMd).toEqual({ exists: true, done: 1, open: 2 });
  });

  it('4개 이상 남으면 끝내기를 권하지 않고, 요구 문서 없이 plan.md만 있어도 제안한다', () => {
    const r = tmp();
    put(r, 'plan.md', '# 계획\n' + [1, 2, 3, 4].map((n) => `- [ ] Step ${n}: x`).join('\n'));
    const s = analyzeMigration(r).suggestions[0];
    expect(s?.preferFinishWithScript).toBe(false);
    expect(s?.pendingItems).toHaveLength(4);
  });

  it('미완료 spec-plan.md는 enhancement 제안, 링크 파일은 따라가지 않으며 in-progress 둘 이상은 경고', () => {
    const r = tmp();
    put(r, 'spec-plan.md', '- [ ] Step 1: 문서 A\n- [x] Step 2: 문서 B\n');
    put(r, 'task/in-progress/x.md', '# x');
    put(r, 'task/in-progress/y.md', '# y');
    const outside = tmp();
    put(outside, 'secret.md', '# 비밀');
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(r, 'task/in-progress/link.md'));
    const p = analyzeMigration(r);
    const spec = p.suggestions.find((s) => s.kind === 'spec_plan');
    expect(spec?.suggestedType).toBe('enhancement');
    expect(spec?.pendingItems).toEqual(['Step 1: 문서 A']);
    expect(p.tasks.inProgress.map((f) => f.path)).not.toContain('task/in-progress/link.md');
    expect(p.warnings).toHaveLength(1);
  });

  it('아무 파일이 없으면 빈 제안', () => {
    const p = analyzeMigration(tmp());
    expect(p.suggestions).toEqual([]);
    expect(p.planMd.exists).toBe(false);
  });
});

describe('스크립트 락 중 중복 배정 0건 (RT-7 자동화분, PR-3)', () => {
  it('외부 스크립트가 락을 잡은 동안은 배정하지 않고, 놓으면 배정하며, 락 파일을 만들지 않는다', async () => {
    const r = tmp();
    const probe = new FakeLockProbe();
    const lock = path.join(r, SCRIPT_LOCK_RELPATHS[0]);
    const mgr = new ScriptLockManager({
      probe,
      holder: { hold: async () => ({ release: () => undefined }) },
    });
    // 파일 없음(PR-5): 막지 못하지만 파일도 만들지 않는다.
    expect(mgr.externalBusy('p1', r)).toBe(false);
    expect(fs.existsSync(path.join(r, '.claude-plan-logs'))).toBe(false);
    probe.states.set(lock, 'busy');
    let assigned = 0;
    for (let i = 0; i < 5; i++) if (!mgr.externalBusy('p1', r)) assigned++;
    expect(assigned).toBe(0);
    expect(mgr.isExternalBusy('p1')).toBe(true);
    probe.states.set(lock, 'free');
    expect(mgr.externalBusy('p1', r)).toBe(false);
    expect(mgr.isExternalBusy('p1')).toBe(false);
  });
});
