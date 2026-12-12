import { PERSONAS, PERSONA_IDS, SUBTASK_PERSONAS, type Persona } from '@devserver/shared';
import { loadPersonaInstruction, missingPersonaFiles } from '../../prompts/personas.js';

// 18 2·3절: 페르소나 카탈로그(식별자·표시 이름·분류·하위 티켓 지정 가능 여부·지시문).
// 목록은 코드에 고정한 값이며, 지시문은 `prompts/personas/<식별자>.md`에서 읽는다.

/** 프로젝트 추가 지침(`personas.<식별자>.instructions`) 길이 상한(18 7절). */
export const PERSONA_INSTRUCTION_MAX = 4000;

export interface PersonaCatalogEntry {
  id: Persona;
  label: string;
  category: (typeof PERSONAS)[Persona]['category'];
  assignableToSubtask: boolean;
  instruction: string;
}

/** FR-AGT-1: 12개 페르소나 전체. 지시문 파일이 없거나 비면 예외(서버 설치 오류). */
export function listPersonaCatalog(dir?: string): PersonaCatalogEntry[] {
  return PERSONA_IDS.map((id) => ({
    id,
    label: PERSONAS[id].label,
    category: PERSONAS[id].category,
    assignableToSubtask: PERSONAS[id].assignableToSubtask,
    instruction: loadPersonaInstruction(id, dir),
  }));
}

/** 하위 티켓에 지정 가능한 8개(18 4.2절). */
export function listSubtaskPersonas(): Array<{ id: Persona; label: string }> {
  return SUBTASK_PERSONAS.map((id) => ({ id, label: PERSONAS[id].label }));
}

/** 기동 점검(18 4.3절): 없거나 빈 지시문 파일 목록. 비어 있지 않으면 `ai_blocked`. */
export function personaStartupCheck(dir?: string): { ok: boolean; missing: Persona[] } {
  const missing = missingPersonaFiles(dir);
  return { ok: missing.length === 0, missing };
}

/** 프로젝트 추가 지침의 길이 검증(18 7절, V-6). */
export function validatePersonaInstruction(
  text: string,
): { ok: true } | { ok: false; reason: string } {
  return text.length <= PERSONA_INSTRUCTION_MAX
    ? { ok: true }
    : { ok: false, reason: `추가 지침은 ${PERSONA_INSTRUCTION_MAX}자 이하여야 합니다.` };
}

/** 유효 설정 값에서 페르소나의 추가 지침을 꺼낸다(프로젝트 값이 서버 값을 대체, 18 7절). 빈 값은 null. */
export function projectInstructionFor(
  values: Readonly<Record<string, unknown>>,
  persona: Persona,
): string | null {
  const v = values[`personas.${persona}.instructions`];
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}

export { personaLabel } from '../../prompts/personas.js';
