import fs from 'node:fs';
import path from 'node:path';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';
import {
  APPLY_STATES,
  DOC_ACTIONS,
  EVENT_ACTORS,
  GRADES,
  HOLD_REASONS,
  IMPORTANCES,
  ORIGINS,
  PERSONA_IDS,
  PLAN_ITEM_STATES,
  PLAN_KINDS,
  PRIORITIES,
  PROJECT_CREATED_VIA,
  PROJECT_STACKS,
  PROJECT_STATUSES,
  RESOLUTIONS,
  SECRET_STORAGES,
  SETTING_SCOPES,
  SEVERITIES,
  SPEC_VERDICTS,
  TICKET_EVENT_KINDS,
  TICKET_RELATION_KINDS,
  TICKET_STATUSES,
  TICKET_TYPES,
  TRASH_KINDS,
  WAITING_FOR_VALUES,
  WIZARD_ARTIFACT_KINDS,
  WIZARD_STEP_KEYS,
  WIZARD_STEP_STATES,
  isSubtaskPersona,
} from '@devserver/shared';
import { FakeClock } from '../../src/adapters/host/clock.js';
import { SequentialIdGen } from '../../src/adapters/host/id-gen.js';
import { getTestRoot } from '../harness/test-root.js';
import { openDb, type DbHandle } from '../../src/db/client.js';
import { MIGRATIONS_DIR, readJournal, runMigrations } from '../../src/db/migrate.js';
import * as schema from '../../src/db/schema/index.js';
import {
  appendTicketEvent,
  clearSetting,
  createProject,
  createTicket,
  createUser,
  deleteServerState,
  findProjectBySlug,
  findTicketByKey,
  findUserByUsername,
  getProject,
  getServerState,
  getSetting,
  getTicket,
  getUser,
  listProjects,
  listSettings,
  listSubtasks,
  listTicketEvents,
  listTickets,
  releaseSlug,
  setServerState,
  setSetting,
  setUserDisabled,
  touchProjectActivity,
  updateProjectStatus,
  countTickets,
  type RepoDeps,
} from '../../src/db/repos/index.js';

async function freshDb(): Promise<{ h: DbHandle; deps: RepoDeps; clock: FakeClock }> {
  const h = openDb({ file: ':memory:' });
  await runMigrations(h);
  const clock = new FakeClock();
  return { h, deps: { db: h.db, clock, ids: new SequentialIdGen() }, clock };
}

function throwsConstraint(fn: () => unknown, pattern: RegExp = /constraint/i): void {
  expect(fn).toThrow(pattern);
}

function mkProject(deps: RepoDeps, over: Partial<Parameters<typeof createProject>[1]> = {}) {
  return createProject(deps, {
    slug: 'alpha',
    ticketPrefix: 'ALP',
    name: 'Alpha',
    stack: 'node',
    folderPath: '/work/alpha',
    createdVia: 'onboarding',
    ...over,
  });
}

describe('마이그레이션', () => {
  it('적용 후 다시 적용해도 멱등이고 모든 테이블이 STRICT다', async () => {
    const h = openDb({ file: ':memory:' });
    expect((await runMigrations(h)).applied).toEqual([
      '0000_part1_core',
      '0001_part2_activity',
      '0002_meeting_rooms',
    ]);
    expect((await runMigrations(h)).applied).toEqual([]);
    const tables = h.sqlite
      .prepare("SELECT name, strict FROM pragma_table_list WHERE schema='main' AND type='table'")
      .all() as { name: string; strict: number }[];
    const own = tables.filter(
      (t) => !t.name.startsWith('sqlite_') && t.name !== '__drizzle_migrations',
    );
    expect(own.map((t) => t.name).sort()).toEqual(
      [
        'ai_sessions',
        'approval_documents',
        'approvals',
        'attachments',
        'audit_logs',
        'auth_sessions',
        'cleanup_items',
        'cleanup_locks',
        'cleanup_runs',
        'command_runs',
        'comment_anchors',
        'comment_revisions',
        'comments',
        'decision_requests',
        'events',
        'git_commits',
        'idempotency_keys',
        'incidents',
        'meeting_action_items',
        'meeting_messages',
        'meeting_rooms',
        'meeting_runs',
        'meeting_summaries',
        'jobs',
        'limit_events',
        'notification_deliveries',
        'notifications',
        'push_subscriptions',
        'release_manual_steps',
        'releases',
        'runs',
        'self_updates',
        'spec_approvals',
        'spec_documents',
        'spec_revisions',
        'ticket_branches',
        'plan_items',
        'plans',
        'projects',
        'secret_refs',
        'server_state',
        'settings',
        'ticket_events',
        'ticket_labels',
        'ticket_relations',
        'tickets',
        'trash_entries',
        'users',
        'wizard_artifacts',
        'wizard_steps',
      ].sort(),
    );
    expect(own.every((t) => t.strict === 1)).toBe(true);
    h.close();
  });

  it('Drizzle 스키마의 열 이름이 SQL 테이블과 정확히 일치한다', async () => {
    const { h } = await freshDb();
    for (const value of Object.values(schema)) {
      const cfg = getTableConfig(value as Parameters<typeof getTableConfig>[0]);
      const cols = (
        h.sqlite.prepare(`SELECT name FROM pragma_table_info('${cfg.name}')`).all() as {
          name: string;
        }[]
      ).map((c) => c.name);
      expect(cfg.columns.map((c) => c.name).sort(), cfg.name).toEqual(cols.sort());
    }
    h.close();
  });

  it('저널의 모든 항목에 SQL 파일이 있다', () => {
    for (const e of readJournal()) {
      expect(fs.existsSync(path.join(MIGRATIONS_DIR, `${e.tag}.sql`))).toBe(true);
    }
  });

  it('연결 PRAGMA: 외래키·busy_timeout·synchronous=FULL', async () => {
    const { h } = await freshDb();
    expect(h.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(h.sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
    expect(h.sqlite.pragma('synchronous', { simple: true })).toBe(2);
    h.close();
  });

  it('파일 DB는 WAL이고 권한이 600이며 재오픈 후에도 멱등이다', async () => {
    const file = path.join(getTestRoot().root, 'db-file', 'db', 'devserver.sqlite');
    const h = openDb({ file });
    expect(h.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    await runMigrations(h);
    h.close();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const h2 = openDb({ file });
    expect((await runMigrations(h2)).applied).toEqual([]);
    h2.close();
  });

  it('적용 전 백업 훅이 호출되고, 훅이 실패하면 적용하지 않는다', async () => {
    const h = openDb({ file: ':memory:' });
    const seen: string[][] = [];
    await expect(
      runMigrations(h, {
        beforeApply: ({ pending }) => {
          seen.push(pending);
          throw new Error('백업 실패');
        },
      }),
    ).rejects.toThrow('백업 실패');
    expect(seen).toEqual([['0000_part1_core', '0001_part2_activity', '0002_meeting_rooms']]);
    expect(
      h.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='users'").get(),
    ).toBeUndefined();
    await runMigrations(h, { beforeApply: ({ pending }) => void seen.push(pending) });
    // 이미 적용되었으면 훅을 부르지 않는다
    await runMigrations(h, { beforeApply: () => void seen.push(['again']) });
    expect(seen).toHaveLength(2);
    h.close();
  });

  it('코드가 모르는 마이그레이션이 DB에 있으면 기동을 거부한다', async () => {
    const { h } = await freshDb();
    h.sqlite
      .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
      .run('future', 9_999_999_999_999);
    await expect(runMigrations(h)).rejects.toThrow('모르는 마이그레이션');
    h.close();
  });
});

describe('shared 열거값과 DB CHECK', () => {
  it('shared의 목록이 DB CHECK의 허용 값과 정확히 같다', async () => {
    const { h } = await freshDb();
    const ddl = (t: string) =>
      (h.sqlite.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(t) as { sql: string })
        .sql;
    const allowed = (t: string, col: string): string[] => {
      const m = new RegExp(
        `\\b${col}\\s+(?:TEXT\\s+)?(?:NOT NULL\\s+)?(?:DEFAULT\\s+'[^']*'\\s+)?CHECK\\s*\\(\\s*${col}\\s+IN\\s*\\(([^)]*)\\)`,
      ).exec(ddl(t));
      if (!m) throw new Error(`${t}.${col} CHECK 없음`);
      return [...m[1]!.matchAll(/'([^']*)'/g)].map((x) => x[1]!).sort();
    };
    const cases: [string, string, readonly string[]][] = [
      ['tickets', 'type', TICKET_TYPES],
      ['tickets', 'status', TICKET_STATUSES],
      ['tickets', 'waiting_for', WAITING_FOR_VALUES],
      ['tickets', 'hold_reason', HOLD_REASONS],
      ['tickets', 'resolution', RESOLUTIONS],
      ['tickets', 'priority', PRIORITIES],
      ['tickets', 'origin', ORIGINS],
      ['tickets', 'severity', SEVERITIES],
      ['tickets', 'importance', IMPORTANCES],
      ['tickets', 'apply_state', APPLY_STATES],
      ['projects', 'stack', PROJECT_STACKS],
      ['projects', 'status', PROJECT_STATUSES],
      ['projects', 'created_via', PROJECT_CREATED_VIA],
      ['wizard_steps', 'step_key', WIZARD_STEP_KEYS],
      ['wizard_steps', 'state', WIZARD_STEP_STATES],
      ['wizard_artifacts', 'kind', WIZARD_ARTIFACT_KINDS],
      ['trash_entries', 'kind', TRASH_KINDS],
      ['secret_refs', 'storage', SECRET_STORAGES],
      ['ticket_relations', 'kind', TICKET_RELATION_KINDS],
      ['ticket_events', 'kind', TICKET_EVENT_KINDS],
      ['ticket_events', 'actor', EVENT_ACTORS],
      ['plans', 'kind', PLAN_KINDS],
      ['plan_items', 'state', PLAN_ITEM_STATES],
      ['plan_items', 'doc_action', DOC_ACTIONS],
      ['settings', 'scope', SETTING_SCOPES],
    ];
    for (const [t, c, list] of cases) expect(allowed(t, c), `${t}.${c}`).toEqual([...list].sort());
    // grade·server_grade·spec_verdict·persona는 열 이름이 겹치거나 목록이 달라 값으로 직접 확인
    for (const g of GRADES) expect(ddl('tickets')).toContain(`'${g}'`);
    for (const v of SPEC_VERDICTS) expect(ddl('tickets')).toContain(`'${v}'`);
    for (const p of PERSONA_IDS.filter((x) => isSubtaskPersona(x)))
      expect(ddl('tickets')).toContain(`'${p}'`);
    h.close();
  });
});

describe('제약 위반', () => {
  it('users: username 대소문자 무시 유일, role은 admin만', async () => {
    const { h, deps } = await freshDb();
    createUser(deps, { username: 'Admin', passwordHash: 'x' });
    throwsConstraint(() => createUser(deps, { username: 'admin', passwordHash: 'y' }));
    expect(findUserByUsername(deps, 'ADMIN')?.username).toBe('Admin');
    throwsConstraint(() => h.sqlite.prepare("UPDATE users SET role='root'").run());
    h.close();
  });

  it('projects: 시스템 프로젝트는 1개, 보관·삭제 불가, slug/prefix/folder 유일', async () => {
    const { h, deps } = await freshDb();
    const sys = mkProject(deps, {
      slug: 'sys',
      ticketPrefix: 'SYS',
      folderPath: '/sys',
      isSystem: true,
      status: 'active',
      createdVia: 'system',
    });
    throwsConstraint(() =>
      mkProject(deps, { slug: 's2', ticketPrefix: 'S2', folderPath: '/s2', isSystem: true }),
    );
    throwsConstraint(() => updateProjectStatus(deps, sys.id, 'archived'));
    throwsConstraint(() => updateProjectStatus(deps, sys.id, 'deleted'));
    const a = mkProject(deps);
    throwsConstraint(() => mkProject(deps, { ticketPrefix: 'X', folderPath: '/x' })); // slug
    throwsConstraint(() => mkProject(deps, { slug: 'b', folderPath: '/y' })); // prefix
    throwsConstraint(() => mkProject(deps, { slug: 'b', ticketPrefix: 'B' })); // folder
    throwsConstraint(() =>
      h.sqlite.prepare("UPDATE projects SET stack='ruby' WHERE id=?").run(a.id),
    );
    // setup 취소로 slug 해제 → 재사용 가능
    releaseSlug(deps, a.id);
    expect(findProjectBySlug(deps, 'alpha')).toBeUndefined();
    const b = mkProject(deps, { folderPath: '/other' });
    expect(findProjectBySlug(deps, 'alpha')?.id).toBe(b.id);
    // 삭제된 프로젝트의 폴더는 다시 쓸 수 있다
    updateProjectStatus(deps, b.id, 'deleted');
    mkProject(deps, { slug: 'c', ticketPrefix: 'C', folderPath: '/other' });
    expect(listProjects(deps).map((p) => p.slug)).toEqual(['sys', 'alpha', 'c']);
    expect(listProjects(deps, { includeDeleted: true })).toHaveLength(4);
    touchProjectActivity(deps, sys.id);
    expect(getProject(deps, sys.id)?.lastActivityAt).toBe(deps.clock.now());
    h.close();
  });

  it('wizard·trash·secret_refs 제약', async () => {
    const { h, deps } = await freshDb();
    const p = mkProject(deps);
    const run = (sqlText: string, ...args: unknown[]) => h.sqlite.prepare(sqlText).run(...args);
    run("INSERT INTO wizard_steps (project_id, step_key, updated_at) VALUES (?, 'basic', 1)", p.id);
    throwsConstraint(() =>
      run(
        "INSERT INTO wizard_steps (project_id, step_key, updated_at) VALUES (?, 'basic', 1)",
        p.id,
      ),
    );
    throwsConstraint(() =>
      run(
        "INSERT INTO wizard_steps (project_id, step_key, updated_at) VALUES (?, 'nope', 1)",
        p.id,
      ),
    );
    throwsConstraint(() =>
      run(
        "INSERT INTO wizard_steps (project_id, step_key, input_json, updated_at) VALUES (?, 'folder', '{bad', 1)",
        p.id,
      ),
    );
    // secret_refs: db 저장은 ciphertext 필수·ref 금지, 전역/프로젝트 이름 유일
    const ins = `INSERT INTO secret_refs (id, project_id, name, storage, ref, ciphertext, updated_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, 1)`;
    run(ins, 's1', null, 'TOKEN', 'env', 'TOKEN', null);
    throwsConstraint(() => run(ins, 's2', null, 'TOKEN', 'env', 'TOKEN', null));
    run(ins, 's3', p.id, 'TOKEN', 'env', 'TOKEN', null);
    throwsConstraint(() => run(ins, 's4', p.id, 'TOKEN', 'env', 'TOKEN', null));
    throwsConstraint(() => run(ins, 's5', null, 'A', 'db', null, null));
    throwsConstraint(() => run(ins, 's6', null, 'B', 'db', 'ref', Buffer.from('x')));
    throwsConstraint(() => run(ins, 's7', null, 'C', 'env', 'C', Buffer.from('x')));
    run(ins, 's8', null, 'D', 'db', null, Buffer.from('x'));
    // trash_entries: trash_path 유일
    const tr = `INSERT INTO trash_entries (id, project_id, kind, original_path, trash_path, expires_at, created_at)
      VALUES (?, ?, 'worktree', '/a', ?, 1, 1)`;
    run(tr, 't1', p.id, '/trash/1');
    throwsConstraint(() => run(tr, 't2', p.id, '/trash/1'));
    h.close();
  });

  it('tickets: 유형·부모·상태·대기 불변식', async () => {
    const { h, deps } = await freshDb();
    const p = mkProject(deps);
    const base = { projectId: p.id, origin: 'admin' as const, title: 't' };
    const parent = createTicket(deps, { ...base, type: 'new_dev' });
    expect(parent.key).toBe('ALP-1');
    // subtask는 parent_id·plan_order 필수, 그 반대는 금지
    throwsConstraint(() => createTicket(deps, { ...base, type: 'subtask' }));
    throwsConstraint(() =>
      createTicket(deps, { ...base, type: 'new_dev', parentId: parent.id, planOrder: 1 }),
    );
    throwsConstraint(() => createTicket(deps, { ...base, type: 'subtask', parentId: parent.id }));
    const sub = createTicket(deps, {
      ...base,
      type: 'subtask',
      parentId: parent.id,
      planOrder: 1,
      persona: 'impl_backend',
      changeFiles: ['a.ts'],
    });
    expect(sub.changeFilesJson).toBe('["a.ts"]');
    // persona·change_files는 subtask만
    throwsConstraint(() => createTicket(deps, { ...base, type: 'issue', persona: 'impl_backend' }));
    // setup은 origin=system만
    throwsConstraint(() => createTicket(deps, { ...base, type: 'setup' }));
    createTicket(deps, { ...base, type: 'setup', origin: 'system' });
    // 번호 할당 실패(제약 위반)는 next_ticket_no를 되돌린다
    const before = getProject(deps, p.id)!.nextTicketNo;
    throwsConstraint(() => createTicket(deps, { ...base, type: 'subtask' }));
    expect(getProject(deps, p.id)!.nextTicketNo).toBe(before);
    const run = (s: string, ...a: unknown[]) => h.sqlite.prepare(s).run(...a);
    // waiting_for='action' ⇔ hold_reason 존재
    throwsConstraint(() => run("UPDATE tickets SET waiting_for='action' WHERE id=?", parent.id));
    throwsConstraint(() => run("UPDATE tickets SET hold_reason='failed' WHERE id=?", parent.id));
    run("UPDATE tickets SET waiting_for='action', hold_reason='failed' WHERE id=?", parent.id);
    // 종료 상태 ⇔ resolution, 종료 시 waiting_for='none'
    throwsConstraint(() => run("UPDATE tickets SET status='done' WHERE id=?", parent.id));
    throwsConstraint(() =>
      run("UPDATE tickets SET status='done', resolution='completed' WHERE id=?", parent.id),
    );
    run(
      "UPDATE tickets SET status='done', resolution='completed', waiting_for='none', hold_reason=NULL WHERE id=?",
      parent.id,
    );
    throwsConstraint(() => run("UPDATE tickets SET resolution='completed' WHERE id=?", sub.id));
    throwsConstraint(() => run("UPDATE tickets SET status='bogus' WHERE id=?", sub.id));
    throwsConstraint(() => run("UPDATE tickets SET priority='p0' WHERE id=?", sub.id));
    // (project_id, number) 유일
    throwsConstraint(() =>
      run(
        `INSERT INTO tickets (id, project_id, number, key, type, title, origin, created_at, updated_at)
         VALUES ('dup', ?, 1, 'ALP-1', 'issue', 't', 'admin', 1, 1)`,
        p.id,
      ),
    );
    h.close();
  });

  it('tickets: 열린 릴리즈 1건, 자가 장애 지문 불변식', async () => {
    const { h, deps } = await freshDb();
    const p = mkProject(deps);
    const base = { projectId: p.id, origin: 'admin' as const, title: 't' };
    const r1 = createTicket(deps, { ...base, type: 'release' });
    throwsConstraint(() => createTicket(deps, { ...base, type: 'release' }));
    const run = (s: string, ...a: unknown[]) => h.sqlite.prepare(s).run(...a);
    run("UPDATE tickets SET status='canceled', resolution='canceled' WHERE id=?", r1.id);
    createTicket(deps, { ...base, type: 'release' }); // 종료 후에는 새 릴리즈 가능

    const fp = 'a'.repeat(64);
    const inc = (id: string, no: number, extra = '', fpv: string | null = fp, sev = "'S1'") =>
      run(
        `INSERT INTO tickets (id, project_id, number, key, type, title, origin, fingerprint, severity, importance, grade, server_grade, created_at, updated_at${extra ? ', ' + extra.split('=')[0] : ''})
         VALUES (?, ?, ?, ?, 'issue', 't', 'system', ?, ${fpv ? sev : 'NULL'}, ${fpv ? "'I1'" : 'NULL'}, ${fpv ? "'high'" : 'NULL'}, ${fpv ? "'high'" : 'NULL'}, 1, 1${extra ? ', ' + extra.split('=')[1] : ''})`,
        id,
        p.id,
        no,
        `ALP-${no}`,
        fpv,
      );
    inc('i1', 100);
    throwsConstraint(() => inc('i2', 101)); // 지문당 미종료 1건
    throwsConstraint(() => inc('i3', 102, '', null)); // 시스템 issue는 지문 필수
    throwsConstraint(() => inc('i4', 103, '', 'b'.repeat(64), 'NULL')); // 지문 있으면 severity 필수
    // 일반 티켓에 지문 열을 쓸 수 없다
    throwsConstraint(() => run("UPDATE tickets SET fingerprint='x' WHERE id=?", r1.id));
    // apply_state는 완료된 지문 티켓만
    throwsConstraint(() => run("UPDATE tickets SET apply_state='applied' WHERE id='i1'"));
    run(
      "UPDATE tickets SET status='done', resolution='completed', apply_state='applied' WHERE id='i1'",
    );
    inc('i5', 104); // 종료되었으니 같은 지문 새 티켓 가능
    h.close();
  });

  it('ticket_relations·labels·events: 자기 참조 금지, relates 방향 1행, 캐스케이드', async () => {
    const { h, deps } = await freshDb();
    const p = mkProject(deps);
    const base = { projectId: p.id, origin: 'admin' as const, title: 't', type: 'issue' as const };
    const a = createTicket(deps, base);
    const b = createTicket(deps, base);
    const [lo, hi] = a.id < b.id ? [a, b] : [b, a];
    const run = (s: string, ...x: unknown[]) => h.sqlite.prepare(s).run(...x);
    const rel =
      'INSERT INTO ticket_relations (from_ticket_id, to_ticket_id, kind, created_at) VALUES (?, ?, ?, 1)';
    throwsConstraint(() => run(rel, a.id, a.id, 'depends_on'));
    run(rel, a.id, b.id, 'depends_on');
    run(rel, b.id, a.id, 'depends_on'); // 의존 순환은 서버가 검사, DB는 막지 않음
    throwsConstraint(() => run(rel, a.id, b.id, 'depends_on'));
    throwsConstraint(() => run(rel, hi.id, lo.id, 'relates'));
    run(rel, lo.id, hi.id, 'relates');
    throwsConstraint(() => run(rel, a.id, b.id, 'blocks'));
    run('INSERT INTO ticket_labels (ticket_id, label) VALUES (?, ?)', a.id, 'ui');
    throwsConstraint(() =>
      run('INSERT INTO ticket_labels (ticket_id, label) VALUES (?, ?)', a.id, 'ui'),
    );
    appendTicketEvent(deps, {
      ticketId: a.id,
      kind: 'transition',
      actor: 'human',
      event: 'T-NEW-04',
      fromValue: 'open',
      toValue: 'analyzing',
    });
    if (deps.clock instanceof FakeClock) deps.clock.advance(5);
    appendTicketEvent(deps, { ticketId: a.id, kind: 'field', actor: 'system', event: 'title' });
    expect(listTicketEvents(deps, a.id).map((e) => e.event)).toEqual(['T-NEW-04', 'title']);
    throwsConstraint(() =>
      run(
        "INSERT INTO ticket_events (id, ticket_id, kind, actor, event, created_at) VALUES ('x', ?, 'bogus', 'human', 'e', 1)",
        a.id,
      ),
    );
    // 티켓 삭제 → 관련 행 캐스케이드
    run('DELETE FROM tickets WHERE id=?', a.id);
    expect(h.sqlite.prepare('SELECT count(*) c FROM ticket_labels').get()).toEqual({ c: 0 });
    expect(h.sqlite.prepare('SELECT count(*) c FROM ticket_events').get()).toEqual({ c: 0 });
    expect(h.sqlite.prepare('SELECT count(*) c FROM ticket_relations').get()).toEqual({ c: 0 });
    h.close();
  });

  it('외래키 삭제 동작(07 3.13절)', async () => {
    const { h, deps } = await freshDb();
    const run = (s: string, ...x: unknown[]) => h.sqlite.prepare(s).run(...x);
    const u = createUser(deps, { username: 'u', passwordHash: 'h' });
    const p = mkProject(deps);
    // projects 참조는 RESTRICT
    const parent = createTicket(deps, {
      projectId: p.id,
      origin: 'admin',
      title: 'p',
      type: 'new_dev',
      createdBy: u.id,
    });
    const sub = createTicket(deps, {
      projectId: p.id,
      origin: 'plan',
      title: 's',
      type: 'subtask',
      parentId: parent.id,
      planOrder: 1,
    });
    throwsConstraint(() => run('DELETE FROM projects WHERE id=?', p.id), /FOREIGN KEY/i);
    // users 삭제: created_by는 SET NULL, auth_sessions는 CASCADE
    run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, created_at, last_seen_at, expires_at) VALUES ('as', ?, 'th', 1, 1, 2)",
      u.id,
    );
    run(
      "INSERT INTO idempotency_keys (user_id, key, method, path, body_hash, created_at) VALUES (?, 'k', 'POST', '/x', 'h', 1)",
      u.id,
    );
    run('DELETE FROM users WHERE id=?', u.id);
    expect(getTicket(deps, parent.id)?.createdBy).toBeNull();
    expect(h.sqlite.prepare('SELECT count(*) c FROM auth_sessions').get()).toEqual({ c: 0 });
    expect(h.sqlite.prepare('SELECT count(*) c FROM idempotency_keys').get()).toEqual({ c: 0 });
    // plans → plan_items CASCADE, plan_items.subtask_id SET NULL
    run(
      "INSERT INTO plans (id, ticket_id, kind, revision, result_hash, created_at) VALUES ('pl', ?, 'impl', 1, 'h', 1)",
      parent.id,
    );
    throwsConstraint(() =>
      run(
        "INSERT INTO plans (id, ticket_id, kind, revision, result_hash, created_at) VALUES ('pl2', ?, 'impl', 1, 'h2', 1)",
        parent.id,
      ),
    );
    throwsConstraint(() =>
      run(
        "INSERT INTO plans (id, ticket_id, kind, revision, result_hash, created_at) VALUES ('pl3', ?, 'impl', 2, 'h', 1)",
        parent.id,
      ),
    );
    run(
      "INSERT INTO plan_items (id, plan_id, seq, title, detail_json, subtask_id) VALUES ('pi', 'pl', 1, 't', '{}', ?)",
      sub.id,
    );
    throwsConstraint(() =>
      run(
        "INSERT INTO plan_items (id, plan_id, seq, title, detail_json, subtask_id) VALUES ('pi2', 'pl', 2, 't', '{}', ?)",
        sub.id,
      ),
    );
    throwsConstraint(() =>
      run(
        "INSERT INTO plan_items (id, plan_id, seq, title, detail_json) VALUES ('pi3', 'pl', 3, 't', 'not json')",
      ),
    );
    run('DELETE FROM tickets WHERE id=?', sub.id);
    expect(h.sqlite.prepare("SELECT subtask_id s FROM plan_items WHERE id='pi'").get()).toEqual({
      s: null,
    });
    // 상위 티켓 삭제 → 하위·계획·항목 CASCADE
    run('DELETE FROM tickets WHERE id=?', parent.id);
    expect(h.sqlite.prepare('SELECT count(*) c FROM plan_items').get()).toEqual({ c: 0 });
    expect(h.sqlite.prepare('SELECT count(*) c FROM plans').get()).toEqual({ c: 0 });
    h.close();
  });

  it('settings: 범위별 대상 불변식과 유일성', async () => {
    const { h, deps } = await freshDb();
    const p = mkProject(deps);
    const t = createTicket(deps, { projectId: p.id, origin: 'admin', title: 't', type: 'issue' });
    const run = (s: string, ...x: unknown[]) => h.sqlite.prepare(s).run(...x);
    const ins =
      'INSERT INTO settings (id, scope, project_id, ticket_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1)';
    throwsConstraint(() => run(ins, 'a', 'global', p.id, null, 'k', '1'));
    throwsConstraint(() => run(ins, 'b', 'project', null, null, 'k', '1'));
    throwsConstraint(() => run(ins, 'c', 'ticket', p.id, t.id, 'k', '1'));
    throwsConstraint(() => run(ins, 'd', 'global', null, null, 'k', 'nope'));
    throwsConstraint(() => run(ins, 'e', 'user', null, null, 'k', '1'));
    run(ins, 'g1', 'global', null, null, 'k', '1');
    throwsConstraint(() => run(ins, 'g2', 'global', null, null, 'k', '2'));
    h.close();
  });
});

describe('저장소 함수', () => {
  it('users', async () => {
    const { h, deps, clock } = await freshDb();
    const u = createUser(deps, { username: 'admin', passwordHash: 'hash' });
    expect(u.role).toBe('admin');
    expect(getUser(deps, u.id)?.id).toBe(u.id);
    expect(getUser(deps, 'none')).toBeUndefined();
    clock.advance(10);
    setUserDisabled(deps, u.id, true);
    expect(getUser(deps, u.id)?.disabledAt).toBe(clock.now());
    setUserDisabled(deps, u.id, false);
    expect(getUser(deps, u.id)?.disabledAt).toBeNull();
    h.close();
  });

  it('server_state: JSON 저장과 updated_at은 항상 증가', async () => {
    const { h, deps } = await freshDb();
    expect(getServerState(deps, 'dispatch_paused')).toBeUndefined();
    const t1 = setServerState(deps, 'dispatch_paused', { paused: true });
    const t2 = setServerState(deps, 'dispatch_paused', { paused: false }); // 시계가 안 움직여도
    expect(t2).toBeGreaterThan(t1);
    expect(getServerState(deps, 'dispatch_paused')).toEqual({
      value: { paused: false },
      updatedAt: t2,
    });
    deleteServerState(deps, 'dispatch_paused');
    expect(getServerState(deps, 'dispatch_paused')).toBeUndefined();
    h.close();
  });

  it('tickets: 번호 할당·조회·하위 정렬', async () => {
    const { h, deps, clock } = await freshDb();
    const p = mkProject(deps, { ticketPrefix: 'PRJ' });
    const base = { projectId: p.id, origin: 'admin' as const, title: 't' };
    const a = createTicket(deps, { ...base, type: 'new_dev' });
    clock.advance(1);
    const b = createTicket(deps, { ...base, type: 'issue', priority: 'high' });
    expect([a.number, b.number, b.key]).toEqual([1, 2, 'PRJ-2']);
    expect(findTicketByKey(deps, p.id, 'PRJ-1')?.id).toBe(a.id);
    expect(findTicketByKey(deps, p.id, 'PRJ-9')).toBeUndefined();
    expect(listTickets(deps, p.id).map((t) => t.id)).toEqual([b.id, a.id]);
    expect(listTickets(deps, p.id, { status: 'open', limit: 1 })).toHaveLength(1);
    expect(listTickets(deps, p.id, { status: 'done' })).toEqual([]);
    const s2 = createTicket(deps, { ...base, type: 'subtask', parentId: a.id, planOrder: 2 });
    const s1 = createTicket(deps, { ...base, type: 'subtask', parentId: a.id, planOrder: 1 });
    expect(listSubtasks(deps, a.id).map((t) => t.id)).toEqual([s1.id, s2.id]);
    expect(countTickets(deps, p.id)).toBe(4);
    expect(() => createTicket(deps, { ...base, projectId: 'nope', type: 'issue' })).toThrow(
      '프로젝트를 찾을 수 없습니다',
    );
    // 서로 다른 프로젝트는 번호가 따로 증가
    const q = mkProject(deps, { slug: 'q', ticketPrefix: 'Q', folderPath: '/q' });
    expect(createTicket(deps, { ...base, projectId: q.id, type: 'issue' }).key).toBe('Q-1');
    h.close();
  });

  it('settings: 설정·덮어쓰기·상속(삭제)·범위 분리', async () => {
    const { h, deps } = await freshDb();
    const p = mkProject(deps);
    const t = createTicket(deps, { projectId: p.id, origin: 'admin', title: 't', type: 'issue' });
    const g = { scope: 'global' as const };
    const pr = { scope: 'project' as const, projectId: p.id };
    const tk = { scope: 'ticket' as const, ticketId: t.id };
    setSetting(deps, g, 'model', 'sonnet');
    setSetting(deps, g, 'model', 'opus');
    setSetting(deps, pr, 'model', 'haiku', null);
    setSetting(deps, tk, 'model', { x: 1 });
    expect(getSetting(deps, g, 'model')).toBe('opus');
    expect(getSetting(deps, pr, 'model')).toBe('haiku');
    expect(getSetting(deps, tk, 'model')).toEqual({ x: 1 });
    expect(getSetting(deps, tk, 'other')).toBeUndefined();
    expect(listSettings(deps, g)).toHaveLength(1);
    expect(listSettings(deps, pr)).toHaveLength(1);
    expect(listSettings(deps, tk)).toHaveLength(1);
    clearSetting(deps, pr, 'model');
    expect(getSetting(deps, pr, 'model')).toBeUndefined();
    expect(getSetting(deps, g, 'model')).toBe('opus');
    h.close();
  });
});
