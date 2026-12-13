import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getTestRoot } from '../../../test/harness/test-root.js';
import {
  clearAttemptArtifacts,
  deleteArtifactDir,
  selectExpiredArtifacts,
  sha256File,
  storeArtifact,
  verifyStoredArtifact,
  type RetentionRow,
} from './artifacts.js';

const DAY = 86_400_000;

describe('산출물 보관 [FR-REL-4]', () => {
  const root = fs.mkdtempSync(path.join(getTestRoot().root, 'art-'));
  const wt = path.join(root, 'wt');
  fs.mkdirSync(path.join(wt, 'app/build/outputs/mapping/release'), { recursive: true });
  const src = path.join(wt, 'app-release.aab');
  fs.writeFileSync(src, 'bundle');
  fs.writeFileSync(path.join(wt, 'app/build/outputs/mapping/release/mapping.txt'), 'map');
  const meta = {
    versionName: '1.2.0',
    versionCode: 12,
    tagName: 'v1.2.0',
    commitSha: 'a'.repeat(40),
    buildCommand: 'x',
    toolVersions: {},
    builtAt: 1,
  };
  const dataRoot = path.join(root, 'data');

  it('보관·권한·release.json·덮어쓰기 금지·삭제', () => {
    const r = storeArtifact({
      dataRoot,
      slug: 'shop',
      ticketKey: 'SHOP-30',
      attemptNo: 1,
      sourceAbs: src,
      worktree: wt,
      meta,
    });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, hasMapping: true });
    if (!r.ok) return;
    const dir = path.join(dataRoot, r.relDir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dir, 'app-release.aab')).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8'))).toMatchObject({
      sha256: sha256File(src),
      commitSha: meta.commitSha,
    });
    expect(verifyStoredArtifact(dataRoot, r.relDir, r.fileName, r.sha256)).toBe(true);
    expect(verifyStoredArtifact(dataRoot, r.relDir, r.fileName, 'bad')).toBe(false);
    const again = storeArtifact({
      dataRoot,
      slug: 'shop',
      ticketKey: 'SHOP-30',
      attemptNo: 1,
      sourceAbs: src,
      worktree: wt,
      meta,
    });
    expect(again.ok).toBe(false);
    clearAttemptArtifacts(dataRoot, r.relDir);
    expect(fs.existsSync(dir)).toBe(false);
    expect(deleteArtifactDir(dataRoot, '../outside')).toBe(false);
    expect(deleteArtifactDir(dataRoot, 'artifacts')).toBe(false);
  });
});

describe('보관 기간 [FR-REL-4]', () => {
  const now = 1000 * DAY;
  const row = (over: Partial<RetentionRow>): RetentionRow => ({
    ticketId: 't',
    projectId: 'p',
    attemptNo: 1,
    artifactPath: 'artifacts/p/t/1',
    status: 'done',
    endedAt: now - 100 * DAY,
    superseded: false,
    ...over,
  });
  it('최근 10개 done은 계속, 오래된 것은 90일 후', () => {
    const rows = Array.from({ length: 12 }, (_, i) =>
      row({ ticketId: `t${i}`, endedAt: now - (100 + i) * DAY }),
    );
    const ids = selectExpiredArtifacts(rows, now).map((r) => r.ticketId);
    expect(ids.sort()).toEqual(['t10', 't11']);
    const young = [...rows.slice(0, 9), row({ ticketId: 'new', endedAt: now - 10 * DAY })];
    expect(selectExpiredArtifacts(young, now)).toEqual([]);
  });
  it('canceled·이전 attempt는 30일, 진행 중은 절대 아님', () => {
    const rows = [
      row({ ticketId: 'c1', status: 'canceled', endedAt: now - 31 * DAY }),
      row({ ticketId: 'c2', status: 'canceled', endedAt: now - 29 * DAY }),
      row({ ticketId: 's1', superseded: true, endedAt: now - 31 * DAY }),
      row({ ticketId: 'live', status: 'release_approval', endedAt: null }),
      row({ ticketId: 'gone', status: 'canceled', artifactPath: null, endedAt: now - 99 * DAY }),
    ];
    expect(
      selectExpiredArtifacts(rows, now)
        .map((r) => r.ticketId)
        .sort(),
    ).toEqual(['c1', 's1']);
  });
});
