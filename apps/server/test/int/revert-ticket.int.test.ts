import { describe, expect, it } from 'vitest';
import { SystemGitCli } from '../../src/adapters/git/index.js';
import { createUser, updateTicket, upsertTicketBranch } from '../../src/db/repos/index.js';
import { EventBus } from '../../src/events/bus.js';
import { TicketService } from '../../src/workflows/ticket-service.js';
import { makeKit } from '../harness/queue-kit.js';

// 09 8절·12 8.3절 `POST /tickets/{ticket}/revert` [FR-GIT-12]

async function setup() {
  const kit = await makeKit();
  const svc = new TicketService({
    repo: kit.repo,
    bus: new EventBus({ now: () => kit.clock.now() }),
    dataRoot: '/tmp/unused-revert-test',
    git: new SystemGitCli(),
  });
  const p = kit.project();
  const uid = createUser(kit.repo, { username: 'admin', passwordHash: 'x' }).id;
  return { kit, svc, p, uid };
}

const SHA = 'a'.repeat(40);

describe('되돌리기 티켓 만들기', () => {
  it('done이 아니면 ticket_not_done, 머지 기록이 없으면 not_merged, 해시가 다르면 stale_target', async () => {
    const { kit, svc, p } = await setup();
    const t = kit.ticket(p.id);
    await expect(
      svc.revertTicket(t.key, { mergeCommitSha: SHA, reason: 'x' }, 'u'),
    ).rejects.toMatchObject({ code: 'ticket_not_done' });
    updateTicket(kit.repo, t.id, { status: 'done', resolution: 'completed', completedAt: 1 });
    await expect(
      svc.revertTicket(t.key, { mergeCommitSha: SHA, reason: 'x' }, 'u'),
    ).rejects.toMatchObject({ code: 'not_merged' });
    upsertTicketBranch(kit.repo, {
      ticketId: t.id,
      branchName: `ticket/${t.key}`,
      baseCommit: SHA,
      headCommit: SHA,
      state: 'merged',
      mergeCommitSha: 'b'.repeat(40),
    });
    await expect(
      svc.revertTicket(t.key, { mergeCommitSha: SHA, reason: 'x' }, 'u'),
    ).rejects.toMatchObject({ code: 'stale_target' });
  });

  it('issue 티켓을 만들고 원래 티켓과 relates로 연결하며 머지 해시를 기록한다', async () => {
    const { kit, svc, p, uid } = await setup();
    const t = kit.ticket(p.id, { title: '로그인 기능' });
    updateTicket(kit.repo, t.id, { status: 'done', resolution: 'completed', completedAt: 1 });
    upsertTicketBranch(kit.repo, {
      ticketId: t.id,
      branchName: `ticket/${t.key}`,
      baseCommit: SHA,
      headCommit: SHA,
      state: 'merged',
      mergeCommitSha: SHA,
    });
    const r = await svc.revertTicket(t.key, { mergeCommitSha: SHA, reason: '장애 발생' }, uid);
    expect(r).toMatchObject({ type: 'issue', revertOfSha: SHA });
    expect(r.title).toContain('되돌리기');
    expect(r.description).toContain(SHA);
    expect(r.description).toContain('장애 발생');
    expect(JSON.stringify(r.relates)).toContain(t.key);
    expect(svc.branchInfo(t.key)).toMatchObject({ mergeCommitSha: SHA, state: 'merged' });
  });
});
