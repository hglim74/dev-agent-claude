import type { WizardStep } from '../api/types';

// 13 5.11·5.12절 마법사의 순수 계산(화면과 따로 시험한다).

export const ONBOARDING_KEYS = ['basic', 'folder', 'claude_init', 'github', 'settings', 'finish'];
export const IMPORT_KEYS = ['select', 'detect', 'confirm', 'supplement', 'finish'];
export const SKIPPABLE_KEYS = ['claude_init', 'github', 'settings'];

/** 브라우저를 닫았다 다시 열면 "첫 미완료 단계"를 연다. 모두 끝났으면 마지막 단계. */
export function firstIncompleteKey(steps: readonly WizardStep[]): string | null {
  if (steps.length === 0) return null;
  const open = steps.find((s) => s.state !== 'done' && s.state !== 'skipped');
  return (open ?? steps[steps.length - 1])!.stepKey;
}

export function anyRunning(steps: readonly WizardStep[] | undefined): boolean {
  return steps?.some((s) => s.state === 'running') ?? false;
}

/** 이름에서 slug 제안(소문자·숫자·하이픈, 2~40자) */
export function suggestSlug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return s.length >= 2 ? s : '';
}

/** slug에서 티켓 접두어 제안(대문자·숫자, 첫 글자 대문자, 2~10자) */
export function suggestPrefix(slug: string): string {
  const letters = slug
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^[0-9]+/, '')
    .slice(0, 6);
  return letters.length >= 2 ? letters : '';
}

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,39}$/;
export const PREFIX_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;

export interface BasicForm {
  name: string;
  slug: string;
  stack: string;
  ticketPrefix: string;
}

/** 로컬 검증 오류(경로→문구). 서버 오류는 따로 합친다. */
export function validateBasic(f: BasicForm): Record<string, string> {
  const e: Record<string, string> = {};
  if (!f.name.trim()) e.name = '이름을 입력하세요';
  if (!SLUG_PATTERN.test(f.slug)) e.slug = '소문자·숫자·하이픈 2~40자로 입력하세요';
  if (!f.stack) e.stack = '스택을 고르세요';
  if (!PREFIX_PATTERN.test(f.ticketPrefix))
    e.ticketPrefix = '대문자·숫자 2~10자(첫 글자 대문자)로 입력하세요';
  return e;
}

/** 보완 항목 선택에서 실제로 보낼 목록: git이 없으면 git_init을 강제한다. */
export function effectiveItems(selected: readonly string[], gitInitRequired: boolean): string[] {
  const set = new Set(selected);
  if (gitInitRequired) set.add('git_init');
  return [...set];
}

/** 파일 경로 목록을 들여쓴 트리 줄로 바꾼다(단계 2 미리보기). */
export function treeLines(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of [...paths].sort()) {
    const parts = path.split('/').filter(Boolean);
    parts.forEach((part, i) => {
      const id = parts.slice(0, i + 1).join('/');
      if (seen.has(id)) return;
      seen.add(id);
      const isDir = i < parts.length - 1;
      out.push(`${'  '.repeat(i)}${part}${isDir ? '/' : ''}`);
    });
  }
  return out;
}
