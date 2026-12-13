import fs from 'node:fs';
import path from 'node:path';
import { pendingChecklistItems } from './plan-md-compat.js';

// 15 9.3절: 기존 스크립트 방식에서 전환할 때 남은 작업을 티켓으로 옮기는 것을 돕는 **읽기 전용** 분석.
// `plan.md`·`spec-plan.md`·`task/`를 읽기만 하고 옮기거나 고치지 않는다(15 9.1절, 08 11절). 티켓은 관리자가 만든다.

const MAX_READ = 1024 * 1024;
const MAX_FILES = 200;

export type MigrationTicketType = 'issue' | 'enhancement' | 'new_dev';

export interface MigrationTaskFile {
  /** `task/` 아래 상대 경로(`task/open/a.md`) */
  path: string;
  mtimeMs: number;
  title: string;
  size: number;
}

export interface MigrationSuggestion {
  kind: 'task_open' | 'task_in_progress' | 'spec_plan';
  /** 이관할 티켓 유형 제안(수정 가능). 결함·확장·새 개발은 사람이 판단하므로 기본값만 준다 */
  suggestedType: MigrationTicketType;
  title: string;
  /** 티켓 설명에 붙여 넣을 본문 */
  description: string;
  /** 첨부로 올릴 원본 파일(프로젝트 폴더 기준 상대 경로) */
  attachments: string[];
  pendingItems: string[];
  /** 남은 항목이 3개 이하라 스크립트로 끝낸 뒤 전환하는 편이 낫다(15 9.3절) */
  preferFinishWithScript: boolean;
}

export interface MigrationProposal {
  /** FIFO(수정 시각 오름차순)로 정렬한 제안 */
  suggestions: MigrationSuggestion[];
  planMd: { exists: boolean; done: number; open: number };
  specPlanMd: { exists: boolean; done: number; open: number };
  tasks: { open: MigrationTaskFile[]; inProgress: MigrationTaskFile[]; closeCount: number };
  /** 이관하지 않는 항목 안내 */
  skipped: string[];
  decisionsMdExists: boolean;
  warnings: string[];
}

function readRegular(root: string, rel: string): string | null {
  try {
    const abs = path.join(root, rel);
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > MAX_READ) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

function count(text: string | null): { exists: boolean; done: number; open: number } {
  if (text === null) return { exists: false, done: 0, open: 0 };
  let done = 0;
  let open = 0;
  for (const line of text.split('\n')) {
    if (/^\s*[-*]\s+\[[xX]\]/.test(line)) done++;
    else if (/^\s*[-*]\s+\[ \]/.test(line)) open++;
  }
  return { exists: true, done, open };
}

function firstHeading(text: string, fallback: string): string {
  for (const line of text.split('\n')) {
    const m = /^#{1,6}\s+(.*\S)\s*$/.exec(line);
    if (m) return (m[1] as string).slice(0, 120);
    if (line.trim()) return line.trim().slice(0, 120);
  }
  return fallback;
}

function listTaskDir(root: string, sub: string): MigrationTaskFile[] {
  const dir = path.join(root, 'task', sub);
  let names: fs.Dirent[];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: MigrationTaskFile[] = [];
  for (const e of names) {
    if (!e.isFile() || !e.name.endsWith('.md')) continue; // 링크는 따라가지 않는다
    if (out.length >= MAX_FILES) break;
    const rel = `task/${sub}/${e.name}`;
    try {
      const st = fs.lstatSync(path.join(root, rel));
      const text = readRegular(root, rel) ?? '';
      out.push({
        path: rel,
        mtimeMs: st.mtimeMs,
        size: st.size,
        title: firstHeading(text, e.name.replace(/\.md$/, '')),
      });
    } catch {
      // 읽을 수 없는 파일은 건너뛴다
    }
  }
  // 수정 시각 오름차순(FIFO), 같으면 이름순
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
}

export function analyzeMigration(root: string): MigrationProposal {
  const warnings: string[] = [];
  const planText = readRegular(root, 'plan.md');
  const specPlanText = readRegular(root, 'spec-plan.md');
  const planMd = count(planText);
  const specPlanMd = count(specPlanText);
  const open = listTaskDir(root, 'open');
  const inProgress = listTaskDir(root, 'in-progress');
  let closeCount = 0;
  try {
    closeCount = fs
      .readdirSync(path.join(root, 'task', 'close'), { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md')).length;
  } catch {
    closeCount = 0;
  }

  const suggestions: MigrationSuggestion[] = [];
  for (const f of open) {
    const body = readRegular(root, f.path) ?? '';
    suggestions.push({
      kind: 'task_open',
      suggestedType: 'new_dev',
      title: f.title,
      description: body,
      attachments: [f.path],
      pendingItems: [],
      preferFinishWithScript: false,
    });
  }
  if (inProgress.length > 1) {
    warnings.push(
      '`task/in-progress/`에 파일이 둘 이상입니다. loop_task.bash는 한 번에 하나만 두므로 상태를 먼저 확인하세요.',
    );
  }
  const pending = planText ? pendingChecklistItems(planText) : [];
  for (const f of inProgress) {
    const body = readRegular(root, f.path) ?? '';
    suggestions.push({
      kind: 'task_in_progress',
      suggestedType: 'new_dev',
      title: f.title,
      description: body,
      attachments: planMd.exists ? [f.path, 'plan.md'] : [f.path],
      pendingItems: pending,
      preferFinishWithScript: pending.length > 0 && pending.length <= 3,
    });
  }
  if (inProgress.length === 0 && planMd.open > 0) {
    // 요구 문서 없이 plan.md만 남은 경우(run_plan.bash를 직접 실행한 경우)
    suggestions.push({
      kind: 'task_in_progress',
      suggestedType: 'new_dev',
      title: planText ? firstHeading(planText, 'plan.md 남은 작업') : 'plan.md 남은 작업',
      description: pending.map((p) => `- [ ] ${p}`).join('\n'),
      attachments: ['plan.md'],
      pendingItems: pending,
      preferFinishWithScript: pending.length <= 3,
    });
  }
  if (specPlanMd.open > 0 && specPlanText) {
    const items = pendingChecklistItems(specPlanText);
    suggestions.push({
      kind: 'spec_plan',
      suggestedType: 'enhancement',
      title: 'spec 문서 남은 작업',
      description: ['남은 문서 목록:', ...items.map((p) => `- ${p}`)].join('\n'),
      attachments: ['spec-plan.md'],
      pendingItems: items,
      preferFinishWithScript: false,
    });
  }

  return {
    suggestions,
    planMd,
    specPlanMd,
    tasks: { open, inProgress, closeCount },
    skipped: [
      'task/close/*.md: 이관하지 않습니다.',
      '.claude-*-logs/: 이관하지 않습니다.',
      'decisions.md, spec/, CLAUDE.md: 그대로 사용합니다.',
    ],
    decisionsMdExists: readRegular(root, 'decisions.md') !== null,
    warnings,
  };
}
