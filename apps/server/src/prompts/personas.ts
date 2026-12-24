import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MEETING_PERSONA_IDS,
  PERSONAS,
  PERSONA_IDS,
  type MeetingPersona,
  type Persona,
} from '@devserver/shared';

// 18 4.3·6.1절: 페르소나 지시문은 `prompts/personas/<식별자>.md`의 고정 문자열이다(치환하지 않음).
// 12개 중 하나라도 없거나 비어 있으면 티켓 실패가 아니라 서버 설치 오류(`ai_blocked`, 08 7.4절)다.

const DEFAULT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'personas');

export function personaLabel(id: Persona): string {
  return PERSONAS[id].label;
}

export function loadPersonaInstruction(
  id: Persona | MeetingPersona,
  dir: string = DEFAULT_DIR,
): string {
  const file = path.join(dir, `${id}.md`);
  if (!existsSync(file)) throw new Error(`페르소나 지시문 파일이 없습니다: ${id}.md`);
  const text = readFileSync(file, 'utf8').trim();
  if (text === '') throw new Error(`페르소나 지시문 파일이 비어 있습니다: ${id}.md`);
  return text;
}

/** 없거나 빈 파일인 식별자 목록(기동 점검·`ai_blocked` 판정용). */
export function missingPersonaFiles(dir: string = DEFAULT_DIR): Persona[] {
  return PERSONA_IDS.filter((id) => {
    try {
      loadPersonaInstruction(id, dir);
      return false;
    } catch {
      return true;
    }
  });
}

/** 미팅 역할 지시문 중 없거나 빈 파일인 식별자(18 11.1절 기동 점검). 티켓 작업 점검과 따로 둔다. */
export function missingMeetingPersonaFiles(dir: string = DEFAULT_DIR): MeetingPersona[] {
  return MEETING_PERSONA_IDS.filter((id) => {
    try {
      loadPersonaInstruction(id, dir);
      return false;
    } catch {
      return true;
    }
  });
}
