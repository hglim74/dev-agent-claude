import { z } from 'zod';
import { CLEANUP_ITEM_STATES } from '../status.js';

// 12 11.5절: 디스크 정리 요청

export const ApproveCandidatesRequestSchema = z.object({
  runId: z.string().min(1).max(64),
  items: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        sizeBytes: z.number().int().min(0),
        modifiedAt: z.number().int().nullable(),
        inode: z.number().int().nullable(),
      }),
    )
    .min(1)
    .max(200),
});
export type ApproveCandidatesRequest = z.infer<typeof ApproveCandidatesRequestSchema>;

export const StartCleanupRequestSchema = z.object({}).strict();

export const CleanupItemsQuerySchema = z.object({
  state: z.enum(CLEANUP_ITEM_STATES).optional(),
});
