import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../harness/test-root.js';
import { openDb } from '../../src/db/client.js';
import { MIGRATIONS_DIR, readJournal, runMigrations } from '../../src/db/migrate.js';

// 0002 마이그레이션(07 3.12절): 기존 DB 보존·빈 DB 적용·제약.

function seedProject(h: ReturnType<typeof openDb>): void {
  h.sqlite
    .prepare(
      `INSERT INTO projects (id, slug, ticket_prefix, name, stack, folder_path, status, created_via,
         last_activity_at, created_at, updated_at) VALUES ('p1','alpha','ALP','Alpha','node','/w/a','active','onboarding',1,1,1)`,
    )
    .run();
}

describe('0002 마이그레이션', () => {
  it('앞 마이그레이션만 적용된 DB에 적용해도 기존 행이 보존되고 next_meeting_no가 1이다', async () => {
    const dir = fs.mkdtempSync(path.join(getTestRoot().root, 'mig2-'));
    fs.mkdirSync(path.join(dir, 'meta'));
    const journal = readJournal();
    const before = journal.slice(0, 2);
    for (const e of before) {
      fs.copyFileSync(path.join(MIGRATIONS_DIR, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
    }
    fs.writeFileSync(
      path.join(dir, 'meta', '_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: before.map((e) => ({ ...e, version: '6', breakpoints: true })),
      }),
    );
    const h = openDb({ file: ':memory:' });
    await runMigrations(h, { migrationsFolder: dir });
    seedProject(h);
    expect((await runMigrations(h)).applied).toEqual(['0002_meeting_rooms']);
    expect(
      h.sqlite.prepare('SELECT slug, next_ticket_no, next_meeting_no FROM projects').all(),
    ).toEqual([{ slug: 'alpha', next_ticket_no: 1, next_meeting_no: 1 }]);
    h.close();
  });

  it('제약: 번호·키 유일, 상태 CHECK, 항목→티켓 유일, 방 삭제 CASCADE', async () => {
    const h = openDb({ file: ':memory:' });
    await runMigrations(h);
    seedProject(h);
    const run = (s: string, ...x: unknown[]) => h.sqlite.prepare(s).run(...x);
    const room = (id: string, no: number, key: string) =>
      run(
        `INSERT INTO meeting_rooms (id, project_id, number, key, title, created_at, updated_at) VALUES (?, 'p1', ?, ?, 't', 1, 1)`,
        id,
        no,
        key,
      );
    room('r1', 1, 'ALP-M1');
    expect(() => room('r2', 1, 'ALP-M2')).toThrow(/UNIQUE/i);
    expect(() => room('r3', 3, 'ALP-M1')).toThrow(/UNIQUE/i);
    expect(() => run("UPDATE meeting_rooms SET status='closed' WHERE id='r1'")).toThrow(/CHECK/i);
    expect(() =>
      run(
        `INSERT INTO meeting_rooms (id, project_id, number, key, title, created_at, updated_at) VALUES ('x','nope',9,'K',' t',1,1)`,
      ),
    ).toThrow(/FOREIGN KEY/i);

    const msg = (id: string, seq: number, speaker: string, body = 'hi') =>
      run(
        `INSERT INTO meeting_messages (id, room_id, seq, speaker, body, created_at) VALUES (?, 'r1', ?, ?, ?, 1)`,
        id,
        seq,
        speaker,
        body,
      );
    msg('m1', 1, 'admin');
    expect(() => msg('m2', 1, 'dev')).toThrow(/UNIQUE/i);
    expect(() => msg('m3', 2, 'bot')).toThrow(/CHECK/i);
    expect(() => msg('m4', 2, 'dev', '')).toThrow(/CHECK/i);

    run(
      `INSERT INTO meeting_summaries (id, room_id, version, decisions_json, open_issues_json, covered_seq, created_at) VALUES ('s1','r1',1,'[]','[]',1,1)`,
    );
    const item = (id: string, no: number) =>
      run(
        `INSERT INTO meeting_action_items (id, room_id, summary_id, item_no, title, created_at, updated_at) VALUES (?, 'r1', 's1', ?, 't', 1, 1)`,
        id,
        no,
      );
    item('i1', 1);
    expect(() => item('i2', 1)).toThrow(/UNIQUE/i);
    expect(() => run("UPDATE meeting_action_items SET state='linked' WHERE id='i1'")).toThrow(
      /CHECK/i,
    );
    expect(() => run("UPDATE meeting_action_items SET ticket_id='nope' WHERE id='i1'")).toThrow(
      /CHECK|FOREIGN KEY/i,
    );

    run("DELETE FROM meeting_rooms WHERE id='r1'");
    for (const t of ['meeting_messages', 'meeting_summaries', 'meeting_action_items']) {
      expect(h.sqlite.prepare(`SELECT count(*) c FROM ${t}`).get(), t).toEqual({ c: 0 });
    }
    h.close();
  });
});
