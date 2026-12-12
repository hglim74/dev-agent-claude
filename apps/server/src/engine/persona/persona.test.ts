import { describe, expect, it } from 'vitest';
import { buildClaudeArgs } from '../../adapters/ai/build-claude-args.js';
import { AI_JOB_KINDS, PERSONA_IDS, normalizeImplPlan } from '@devserver/shared';
import {
  PERSONA_INSTRUCTION_MAX,
  assignPersona,
  chooseSession,
  isStructuralSpecDoc,
  listPersonaCatalog,
  listSubtaskPersonas,
  personaStartupCheck,
  projectInstructionFor,
  roleChangeComment,
  startComment,
  unassignedRoleComment,
  validatePersonaInstruction,
} from './index.js';

describe('페르소나 카탈로그', () => {
  it('12개 전부 지시문과 함께 제공한다(FR-AGT-1)', () => {
    const cat = listPersonaCatalog();
    expect(cat.map((c) => c.id)).toEqual([...PERSONA_IDS]);
    expect(cat.every((c) => c.instruction.length > 0)).toBe(true);
    expect(listSubtaskPersonas()).toHaveLength(8);
    expect(personaStartupCheck()).toEqual({ ok: true, missing: [] });
  });
  it('추가 지침 4,000자 상한(V-6)', () => {
    expect(validatePersonaInstruction('x'.repeat(PERSONA_INSTRUCTION_MAX)).ok).toBe(true);
    expect(validatePersonaInstruction('x'.repeat(PERSONA_INSTRUCTION_MAX + 1)).ok).toBe(false);
    expect(
      projectInstructionFor({ 'personas.impl_backend.instructions': ' ' }, 'impl_backend'),
    ).toBeNull();
    expect(
      projectInstructionFor({ 'personas.impl_backend.instructions': 'a' }, 'impl_backend'),
    ).toBe('a');
  });
});

describe('페르소나 배정(18 4.1절)', () => {
  it('모든 AI 작업 종류는 빈 값 없이 배정된다(V-1)', () => {
    for (const k of AI_JOB_KINDS) expect(PERSONA_IDS).toContain(assignPersona(k));
  });
  it('표의 행을 따른다', () => {
    expect(assignPersona('claude_init')).toBe('tech_writer');
    expect(assignPersona('import_claude_md')).toBe('tech_writer');
    expect(assignPersona('analyze')).toBe('requirements_analyst');
    expect(assignPersona('spec_plan')).toBe('spec_writer');
    expect(assignPersona('spec_cross_check')).toBe('reviewer_tester');
    expect(assignPersona('spec_optimize')).toBe('tech_writer');
    expect(assignPersona('impl_plan')).toBe('architect');
    expect(assignPersona('guide')).toBe('tech_writer');
    expect(assignPersona('failure_analysis')).toBe('release_engineer');
  });
  it('spec_doc: 구조 문서는 architect, 그 밖은 spec_writer', () => {
    expect(assignPersona('spec_doc', { docPath: 'spec/design/08-agent-engine.md' })).toBe(
      'architect',
    );
    expect(assignPersona('spec_doc', { docPath: 'spec/02-architecture.md' })).toBe('architect');
    expect(assignPersona('spec_doc', { docPath: 'spec/requirements/03-projects.md' })).toBe(
      'spec_writer',
    );
    expect(assignPersona('spec_doc')).toBe('spec_writer');
    expect(isStructuralSpecDoc('./spec/design/x.md')).toBe(true);
  });
  it('implement: 하위 티켓 역할, 없거나 틀리면 impl_general', () => {
    expect(assignPersona('implement', { ticketPersona: 'impl_database' })).toBe('impl_database');
    expect(assignPersona('implement', { ticketPersona: 'architect' })).toBe('impl_general');
    expect(assignPersona('implement', { ticketPersona: null })).toBe('impl_general');
    expect(assignPersona('implement', { ticketPersona: 'devops' })).toBe('impl_general');
  });
  it('틀린 role 계획 결과는 impl_general + 코멘트 문구(V-2·V-3)', () => {
    const r = normalizeImplPlan({
      items: [
        { seq: 1, title: 'a', detail: 'd', dependsOn: [], role: 'devops' },
        { seq: 2, title: 'b', detail: 'd', dependsOn: [] },
        { seq: 3, title: 'c', detail: 'd', dependsOn: [], role: 'impl_network' },
      ],
    } as never);
    expect(r.items.map((i) => i.persona)).toEqual(['impl_general', 'impl_general', 'impl_network']);
    expect(unassignedRoleComment(r.unassignedRoleCount)).toBe(
      '역할 미지정 항목 2개를 구현(공통)으로 배정',
    );
    expect(unassignedRoleComment(0)).toBeNull();
  });
  it('코멘트 문구', () => {
    expect(startComment('impl_backend', 1, 3)).toBe('구현 BE가 작업을 시작합니다. (시도 1/3)');
    expect(roleChangeComment('impl_backend', 'impl_database')).toBe(
      '역할 변경: 구현 BE → 구현 DB (관리자)',
    );
  });
});

describe('세션 선택(18 4.4·5절)', () => {
  const c = (id: string, persona: never, jobId: string, resumable = true) => ({
    id,
    persona,
    jobId,
    resumable,
  });
  it('같은 역할이면 이어하기, 역할이 바뀌면 새 세션', () => {
    expect(
      chooseSession({
        kind: 'implement',
        jobId: 'j',
        persona: 'impl_backend',
        candidates: [c('s1', 'impl_backend' as never, 'j')],
      }),
    ).toEqual({ mode: 'resume', sessionId: 's1' });
    expect(
      chooseSession({
        kind: 'implement',
        jobId: 'j',
        persona: 'impl_database',
        candidates: [c('s1', 'impl_backend' as never, 'j')],
      }),
    ).toEqual({ mode: 'new', reason: 'role_changed' });
    expect(
      chooseSession({ kind: 'implement', jobId: 'j', persona: 'impl_backend', candidates: [] }),
    ).toEqual({ mode: 'new', reason: 'none' });
  });
  it('검토 작업은 다른 작업의 세션을 쓰지 않는다(V-5)', () => {
    const cands = [
      c('w', 'tech_writer' as never, 'jobGuide'),
      c('x', 'reviewer_tester' as never, 'jobOld'),
    ];
    expect(
      chooseSession({
        kind: 'spec_optimize',
        jobId: 'jobOpt',
        persona: 'tech_writer',
        candidates: cands,
      }),
    ).toEqual({ mode: 'new', reason: 'review_separation' });
    expect(
      chooseSession({
        kind: 'spec_cross_check',
        jobId: 'jobOld',
        persona: 'reviewer_tester',
        candidates: cands,
      }),
    ).toEqual({ mode: 'resume', sessionId: 'x' });
  });
});

describe('권한 불변(FR-AGT-10, TS-AGT)', () => {
  it('12개 페르소나가 같은 claude 인자 배열을 만든다(V-8)', () => {
    const sid = '11111111-2222-4333-8444-555555555555';
    const build = () =>
      buildClaudeArgs({
        sessionId: sid,
        resume: false,
        permissionStrategy: 'auto',
        maxTurns: 30,
        isRoot: false,
      }).args;
    const snaps = PERSONA_IDS.map(() => JSON.stringify(build()));
    expect(new Set(snaps).size).toBe(1);
    expect(snaps[0]).not.toMatch(/persona|--agent|--append-system-prompt|--system-prompt/);
  });
});
