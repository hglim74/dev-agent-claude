import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Decision } from '@devserver/shared';
import {
  createComment,
  createDecisionRequest,
  getComment,
  getLatestDecisionRequest,
  markJobWaiting,
  type DecisionRequestRow,
  type JobRow,
  type RepoDeps,
} from '../db/repos/index.js';
import { assembleResumePrompt } from '../prompts/index.js';
import type { JobResult } from './job-runner.js';

// 08 10절(FR-ENG-12)·11절, 04 5절: AI의 `needs_decision`을 질문으로 만들고, 답변을 `decisions.md`에 남기고,
// 같은 세션 이어하기 프롬프트를 만든다. 질문·답변의 사람 쪽 처리(웹 답변·중복 답변)는 `DialogService`가 한다.
// 티켓 전이(`question`)는 이 계층이 workflows를 import할 수 없으므로 호출자(실행기 연결부)가 한다.

export type DecisionMode = 'ask' | 'pause';

export const DECISIONS_FILE = 'decisions.md';
export const DECISIONS_TITLE = '# 의사결정 기록';

/** 질문 코멘트 본문: 작업 단계, 쟁점 요약, 선택지(권장 표시) */
export function formatQuestionBody(d: Decision): string {
  const lines = [
    `[의사결정 필요] ${d.stage}`,
    '',
    d.summary,
    '',
    ...d.options
      .slice()
      .sort((a, b) => a.no - b.no)
      .map((o) => `- 선택지 ${o.no}${o.recommended ? ' (권장)' : ''}: ${o.text}`),
  ];
  return lines.join('\n');
}

export interface CreateQuestionInput {
  job: JobRow;
  runId?: string | null;
  decision: Decision;
  mode: DecisionMode;
}

export interface CreatedQuestion {
  request: DecisionRequestRow;
  commentId: string;
  /** 실행기가 그대로 반환할 결과. 프로세스는 이미 끝났으므로 슬롯을 반납한다. */
  result: Extract<JobResult, { status: 'waiting' }>;
}

/**
 * 10.1절 1~3: `question` 코멘트(작성자 `ai`) → `decision_requests`(티켓당 미해결 1건) → 작업 `waiting`.
 * 한 트랜잭션 안(`r`)에서 부른다. 티켓 `waitingFor`·알림은 호출자가 이어서 처리한다.
 */
export function createQuestion(r: RepoDeps, input: CreateQuestionInput): CreatedQuestion {
  const { job, decision, mode } = input;
  const { comment } = createComment(r, {
    ticketId: job.ticketId,
    author: 'ai',
    kind: 'question',
    body: formatQuestionBody(decision),
    source: 'server',
    runId: input.runId ?? null,
    meta: { stage: decision.stage, mode, options: decision.options },
  });
  const request = createDecisionRequest(r, {
    ticketId: job.ticketId,
    questionCommentId: comment.id,
    runId: input.runId ?? null,
    mode,
    stage: decision.stage,
    summary: decision.summary,
    options: decision.options,
  });
  const reason = mode === 'ask' ? 'answer' : 'action';
  markJobWaiting(r, job.id, reason);
  return { request, commentId: comment.id, result: { status: 'waiting', reason } };
}

// ---- decisions.md ----

export interface DecisionEntry {
  /** YYYY-MM-DD */
  date: string;
  ticketKey: string;
  summary: string;
  /** 예: `선택지 1 - 오프라인 로그인을 제외`, 또는 자유 입력 본문 */
  answer: string;
  /** 기본 `관리자(web)` */
  answeredBy?: string;
}

export function formatDecisionEntry(e: DecisionEntry): string {
  const oneLine = (s: string): string => s.replace(/\s*\n\s*/g, ' ').trim();
  return [
    `## ${e.date} ${e.ticketKey}: ${oneLine(e.summary)}`,
    `- 답변: ${oneLine(e.answer)}`,
    `- 답변자: ${e.answeredBy ?? '관리자(web)'}`,
  ].join('\n');
}

/**
 * 기존 내용 끝에 덧붙인다(기존 항목은 수정·삭제하지 않음). 파일이 없으면 제목을 만든다.
 * 같은 항목이 이미 끝에 있으면 그대로 돌려준다(재시도·재배정에 멱등).
 */
export function appendDecisionEntry(existing: string | null, entry: DecisionEntry): string {
  const block = formatDecisionEntry(entry);
  const base = existing === null || existing.trim() === '' ? `${DECISIONS_TITLE}\n` : existing;
  if (base.includes(`${block}\n`) || base.trimEnd().endsWith(block)) return base;
  const sep = base.endsWith('\n\n') ? '' : base.endsWith('\n') ? '\n' : '\n\n';
  return `${base}${sep}${block}\n`;
}

/** 작업 worktree(또는 프로젝트 폴더)의 `decisions.md`에 덧붙인다. commit은 Git 단계가 한다. */
export async function writeDecisionRecord(
  dir: string,
  entry: DecisionEntry,
): Promise<{ path: string; changed: boolean }> {
  const file = path.join(dir, DECISIONS_FILE);
  let existing: string | null = null;
  try {
    existing = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const next = appendDecisionEntry(existing, entry);
  if (next === existing) return { path: file, changed: false };
  await mkdir(dir, { recursive: true });
  await writeFile(file, next, 'utf8');
  return { path: file, changed: true };
}

// ---- 답변 후 이어하기 ----

export interface AnswerContext {
  request: DecisionRequestRow;
  answerText: string;
  /** `선택지 N - 문구` 또는 자유 입력 */
  answerLabel: string;
  /** 아직 decisions.md에 commit되지 않았는가 */
  needsRecord: boolean;
}

/** 티켓의 가장 최근 질문이 답변된 상태면 그 답변 정보를 돌려 준다. */
export function findAnswerContext(r: RepoDeps, ticketId: string): AnswerContext | null {
  const req = getLatestDecisionRequest(r, ticketId);
  if (!req || req.state !== 'answered' || !req.answerCommentId) return null;
  const comment = getComment(r, req.answerCommentId);
  if (!comment) return null;
  const options = JSON.parse(req.optionsJson) as { no: number; text: string }[];
  const opt =
    req.selectedOption === null ? undefined : options.find((o) => o.no === req.selectedOption);
  const answerLabel = opt ? `선택지 ${opt.no} - ${opt.text}` : comment.body;
  return {
    request: req,
    answerText: comment.body,
    answerLabel,
    needsRecord: req.decisionCommitSha === null,
  };
}

export function buildAnswerResumePrompt(
  ctx: AnswerContext,
  ports: { portBase: number; portEnd: number },
): string {
  return assembleResumePrompt({
    situation: 'answered',
    portBase: ports.portBase,
    portEnd: ports.portEnd,
    decisionSummary: ctx.request.summary,
    answer: ctx.answerText,
  });
}
