import { z } from 'zod';
import { PROJECT_STACKS } from '../status.js';

// 12 4.1·4.4절: 프로젝트·설정·비밀정보 요청 스키마(03 2절 FR-PRJ-4·5·7·8).

export const UpdateProjectRequestSchema = z.object({
  name: z.string().min(1).max(60).optional(),
  description: z.string().max(500).optional(),
  stack: z.enum(PROJECT_STACKS).optional(),
});
export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequestSchema>;

/** 바꿀 수 없는 필드 이름(`400 immutable_field`, FR-PRJ-4) */
export const IMMUTABLE_PROJECT_FIELDS = [
  'id',
  'slug',
  'folderPath',
  'ticketPrefix',
  'isSystem',
  'status',
  'createdVia',
] as const;

const boolQuery = z.preprocess(
  (v) => (v === 'true' ? true : v === 'false' ? false : v),
  z.boolean(),
);

export const ProjectListQuerySchema = z.object({
  q: z.string().max(100).optional(),
  includeArchived: boolQuery.optional(),
});
export type ProjectListQuery = z.infer<typeof ProjectListQuerySchema>;

export const ArchiveProjectRequestSchema = z.object({ stopRunning: z.boolean() });
export type ArchiveProjectRequest = z.infer<typeof ArchiveProjectRequestSchema>;

export const DeleteProjectRequestSchema = z.object({
  confirmSlug: z.string().min(1).max(100),
  deleteFolder: z.boolean(),
  deleteRepo: z.boolean(),
});
export type DeleteProjectRequest = z.infer<typeof DeleteProjectRequestSchema>;

/** `PATCH …/settings`: `set` = 값 지정, `unset` = 상위 값 상속(행 삭제). 같은 키를 양쪽에 둘 수 없다. */
export const SettingsPatchRequestSchema = z
  .object({
    set: z.record(z.string(), z.unknown()).default({}),
    unset: z.array(z.string().min(1)).max(200).default([]),
  })
  .superRefine((v, ctx) => {
    for (const k of v.unset) {
      if (k in v.set) {
        ctx.addIssue({
          code: 'custom',
          path: ['unset'],
          message: `${k}를 set과 unset에 함께 쓸 수 없습니다`,
        });
      }
    }
  });
export type SettingsPatchRequest = z.infer<typeof SettingsPatchRequestSchema>;

/** 프로젝트 비밀정보 이름(12 4.4절) */
export const PROJECT_SECRET_NAMES = [
  'android_keystore',
  'android_store_password',
  'android_key_alias',
  'android_key_password',
  'play_service_account',
] as const;
export type ProjectSecretName = (typeof PROJECT_SECRET_NAMES)[number];

export const SECRET_MAX_BYTES = 1024 * 1024;

export const PutSecretRequestSchema = z.object({ value: z.string().min(1) });
export type PutSecretRequest = z.infer<typeof PutSecretRequestSchema>;

// ───────── 온보딩 마법사 (12 4.2절, 03 4절) ─────────

/** 02 7절 `<slug>` 형식 */
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
/** 04 4절 티켓키 접두어 형식 */
export const TICKET_PREFIX_RE = /^[A-Z][A-Z0-9]{1,9}$/;

export const OnboardingBasicRequestSchema = z.object({
  name: z.string().trim().min(1).max(60),
  slug: z.string().regex(SLUG_RE, 'slug 형식이 올바르지 않습니다(소문자·숫자·하이픈, 2~40자)'),
  description: z.string().max(500).default(''),
  stack: z.enum(PROJECT_STACKS),
  ticketPrefix: z.string().regex(TICKET_PREFIX_RE, '접두어는 대문자·숫자 2~10자(첫 글자 대문자)'),
});
export type OnboardingBasicRequest = z.infer<typeof OnboardingBasicRequestSchema>;

export const GithubRepoInputSchema = z.object({
  owner: z.string().trim().min(1).max(100),
  name: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._-]{1,100}$/, '저장소 이름 형식이 올바르지 않습니다'),
  visibility: z.enum(['private', 'public']).default('private'),
});
export type GithubRepoInput = z.infer<typeof GithubRepoInputSchema>;

export const ClaudeInitInputSchema = z.object({
  productDescription: z.string().min(20).max(4000),
  constraints: z.string().max(2000).optional(),
  model: z.string().trim().min(1).max(100).optional(),
});
export type ClaudeInitInput = z.infer<typeof ClaudeInitInputSchema>;

export const SettingsStepInputSchema = z.object({
  set: z.record(z.string(), z.unknown()).default({}),
});

export const WIZARD_RUN_STEP_KEYS = ['folder', 'claude_init', 'github', 'settings'] as const;
export const WizardRunBodySchema = z.object({
  input: z.record(z.string(), z.unknown()).default({}),
});
export const WizardPreviewQuerySchema = z.object({
  step: z.enum(['folder', 'supplement']),
  items: z.string().max(200).optional(),
});
export const WizardCancelRequestSchema = z.object({ deleteRepo: z.boolean().default(false) });
export type WizardCancelRequest = z.infer<typeof WizardCancelRequestSchema>;

// ───────── 기존 프로젝트 import (12 4.3절, 03 6절) ─────────

export const ImportDetectRequestSchema = z.object({ path: z.string().min(1).max(4096) });
export type ImportDetectRequest = z.infer<typeof ImportDetectRequestSchema>;

export const DirectoriesQuerySchema = z.object({ path: z.string().min(1).max(4096).optional() });

export const ImportStartRequestSchema = z.object({
  path: z.string().min(1).max(4096),
  name: z.string().trim().min(1).max(60),
  slug: z.string().regex(SLUG_RE, 'slug 형식이 올바르지 않습니다(소문자·숫자·하이픈, 2~40자)'),
  stack: z.enum(PROJECT_STACKS),
  ticketPrefix: z.string().regex(TICKET_PREFIX_RE, '접두어는 대문자·숫자 2~10자(첫 글자 대문자)'),
  defaultBranch: z.string().trim().min(1).max(255),
  description: z.string().max(500).default(''),
  set: z.record(z.string(), z.unknown()).default({}),
});
export type ImportStartRequest = z.infer<typeof ImportStartRequestSchema>;

/** 6.4절 선택적 보완 항목 */
export const SUPPLEMENT_ITEMS = [
  'git_init',
  'standard_files',
  'gitignore',
  'claude_md',
  'github_repo',
] as const;
export type SupplementItem = (typeof SUPPLEMENT_ITEMS)[number];

export const SupplementInputSchema = z.object({
  items: z.array(z.enum(SUPPLEMENT_ITEMS)).max(SUPPLEMENT_ITEMS.length).default([]),
  claudeMdContent: z.string().min(1).max(200_000).optional(),
  github: GithubRepoInputSchema.optional(),
});
export type SupplementInput = z.infer<typeof SupplementInputSchema>;
