import type { ProjectStack } from '@devserver/shared';

// 03 5절 표준 개발 폴더 템플릿(FR-PRJ-10). 지침·문서 골격만 만들고 소스 골격(`flutter create` 등)은 만들지 않는다.
// 템플릿 원본은 서버 코드에 포함하며, 바뀌어도 기존 프로젝트는 수정하지 않는다.

export interface TemplateFile {
  /** 프로젝트 폴더 기준 상대 경로(`/` 구분) */
  path: string;
  content: string;
}

export interface TemplateInput {
  name: string;
  description: string;
  stack: ProjectStack;
}

export const INITIAL_COMMIT_MESSAGE = 'chore: 프로젝트 초기 구조';
export const CLAUDE_INIT_COMMIT_MESSAGE = 'docs: CLAUDE.md 초기화';

const GITIGNORE_COMMON = [
  '.env',
  '.env.*',
  '!.env.example',
  '*.jks',
  '*.keystore',
  'key.properties',
  '*service-account*.json',
  '.claude-plan-logs/',
  '.claude-spec-logs/',
  '.claude-loop-task-logs/',
  '.claude/settings.local.json',
];

const GITIGNORE_BY_STACK: Record<ProjectStack, string[]> = {
  flutter: ['build/', '.dart_tool/', 'android/local.properties'],
  android: ['build/', '.gradle/', 'local.properties'],
  node: ['node_modules/', 'dist/'],
  other: [],
};

const STACK_LABEL: Record<ProjectStack, string> = {
  flutter: 'Flutter',
  android: 'Android',
  node: 'Node.js',
  other: '기타',
};

export function gitignoreLinesFor(stack: ProjectStack): string[] {
  return [...GITIGNORE_COMMON, ...GITIGNORE_BY_STACK[stack]];
}

export function gitignoreFor(stack: ProjectStack): string {
  return `${gitignoreLinesFor(stack).join('\n')}\n`;
}

export function claudeMdTemplate(i: TemplateInput): string {
  return `# ${i.name}

## 개요

${i.description.trim() === '' ? '(작성 예정)' : i.description.trim()}

## 기술 스택

- ${STACK_LABEL[i.stack]}

## 빌드·테스트 명령

- (작성 예정)

## 컨벤션

- 문서·코멘트·사용자 문구는 한국어로 쓴다.
- commit 메시지는 Conventional Commits(\`feat:\`, \`fix:\`, \`docs:\`, \`chore:\`)를 따른다.

## 폴더 구조

- (작성 예정)
`;
}

/** 템플릿이 만드는 파일 전체(만드는 순서). `CLAUDE.md`가 `claude_init`에서 덮어쓰이는 대상이다. */
export function buildStandardFiles(i: TemplateInput): TemplateFile[] {
  const desc = i.description.trim();
  return [
    { path: 'CLAUDE.md', content: claudeMdTemplate(i) },
    {
      path: 'README.md',
      content: `# ${i.name}

${desc === '' ? '' : `${desc}\n\n`}- [spec/](spec/README.md)
- [docs/install.md](docs/install.md)
- [docs/usage.md](docs/usage.md)
`,
    },
    { path: 'decisions.md', content: '# 의사결정 기록\n' },
    { path: '.gitignore', content: gitignoreFor(i.stack) },
    { path: 'spec/README.md', content: '# spec\n\n아직 작성된 문서가 없습니다.\n' },
    { path: 'docs/install.md', content: '# 설치 가이드\n' },
    { path: 'docs/usage.md', content: '# 사용 가이드\n' },
  ];
}

/** 표준 폴더 트리 미리보기용 폴더 목록 */
export const STANDARD_DIRS = ['spec', 'docs'] as const;
