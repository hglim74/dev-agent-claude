import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

// 08 11절(FR-ENG-13): `plan.md`·`spec-plan.md`는 읽기 전용으로만 다룬다. 서버의 계획 원본은 DB(`plans`·`plan_items`)이고
// 이 파일들을 만들거나 고치거나 지우지 않으며 체크박스로 진행을 판정하지 않는다. AI가 바꿨는지 감지해 7.1절 7번으로 되돌린다.

export const LEGACY_PLAN_FILES = ['plan.md', 'spec-plan.md'] as const;

export interface PlanFileSnapshot {
  /** 파일별 SHA-256. 없으면 null */
  hashes: Record<string, string | null>;
}

/** 읽기 전용: 파일을 열어 해시만 계산한다(쓰기 API를 쓰지 않는다). */
export function snapshotLegacyPlans(dir: string): PlanFileSnapshot {
  const hashes: Record<string, string | null> = {};
  for (const name of LEGACY_PLAN_FILES) {
    const abs = path.join(dir, name);
    hashes[name] = existsSync(abs)
      ? createHash('sha256').update(readFileSync(abs)).digest('hex')
      : null;
  }
  return { hashes };
}

/** run 전후 스냅샷을 비교해 AI가 만들거나 고치거나 지운 파일 이름을 돌려 준다. */
export function changedLegacyPlans(before: PlanFileSnapshot, after: PlanFileSnapshot): string[] {
  return LEGACY_PLAN_FILES.filter((n) => before.hashes[n] !== after.hashes[n]);
}

/** 첨부·설명으로 받은 plan.md의 체크리스트에서 아직 하지 않은 `- [ ]` 항목만 뽑는다(`- [x]`는 제외). */
export function pendingChecklistItems(markdown: string): string[] {
  const out: string[] = [];
  for (const line of markdown.split('\n')) {
    const m = /^\s*[-*]\s+\[ \]\s+(.*\S)\s*$/.exec(line);
    if (m) out.push(m[1] as string);
  }
  return out;
}

/** 체크리스트가 하나라도 있으면(`- [ ]`·`- [x]`) `impl_plan` 프롬프트에 붙일 추가 지시문 */
export const PLAN_MD_CHECKLIST_INSTRUCTION =
  '체크리스트가 있으면 `- [ ]` 항목만 계획에 반영하고 `- [x]`는 제외한다.';

export function hasChecklist(markdown: string): boolean {
  return /^\s*[-*]\s+\[[ xX]\]\s+/m.test(markdown);
}
