import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  MEETING_LIMITS,
  MEETING_PERSONAS,
  MEETING_ROLES,
  MeetingReplyOutputSchema,
  MeetingSummaryOutputSchema,
  validateMeetingItemInput,
  type MeetingActionItem,
  type MeetingItemInput,
  type MeetingItemTicketType,
  type MeetingMessage,
  type MeetingRole,
  type MeetingRoom,
  type MeetingStopReason,
  type MeetingSummaryOutput,
} from '@devserver/shared';
import type { AiAdapter, AiRunResult } from '../adapters/ai/claude-adapter.js';
import type { Clock } from '../adapters/host/clock.js';
import type { Masker } from '../config/secrets/mask.js';
import {
  appendMeetingMessage,
  cancelQueuedMeetingRun,
  countActiveMeetingRuns,
  createMeetingRoom,
  createMeetingRun,
  createMeetingSummary,
  finishMeetingRun,
  getMeetingMessage,
  getMeetingRoom,
  getMeetingRun,
  getActionItem,
  getLatestMeetingSummary,
  linkActionItemToTicket,
  recordActionItemError,
  getMessageOfRun,
  getProject,
  listActionItems,
  listMeetingMessages,
  listPendingAdminMessages,
  listRepliesOfTrigger,
  MeetingRepoError,
  nextQueuedMeetingRun,
  proposeActionItems,
  startMeetingRun,
  updateMeetingMessage,
  type MeetingActionItemRow,
  type MeetingMessageRow,
  type MeetingRoomRow,
  type MeetingRunRow,
  type ProjectRow,
  type RepoDeps,
} from '../db/repos/index.js';
import { meetingSummaries } from '../db/schema/index.js';
import { detectLimit } from '../engine/limit-detect.js';
import { classifyEnvError, type EnvErrorInfo } from '../engine/env-errors.js';
import { judgeRun, type JudgeResult } from '../engine/judge.js';
import { extractRawResult, type ContractError } from '../engine/output-contract.js';
import type { EventBus } from '../events/bus.js';
import type { ModuleLogger } from '../logging/index.js';
import { assembleMeetingReplyPrompt } from '../prompts/assemble.js';
import { missingMeetingPersonaFiles } from '../prompts/personas.js';
import { MEETING_HEADER_TEMPLATE } from '../prompts/templates.js';
import { renderTemplate } from '../prompts/render.js';
import { svcError } from './errors.js';
import type { TicketService } from './ticket-service.js';

// 23 미팅룸·08 13절: 방 생성, 관리자 발언 저장 → `meeting_reply` run 등록 → 역할 응답·정리 결과 저장 → 이벤트 발행.
// - run은 `meeting_runs`에 쌓이고(jobs가 아님, 08 13.1절) 같은 방은 한 번에 1개씩 순차로 실행한다(13.4절).
// - 호출은 기존 AI 어댑터(샌드박스 래퍼·읽기 전용 도구)를 그대로 쓰고, 실패·환경 오류·사용량 한도는 `judgeRun`으로 가른다.
// - 슬롯·자원 배정(13.7절)과 HTTP 노출은 뒤 단계이며, 이 서비스는 `start`로 방 단위 실행만 맡는다.

/** 호출 고정 순서(23 4.1절) */
const ROLE_ORDER: readonly MeetingRole[] = ['planner', 'dev', 'qa'];
const TRUNCATED_SUFFIX = '(길이 제한으로 생략)';
const CONTEXT_MAX_CHARS = 40_000;
const TRANSCRIPT_MAX_CHARS = 20_000;
const REPLY_TIMEOUT_MS = 120_000;
const SUMMARY_TIMEOUT_MS = 180_000;
const NO_OUTPUT_TIMEOUT_MS = 60_000;
const REPLY_MAX_TURNS = 20;
const SUMMARY_MAX_TURNS = 10;
const MEETING_TOOLS = ['Read', 'Grep', 'Glob'] as const;
const MENTION_RE = /(?:^|[^\w@])@(dev|planner|qa)\b/g;

export interface MeetingProjectConfig {
  model?: string | null;
  fallbackModel?: string | null;
  maxBudgetUsd?: number | null;
  /** `personas.meeting_*.instructions`(프로젝트 역할 지침) */
  instructions?: Partial<Record<MeetingRole, string>>;
}

export interface MeetingServiceOptions {
  repo: RepoDeps;
  bus: EventBus;
  ai: AiAdapter;
  clock: Clock;
  log: ModuleLogger;
  /** 로그 루트. run 로그는 `<logsRoot>/meetings/<meeting-run-id>/`에 둔다(08 13.5절) */
  logsRoot: string;
  masker?: Masker;
  config?: (projectId: string) => MeetingProjectConfig;
  /**
   * 프로젝트 폴더의 변경 표식(예: `git status --porcelain` + HEAD). run 전후 값이 다르면 읽기 전용 위반으로
   * 응답을 버리고 run을 실패 처리한다. 없으면 검사하지 않는다.
   */
  snapshot?: (cwd: string) => Promise<string>;
  /** 실행 환경 오류(08 7.4절)를 알린다. 운영에서는 `ai_blocked` 기록·알림을 잇는다 */
  onEnvironmentError?: (info: EnvErrorInfo & { projectId: string; runId: string }) => void;
  /** 사용량 한도 감지(08 8.1절). 운영에서는 `limit_events` 기록을 잇는다 */
  onLimitReached?: (info: { projectId: string; runId: string; sourceText: string | null }) => void;
  personaDir?: string;
  /** action item 확정으로 티켓을 만들 때 쓰는 기존 티켓 서비스(없으면 확정을 거부한다) */
  tickets?: TicketService;
  /** false면 발언 저장 후 자동으로 실행하지 않는다(`runRoom`을 직접 부른다). 기본 true */
  autoStart?: boolean;
}

/** 확정 요청자. 관리자 웹 세션만 `admin`이고 AI·그 밖의 경로는 확정할 수 없다(23 7.1절) */
export interface ConfirmActor {
  kind: 'admin' | 'user' | 'ai' | 'system';
  userId: string | null;
}

export interface ConfirmItemResult {
  itemId: string;
  ticketId: string;
  ticketKey: string;
}

type ActionPriority = MeetingActionItemRow['suggestedPriority'];
const CONFIRM_DESCRIPTION_MAX = 50_000;

export interface PostMessageInput {
  body: string;
  createdBy?: string | null;
}

export interface PostMessageResult {
  message: MeetingMessage;
  replies: MeetingMessage[];
  /** true면 방이 응답 중이라 발언만 `pending`으로 저장하고 run은 등록하지 않았다 */
  queued: boolean;
}

export function parseMeetingMentions(body: string): MeetingRole[] {
  const found = new Set<MeetingRole>();
  for (const m of body.matchAll(MENTION_RE)) found.add(m[1] as MeetingRole);
  if (found.size === 0) return [...ROLE_ORDER];
  return ROLE_ORDER.filter((r) => found.has(r));
}

export function messageDto(row: MeetingMessageRow): MeetingMessage {
  let mentions: MeetingRole[] = [];
  if (row.mentionsJson) {
    try {
      mentions = (JSON.parse(row.mentionsJson) as unknown[]).filter((r): r is MeetingRole =>
        (MEETING_ROLES as readonly unknown[]).includes(r),
      );
    } catch {
      mentions = [];
    }
  }
  return {
    id: row.id,
    roomId: row.roomId,
    seq: row.seq,
    speaker: row.speaker,
    status: row.status,
    body: row.body,
    mentions,
    triggerMessageId: row.triggerMessageId,
    attemptNo: row.attemptNo,
    stopReason: row.stopReason,
    waitReason: null,
    truncated: row.truncated === 1,
    contextTrimmed: row.contextTrimmed === 1,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

export function roomDto(row: MeetingRoomRow): MeetingRoom {
  return {
    id: row.id,
    projectId: row.projectId,
    key: row.key,
    title: row.title,
    agenda: row.agenda,
    status: row.status,
    draining: false,
    lastSeq: row.lastSeq,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  };
}

export function itemDto(row: MeetingActionItemRow): MeetingActionItem {
  return {
    id: row.id,
    roomId: row.roomId,
    summaryId: row.summaryId,
    title: row.title,
    description: row.description,
    suggestedType: row.suggestedType,
    suggestedPriority: row.suggestedPriority,
    state: row.state,
    ticketId: row.ticketId,
    ticketKey: null,
    lastError: row.lastError,
  };
}

interface RunDto {
  id: string;
  roomId: string;
  purpose: MeetingRunRow['purpose'];
  role: MeetingRole | null;
  status: MeetingRunRow['status'];
  failureSummary: string | null;
}

function runDto(row: MeetingRunRow): RunDto {
  return {
    id: row.id,
    roomId: row.roomId,
    purpose: row.purpose,
    role: row.role,
    status: row.status,
    failureSummary: row.failureSummary,
  };
}

function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const out = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
  // claude CLI가 `$schema`(draft 2020-12)를 해석하지 못한다(`aiOutputJsonSchema`와 같은 이유)
  delete out.$schema;
  return out;
}

const REPLY_SCHEMA = jsonSchemaOf(MeetingReplyOutputSchema);
const SUMMARY_SCHEMA = jsonSchemaOf(MeetingSummaryOutputSchema);

/** 결과 이벤트에서 받은 텍스트(구조화 `reply`가 있으면 그 값). 비어 있으면 null */
function receivedText(res: AiRunResult): string | null {
  const so = res.summary.structuredOutput;
  if (so && typeof so === 'object' && 'reply' in so && typeof so.reply === 'string') {
    if (so.reply.trim() !== '') return so.reply;
  }
  const t = res.summary.resultText;
  return t && t.trim() !== '' ? t : null;
}

type ReplyParse = { ok: true; reply: string } | { ok: false; errors: ContractError[] };

/** 08 13.2절: JSON 해석에 실패해도 결과 본문이 있으면 전체를 reply로 받아들인다. 본문까지 비면 형식 오류. */
function parseReply(res: AiRunResult): ReplyParse {
  const raw = extractRawResult(res.summary);
  if (raw.ok) {
    const p = MeetingReplyOutputSchema.safeParse(raw.raw);
    if (p.success && p.data.reply.trim() !== '') return { ok: true, reply: p.data.reply };
  }
  const text = res.summary.resultText;
  if (text && text.trim() !== '') return { ok: true, reply: text };
  return { ok: false, errors: [{ path: 'reply', message: '응답 본문이 비어 있음' }] };
}

type SummaryParse =
  { ok: true; value: MeetingSummaryOutput } | { ok: false; errors: ContractError[] };

function parseSummary(res: AiRunResult): SummaryParse {
  const raw = extractRawResult(res.summary);
  if (!raw.ok) return raw;
  const p = MeetingSummaryOutputSchema.safeParse(raw.raw);
  if (p.success) return { ok: true, value: p.data };
  return {
    ok: false,
    errors: p.error.issues
      .slice(0, 20)
      .map((i) => ({ path: i.path.join('.') || '(root)', message: i.message })),
  };
}

export class MeetingService {
  private readonly o: MeetingServiceOptions;
  private readonly rooms = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();
  private shuttingDown = false;

  constructor(o: MeetingServiceOptions) {
    this.o = o;
  }

  // ---- 방 ----

  createRoom(
    projectId: string,
    input: { title?: string | null; agenda?: string },
    createdBy?: string | null,
  ): MeetingRoom {
    const project = getProject(this.o.repo, projectId);
    if (!project || project.status !== 'active') {
      throw svcError('not_found', '프로젝트를 찾을 수 없거나 사용할 수 없는 상태입니다.');
    }
    try {
      const row = createMeetingRoom(this.o.repo, {
        projectId,
        title: input.title?.trim() || '새 미팅',
        agenda: input.agenda ?? '',
        createdBy: createdBy ?? null,
      });
      const dto = roomDto(row);
      this.publish('meeting.room.updated', row.projectId, { room: dto });
      return dto;
    } catch (err) {
      throw this.mapRepoError(err);
    }
  }

  // ---- action item 확정 ----

  /**
   * 관리자가 action item을 확정해 티켓을 만든다(23 7절·04 2.7절). 기존 `TicketService.create`를 그대로 쓰고,
   * 항목 연결은 같은 트랜잭션에서 한다(연결 실패 시 티켓도 만들어지지 않아 고아 티켓이 없다).
   */
  confirmActionItem(
    itemId: string,
    actor: ConfirmActor,
    edit: Omit<MeetingItemInput, 'itemId'> = {},
  ): ConfirmItemResult {
    if (actor.kind !== 'admin' || !actor.userId) {
      this.o.log.warn(
        'meeting.confirm_denied',
        '관리자가 아닌 경로의 action item 확정을 거부했습니다.',
        {
          itemId,
          actorKind: actor.kind,
        },
      );
      throw svcError('forbidden', 'action item은 관리자만 확정할 수 있습니다.');
    }
    const userId = actor.userId;
    const tickets = this.o.tickets;
    if (!tickets) throw svcError('state_conflict', '티켓 서비스가 연결되어 있지 않습니다.');
    const item = getActionItem(this.o.repo, itemId);
    if (!item) throw svcError('not_found', 'action item을 찾을 수 없습니다.');
    const room = getMeetingRoom(this.o.repo, item.roomId);
    if (!room) throw svcError('not_found', '미팅룸을 찾을 수 없습니다.');
    if (item.state === 'linked' || item.ticketId) {
      throw svcError('already_linked', '이미 티켓에 연결된 항목입니다.');
    }
    if (item.state !== 'candidate') {
      throw svcError('state_conflict', '제외된 항목은 먼저 복원해야 확정할 수 있습니다.');
    }
    const issues = validateMeetingItemInput({ itemId, ...edit });
    if (issues.length > 0) {
      throw svcError('validation_failed', 'action item 값이 올바르지 않습니다.', {
        details: issues,
      });
    }
    const title = (edit.title ?? item.title).trim();
    const type = (edit.type ?? item.suggestedType ?? 'enhancement') as MeetingItemTicketType;
    const priority = (edit.priority ?? item.suggestedPriority) as ActionPriority;
    const summary = getLatestMeetingSummary(this.o.repo, room.id);
    const version = this.summaryVersionOf(item.summaryId) ?? summary?.version ?? 1;
    const description = this.buildTicketDescription(
      room,
      item,
      edit.description ?? item.description,
      version,
    );
    const approved = { title, description: edit.description ?? item.description, type, priority };
    let created: { id: string; key: string };
    try {
      const detail = tickets.create(
        room.projectId,
        {
          type,
          title,
          description,
          priority,
          labels: [],
          dependsOn: [],
          relates: [],
          stopAfterPlan: false,
          alwaysApproveSpec: false,
        },
        userId,
        [],
        (r, t) => {
          const linked = linkActionItemToTicket(r, {
            itemId,
            ticketId: t.id,
            approved,
            linkedBy: userId,
          });
          if (!linked.ok) {
            throw svcError(
              linked.reason === 'already_linked' ? 'already_linked' : 'state_conflict',
              linked.reason === 'already_linked'
                ? '이미 티켓에 연결된 항목입니다.'
                : '확정할 수 없는 항목입니다.',
            );
          }
          tickets.core.systemComment(r, t.id, `미팅 ${room.key}에서 생성`, 'note', {
            event: 'meeting_created',
            meetingKey: room.key,
            summaryVersion: version,
            itemNo: item.itemNo,
          });
        },
      );
      created = { id: detail.id, key: detail.key };
    } catch (err) {
      // 생성 실패는 항목에 사유를 남기고 candidate로 둔다(23 MTG-F9). 이미 연결된 경우는 기록하지 않는다.
      const code = err instanceof Error && 'code' in err ? (err as { code: string }).code : '';
      if (code !== 'already_linked' && code !== 'forbidden') {
        this.o.log.error('meeting.confirm_failed', '티켓 생성에 실패했습니다.', { err, itemId });
        try {
          recordActionItemError(
            this.o.repo,
            itemId,
            err instanceof Error ? err.message.slice(0, 500) : '티켓 생성 실패',
          );
        } catch (e2) {
          this.o.log.error(
            'meeting.confirm_error_record_failed',
            '실패 사유를 기록하지 못했습니다.',
            {
              err: e2,
              itemId,
            },
          );
        }
      }
      throw err;
    }
    this.announceTicketCreated(room, created.key);
    return { itemId, ticketId: created.id, ticketKey: created.key };
  }

  private summaryVersionOf(summaryId: string): number | null {
    const row = this.o.repo.db
      .select({ version: meetingSummaries.version })
      .from(meetingSummaries)
      .where(eq(meetingSummaries.id, summaryId))
      .get();
    return row?.version ?? null;
  }

  /** 설명 초안: 항목 설명 → 결정사항 → 미결 쟁점 → 근거 발언 → 출처 줄. 50,000자를 넘으면 앞쪽 근거부터 줄인다 */
  private buildTicketDescription(
    room: MeetingRoomRow,
    item: MeetingActionItemRow,
    body: string,
    version: number,
  ): string {
    const footer = `\n\n---\n미팅 ${room.key} · v${version} · 항목 ${item.itemNo}`;
    const summaryRow = this.o.repo.db
      .select()
      .from(meetingSummaries)
      .where(eq(meetingSummaries.id, item.summaryId))
      .get();
    const lines = (json: string | undefined): string[] => {
      if (!json) return [];
      try {
        return (JSON.parse(json) as { text?: unknown }[])
          .map((d) => (typeof d.text === 'string' ? `- ${d.text}` : ''))
          .filter(Boolean);
      } catch {
        return [];
      }
    };
    const decisions = lines(summaryRow?.decisionsJson);
    const open = lines(summaryRow?.openIssuesJson);
    let evidence: (number | string)[] = [];
    try {
      evidence = (JSON.parse(item.evidenceJson) as unknown[]).filter(
        (n): n is number | string => typeof n === 'number' || typeof n === 'string',
      );
    } catch {
      evidence = [];
    }
    const sections = [
      decisions.length > 0 ? `## 관련 결정사항\n${decisions.join('\n')}` : '',
      open.length > 0 ? `## 관련 미결 쟁점\n${open.join('\n')}` : '',
      evidence.length > 0
        ? `## 근거 발언\n${evidence.map((n) => `- ${room.key} #${n}`).join('\n')}`
        : '',
    ].filter(Boolean);
    const join = (b: string, secs: string[]): string =>
      `${[b, ...secs].filter((x) => x !== '').join('\n\n')}${footer}`;
    let text = join(body, sections);
    // 넘치면 근거 발언 → 미결 쟁점 → 결정사항 순으로 버리고, 그래도 넘으면 항목 설명을 자른다.
    for (
      let drop = 1;
      [...text].length > CONFIRM_DESCRIPTION_MAX && drop <= sections.length;
      drop++
    ) {
      text = join(body, sections.slice(0, sections.length - drop));
    }
    if ([...text].length > CONFIRM_DESCRIPTION_MAX) {
      const room2 = CONFIRM_DESCRIPTION_MAX - [...footer].length - '\n(잘림)'.length;
      text = `${[...body].slice(0, Math.max(0, room2)).join('')}\n(잘림)${footer}`;
    }
    return text;
  }

  /** 미팅룸에 "SHOP-31 생성" 시스템 발언을 남긴다. 실패해도 이미 만든 티켓은 유지한다 */
  private announceTicketCreated(room: MeetingRoomRow, ticketKey: string): void {
    try {
      const msg = appendMeetingMessage(this.o.repo, {
        roomId: room.id,
        speaker: 'system',
        body: `${ticketKey} 생성`,
      });
      this.publishMessage('meeting.message.created', msg);
    } catch (err) {
      this.o.log.warn('meeting.confirm_announce_failed', '시스템 발언을 남기지 못했습니다.', {
        err,
        roomId: room.id,
      });
    }
  }

  // ---- 발언 ----

  /** 관리자 발언을 저장하고 호출 역할마다 `meeting_reply` run을 한 번에 등록한다(08 13.4절). */
  postMessage(roomId: string, input: PostMessageInput): PostMessageResult {
    const body = input.body.trim();
    if (body === '' || [...body].length > MEETING_LIMITS.bodyMax) {
      throw svcError('validation_failed', '발언은 1~4,000자여야 합니다.', {
        details: [{ path: 'body', message: '1~4,000자여야 합니다' }],
      });
    }
    const room = this.requireOpenRoom(roomId);
    const mentions = parseMeetingMentions(body);
    const { admin, runs, replies, queued } = this.tx((d) => {
      const busy = countActiveMeetingRuns(d, room.id, 'reply') > 0;
      if (busy) {
        if (listPendingAdminMessages(d, room.id).length >= MEETING_LIMITS.pendingAdminMessages) {
          throw svcError('meeting_limit', '응답 대기 중인 발언이 너무 많습니다.');
        }
      }
      const msg = appendMeetingMessage(d, {
        roomId: room.id,
        speaker: 'admin',
        body,
        mentions,
        createdBy: input.createdBy ?? null,
        status: busy ? 'pending' : 'done',
      });
      if (busy) return { admin: msg, runs: [], replies: [], queued: true };
      const reg = this.registerReplyRuns(d, room, msg, mentions);
      return { admin: msg, ...reg, queued: false };
    }, this.mapRepoError);
    this.publish('meeting.message.created', room.projectId, { message: messageDto(admin) });
    this.publishRegistered(room.projectId, runs, replies);
    const result: PostMessageResult = {
      message: messageDto(admin),
      replies: replies.map(messageDto),
      queued,
    };
    if (!queued) this.kick(room.id);
    return result;
  }

  /** 정리 run 1건을 등록한다(방당 `queued`·`running` 1개). 결과는 이벤트로 알린다. */
  requestSummary(roomId: string): RunDto {
    const room = this.requireOpenRoom(roomId);
    if (countActiveMeetingRuns(this.o.repo, room.id, 'summary') > 0) {
      throw svcError('summary_in_progress', '이미 정리가 진행 중입니다.');
    }
    const msgs = listMeetingMessages(this.o.repo, room.id, { limit: 200 }).items;
    if (!msgs.some((m) => m.speaker === 'admin')) {
      throw svcError('nothing_to_summarize', '정리할 발언이 없습니다.');
    }
    const run = createMeetingRun(this.o.repo, {
      roomId: room.id,
      projectId: room.projectId,
      purpose: 'summary',
    });
    this.publish('meeting.run.updated', room.projectId, { run: runDto(run) });
    this.kick(room.id);
    return runDto(run);
  }

  // ---- 실행 ----

  /** 방의 `queued` run을 FIFO로 하나씩 끝까지 실행한다. 같은 방에서 겹쳐 부르면 진행 중인 것을 기다린다. */
  runRoom(roomId: string): Promise<void> {
    const cur = this.rooms.get(roomId);
    if (cur) return cur;
    const p = this.drain(roomId).finally(() => {
      this.rooms.delete(roomId);
    });
    this.rooms.set(roomId, p);
    return p;
  }

  /** 진행 중인 모든 방 실행이 끝날 때까지 기다린다(시험·종료용). */
  async idle(): Promise<void> {
    while (this.rooms.size > 0) await Promise.all([...this.rooms.values()]);
  }

  /** 서버 종료: 실행 중인 호출을 중단시킨다. 결과는 `interrupted(server)`로 기록된다. */
  abortAll(): void {
    this.shuttingDown = true;
    for (const c of this.controllers.values()) c.abort('server');
  }

  private kick(roomId: string): void {
    if (this.o.autoStart === false) return;
    void this.runRoom(roomId).catch((err: unknown) => {
      this.o.log.error('meeting.drain_failed', '미팅 run 실행 중 오류', { err, roomId });
    });
  }

  private async drain(roomId: string): Promise<void> {
    while (!this.shuttingDown) {
      const run = nextQueuedMeetingRun(this.o.repo, roomId);
      if (!run) return;
      try {
        await this.execute(run);
      } catch (err) {
        // 실행기 예외로 run이 `running`에 남지 않도록 실패로 닫는다(원인은 로그에 남긴다).
        this.o.log.error('meeting.run_failed', '미팅 run 처리 중 예외', {
          err,
          runId: run.id,
          roomId,
        });
        this.closeCrashed(run.id, err);
      }
      this.promotePending(roomId);
    }
  }

  private closeCrashed(runId: string, err: unknown): void {
    const summary = `처리 중 오류: ${err instanceof Error ? err.message : String(err)}`.slice(
      0,
      500,
    );
    const cur = getMeetingRun(this.o.repo, runId);
    if (cur?.status === 'queued') cancelQueuedMeetingRun(this.o.repo, runId);
    const done = finishMeetingRun(this.o.repo, runId, {
      status: 'failed',
      failureSummary: this.mask(summary),
    });
    const msg = getMessageOfRun(this.o.repo, runId);
    if (msg && (msg.status === 'pending' || msg.status === 'streaming')) {
      const m = updateMeetingMessage(this.o.repo, msg.id, {
        status: 'failed',
        stopReason: 'error',
        completed: true,
      });
      if (m) this.publishMessage('meeting.message.completed', m);
    }
    if (done) this.publish('meeting.run.updated', done.projectId, { run: runDto(done) });
  }

  /** 현재 발언의 응답이 모두 끝났으면 가장 오래된 `pending` 관리자 발언의 run을 등록한다(08 13.4절). */
  private promotePending(roomId: string): void {
    const room = getMeetingRoom(this.o.repo, roomId);
    if (!room || room.status !== 'open') return;
    if (countActiveMeetingRuns(this.o.repo, roomId, 'reply') > 0) return;
    const next = listPendingAdminMessages(this.o.repo, roomId)[0];
    if (!next) return;
    const mentions = parseMeetingMentions(next.body);
    const reg = this.tx((d) => {
      updateMeetingMessage(d, next.id, { status: 'done', completed: true });
      return this.registerReplyRuns(d, room, next, mentions);
    }, this.mapRepoError);
    const updated = getMeetingMessage(this.o.repo, next.id);
    if (updated) this.publishMessage('meeting.message.updated', updated);
    this.publishRegistered(room.projectId, reg.runs, reg.replies);
  }

  private registerReplyRuns(
    d: RepoDeps,
    room: MeetingRoomRow,
    trigger: MeetingMessageRow,
    roles: readonly MeetingRole[],
  ): { runs: MeetingRunRow[]; replies: MeetingMessageRow[] } {
    const runs: MeetingRunRow[] = [];
    const replies: MeetingMessageRow[] = [];
    for (const role of roles) {
      const run = createMeetingRun(d, {
        roomId: room.id,
        projectId: room.projectId,
        purpose: 'reply',
        role,
        triggerMessageId: trigger.id,
      });
      const msg = appendMeetingMessage(d, {
        roomId: room.id,
        speaker: role,
        body: '',
        status: 'pending',
        triggerMessageId: trigger.id,
        runId: run.id,
      });
      runs.push(run);
      replies.push(msg);
    }
    return { runs, replies };
  }

  private async execute(queued: MeetingRunRow): Promise<void> {
    const { repo } = this.o;
    const room = getMeetingRoom(repo, queued.roomId);
    const project = getProject(repo, queued.projectId);
    if (!room || !project) {
      cancelQueuedMeetingRun(repo, queued.id);
      return;
    }
    // 프로젝트가 활성이 아니면 시작 전 취소(08 13.7절)
    if (project.status !== 'active' || room.status !== 'open') {
      this.cancelBeforeStart(queued, project.id);
      return;
    }
    const isReply = queued.purpose === 'reply';
    const message = isReply ? getMessageOfRun(repo, queued.id) : undefined;
    const cfg = this.o.config?.(project.id) ?? {};
    const sessionId = randomUUID();
    const logDir = path.join(this.o.logsRoot, 'meetings', queued.id);
    const built = isReply
      ? this.buildReplyPrompt(room, project, queued, message, cfg)
      : this.buildSummaryPrompt(room, project);
    if (!built) {
      this.cancelBeforeStart(queued, project.id);
      return;
    }
    const run = startMeetingRun(repo, queued.id, {
      logDir: path.relative(this.o.logsRoot, logDir),
      model: cfg.model ?? null,
      configJson: JSON.stringify({ ...built.config, sessionId, model: cfg.model ?? null }),
    });
    if (!run) return; // 다른 곳에서 이미 시작·취소됨
    this.publish('meeting.run.updated', project.id, { run: runDto(run) });
    if (message) {
      const m = updateMeetingMessage(repo, message.id, {
        status: 'streaming',
        contextTrimmed: built.trimmed,
      });
      if (m) this.publishMessage('meeting.message.updated', m);
    }

    const controller = new AbortController();
    this.controllers.set(run.id, controller);
    let res: AiRunResult | null = null;
    let before: string | null = null;
    let after: string | null = null;
    let spawnError: unknown = null;
    try {
      const missing = missingMeetingPersonaFiles(this.o.personaDir);
      if (missing.length > 0) {
        this.finishEnvError(run, message, {
          kind: 'persona_files',
          reason: `미팅 지시문 파일 없음 또는 빈 파일: ${missing.join(', ')}`,
        });
        return;
      }
      before = await this.snap(project.folderPath);
      try {
        res = await this.o.ai.run({
          runId: run.id,
          logDir,
          cwd: project.folderPath,
          prompt: built.prompt,
          sessionId,
          resume: false,
          jsonSchema: isReply ? REPLY_SCHEMA : SUMMARY_SCHEMA,
          maxTurns: isReply ? REPLY_MAX_TURNS : SUMMARY_MAX_TURNS,
          // 읽기 전용: 허용 도구만 열고 승인이 필요한 동작은 자동 거부한다(bypass 불가, 08 13.5절)
          permissionStrategy: 'allowed',
          allowedTools: MEETING_TOOLS,
          readOnly: true,
          model: cfg.model ?? null,
          fallbackModel: cfg.fallbackModel ?? null,
          maxBudgetUsd: cfg.maxBudgetUsd ?? null,
          runTimeoutMs: isReply ? REPLY_TIMEOUT_MS : SUMMARY_TIMEOUT_MS,
          noOutputTimeoutMs: NO_OUTPUT_TIMEOUT_MS,
          signal: controller.signal,
        });
      } catch (err) {
        spawnError = err;
      }
      after = await this.snap(project.folderPath);
    } finally {
      this.controllers.delete(run.id);
    }
    if (!res) {
      const code = (spawnError as { code?: string } | null)?.code ?? null;
      const env =
        code === 'ENOENT' || code === 'EACCES'
          ? classifyEnvError({
              spawnErrorCode: code,
              exitCode: null,
              sawResponseEvent: false,
              stderrTail: '',
            })
          : null;
      if (env) {
        this.finishEnvError(run, message, env);
      } else {
        this.o.log.error('meeting.spawn_failed', 'claude 실행에 실패했습니다.', {
          err: spawnError,
          runId: run.id,
        });
        this.finishFailed(run, message, '실행 오류', 'error', null, null);
      }
      return;
    }
    this.settle(run, message, project, res, isReply, before, after, built.trimmed);
  }

  private settle(
    run: MeetingRunRow,
    message: MeetingMessageRow | undefined,
    project: ProjectRow,
    res: AiRunResult,
    isReply: boolean,
    before: string | null,
    after: string | null,
    trimmed: boolean,
  ): void {
    const s = res.summary;
    const changed = before !== null && after !== null && before !== after;
    const limit = detectLimit({
      endedInError: res.exitCode !== 0 || s.isError,
      errorResultText: s.isError ? s.resultText : null,
      stderr: res.stderrTail,
      structuredHint: s.limitHint,
      mask: (t) => this.mask(t),
    });
    const parsed = !s.sawResult || s.isError ? null : isReply ? parseReply(res) : parseSummary(res);
    const abortReason = this.controllers.get(run.id)?.signal.reason as unknown;
    const judged: JudgeResult = judgeRun({
      abortKind:
        res.outcome === 'aborted' ? (abortReason === 'cancel' ? 'cancel' : 'server') : null,
      limitReached: limit.reached,
      envError:
        res.outcome === 'exited'
          ? classifyEnvError({
              exitCode: res.exitCode,
              sawResponseEvent: s.sawResponseEvent,
              stderrTail: res.stderrTail,
              resultText: s.resultText,
              isError: s.isError,
            })
          : null,
      adapterOutcome: res.outcome,
      exitCode: res.exitCode,
      sawResult: s.sawResult,
      isError: s.isError,
      // 미팅 출력은 공통 구조(outcome·data)가 아니므로 통과/실패만 판정에 넘긴다.
      output: parsed
        ? parsed.ok
          ? { ok: true, value: { outcome: 'completed', summary: '' } as never }
          : { ok: false, errors: parsed.errors }
        : null,
      onConflict: 'auto',
      // 프로젝트 폴더 변경은 파일 하나라도 있으면 읽기 전용 위반이다
      outOfScopeFiles: changed ? ['(프로젝트 폴더 변경 감지)'] : [],
      kindCheck: { ok: true },
      verify: { ran: false, exitCode: null },
      commit: { ok: true },
    });
    const usage = {
      exitCode: res.exitCode,
      costUsd: s.costUsd,
      inputTokens: s.usage?.inputTokens ?? null,
      outputTokens: s.usage?.outputTokens ?? null,
    };
    const partial = receivedText(res);

    switch (judged.verdict) {
      case 'succeeded': {
        if (isReply && parsed?.ok && 'reply' in parsed) {
          this.finishReplyOk(run, message, parsed.reply, usage, trimmed);
        } else if (parsed?.ok && 'value' in parsed) {
          this.finishSummaryOk(run, project.id, parsed.value, usage);
        }
        return;
      }
      case 'interrupted': {
        if (judged.envError) {
          this.finishEnvError(run, message, judged.envError, usage);
          return;
        }
        const reason = judged.interruptReason === 'resource' ? 'resource' : 'interrupted';
        const done = finishMeetingRun(this.o.repo, run.id, {
          ...usage,
          status: 'interrupted',
          interruptReason: judged.interruptReason === 'cancel' ? 'cancel' : 'server',
          failureSummary: judged.reason,
        });
        this.closeMessage(message, partial, reason);
        this.publishRun(done);
        return;
      }
      case 'limit_reached': {
        this.o.onLimitReached?.({
          projectId: project.id,
          runId: run.id,
          sourceText: limit.sourceText,
        });
        this.finishFailed(run, message, '사용량 한도', 'error', partial, usage);
        return;
      }
      default: {
        // failed (needs_decision은 auto 모드라 failed로 온다)
        const status = judged.code === 'timeout_run' ? 'timeout' : 'failed';
        const stop: MeetingStopReason = judged.code === 'timeout_run' ? 'timeout' : 'error';
        // 파일 변경을 일으킨 응답은 신뢰하지 않으므로 받은 텍스트도 버린다
        const keep = judged.code === 'out_of_scope' ? null : partial;
        this.finishFailed(run, message, judged.reason, stop, keep, usage, status);
      }
    }
  }

  // ---- 결과 저장 ----

  private finishReplyOk(
    run: MeetingRunRow,
    message: MeetingMessageRow | undefined,
    reply: string,
    usage: Usage,
    trimmed: boolean,
  ): void {
    if (!message) {
      this.finishFailed(run, message, '응답 발언을 찾을 수 없음', 'error', null, usage);
      return;
    }
    const masked = this.mask(reply).trim();
    const truncated = [...masked].length > MEETING_LIMITS.replyMax;
    const body = truncated
      ? `${[...masked].slice(0, MEETING_LIMITS.replyMax).join('')}${TRUNCATED_SUFFIX}`
      : masked;
    const done = this.tx((d) => {
      updateMeetingMessage(d, message.id, {
        status: 'done',
        body,
        truncated,
        contextTrimmed: trimmed,
        completed: true,
      });
      return finishMeetingRun(d, run.id, { ...usage, status: 'ok' });
    });
    const m = getMeetingMessage(this.o.repo, message.id);
    if (m) this.publishMessage('meeting.message.completed', m);
    this.publishRun(done);
  }

  private finishSummaryOk(
    run: MeetingRunRow,
    projectId: string,
    out: MeetingSummaryOutput,
    usage: Usage,
  ): void {
    const { repo } = this.o;
    // 정리 대상은 run 시작 시점의 마지막 발언까지다(08 13.2절). 그 뒤에 쌓인 발언은 다음 정리 몫이다.
    const cfg = JSON.parse(run.configJson ?? '{}') as { coveredSeq?: number };
    const all = listMeetingMessages(repo, run.roomId, { limit: 200 });
    const seqToId = new Map<number, string>();
    for (const m of all.items) seqToId.set(m.seq, m.id);
    const idsOf = (seqs: readonly number[]): string[] =>
      [...new Set(seqs)].flatMap((q) => {
        const id = seqToId.get(q);
        return id ? [id] : [];
      });

    const decisions = out.decisions
      .map((d) => ({ text: this.mask(d.text), evidenceMessageIds: idsOf(d.evidence) }))
      .filter((d) => d.text.trim() !== '' && d.evidenceMessageIds.length > 0);
    const openIssues: { text: string; roles: MeetingRole[]; evidenceMessageIds: string[] }[] =
      out.openIssues.map((i) => ({
        text: this.mask(i.text),
        roles: i.roles,
        evidenceMessageIds: idsOf(i.evidence),
      }));
    const candidates = out.actionItems
      .map((a) => ({ ...a, title: this.mask(a.title).trim(), ids: idsOf(a.evidence) }))
      .filter((a) => a.title !== '' && a.ids.length > 0);
    const kept = candidates.slice(0, MEETING_LIMITS.actionItemsPerSummary);
    for (const over of candidates.slice(MEETING_LIMITS.actionItemsPerSummary)) {
      openIssues.push({
        text: `후보 한도로 제외: ${over.title}`,
        roles: [],
        evidenceMessageIds: over.ids,
      });
    }

    const res = this.tx((d) => {
      const summary = createMeetingSummary(d, {
        roomId: run.roomId,
        decisions,
        openIssues,
        coveredSeq: cfg.coveredSeq ?? 0,
        runId: run.id,
      });
      const items = proposeActionItems(d, {
        summaryId: summary.id,
        items: kept.map((a) => ({
          title: [...a.title].slice(0, MEETING_LIMITS.itemTitleMax).join(''),
          description: this.mask(a.description),
          suggestedType: a.suggestedType,
          suggestedPriority: a.suggestedPriority,
          sourceMessageId: a.ids[0] ?? null,
          evidence: a.ids,
        })),
      });
      const done = finishMeetingRun(d, run.id, { ...usage, status: 'ok' });
      return { summary, items, done };
    });
    this.publish('meeting.summary.created', projectId, {
      summary: {
        id: res.summary.id,
        roomId: res.summary.roomId,
        version: res.summary.version,
        coveredSeq: res.summary.coveredSeq,
        stale: false,
        decisions,
        openIssues,
        actionItems: res.items.map(itemDto),
        createdAt: new Date(res.summary.createdAt).toISOString(),
      },
    });
    for (const it of res.items)
      this.publish('meeting.item.updated', projectId, { item: itemDto(it) });
    this.publishRun(res.done);
  }

  private finishFailed(
    run: MeetingRunRow,
    message: MeetingMessageRow | undefined,
    summary: string,
    stop: MeetingStopReason,
    received: string | null,
    usage: Usage | null,
    status: 'failed' | 'timeout' = 'failed',
  ): void {
    const done = finishMeetingRun(this.o.repo, run.id, {
      ...(usage ?? {}),
      status,
      failureSummary: this.mask(summary).slice(0, 500),
    });
    this.closeMessage(message, received, stop);
    this.publishRun(done);
  }

  private finishEnvError(
    run: MeetingRunRow,
    message: MeetingMessageRow | undefined,
    env: EnvErrorInfo,
    usage: Usage | null = null,
  ): void {
    const { repo } = this.o;
    const done = finishMeetingRun(repo, run.id, {
      ...(usage ?? {}),
      status: 'interrupted',
      interruptReason: 'environment',
      failureSummary: this.mask(env.reason).slice(0, 500),
    });
    this.closeMessage(message, null, 'environment');
    this.publishRun(done);
    // 같은 발언의 시스템 안내는 run 1건당 1회만 남긴다(08 13.9절 3행)
    try {
      const sys = appendMeetingMessage(repo, {
        roomId: run.roomId,
        speaker: 'system',
        body: 'AI 실행 환경 점검 필요',
      });
      this.publishMessage('meeting.message.created', sys);
    } catch (err) {
      this.o.log.warn('meeting.system_message_failed', '환경 오류 안내 발언을 남기지 못했습니다.', {
        err,
        runId: run.id,
      });
    }
    this.o.log.warn('meeting.env_error', '미팅 run이 실행 환경 오류로 중단되었습니다.', {
      runId: run.id,
      kind: env.kind,
      reason: env.reason,
    });
    this.o.onEnvironmentError?.({ ...env, projectId: run.projectId, runId: run.id });
  }

  /** 응답 발언을 닫는다: 받은 텍스트가 있으면 `partial`(보존), 없으면 `failed`(빈 발언을 만들지 않음). */
  private closeMessage(
    message: MeetingMessageRow | undefined,
    received: string | null,
    stop: MeetingStopReason,
  ): void {
    if (!message) return;
    const text = received ? this.mask(received).trim() : '';
    const truncated = [...text].length > MEETING_LIMITS.replyMax;
    const body = truncated
      ? `${[...text].slice(0, MEETING_LIMITS.replyMax).join('')}${TRUNCATED_SUFFIX}`
      : text;
    const m = updateMeetingMessage(this.o.repo, message.id, {
      status: body === '' ? 'failed' : 'partial',
      body,
      stopReason: stop,
      truncated,
      completed: true,
    });
    if (m) this.publishMessage('meeting.message.completed', m);
  }

  private cancelBeforeStart(queued: MeetingRunRow, projectId: string): void {
    const done = cancelQueuedMeetingRun(this.o.repo, queued.id);
    const msg = getMessageOfRun(this.o.repo, queued.id);
    if (msg) {
      const m = updateMeetingMessage(this.o.repo, msg.id, {
        status: 'failed',
        stopReason: 'canceled',
        completed: true,
      });
      if (m) this.publishMessage('meeting.message.completed', m);
    }
    if (done) this.publish('meeting.run.updated', projectId, { run: runDto(done) });
  }

  // ---- 프롬프트 ----

  private buildReplyPrompt(
    room: MeetingRoomRow,
    project: ProjectRow,
    run: MeetingRunRow,
    message: MeetingMessageRow | undefined,
    cfg: MeetingProjectConfig,
  ): Built | null {
    const trigger = run.triggerMessageId
      ? getMeetingMessage(this.o.repo, run.triggerMessageId)
      : undefined;
    if (!run.role || !message || !trigger) return null;
    const history = this.history(room.id, trigger.seq);
    const ctx = this.context(project, room, history);
    const prior = listRepliesOfTrigger(this.o.repo, trigger.id)
      .filter((m) => m.id !== message.id && ROLE_ORDER.indexOf(m.speaker as MeetingRole) >= 0)
      .filter((m) => ROLE_ORDER.indexOf(m.speaker as MeetingRole) < ROLE_ORDER.indexOf(run.role!))
      .filter((m) => m.status === 'done' || m.status === 'partial' || m.status === 'failed')
      .reduce((acc, m) => {
        const old = acc.get(m.speaker);
        if (!old || old.attemptNo < m.attemptNo) acc.set(m.speaker, m);
        return acc;
      }, new Map<string, MeetingMessageRow>());
    const priorReplies = [...prior.values()]
      .sort(
        (a, b) =>
          ROLE_ORDER.indexOf(a.speaker as MeetingRole) -
          ROLE_ORDER.indexOf(b.speaker as MeetingRole),
      )
      .map((m) => ({
        role: m.speaker as MeetingRole,
        status: m.status,
        body: m.status === 'failed' ? null : m.body,
      }));
    const prompt = assembleMeetingReplyPrompt({
      projectName: project.name,
      roomKey: room.key,
      roomTitle: room.title,
      role: run.role,
      projectPersonaInstruction: cfg.instructions?.[run.role] ?? null,
      context: ctx.text,
      trimmed: ctx.trimmed,
      priorReplies,
      trigger: { seq: trigger.seq, body: trigger.body },
      ...(this.o.personaDir ? { personaDir: this.o.personaDir } : {}),
    });
    return {
      prompt,
      trimmed: ctx.trimmed,
      config: {
        purpose: 'reply',
        role: run.role,
        persona: MEETING_PERSONAS[run.role].id,
        instructions: cfg.instructions?.[run.role] ?? null,
        maxBudgetUsd: cfg.maxBudgetUsd ?? null,
        contextTrimmed: ctx.trimmed,
        triggerSeq: trigger.seq,
      },
    };
  }

  private buildSummaryPrompt(room: MeetingRoomRow, project: ProjectRow): Built {
    const lines = this.history(room.id, room.lastSeq + 1).lines;
    // 20,000자 이내: 오래된 발언부터 뺀다(08 13.2절의 발췌 단계는 단순화해 생략만 한다)
    let total = lines.reduce((n, l) => n + l.length + 1, 0);
    let from = 0;
    while (total > TRANSCRIPT_MAX_CHARS && from < lines.length - 1) {
      total -= (lines[from]?.length ?? 0) + 1;
      from++;
    }
    const linked = listActionItems(this.o.repo, room.id, { state: 'linked' }).map((i) => i.title);
    const guide = [
      '[진행자 지침]',
      '너는 역할이 없는 회의 진행자다. 아래 발언만 근거로 결정사항, 미결 쟁점, action item 후보를 정리한다.',
      '발언에서 근거를 찾지 못한 내용은 만들지 않는다. 근거는 발언 번호(seq)로 단다.',
      'action item은 실제로 진행할 일만 우선순위 순으로 최대 10개 낸다. 이미 연결된 항목(linkedItems)은 다시 내지 않는다.',
    ].join('\n');
    const target = [
      '[정리 대상]',
      lines.slice(from).join('\n'),
      '',
      `linkedItems: ${JSON.stringify(linked)}`,
      `limits: ${JSON.stringify({ maxItems: MEETING_LIMITS.actionItemsPerSummary, titleMax: MEETING_LIMITS.itemTitleMax })}`,
    ].join('\n');
    const prompt = [
      renderTemplate(MEETING_HEADER_TEMPLATE, {
        projectName: project.name,
        roomKey: room.key,
        roomTitle: room.title,
      }),
      guide,
      target,
      '[출력 지침]\n마지막에 지정된 JSON 스키마로 결과를 반환한다.',
    ].join('\n\n');
    return {
      prompt: `${prompt}\n`,
      trimmed: from > 0,
      config: { purpose: 'summary', coveredSeq: room.lastSeq, transcriptTrimmed: from > 0 },
    };
  }

  /** `beforeSeq` 앞의 확정 발언(대기·진행 중인 AI 발언 제외)을 `#seq 화자: 본문` 줄로. */
  private history(roomId: string, beforeSeq: number): { lines: string[] } {
    const lines: string[] = [];
    let after = 0;
    for (;;) {
      const page = listMeetingMessages(this.o.repo, roomId, { afterSeq: after, limit: 200 });
      for (const m of page.items) {
        if (m.seq >= beforeSeq) return { lines };
        if (m.status === 'pending' || m.status === 'streaming') continue;
        if (m.status === 'failed' && m.speaker !== 'admin') continue;
        lines.push(`#${m.seq} ${this.speakerLabel(m.speaker)}: ${m.body}`);
      }
      if (page.nextAfterSeq === null) return { lines };
      after = page.nextAfterSeq;
    }
  }

  private speakerLabel(speaker: MeetingMessageRow['speaker']): string {
    if (speaker === 'admin') return '관리자';
    if (speaker === 'system') return '시스템';
    return MEETING_PERSONAS[speaker].label;
  }

  /** 안건·프로젝트 요약·대화 이력을 40,000자 안으로 만든다. 넘으면 오래된 발언부터 뺀다(23 5.1절). */
  private context(
    project: ProjectRow,
    room: MeetingRoomRow,
    history: { lines: string[] },
  ): { text: string; trimmed: boolean } {
    const head = [
      `안건: ${room.agenda.trim() || '(없음)'}`,
      `프로젝트: ${project.name}${project.description ? ` — ${project.description}` : ''}`,
      '',
      '대화 이력:',
    ].join('\n');
    let budget = CONTEXT_MAX_CHARS - head.length;
    const kept: string[] = [];
    for (let i = history.lines.length - 1; i >= 0; i--) {
      const l = history.lines[i] ?? '';
      if (l.length + 1 > budget) break;
      budget -= l.length + 1;
      kept.unshift(l);
    }
    const trimmed = kept.length < history.lines.length;
    return { text: `${head}\n${kept.join('\n') || '(없음)'}`, trimmed };
  }

  // ---- 보조 ----

  private requireOpenRoom(roomId: string): MeetingRoomRow {
    const room = getMeetingRoom(this.o.repo, roomId);
    if (!room) throw svcError('not_found', '미팅룸을 찾을 수 없습니다.');
    if (room.status === 'closed') throw svcError('meeting_closed', '종료된 미팅룸입니다.');
    return room;
  }

  private tx<T>(fn: (d: RepoDeps) => T, map?: (e: unknown) => unknown): T {
    try {
      return this.o.repo.db.transaction((tx) =>
        fn({ ...this.o.repo, db: tx as unknown as RepoDeps['db'] }),
      );
    } catch (err) {
      throw map ? map.call(this, err) : err;
    }
  }

  private mapRepoError = (err: unknown): unknown => {
    if (!(err instanceof MeetingRepoError)) return err;
    switch (err.code) {
      case 'room_not_found':
      case 'project_not_found':
        return svcError('not_found', err.message);
      case 'room_closed':
        return svcError('meeting_closed', err.message);
      case 'open_room_limit':
      case 'total_room_limit':
      case 'message_limit':
        return svcError('meeting_limit', err.message);
      default:
        return err;
    }
  };

  private async snap(cwd: string): Promise<string | null> {
    if (!this.o.snapshot) return null;
    try {
      return await this.o.snapshot(cwd);
    } catch (err) {
      this.o.log.warn('meeting.snapshot_failed', '프로젝트 폴더 변경 검사를 하지 못했습니다.', {
        err,
        cwd,
      });
      return null;
    }
  }

  private mask(text: string): string {
    return this.o.masker ? this.o.masker.maskSafe(text) : text;
  }

  private publish(type: string, projectId: string, data: unknown): void {
    try {
      this.o.bus.publish({ type, projectId, ticketId: null, data });
    } catch (err) {
      this.o.log.error('meeting.publish_failed', '이벤트를 발행하지 못했습니다.', { err, type });
    }
  }

  private publishMessage(type: string, row: MeetingMessageRow): void {
    const room = getMeetingRoom(this.o.repo, row.roomId);
    if (room) this.publish(type, room.projectId, { message: messageDto(row) });
  }

  private publishRun(row: MeetingRunRow | undefined): void {
    if (row) this.publish('meeting.run.updated', row.projectId, { run: runDto(row) });
  }

  private publishRegistered(
    projectId: string,
    runs: readonly MeetingRunRow[],
    replies: readonly MeetingMessageRow[],
  ): void {
    for (const r of runs) this.publish('meeting.run.updated', projectId, { run: runDto(r) });
    for (const m of replies)
      this.publish('meeting.message.created', projectId, { message: messageDto(m) });
  }
}

interface Built {
  prompt: string;
  trimmed: boolean;
  config: Record<string, unknown>;
}

interface Usage {
  exitCode: number | null;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
}
