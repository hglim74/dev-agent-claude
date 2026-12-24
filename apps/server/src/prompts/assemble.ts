import {
  MEETING_PERSONAS,
  type AiJobKind,
  type MeetingRole,
  type Persona,
} from '@devserver/shared';
import { loadPersonaInstruction, personaLabel } from './personas.js';
import { renderTemplate } from './render.js';
import {
  DECISIONS_EXISTING_LINE,
  DECISION_GUIDE_ASK,
  DECISION_GUIDE_AUTO,
  HEADER_TEMPLATE,
  IMPL_PLAN_EXTRA,
  INCIDENT_IMPL_PLAN_EXTRA,
  INCIDENT_INPUT_WARNING,
  KIND_BODIES,
  MEETING_HEADER_TEMPLATE,
  MEETING_REPLY_OUTPUT_GUIDE,
  MEETING_TRIGGER_TEMPLATE,
  OUTPUT_GUIDE,
  PROJECT_ROLE_TEMPLATE,
  RESUME_PORT_LINE,
  RESUME_TEMPLATES,
  ROLE_TEMPLATE,
} from './templates.js';

// 08 5.1절 조립 순서: [공통 머리말] + [역할] + [프로젝트 역할 지침] + [의사결정 지침] + [작업 본문] + [입력 자료] + [출력 지침]
// 각 조각을 따로 치환한 뒤 이어 붙이므로 치환 값(입력 자료·지시문) 안의 `{{`는 다시 해석되지 않는다.

export type OnConflict = 'ask' | 'pause' | 'auto';

/** 설정과 관계없이 `auto`로 고정하는 작업(5.1절). */
const FORCED_AUTO: readonly AiJobKind[] = ['claude_init', 'import_claude_md', 'failure_analysis'];
/** `decisions.md`를 바꿀 수 없어 "기록한다"를 "autoDecisions에 담는다"로 바꾸는 작업(5.1절). */
const NO_DECISIONS_FILE: readonly AiJobKind[] = [
  'claude_init',
  'import_claude_md',
  'analyze',
  'spec_plan',
  'failure_analysis',
];

/** 이 작업에 적용할 `onConflict`. 자가 장애 티켓은 항상 `ask`(21 4.1절). */
export function effectiveOnConflict(
  kind: AiJobKind,
  setting: OnConflict,
  selfIncident = false,
): OnConflict {
  if (FORCED_AUTO.includes(kind)) return 'auto';
  if (selfIncident) return 'ask';
  return setting;
}

export interface PromptInput {
  kind: AiJobKind;
  projectName: string;
  ticketKey: string;
  cwd: string;
  writeScope: string;
  portBase: number;
  portEnd: number;
  persona: Persona;
  /** `personas.<식별자>.instructions`. 빈 값이면 블록 생략 */
  projectPersonaInstruction?: string | null;
  onConflict: OnConflict;
  selfIncident?: boolean;
  /** `decisions.md`가 이미 있으면 그 경로 */
  decisionsPath?: string | null;
  /** `spec_doc` */
  docPath?: string;
  docAction?: '작성' | '수정' | '삭제';
  /** `implement` */
  verifyCommand?: string | null;
  /** 입력 자료 본문(티켓·코멘트·계획 항목 등). 호출자가 만든 문자열을 그대로 넣는다 */
  inputMaterials: string;
  /** 페르소나 지시문 디렉터리(시험용) */
  personaDir?: string;
}

function decisionGuide(kind: AiJobKind, mode: OnConflict): string {
  const noFile = NO_DECISIONS_FILE.includes(kind);
  if (mode === 'auto') {
    return noFile
      ? DECISION_GUIDE_AUTO.replace(
          'decisions.md에 날짜·티켓키·쟁점·선택·근거를 기록한 뒤 autoDecisions에도 담는다',
          'autoDecisions에 날짜·티켓키·쟁점·선택·근거를 담는다',
        )
      : DECISION_GUIDE_AUTO;
  }
  return noFile
    ? DECISION_GUIDE_ASK.replace('decisions.md에 한 줄로 남긴다', 'autoDecisions에 담는다')
    : DECISION_GUIDE_ASK;
}

export function buildKindBody(input: PromptInput): string {
  let body = renderTemplate(KIND_BODIES[input.kind], {
    docPath: input.docPath ?? '',
    docAction: input.docAction ?? '작성',
    verifyCommand: input.verifyCommand?.trim() || '(없음)',
  });
  if (input.kind === 'impl_plan') {
    body += `\n${IMPL_PLAN_EXTRA}`;
    if (input.selfIncident) body += `\n${INCIDENT_IMPL_PLAN_EXTRA}`;
  }
  return body;
}

/** 새 세션의 전체 프롬프트(5.1절). 세션을 못 이어 새로 만드는 경우에도 이것을 쓴다(역할 블록 포함). */
export function assembleFirstPrompt(input: PromptInput): string {
  const parts: string[] = [];
  parts.push(
    renderTemplate(HEADER_TEMPLATE, {
      projectName: input.projectName,
      ticketKey: input.ticketKey,
      cwd: input.cwd,
      writeScope: input.writeScope,
      portBase: input.portBase,
      portEnd: input.portEnd,
    }),
  );
  parts.push(
    renderTemplate(ROLE_TEMPLATE, {
      personaName: personaLabel(input.persona),
      personaInstruction: loadPersonaInstruction(input.persona, input.personaDir),
    }),
  );
  const extra = input.projectPersonaInstruction?.trim();
  if (extra)
    parts.push(renderTemplate(PROJECT_ROLE_TEMPLATE, { projectPersonaInstruction: extra }));

  const mode = effectiveOnConflict(input.kind, input.onConflict, input.selfIncident);
  const guideLines: string[] = [];
  if (input.decisionsPath) {
    guideLines.push(
      renderTemplate(DECISIONS_EXISTING_LINE, { decisionsPath: input.decisionsPath }),
    );
  }
  guideLines.push(decisionGuide(input.kind, mode));
  parts.push(`[의사결정 지침]\n${guideLines.join('\n')}`);

  parts.push(`[작업 본문]\n${buildKindBody(input)}`);
  const warning = input.selfIncident ? `${INCIDENT_INPUT_WARNING}\n` : '';
  parts.push(`[입력 자료]\n${warning}${input.inputMaterials}`);
  parts.push(`[출력 지침]\n${OUTPUT_GUIDE}`);
  return `${parts.join('\n\n')}\n`;
}

export type ResumeSituation = keyof typeof RESUME_TEMPLATES;

export interface ResumePromptInput {
  situation: ResumeSituation;
  portBase: number;
  portEnd: number;
  /** retry */
  reason?: string;
  /** 검증 출력의 끝(호출자가 줄 수를 줄였어도 여기서 200줄·8,000자로 다시 자른다) */
  verifyTail?: string;
  /** format_retry: 최대 20개 */
  errors?: readonly { path: string; message: string }[];
  /** answered */
  decisionSummary?: string;
  answer?: string;
}

export const VERIFY_TAIL_MAX_LINES = 200;
export const VERIFY_TAIL_MAX_CHARS = 8000;
export const FORMAT_ERRORS_MAX = 20;

/** 끝 200줄, 최대 8,000자(5.3절). */
export function tailForPrompt(text: string): string {
  const lines = text.split('\n');
  let out = lines.slice(-VERIFY_TAIL_MAX_LINES).join('\n');
  if (out.length > VERIFY_TAIL_MAX_CHARS) out = out.slice(out.length - VERIFY_TAIL_MAX_CHARS);
  return out;
}

export function formatErrorList(errors: readonly { path: string; message: string }[]): string {
  return errors
    .slice(0, FORMAT_ERRORS_MAX)
    .map((e) => `${e.path}: ${e.message}`)
    .join('; ');
}

/** 이어하기 프롬프트(5.3절). 원래 지시와 `[역할]` 블록은 다시 보내지 않고, 끝에 포트 범위를 붙인다. */
export function assembleResumePrompt(input: ResumePromptInput): string {
  const body = renderTemplate(RESUME_TEMPLATES[input.situation], {
    reason: input.reason ?? '',
    verifyTail: input.verifyTail ? tailForPrompt(input.verifyTail) : '',
    errors: formatErrorList(input.errors ?? []),
    summary: input.decisionSummary ?? '',
    answer: input.answer ?? '',
  });
  const port = renderTemplate(RESUME_PORT_LINE, {
    portBase: input.portBase,
    portEnd: input.portEnd,
  });
  return `${body.replace(/\n{3,}/g, '\n\n').trimEnd()}\n${port}\n`;
}

export interface MeetingReplyPromptInput {
  projectName: string;
  roomKey: string;
  roomTitle: string;
  role: MeetingRole;
  /** `personas.meeting_*.instructions`. 빈 값이면 블록 생략 */
  projectPersonaInstruction?: string | null;
  /** 안건·프로젝트 요약·티켓 요약·관련 spec 발췌·대화 이력(23 5.1절). 호출자가 한도 안으로 줄여 만든 문자열 */
  context: string;
  /** 맥락을 줄였으면 true */
  trimmed?: boolean;
  /** 같은 관리자 발언에 대한 앞선 역할의 최신 응답. 비어 있으면 블록 생략 */
  priorReplies?: readonly { role: MeetingRole; status: string; body?: string | null }[];
  trigger: { seq: number; body: string };
  /** 페르소나 지시문 디렉터리(시험용) */
  personaDir?: string;
}

/** `meeting_reply` 프롬프트(08 13.3절): 머리말 + 역할 + 프로젝트 역할 지침 + 미팅 맥락 + 앞선 역할 응답 + 출력 지침. */
export function assembleMeetingReplyPrompt(input: MeetingReplyPromptInput): string {
  const persona = MEETING_PERSONAS[input.role];
  const parts: string[] = [];
  parts.push(
    renderTemplate(MEETING_HEADER_TEMPLATE, {
      projectName: input.projectName,
      roomKey: input.roomKey,
      roomTitle: input.roomTitle,
    }),
  );
  parts.push(
    renderTemplate(ROLE_TEMPLATE, {
      personaName: `미팅 ${persona.label}`,
      personaInstruction: loadPersonaInstruction(persona.id, input.personaDir),
    }),
  );
  const extra = input.projectPersonaInstruction?.trim();
  if (extra)
    parts.push(renderTemplate(PROJECT_ROLE_TEMPLATE, { projectPersonaInstruction: extra }));

  const trimmedLine = input.trimmed ? '(맥락 일부 생략)\n' : '';
  parts.push(
    `[미팅 맥락]\n${trimmedLine}${input.context}\n\n${renderTemplate(MEETING_TRIGGER_TEMPLATE, {
      triggerSeq: input.trigger.seq,
      triggerBody: input.trigger.body,
    })}`,
  );

  const prior = input.priorReplies ?? [];
  if (prior.length > 0) {
    const lines = prior.map((r) => {
      const label = MEETING_PERSONAS[r.role].label;
      // 받은 텍스트가 없는 응답은 본문 없이 "응답 없음"으로 전달한다(08 13.2절)
      const body = r.body?.trim() ? r.body : '응답 없음';
      return `${label}(${r.role}, ${r.status}):\n${body}`;
    });
    parts.push(`[앞선 역할 응답]\n${lines.join('\n\n')}`);
  }
  parts.push(`[출력 지침]\n${MEETING_REPLY_OUTPUT_GUIDE}`);
  return `${parts.join('\n\n')}\n`;
}
