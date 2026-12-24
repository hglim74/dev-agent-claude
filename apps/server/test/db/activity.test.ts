import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_KINDS,
  APPROVAL_STATES,
  AUDIT_ACTOR_TYPES,
  AUDIT_RESULTS,
  BRANCH_STATES,
  CLEANUP_ITEM_STATES,
  CLEANUP_RESULTS,
  CLEANUP_RULES,
  CLEANUP_TRIGGERS,
  COMMAND_KINDS,
  COMMAND_STATUSES,
  COMMENT_AUTHORS,
  COMMENT_KINDS,
  COMMENT_SOURCES,
  COMMIT_LINK_SOURCES,
  COMMIT_ORIGINS,
  DECISION_MODES,
  DECISION_STATES,
  DELIVERY_CHANNELS,
  DELIVERY_STATES,
  DEPLOY_STATES,
  DEPLOY_TARGETS,
  INCIDENT_DETECTORS,
  INCIDENT_DISPOSITIONS,
  INTERRUPT_REASONS,
  JOB_KINDS,
  JOB_RESOURCES,
  JOB_STATES,
  JOB_WAIT_REASONS,
  NOTIFICATION_EVENTS,
  PAUSE_CAUSES,
  PAUSE_STAGES,
  PERSONA_IDS,
  RELEASE_TRACKS,
  RETENTION_MS,
  RUN_STATUSES,
  SELF_UPDATE_MODES,
  SELF_UPDATE_RESULTS,
  SPEC_APPROVAL_BASES,
  SPEC_APPROVAL_STATUSES,
  SPEC_CATEGORIES,
  SPEC_REVISION_ACTIONS,
  SPEC_REVISION_AUTHORS,
} from '@devserver/shared';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { getTestRoot } from '../harness/test-root.js';
import { openDb, type DbHandle } from '../../src/db/client.js';
import { MIGRATIONS_DIR, readJournal, runMigrations } from '../../src/db/migrate.js';
import {
  UnresolvedRequestError,
  acquireCleanupLock,
  addCleanupItem,
  addCommentAnchor,
  addSpecApproval,
  addSpecRevision,
  answerDecisionRequest,
  appendAudit,
  appendEvent,
  approveCleanupCandidate,
  clearAllCleanupLocks,
  clearLimitEvent,
  countSelfUpdates,
  countUnreadNotifications,
  createAiSession,
  createApproval,
  createAttachment,
  createComment,
  createDecisionRequest,
  createDelivery,
  createNotification,
  createProject,
  createTicket,
  createUser,
  decideApproval,
  deleteAttachmentRows,
  editComment,
  enqueueJob,
  expireApprovals,
  finishCleanupRun,
  finishCommandRun,
  finishJob,
  finishRun,
  finishSelfUpdate,
  getJob,
  getOpenLimitEvent,
  getPendingApproval,
  hasApproved,
  listAuditByTarget,
  listCommentRevisions,
  listComments,
  listDispatchableJobs,
  listEventsAfter,
  listExpiredAttachments,
  listLatestCandidates,
  listLiveSpecApprovals,
  listTicketCommits,
  listTicketEvents,
  markCommentDelivered,
  markDeliveryAttemptFailed,
  markDeliverySent,
  markJobRunning,
  markJobWaiting,
  openLimitEvent,
  purgeExpired,
  recordCommit,
  recordIncident,
  resumeJob,
  softDeleteAttachment,
  softDeleteNote,
  startCleanupRun,
  startCommandRun,
  startRun,
  startSelfUpdate,
  summarizeIncident,
  supersedeSpecApprovals,
  upsertPushSubscription,
  upsertTicketBranch,
  appendTicketEvent,
  markNotificationRead,
  listDueDeliveries,
  listApprovals,
  setDecisionMode,
  type RepoDeps,
} from '../../src/db/repos/index.js';

async function freshDb(): Promise<{ h: DbHandle; deps: RepoDeps; clock: FakeClock }> {
  const h = openDb({ file: ':memory:' });
  await runMigrations(h);
  const clock = new FakeClock();
  return { h, deps: { db: h.db, clock, ids: new SequentialIdGen() }, clock };
}

function throwsConstraint(fn: () => unknown, pattern: RegExp = /constraint|append-only/i): void {
  expect(fn).toThrow(pattern);
}

/** 프로젝트·티켓·세션을 갖춘 기본 장면. */
function scene(deps: RepoDeps) {
  const user = createUser(deps, { username: 'admin', passwordHash: 'h' });
  const project = createProject(deps, {
    slug: 'alpha',
    ticketPrefix: 'ALP',
    name: 'Alpha',
    stack: 'node',
    folderPath: '/work/alpha',
    createdVia: 'onboarding',
  });
  const mk = (title = 't') =>
    createTicket(deps, { projectId: project.id, origin: 'admin', title, type: 'new_dev' });
  const ticket = mk();
  return { user, project, ticket, mk };
}

function aiJob(deps: RepoDeps, projectId: string, ticketId: string) {
  return enqueueJob(deps, {
    projectId,
    ticketId,
    kind: 'implement',
    resource: 'ai',
    persona: 'impl_backend',
  });
}

describe('shared 열거값과 DB CHECK (Step 7 테이블)', () => {
  it('shared의 목록이 DB CHECK의 허용 값과 정확히 같다', async () => {
    const { h } = await freshDb();
    const ddl = (t: string) =>
      // 줄 끝 주석은 `)`·따옴표를 포함할 수 있어 지우고 검사한다.
      (h.sqlite.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(t) as { sql: string }).sql
        .split('\n')
        .map((l) => l.replace(/--.*$/, ''))
        .join('\n');
    const allowed = (t: string, col: string): string[] => {
      const m = new RegExp(`\\b${col}\\s+[^,]*?CHECK\\s*\\(\\s*${col}\\s+IN\\s*\\(([^)]*)\\)`).exec(
        ddl(t),
      );
      if (!m) throw new Error(`${t}.${col} CHECK 없음`);
      return [...m[1]!.matchAll(/'([^']*)'/g)].map((x) => x[1]!).sort();
    };
    const cases: [string, string, readonly string[]][] = [
      ['comments', 'author', COMMENT_AUTHORS],
      ['comments', 'kind', COMMENT_KINDS],
      ['comments', 'source', COMMENT_SOURCES],
      ['decision_requests', 'mode', DECISION_MODES],
      ['decision_requests', 'state', DECISION_STATES],
      ['approvals', 'kind', APPROVAL_KINDS],
      ['approvals', 'state', APPROVAL_STATES],
      ['approvals', 'track', RELEASE_TRACKS],
      ['jobs', 'kind', JOB_KINDS],
      ['jobs', 'resource', JOB_RESOURCES],
      ['jobs', 'persona', PERSONA_IDS],
      ['jobs', 'state', JOB_STATES],
      ['jobs', 'wait_reason', JOB_WAIT_REASONS],
      ['jobs', 'pause_cause', PAUSE_CAUSES],
      ['jobs', 'pause_stage', PAUSE_STAGES],
      ['ai_sessions', 'persona', PERSONA_IDS],
      ['runs', 'status', RUN_STATUSES],
      ['runs', 'interrupt_reason', INTERRUPT_REASONS],
      ['runs', 'persona', PERSONA_IDS],
      ['command_runs', 'kind', COMMAND_KINDS],
      ['command_runs', 'status', COMMAND_STATUSES],
      ['command_runs', 'interrupt_reason', INTERRUPT_REASONS],
      ['ticket_branches', 'state', BRANCH_STATES],
      ['git_commits', 'link_source', COMMIT_LINK_SOURCES],
      ['git_commits', 'origin', COMMIT_ORIGINS],
      ['spec_documents', 'category', SPEC_CATEGORIES],
      ['spec_documents', 'approval_status', SPEC_APPROVAL_STATUSES],
      ['spec_revisions', 'action', SPEC_REVISION_ACTIONS],
      ['spec_revisions', 'author', SPEC_REVISION_AUTHORS],
      ['spec_approvals', 'basis', SPEC_APPROVAL_BASES],
      ['releases', 'deploy_target', DEPLOY_TARGETS],
      ['releases', 'track', RELEASE_TRACKS],
      ['releases', 'deploy_state', DEPLOY_STATES],
      ['notifications', 'event', NOTIFICATION_EVENTS],
      ['notification_deliveries', 'channel', DELIVERY_CHANNELS],
      ['notification_deliveries', 'state', DELIVERY_STATES],
      ['audit_logs', 'actor_type', AUDIT_ACTOR_TYPES],
      ['audit_logs', 'result', AUDIT_RESULTS],
      ['cleanup_runs', 'trigger_kind', CLEANUP_TRIGGERS],
      ['cleanup_runs', 'result', CLEANUP_RESULTS],
      ['cleanup_items', 'rule', CLEANUP_RULES],
      ['cleanup_items', 'state', CLEANUP_ITEM_STATES],
      ['incidents', 'detector', INCIDENT_DETECTORS],
      ['incidents', 'disposition', INCIDENT_DISPOSITIONS],
      ['self_updates', 'mode', SELF_UPDATE_MODES],
      ['self_updates', 'result', SELF_UPDATE_RESULTS],
    ];
    for (const [t, c, list] of cases) expect(allowed(t, c), `${t}.${c}`).toEqual([...list].sort());
    h.close();
  });
});

describe('0001 마이그레이션', () => {
  it('0000 데이터가 있는 DB에 적용해도 행이 보존되고 run FK가 추가된다', async () => {
    // 0000만 있는 마이그레이션 폴더를 임시로 만든다.
    const dir = fs.mkdtempSync(path.join(getTestRoot().root, 'mig-'));
    fs.mkdirSync(path.join(dir, 'meta'));
    const journal = readJournal();
    const first = journal[0]!;
    fs.copyFileSync(
      path.join(MIGRATIONS_DIR, `${first.tag}.sql`),
      path.join(dir, `${first.tag}.sql`),
    );
    fs.writeFileSync(
      path.join(dir, 'meta', '_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: [{ ...first, version: '6', breakpoints: true }],
      }),
    );
    const h = openDb({ file: ':memory:' });
    expect((await runMigrations(h, { migrationsFolder: dir })).applied).toEqual([first.tag]);
    const deps: RepoDeps = { db: h.db, clock: new FakeClock(), ids: new SequentialIdGen() };
    // 0002가 더하는 열은 현재 Drizzle 스키마가 읽으므로, 이 시험은 0001까지만 적용하고 열을 직접 더해 둔다.
    h.sqlite.exec('ALTER TABLE projects ADD COLUMN next_meeting_no INTEGER NOT NULL DEFAULT 1');
    const { ticket } = scene(deps);
    appendTicketEvent(deps, {
      ticketId: ticket.id,
      kind: 'field',
      actor: 'system',
      event: 'title',
    });
    const run = (s: string, ...x: unknown[]) => h.sqlite.prepare(s).run(...x);
    run(
      "INSERT INTO plans (id, ticket_id, kind, revision, result_hash, created_at) VALUES ('pl', ?, 'impl', 1, 'h', 1)",
      ticket.id,
    );
    run(
      "INSERT INTO plan_items (id, plan_id, seq, title, detail_json) VALUES ('pi', 'pl', 1, 'x', '{}')",
    );
    // 나머지 마이그레이션 적용(foreign_keys=OFF 구간에서 테이블 재작성)
    const second = journal[1]!;
    fs.copyFileSync(
      path.join(MIGRATIONS_DIR, `${second.tag}.sql`),
      path.join(dir, `${second.tag}.sql`),
    );
    fs.writeFileSync(
      path.join(dir, 'meta', '_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: [first, second].map((e) => ({ ...e, version: '6', breakpoints: true })),
      }),
    );
    expect((await runMigrations(h, { migrationsFolder: dir })).applied).toEqual([
      '0001_part2_activity',
    ]);
    expect(h.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(listTicketEvents(deps, ticket.id)).toHaveLength(1);
    expect(h.sqlite.prepare('SELECT count(*) c FROM plans').get()).toEqual({ c: 1 });
    // plans를 다시 만들어도 plan_items가 CASCADE로 지워지지 않았다.
    expect(h.sqlite.prepare('SELECT count(*) c FROM plan_items').get()).toEqual({ c: 1 });
    // 새 FK: 없는 run을 가리키면 거부
    throwsConstraint(
      () => run("UPDATE ticket_events SET run_id='nope' WHERE ticket_id=?", ticket.id),
      /FOREIGN KEY/i,
    );
    throwsConstraint(() => run("UPDATE plans SET source_run_id='nope'"), /FOREIGN KEY/i);
    const fks = (t: string) =>
      (
        h.sqlite
          .prepare(`SELECT "from", "table", on_delete FROM pragma_foreign_key_list('${t}')`)
          .all() as {
          from: string;
          table: string;
          on_delete: string;
        }[]
      ).filter((f) => f.table === 'runs');
    expect(fks('ticket_events')).toEqual([
      { from: 'run_id', table: 'runs', on_delete: 'SET NULL' },
    ]);
    expect(fks('plans')).toEqual([{ from: 'source_run_id', table: 'runs', on_delete: 'SET NULL' }]);
    expect(h.sqlite.pragma('foreign_key_check')).toEqual([]);
    h.close();
  });

  it('재작성한 테이블의 인덱스·고유 제약이 유지된다', async () => {
    const { h } = await freshDb();
    const idx = (t: string) =>
      (
        h.sqlite.prepare(`SELECT name FROM pragma_index_list('${t}')`).all() as { name: string }[]
      ).map((i) => i.name);
    expect(idx('ticket_events')).toContain('ix_ticket_events_ticket');
    expect(idx('plans')).toHaveLength(3); // 기본 키 + UNIQUE 2개(자동 인덱스)
    h.close();
  });
});

describe('감사 로그·이벤트·알림', () => {
  it('audit_logs는 UPDATE·DELETE가 모두 실패한다', async () => {
    const { h, deps } = await freshDb();
    const id = appendAudit(deps, {
      actorType: 'admin',
      action: 'project.delete',
      targetType: 'project',
      targetId: 'p1',
      projectId: 'gone',
      before: { a: 1 },
      result: 'success',
    });
    throwsConstraint(
      () => h.sqlite.prepare("UPDATE audit_logs SET result='failure' WHERE id=?").run(id),
      /append-only/,
    );
    throwsConstraint(
      () => h.sqlite.prepare('DELETE FROM audit_logs WHERE id=?').run(id),
      /append-only/,
    );
    expect(listAuditByTarget(deps, 'project', 'p1')).toHaveLength(1);
    // project_id에는 FK가 없다: 없는 프로젝트도 기록된다
    expect(listAuditByTarget(deps, 'project', 'p1')[0]!.projectId).toBe('gone');
    h.close();
  });

  it('알림은 dedupe_key로 한 번만 만들고 발송은 최대 4회 시도 후 failed', async () => {
    const { h, deps, clock } = await freshDb();
    const { ticket, project } = scene(deps);
    const a = createNotification(deps, {
      event: 'question',
      projectId: project.id,
      ticketId: ticket.id,
      title: 'q',
      dedupeKey: 'reminder:1',
    });
    const b = createNotification(deps, { event: 'question', title: 'q2', dedupeKey: 'reminder:1' });
    expect([a.created, b.created, b.notification.id]).toEqual([true, false, a.notification.id]);
    expect(countUnreadNotifications(deps)).toBe(1);
    createNotification(deps, {
      event: 'stage_progress',
      title: 's',
      inApp: false,
      dedupeKey: 'sp:1',
    });
    expect(countUnreadNotifications(deps)).toBe(1); // Slack만인 알림은 앱 목록에 없다
    expect(markNotificationRead(deps, a.notification.id)).toBe(true);
    expect(markNotificationRead(deps, a.notification.id)).toBe(false);
    expect(countUnreadNotifications(deps)).toBe(0);

    const d = createDelivery(deps, { notificationId: a.notification.id, channel: 'slack' });
    expect(listDueDeliveries(deps)).toHaveLength(1);
    const states: (string | undefined)[] = [];
    for (let i = 0; i < 4; i++) {
      states.push(markDeliveryAttemptFailed(deps, d.id, 'boom', clock.now() + 1000));
      clock.advance(1000);
    }
    expect(states).toEqual(['pending', 'pending', 'pending', 'failed']);
    expect(markDeliveryAttemptFailed(deps, d.id, 'x', 0)).toBeUndefined();
    expect(markDeliverySent(deps, d.id)).toBe(false);
    expect(listDueDeliveries(deps)).toHaveLength(0);
    h.close();
  });

  it('푸시 구독은 endpoint로 갱신하고, 알림 삭제 시 발송 기록이 CASCADE된다', async () => {
    const { h, deps } = await freshDb();
    const { user } = scene(deps);
    const s1 = upsertPushSubscription(deps, {
      userId: user.id,
      endpoint: 'https://e/1',
      p256dh: 'a',
      auth: 'b',
    });
    const s2 = upsertPushSubscription(deps, {
      userId: user.id,
      endpoint: 'https://e/1',
      p256dh: 'c',
      auth: 'd',
      deviceLabel: 'phone',
    });
    expect([s2.id, s2.p256dh, s2.deviceLabel]).toEqual([s1.id, 'c', 'phone']);
    const n = createNotification(deps, { event: 'incident', title: 'x', dedupeKey: 'k' });
    createDelivery(deps, {
      notificationId: n.notification.id,
      channel: 'web_push',
      subscriptionId: s1.id,
    });
    h.sqlite.prepare('DELETE FROM push_subscriptions WHERE id=?').run(s1.id);
    expect(h.sqlite.prepare('SELECT subscription_id s FROM notification_deliveries').get()).toEqual(
      { s: null },
    );
    h.sqlite.prepare('DELETE FROM notifications WHERE id=?').run(n.notification.id);
    expect(h.sqlite.prepare('SELECT count(*) c FROM notification_deliveries').get()).toEqual({
      c: 0,
    });
    h.close();
  });

  it('이벤트 버퍼는 증가하는 id로 Last-Event-ID 이후만 돌려 준다', async () => {
    const { h, deps } = await freshDb();
    const e1 = appendEvent(deps, { type: 'ticket.updated', payload: { a: 1 } });
    const e2 = appendEvent(deps, { type: 'ticket.updated', ticketId: 't', payload: { a: 2 } });
    expect(e2.id).toBeGreaterThan(e1.id);
    expect(listEventsAfter(deps, e1.id).map((e) => e.id)).toEqual([e2.id]);
    h.close();
  });
});

describe('코멘트·첨부', () => {
  it('dedupe_key, 편집 이력, note 삭제는 본문을 보존한다', async () => {
    const { h, deps } = await freshDb();
    const { ticket, user } = scene(deps);
    const base = {
      ticketId: ticket.id,
      author: 'admin',
      kind: 'note',
      source: 'web',
      userId: user.id,
    } as const;
    const n = createComment(deps, { ...base, body: '첫 본문' }).comment;
    expect(editComment(deps, n.id, '고친 본문')?.editedAt).not.toBeNull();
    expect(listCommentRevisions(deps, n.id).map((r) => r.body)).toEqual(['첫 본문']);
    expect(softDeleteNote(deps, n.id)).toBe(true);
    expect(softDeleteNote(deps, n.id)).toBe(false);
    expect(editComment(deps, n.id, '삭제 후')).toBeUndefined();
    expect(listCommentRevisions(deps, n.id).map((r) => r.body)).toEqual(['첫 본문', '고친 본문']);
    expect(listComments(deps, ticket.id)).toHaveLength(0);
    expect(listComments(deps, ticket.id, { includeDeleted: true })).toHaveLength(1);

    const ai = createComment(deps, {
      ticketId: ticket.id,
      author: 'ai',
      kind: 'progress',
      body: 'p',
      source: 'server',
      dedupeKey: 'p:1',
    });
    const dup = createComment(deps, {
      ticketId: ticket.id,
      author: 'system',
      kind: 'error',
      body: '중복',
      source: 'server',
      dedupeKey: 'p:1',
    });
    expect([ai.created, dup.created, dup.comment.id]).toEqual([true, false, ai.comment.id]);
    // AI 코멘트는 note가 아니므로 삭제할 수 없다
    expect(softDeleteNote(deps, ai.comment.id)).toBe(false);
    throwsConstraint(() =>
      createComment(deps, {
        ticketId: ticket.id,
        author: 'ai',
        kind: 'bogus' as never,
        body: 'x',
        source: 'server',
      }),
    );
    h.close();
  });

  it('delivered_run_id는 처음 전달된 run만 기록한다', async () => {
    const { h, deps } = await freshDb();
    const { ticket, project } = scene(deps);
    const job = aiJob(deps, project.id, ticket.id);
    const s = createAiSession(deps, {
      id: 'sess',
      projectId: project.id,
      ticketId: ticket.id,
      cwd: '/w',
      persona: 'impl_backend',
    });
    const r1 = startRun(deps, {
      jobId: job.id,
      projectId: project.id,
      ticketId: ticket.id,
      sessionId: s.id,
      persona: 'impl_backend',
      config: {},
      input: {},
      logDir: 'l1',
    });
    const c = createComment(deps, {
      ticketId: ticket.id,
      author: 'admin',
      kind: 'note',
      body: 'n',
      source: 'web',
    }).comment;
    expect(markCommentDelivered(deps, c.id, r1.id)).toBe(true);
    expect(markCommentDelivered(deps, c.id, r1.id)).toBe(false);
    h.close();
  });

  it('spec 검토 앵커와 첨부(크기 상한·30일 후 삭제 대상)', async () => {
    const { h, deps, clock } = await freshDb();
    const { ticket } = scene(deps);
    const c = createComment(deps, {
      ticketId: ticket.id,
      author: 'admin',
      kind: 'note',
      body: 'n',
      source: 'web',
    }).comment;
    addCommentAnchor(deps, { commentId: c.id, path: 'spec/a.md', commitSha: 'a'.repeat(40) });
    throwsConstraint(() =>
      addCommentAnchor(deps, { commentId: c.id, path: 'spec/a.md', commitSha: 'b' }),
    );
    const att = createAttachment(deps, {
      ticketId: ticket.id,
      fileName: 'a.png',
      storedPath: 'attachments/1',
      mimeType: 'image/png',
      sizeBytes: 20 * 1024 * 1024,
      sha256: 'x',
    });
    throwsConstraint(() =>
      createAttachment(deps, {
        ticketId: ticket.id,
        fileName: 'b',
        storedPath: 'attachments/2',
        mimeType: 'a/b',
        sizeBytes: 20 * 1024 * 1024 + 1,
        sha256: 'x',
      }),
    );
    throwsConstraint(() =>
      createAttachment(deps, {
        ticketId: ticket.id,
        fileName: 'c',
        storedPath: 'attachments/1',
        mimeType: 'a/b',
        sizeBytes: 1,
        sha256: 'x',
      }),
    );
    expect(softDeleteAttachment(deps, att.id)).toBe(true);
    expect(listExpiredAttachments(deps)).toHaveLength(0);
    clock.advance(RETENTION_MS.attachments + 1);
    expect(listExpiredAttachments(deps).map((a) => a.id)).toEqual([att.id]);
    expect(deleteAttachmentRows(deps, [att.id])).toBe(1);
    h.close();
  });
});

describe('질문·승인', () => {
  function mkQuestion(deps: RepoDeps, ticketId: string) {
    return createComment(deps, {
      ticketId,
      author: 'ai',
      kind: 'question',
      body: 'q?',
      source: 'server',
    }).comment;
  }

  it('미해결 질문과 승인 요청은 합쳐서 티켓당 1건이다', async () => {
    const { h, deps } = await freshDb();
    const { ticket } = scene(deps);
    const q = mkQuestion(deps, ticket.id);
    const dr = createDecisionRequest(deps, {
      ticketId: ticket.id,
      questionCommentId: q.id,
      mode: 'ask',
      stage: 'implementing',
      summary: 's',
      options: [
        { no: 1, text: 'a', recommended: true },
        { no: 2, text: 'b' },
      ],
    });
    const req = createComment(deps, {
      ticketId: ticket.id,
      author: 'system',
      kind: 'approval_request',
      body: 'r',
      source: 'server',
    }).comment;
    const approvalInput = {
      ticketId: ticket.id,
      kind: 'spec',
      requestCommentId: req.id,
      commitSha: 'c1',
    } as const;
    expect(() => createApproval(deps, approvalInput)).toThrow(UnresolvedRequestError);
    expect(() =>
      createDecisionRequest(deps, {
        ticketId: ticket.id,
        questionCommentId: req.id,
        mode: 'ask',
        stage: 's',
        summary: 's',
        options: [],
      }),
    ).toThrow(UnresolvedRequestError);
    // 첫 답변만 유효
    const a1 = createComment(deps, {
      ticketId: ticket.id,
      author: 'admin',
      kind: 'answer',
      body: '1',
      source: 'web',
    }).comment;
    expect(setDecisionMode(deps, dr.id, 'pause')).toBe(true);
    expect(answerDecisionRequest(deps, dr.id, { answerCommentId: a1.id, selectedOption: 1 })).toBe(
      true,
    );
    expect(answerDecisionRequest(deps, dr.id, { answerCommentId: a1.id, selectedOption: 2 })).toBe(
      false,
    );
    expect(setDecisionMode(deps, dr.id, 'ask')).toBe(false);
    // 질문이 풀리면 승인 요청을 만들 수 있다
    const ap = createApproval(deps, {
      ...approvalInput,
      documents: [
        { path: 'spec/a.md', blobSha: 'b1' },
        { path: 'spec/old.md', blobSha: null },
      ],
    });
    expect(getPendingApproval(deps, ticket.id)?.id).toBe(ap.id);
    h.close();
  });

  it('질문 코멘트당 decision_request는 1건이고, 열린 질문은 티켓당 1건(부분 유일 인덱스)', async () => {
    const { h, deps } = await freshDb();
    const { ticket } = scene(deps);
    const q = mkQuestion(deps, ticket.id);
    const q2 = mkQuestion(deps, ticket.id);
    const run = (s: string, ...x: unknown[]) => h.sqlite.prepare(s).run(...x);
    const ins =
      "INSERT INTO decision_requests (id, ticket_id, question_comment_id, mode, stage, summary, options_json, created_at) VALUES (?, ?, ?, 'ask', 's', 's', '[]', 1)";
    run(ins, 'd1', ticket.id, q.id);
    throwsConstraint(() => run(ins, 'd2', ticket.id, q.id));
    throwsConstraint(() => run(ins, 'd3', ticket.id, q2.id)); // ux_decision_open
    run("UPDATE decision_requests SET state='answered' WHERE id='d1'");
    run(ins, 'd3', ticket.id, q2.id);
    h.close();
  });

  it('승인: 첫 결정만 유효, 만료, approved만 진입 검사 통과, apply 불변식', async () => {
    const { h, deps } = await freshDb();
    const { ticket, user } = scene(deps);
    const req = createComment(deps, {
      ticketId: ticket.id,
      author: 'system',
      kind: 'approval_request',
      body: 'r',
      source: 'server',
    }).comment;
    const ap = createApproval(deps, {
      ticketId: ticket.id,
      kind: 'spec',
      requestCommentId: req.id,
      commitSha: 'c1',
      returnStatus: 'implementing',
      criteria: ['APC-2'],
    });
    expect(hasApproved(deps, ticket.id, 'spec')).toBe(false);
    const dc = createComment(deps, {
      ticketId: ticket.id,
      author: 'admin',
      kind: 'approval',
      body: 'ok',
      source: 'web',
    }).comment;
    expect(
      decideApproval(deps, ap.id, {
        state: 'approved',
        decisionCommentId: dc.id,
        decidedBy: user.id,
      }),
    ).toBe(true);
    expect(decideApproval(deps, ap.id, { state: 'rejected' })).toBe(false);
    expect(hasApproved(deps, ticket.id, 'spec')).toBe(true);
    expect(expireApprovals(deps, ticket.id, 'spec 다시 작성', 'spec')).toBe(1);
    expect(hasApproved(deps, ticket.id, 'spec')).toBe(false);
    expect(listApprovals(deps, ticket.id)[0]?.expiredReason).toBe('spec 다시 작성');
    // apply만 base_commit_sha를 가진다
    const req2 = createComment(deps, {
      ticketId: ticket.id,
      author: 'system',
      kind: 'approval_request',
      body: 'r2',
      source: 'server',
    }).comment;
    throwsConstraint(() =>
      createApproval(deps, {
        ticketId: ticket.id,
        kind: 'apply',
        requestCommentId: req2.id,
        commitSha: 'm',
      }),
    );
    throwsConstraint(() =>
      createApproval(deps, {
        ticketId: ticket.id,
        kind: 'spec',
        requestCommentId: req2.id,
        commitSha: 'm',
        baseCommitSha: 'c',
      }),
    );
    expect(
      createApproval(deps, {
        ticketId: ticket.id,
        kind: 'apply',
        requestCommentId: req2.id,
        commitSha: 'm',
        baseCommitSha: 'c',
      }).kind,
    ).toBe('apply');
    h.close();
  });
});

describe('작업 큐·run', () => {
  it('CHECK: ai 작업만 persona, waiting은 wait_reason, 자원 대기는 일시정지 정보', async () => {
    const { h, deps } = await freshDb();
    const { ticket, project, mk } = scene(deps);
    throwsConstraint(() =>
      enqueueJob(deps, {
        projectId: project.id,
        ticketId: ticket.id,
        kind: 'implement',
        resource: 'ai',
      }),
    );
    throwsConstraint(() =>
      enqueueJob(deps, {
        projectId: project.id,
        ticketId: ticket.id,
        kind: 'build',
        resource: 'build',
        persona: 'impl_backend',
      }),
    );
    const t2 = mk('b');
    const j = enqueueJob(deps, {
      projectId: project.id,
      ticketId: t2.id,
      kind: 'build',
      resource: 'build',
    });
    const run = (s: string, ...x: unknown[]) => h.sqlite.prepare(s).run(...x);
    throwsConstraint(() => run("UPDATE jobs SET state='waiting' WHERE id=?", j.id));
    throwsConstraint(() => run("UPDATE jobs SET wait_reason='answer' WHERE id=?", j.id));
    throwsConstraint(() =>
      run("UPDATE jobs SET state='waiting', wait_reason='resource' WHERE id=?", j.id),
    );
    run(
      "UPDATE jobs SET state='waiting', wait_reason='resource', pause_cause='memory', paused_at=1 WHERE id=?",
      j.id,
    );
    throwsConstraint(() => run('UPDATE jobs SET port_slot=16 WHERE id=?', j.id));
    h.close();
  });

  it('티켓당 활성 작업 1개, 머지·포트 직렬화 인덱스', async () => {
    const { h, deps, clock } = await freshDb();
    const { ticket, project, mk } = scene(deps);
    const names = (
      h.sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as {
        name: string;
      }[]
    ).map((i) => i.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'ux_jobs_running_ticket',
        'ux_jobs_running_merge',
        'ux_jobs_running_port',
        'ux_jobs_active_ticket',
        'ix_jobs_dispatch',
      ]),
    );
    const j1 = aiJob(deps, project.id, ticket.id);
    // 같은 티켓에 활성 작업이 있으면 새 작업을 등록할 수 없다
    throwsConstraint(() => aiJob(deps, project.id, ticket.id));
    expect(markJobRunning(deps, j1.id)).toBe(true);
    expect(markJobRunning(deps, j1.id)).toBe(false);
    // running 중에도 같은 티켓의 두 번째 작업은 불가. 끝나면 가능
    throwsConstraint(() => aiJob(deps, project.id, ticket.id));
    expect(finishJob(deps, j1.id, 'succeeded')).toBe(true);
    expect(finishJob(deps, j1.id, 'failed')).toBe(false);
    const j2 = aiJob(deps, project.id, ticket.id);

    // 같은 프로젝트의 머지 작업은 동시에 running일 수 없다
    const t2 = mk('b');
    const t3 = mk('c');
    const m1 = enqueueJob(deps, {
      projectId: project.id,
      ticketId: t2.id,
      kind: 'merge',
      resource: 'other',
    });
    const m2 = enqueueJob(deps, {
      projectId: project.id,
      ticketId: t3.id,
      kind: 'merge_sub',
      resource: 'other',
    });
    expect(markJobRunning(deps, m1.id)).toBe(true);
    throwsConstraint(() => markJobRunning(deps, m2.id));
    expect(getJob(deps, m2.id)?.state).toBe('queued');
    // 같은 프로젝트의 다른 티켓은 동시에 running 가능
    expect(markJobRunning(deps, j2.id, { portSlot: 3 })).toBe(true);
    // 같은 포트 슬롯은 동시에 쓸 수 없다
    const t4 = mk('d');
    const b = enqueueJob(deps, {
      projectId: project.id,
      ticketId: t4.id,
      kind: 'build',
      resource: 'build',
    });
    throwsConstraint(() => markJobRunning(deps, b.id, { portSlot: 3 }));
    expect(markJobRunning(deps, b.id, { portSlot: 4 })).toBe(true);
    // 다른 프로젝트의 머지는 동시에 가능
    const p2 = createProject(deps, {
      slug: 'beta',
      ticketPrefix: 'BET',
      name: 'B',
      stack: 'node',
      folderPath: '/work/beta',
      createdVia: 'onboarding',
    });
    const tb = createTicket(deps, {
      projectId: p2.id,
      origin: 'admin',
      title: 'x',
      type: 'new_dev',
    });
    const mb = enqueueJob(deps, {
      projectId: p2.id,
      ticketId: tb.id,
      kind: 'merge',
      resource: 'other',
    });
    expect(markJobRunning(deps, mb.id)).toBe(true);
    clock.advance(1);
    h.close();
  });

  it('배정 후보는 중단 복구 → 등록 순이고 not_before_at 전에는 제외, 대기·재개', async () => {
    const { h, deps, clock } = await freshDb();
    const { ticket, project, mk } = scene(deps);
    const t2 = mk('b');
    const t3 = mk('c');
    const a = aiJob(deps, project.id, ticket.id);
    clock.advance(10);
    const b = enqueueJob(deps, {
      projectId: project.id,
      ticketId: t2.id,
      kind: 'implement',
      resource: 'ai',
      persona: 'impl_general',
      queueRank: 0,
    });
    const c = enqueueJob(deps, {
      projectId: project.id,
      ticketId: t3.id,
      kind: 'implement',
      resource: 'ai',
      persona: 'impl_general',
      notBeforeAt: clock.now() + 1000,
    });
    expect(listDispatchableJobs(deps).map((j) => j.id)).toEqual([b.id, a.id]);
    clock.advance(1000);
    expect(listDispatchableJobs(deps).map((j) => j.id)).toEqual([b.id, a.id, c.id]);

    expect(markJobRunning(deps, a.id, { portSlot: 1 })).toBe(true);
    expect(markJobWaiting(deps, a.id, 'limit', { notBeforeAt: clock.now() + 500 })).toBe(true);
    const w = getJob(deps, a.id)!;
    expect([w.state, w.waitReason, w.portSlot, w.retryCount]).toEqual([
      'waiting',
      'limit',
      null,
      0,
    ]);
    expect(resumeJob(deps, a.id, { queueRank: 0 })).toBe(true);
    expect(resumeJob(deps, a.id)).toBe(false);
    expect(getJob(deps, a.id)?.queueRank).toBe(0);
    h.close();
  });

  it('run: 시도 번호 증가, 한 번만 종료, interrupt_reason은 interrupted일 때만', async () => {
    const { h, deps } = await freshDb();
    const { ticket, project } = scene(deps);
    const job = aiJob(deps, project.id, ticket.id);
    const s = createAiSession(deps, {
      id: 'sess-1',
      projectId: project.id,
      ticketId: ticket.id,
      cwd: '/w',
      persona: 'impl_backend',
    });
    const base = {
      jobId: job.id,
      projectId: project.id,
      ticketId: ticket.id,
      sessionId: s.id,
      persona: 'impl_backend',
      config: { a: 1 },
      input: { t: 'x' },
    } as const;
    const r1 = startRun(deps, { ...base, logDir: 'logs/runs/1' });
    expect(r1.attemptNo).toBe(1);
    expect(
      finishRun(deps, r1.id, {
        status: 'interrupted',
        interruptReason: 'resource',
        exitCode: null,
      }),
    ).toBe(true);
    expect(finishRun(deps, r1.id, { status: 'failed' })).toBe(false);
    const r2 = startRun(deps, { ...base, logDir: 'logs/runs/2' });
    expect(r2.attemptNo).toBe(2);
    expect(
      finishRun(deps, r2.id, {
        status: 'succeeded',
        interruptReason: 'stop',
        turns: 3,
        costUsd: 0.5,
        result: { ok: true },
      }),
    ).toBe(true);
    const row = h.sqlite
      .prepare('SELECT interrupt_reason i, result_json r FROM runs WHERE id=?')
      .get(r2.id);
    expect(row).toEqual({ i: null, r: '{"ok":true}' });
    throwsConstraint(() =>
      h.sqlite.prepare("UPDATE runs SET interrupt_reason='stop' WHERE id=?").run(r2.id),
    );
    // 명령 실행
    const cr = startCommandRun(deps, {
      jobId: job.id,
      runId: r2.id,
      kind: 'verify',
      command: 'npm test',
      logPath: 'l',
    });
    expect(finishCommandRun(deps, cr.id, { status: 'failed', exitCode: 1 })).toBe(true);
    expect(finishCommandRun(deps, cr.id, { status: 'succeeded' })).toBe(false);
    h.close();
  });

  it('외래키 삭제 동작: 작업 삭제 → run CASCADE → 코멘트·이력의 run_id는 SET NULL, 프로젝트는 RESTRICT', async () => {
    const { h, deps } = await freshDb();
    const { ticket, project } = scene(deps);
    const job = aiJob(deps, project.id, ticket.id);
    const s = createAiSession(deps, {
      id: 'sess-2',
      projectId: project.id,
      ticketId: ticket.id,
      cwd: '/w',
      persona: 'impl_backend',
    });
    const r = startRun(deps, {
      jobId: job.id,
      projectId: project.id,
      ticketId: ticket.id,
      sessionId: s.id,
      persona: 'impl_backend',
      config: {},
      input: {},
      logDir: 'l',
    });
    const c = createComment(deps, {
      ticketId: ticket.id,
      author: 'ai',
      kind: 'progress',
      body: 'p',
      source: 'server',
      runId: r.id,
    }).comment;
    appendTicketEvent(deps, {
      ticketId: ticket.id,
      kind: 'field',
      actor: 'ai',
      event: 'x',
      runId: r.id,
    });
    h.sqlite
      .prepare(
        "INSERT INTO plans (id, ticket_id, kind, revision, source_run_id, result_hash, created_at) VALUES ('pl', ?, 'impl', 1, ?, 'h', 1)",
      )
      .run(ticket.id, r.id);
    const cr = startCommandRun(deps, {
      jobId: job.id,
      runId: r.id,
      kind: 'verify',
      command: 'x',
      logPath: 'l',
    });
    throwsConstraint(
      () => h.sqlite.prepare('DELETE FROM projects WHERE id=?').run(project.id),
      /FOREIGN KEY/i,
    );
    throwsConstraint(
      () =>
        h.sqlite.prepare('DELETE FROM ai_sessions WHERE id=?').run(s.id) &&
        h.sqlite.prepare('DELETE FROM projects WHERE id=?').run(project.id),
      /FOREIGN KEY/i,
    );
    h.sqlite.prepare('DELETE FROM runs WHERE id=?').run(r.id);
    expect(h.sqlite.prepare('SELECT run_id r FROM comments WHERE id=?').get(c.id)).toEqual({
      r: null,
    });
    expect(h.sqlite.prepare('SELECT run_id r FROM ticket_events').get()).toEqual({ r: null });
    expect(h.sqlite.prepare("SELECT source_run_id r FROM plans WHERE id='pl'").get()).toEqual({
      r: null,
    });
    expect(h.sqlite.prepare('SELECT run_id r FROM command_runs WHERE id=?').get(cr.id)).toEqual({
      r: null,
    });
    // 티켓 삭제 → 작업·세션·코멘트 CASCADE
    h.sqlite.prepare('DELETE FROM tickets WHERE id=?').run(ticket.id);
    for (const t of ['jobs', 'ai_sessions', 'comments', 'command_runs']) {
      expect(h.sqlite.prepare(`SELECT count(*) c FROM ${t}`).get(), t).toEqual({ c: 0 });
    }
    h.close();
  });

  it('한도 사건은 열린 것이 최대 1건', async () => {
    const { h, deps, clock } = await freshDb();
    const a = openLimitEvent(deps, { resumeAt: clock.now() + 1000, sourceText: 'limit' });
    const b = openLimitEvent(deps, { resumeAt: clock.now() + 2000 });
    expect([a.created, b.created, b.event.id]).toEqual([true, false, a.event.id]);
    expect(getOpenLimitEvent(deps)?.id).toBe(a.event.id);
    throwsConstraint(() =>
      h.sqlite
        .prepare("INSERT INTO limit_events (id, detected_at, resume_at) VALUES ('x', 1, 2)")
        .run(),
    );
    expect(clearLimitEvent(deps, a.event.id)).toBe(true);
    expect(clearLimitEvent(deps, a.event.id)).toBe(false);
    expect(openLimitEvent(deps, { resumeAt: 5 }).created).toBe(true);
    h.close();
  });
});

describe('브랜치·commit·spec', () => {
  it('브랜치 upsert, commit 연결(하위 티켓 포함), spec 개정은 commit이 먼저 있어야 한다', async () => {
    const { h, deps } = await freshDb();
    const { ticket, project } = scene(deps);
    const sub = createTicket(deps, {
      projectId: project.id,
      origin: 'plan',
      title: 's',
      type: 'subtask',
      parentId: ticket.id,
      planOrder: 1,
    });
    const sha = (c: string) => c.repeat(40);
    const b1 = upsertTicketBranch(deps, {
      ticketId: ticket.id,
      branchName: 'ticket/ALP-1',
      baseCommit: sha('a'),
      headCommit: sha('a'),
      state: 'active',
    });
    const b2 = upsertTicketBranch(deps, {
      ticketId: ticket.id,
      branchName: 'ticket/ALP-1',
      baseCommit: sha('a'),
      headCommit: sha('b'),
      state: 'merged',
      mergeCommitSha: sha('c'),
    });
    expect([b1.headCommit, b2.headCommit, b2.state]).toEqual([sha('a'), sha('b'), 'merged']);
    throwsConstraint(() =>
      upsertTicketBranch(deps, {
        ticketId: sub.id,
        branchName: 'x',
        baseCommit: 'a',
        headCommit: 'a',
        state: 'bogus' as never,
      }),
    );

    recordCommit(deps, {
      projectId: project.id,
      sha: sha('1'),
      ticketId: ticket.id,
      origin: 'server',
      subject: 'a',
      committedAt: 10,
    });
    recordCommit(deps, {
      projectId: project.id,
      sha: sha('2'),
      ticketId: sub.id,
      origin: 'ai',
      linkSource: 'trailer',
      subject: 'b',
      committedAt: 20,
    });
    recordCommit(deps, {
      projectId: project.id,
      sha: sha('3'),
      origin: 'external',
      subject: 'c',
      committedAt: 30,
    });
    // 같은 commit을 다시 기록하면 연결·기본 브랜치 여부를 갱신
    recordCommit(deps, {
      projectId: project.id,
      sha: sha('3'),
      ticketId: ticket.id,
      linkSource: 'manual',
      origin: 'external',
      onDefaultBranch: 1,
      subject: 'c',
      committedAt: 30,
    });
    expect(listTicketCommits(deps, ticket.id).map((c) => c.sha)).toEqual([
      sha('1'),
      sha('2'),
      sha('3'),
    ]);
    expect(h.sqlite.prepare('SELECT count(*) c FROM git_commits').get()).toEqual({ c: 3 });

    addSpecRevision(deps, {
      projectId: project.id,
      commitSha: sha('1'),
      path: 'spec/a.md',
      summary: 's',
      author: 'ai',
      baseVersion: 0,
    });
    throwsConstraint(
      () =>
        addSpecRevision(deps, {
          projectId: project.id,
          commitSha: sha('9'),
          path: 'spec/a.md',
          summary: 's',
          author: 'ai',
          baseVersion: 0,
        }),
      /FOREIGN KEY/i,
    );
    // commit 행을 지우면 개정은 CASCADE (티켓 삭제는 commit.ticket_id를 SET NULL)
    h.sqlite.prepare('DELETE FROM tickets WHERE id=?').run(ticket.id);
    expect(
      h.sqlite.prepare('SELECT ticket_id t FROM git_commits WHERE sha=?').get(sha('1')),
    ).toEqual({ t: null });
    h.close();
  });

  it('spec_documents: spec 문서만 approval_status를 가진다', async () => {
    const { h } = await freshDb();
    const { project } = scene({ db: h.db, clock: new FakeClock(), ids: new SequentialIdGen() });
    const run = (cat: string, st: string | null) =>
      h.sqlite
        .prepare(
          'INSERT INTO spec_documents (project_id, path, category, approval_status, updated_at) VALUES (?, ?, ?, ?, 1)',
        )
        .run(project.id, `p-${cat}-${st}`, cat, st);
    run('spec', 'draft');
    run('index', null);
    throwsConstraint(() => run('spec', null));
    throwsConstraint(() => run('guide', 'draft'));
    h.close();
  });

  it('spec 승인 기록: 같은 (경로, blob)의 유효 승인은 1건, 내용이 바뀌면 superseded', async () => {
    const { h, deps } = await freshDb();
    const { project } = scene(deps);
    const mk = (blob: string) =>
      addSpecApproval(deps, {
        projectId: project.id,
        path: 'spec/a.md',
        blobSha: blob,
        commitSha: 'c',
        basis: 'manual',
      });
    mk('b1');
    throwsConstraint(() => mk('b1'));
    mk('b2');
    expect(listLiveSpecApprovals(deps, project.id, 'spec/a.md')).toHaveLength(2);
    expect(supersedeSpecApprovals(deps, project.id, 'spec/a.md', 'b2')).toBe(1);
    expect(listLiveSpecApprovals(deps, project.id, 'spec/a.md').map((a) => a.blobSha)).toEqual([
      'b2',
    ]);
    // 과거 내용으로 복원하면 이전 blob 승인이 superseded이므로 새 승인을 받을 수 있다
    expect(mk('b1').blobSha).toBe('b1');
    h.close();
  });

  it('릴리즈 테이블: 티켓당 1행, manual step은 releases CASCADE', async () => {
    const { h, deps } = await freshDb();
    const { ticket, project } = scene(deps);
    const ins =
      "INSERT INTO releases (ticket_id, project_id, config_json, deploy_target, updated_at) VALUES (?, ?, '{}', 'none', 1)";
    h.sqlite.prepare(ins).run(ticket.id, project.id);
    throwsConstraint(() => h.sqlite.prepare(ins).run(ticket.id, project.id));
    h.sqlite
      .prepare(
        "INSERT INTO release_manual_steps (id, ticket_id, instructions, verify_hint, created_at) VALUES ('m', ?, 'i', 'v', 1)",
      )
      .run(ticket.id);
    throwsConstraint(() => h.sqlite.prepare("UPDATE releases SET deploy_state='bogus'").run());
    h.sqlite.prepare('DELETE FROM tickets WHERE id=?').run(ticket.id);
    expect(h.sqlite.prepare('SELECT count(*) c FROM release_manual_steps').get()).toEqual({ c: 0 });
    h.close();
  });
});

describe('디스크 정리·자가 장애·운영 반영', () => {
  it('정리 회차는 동시에 1개, 종료 시 result와 ended_at이 함께 정해진다', async () => {
    const { h, deps } = await freshDb();
    const r = startCleanupRun(deps, {
      triggerKind: 'auto',
      autoDelete: true,
      startFreeGb: 8,
      targetGb: 20,
    });
    throwsConstraint(() =>
      startCleanupRun(deps, {
        triggerKind: 'manual',
        autoDelete: false,
        startFreeGb: 8,
        targetGb: 20,
      }),
    );
    throwsConstraint(() =>
      h.sqlite.prepare("UPDATE cleanup_runs SET result='blocked' WHERE id=?").run(r.id),
    );
    expect(
      finishCleanupRun(deps, r.id, { result: 'below_target', endFreeGb: 12, freedBytes: 4 }),
    ).toBe(true);
    expect(finishCleanupRun(deps, r.id, { result: 'blocked' })).toBe(false);
    startCleanupRun(deps, {
      triggerKind: 'manual',
      autoDelete: false,
      startFreeGb: 8,
      targetGb: 20,
    });
    h.close();
  });

  it('후보 승인은 1회만, unremovable은 승인 불가, 최신 스캔의 후보만 보인다', async () => {
    const { h, deps, clock } = await freshDb();
    const { user } = scene(deps);
    const r1 = startCleanupRun(deps, {
      triggerKind: 'manual',
      autoDelete: false,
      startFreeGb: 8,
      targetGb: 20,
    });
    const c1 = addCleanupItem(deps, {
      runId: r1.id,
      rule: 'downloads',
      path: '/home/x/Downloads/a',
      state: 'candidate',
      sizeBytes: 100,
    });
    addCleanupItem(deps, {
      runId: r1.id,
      rule: 'A1',
      path: '/tmp/a',
      state: 'deleted',
      sizeBytes: 5,
    });
    const un = addCleanupItem(deps, {
      runId: r1.id,
      rule: 'unremovable',
      path: '/sys',
      state: 'candidate',
    });
    throwsConstraint(() =>
      addCleanupItem(deps, { runId: r1.id, rule: 'unremovable', path: '/x', state: 'deleting' }),
    );
    h.sqlite.prepare('UPDATE cleanup_runs SET scanned_at = 5 WHERE id=?').run(r1.id);
    expect(
      listLatestCandidates(deps)
        .map((i) => i.id)
        .sort(),
    ).toEqual([c1.id, un.id].sort());
    expect(approveCleanupCandidate(deps, c1.id, user.id)).toBe(true);
    expect(approveCleanupCandidate(deps, c1.id, user.id)).toBe(false);
    expect(listLatestCandidates(deps).map((i) => i.id)).toEqual([un.id]);
    // 승인 불가 항목은 승인 조건을 통과해도 CHECK가 막는다
    throwsConstraint(() => approveCleanupCandidate(deps, un.id, user.id));
    finishCleanupRun(deps, r1.id, { result: 'target_reached' });
    clock.advance(1);
    const r2 = startCleanupRun(deps, {
      triggerKind: 'manual',
      autoDelete: false,
      startFreeGb: 8,
      targetGb: 20,
    });
    h.sqlite.prepare('UPDATE cleanup_runs SET scanned_at = 9 WHERE id=?').run(r2.id);
    expect(listLatestCandidates(deps)).toEqual([]);
    // 회차를 지우면 항목도 CASCADE
    h.sqlite.prepare('DELETE FROM cleanup_runs WHERE id=?').run(r1.id);
    expect(h.sqlite.prepare('SELECT count(*) c FROM cleanup_items').get()).toEqual({ c: 0 });
    h.close();
  });

  it('정리 잠금: 경로당 1개, 기동 시 모두 삭제, 프로젝트는 RESTRICT', async () => {
    const { h, deps } = await freshDb();
    const { project } = scene(deps);
    const r = startCleanupRun(deps, {
      triggerKind: 'auto',
      autoDelete: true,
      startFreeGb: 8,
      targetGb: 20,
    });
    expect(acquireCleanupLock(deps, { path: '/p/a', projectId: project.id, runId: r.id })).toBe(
      true,
    );
    expect(acquireCleanupLock(deps, { path: '/p/a', runId: r.id })).toBe(false);
    expect(acquireCleanupLock(deps, { path: '/other', runId: r.id })).toBe(true);
    throwsConstraint(
      () => h.sqlite.prepare('DELETE FROM projects WHERE id=?').run(project.id),
      /FOREIGN KEY/i,
    );
    expect(clearAllCleanupLocks(deps)).toBe(2);
    h.close();
  });

  it('incidents 집계와 지문 요약, 티켓 삭제 시 SET NULL', async () => {
    const { h, deps, clock } = await freshDb();
    const { ticket } = scene(deps);
    const base = {
      fingerprint: 'fp1',
      detector: 'DET-1',
      errorClass: 'Error',
      message: 'm',
      severity: 'S2',
      importance: 'I2',
      disposition: 'created',
      detail: { stack: 's' },
    } as const;
    recordIncident(deps, { ...base, ticketId: ticket.id });
    clock.advance(1000);
    recordIncident(deps, { ...base, disposition: 'merged', ticketId: ticket.id });
    expect(summarizeIncident(deps, 'fp1')).toEqual({
      count: 2,
      firstAt: expect.any(Number),
      lastAt: expect.any(Number),
    });
    expect(summarizeIncident(deps, 'none')).toEqual({ count: 0, firstAt: null, lastAt: null });
    throwsConstraint(() => recordIncident(deps, { ...base, detector: 'DET-9' as never }));
    h.sqlite.prepare('DELETE FROM tickets WHERE id=?').run(ticket.id);
    expect(
      h.sqlite.prepare('SELECT count(*) c FROM incidents WHERE ticket_id IS NULL').get(),
    ).toEqual({ c: 2 });
    h.close();
  });

  it('운영 반영: 동시 진행 1건, 종료 시 result 필수, 횟수 집계', async () => {
    const { h, deps, clock } = await freshDb();
    const { ticket } = scene(deps);
    const u = startSelfUpdate(deps, {
      id: 'u1',
      ticketId: ticket.id,
      fromCommitSha: 'c',
      toCommitSha: 'm',
      mode: 'auto',
    });
    throwsConstraint(() =>
      startSelfUpdate(deps, { id: 'u2', fromCommitSha: 'c', toCommitSha: 'm2', mode: 'approved' }),
    );
    throwsConstraint(() =>
      h.sqlite.prepare('UPDATE self_updates SET step=11 WHERE id=?').run(u.id),
    );
    throwsConstraint(() =>
      h.sqlite.prepare("UPDATE self_updates SET result='applied' WHERE id=?").run(u.id),
    );
    expect(finishSelfUpdate(deps, u.id, { result: 'rolled_back', failureSummary: 'x' })).toBe(true);
    expect(finishSelfUpdate(deps, u.id, { result: 'applied' })).toBe(false);
    clock.advance(10);
    const u2 = startSelfUpdate(deps, {
      id: 'u2',
      fromCommitSha: 'c',
      toCommitSha: 'm2',
      mode: 'approved',
    });
    finishSelfUpdate(deps, u2.id, { result: 'applied' });
    expect(countSelfUpdates(deps, 0)).toBe(2);
    expect(countSelfUpdates(deps, 0, { result: 'rolled_back' })).toBe(1);
    expect(countSelfUpdates(deps, 0, { mode: 'approved', result: 'applied' })).toBe(1);
    expect(countSelfUpdates(deps, clock.now())).toBe(1);
    h.close();
  });
});

describe('보존 정책', () => {
  it('보관 기간이 지난 행만 지운다(경계 포함)', async () => {
    const { h, deps, clock } = await freshDb();
    const { user, ticket, project } = scene(deps);
    const run = (s: string, ...x: unknown[]) => h.sqlite.prepare(s).run(...x);
    const t0 = clock.now();
    const DAY = 86_400_000;
    // 알림 90일(발송 기록은 CASCADE)
    const oldN = createNotification(deps, {
      event: 'incident',
      title: 'old',
      dedupeKey: 'old',
    }).notification;
    createDelivery(deps, { notificationId: oldN.id, channel: 'slack' });
    // 이벤트 24시간
    appendEvent(deps, { type: 'old', payload: {} });
    // incidents 90일, 정리 회차 365일, 멱등 키 24시간, 세션 7일
    recordIncident(deps, {
      fingerprint: 'f',
      detector: 'DET-1',
      errorClass: 'E',
      message: 'm',
      severity: 'S1',
      importance: 'I1',
      disposition: 'recorded',
      detail: {},
    });
    const cr = startCleanupRun(deps, {
      triggerKind: 'auto',
      autoDelete: true,
      startFreeGb: 1,
      targetGb: 2,
    });
    addCleanupItem(deps, { runId: cr.id, rule: 'A1', path: '/a', state: 'deleted' });
    finishCleanupRun(deps, cr.id, { result: 'target_reached' });
    run(
      "INSERT INTO idempotency_keys (user_id, key, method, path, body_hash, created_at) VALUES (?, 'k', 'POST', '/x', 'h', ?)",
      user.id,
      t0,
    );
    run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at) VALUES ('s-exp', ?, 'a', 1, 1, ?)",
      user.id,
      t0,
    );
    run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at, revoked_at) VALUES ('s-rev', ?, 'b', 1, 1, ?, ?)",
      user.id,
      t0 + 100 * DAY,
      t0,
    );
    // 보관 대상이 아닌 것들
    appendAudit(deps, { actorType: 'system', action: 'a', targetType: 't', result: 'success' });
    startSelfUpdate(deps, { id: 'su', fromCommitSha: 'c', toCommitSha: 'm', mode: 'auto' });
    createComment(deps, {
      ticketId: ticket.id,
      author: 'admin',
      kind: 'note',
      body: 'n',
      source: 'web',
    });
    aiJob(deps, project.id, ticket.id);

    clock.advance(RETENTION_MS.events); // 정확히 24시간: 아직 아님
    clock.advance(0);
    let r = purgeExpired(deps);
    expect(r).toMatchObject({ events: 0, idempotencyKeys: 0, notifications: 0 });
    clock.advance(1);
    r = purgeExpired(deps);
    expect(r).toMatchObject({
      events: 1,
      idempotencyKeys: 1,
      notifications: 0,
      incidents: 0,
      cleanupRuns: 0,
      authSessions: 0,
    });

    clock.advance(7 * DAY); // 세션: 만료·폐기 후 7일 경과
    r = purgeExpired(deps);
    expect(r.authSessions).toBe(2);
    expect(h.sqlite.prepare('SELECT count(*) c FROM auth_sessions').get()).toEqual({ c: 0 });

    clock.advance(90 * DAY);
    r = purgeExpired(deps);
    expect(r).toMatchObject({ notifications: 1, incidents: 1, cleanupRuns: 0 });
    expect(h.sqlite.prepare('SELECT count(*) c FROM notification_deliveries').get()).toEqual({
      c: 0,
    });

    clock.advance(365 * DAY);
    r = purgeExpired(deps);
    expect(r.cleanupRuns).toBe(1);
    expect(h.sqlite.prepare('SELECT count(*) c FROM cleanup_items').get()).toEqual({ c: 0 });

    // 감사 로그·운영 반영 이력·코멘트·작업은 지우지 않는다
    expect(h.sqlite.prepare('SELECT count(*) c FROM audit_logs').get()).toEqual({ c: 1 });
    expect(h.sqlite.prepare('SELECT count(*) c FROM self_updates').get()).toEqual({ c: 1 });
    expect(h.sqlite.prepare('SELECT count(*) c FROM comments').get()).toEqual({ c: 1 });
    expect(h.sqlite.prepare('SELECT count(*) c FROM jobs').get()).toEqual({ c: 1 });
    expect(purgeExpired(deps)).toEqual({
      notifications: 0,
      events: 0,
      incidents: 0,
      cleanupRuns: 0,
      idempotencyKeys: 0,
      authSessions: 0,
    });
    h.close();
  });
});
