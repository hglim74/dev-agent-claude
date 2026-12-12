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
