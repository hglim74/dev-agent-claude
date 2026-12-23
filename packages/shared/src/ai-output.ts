import { z } from 'zod';
import { normalizeSubtaskPersona, type Persona } from './personas.js';
import { SPEC_VERDICTS, TICKET_LIMITS } from './ticket-types.js';

// 08 6절: AI 출력 계약. 이 Zod 정의 하나에서 `--json-schema`용 JSON Schema와 서버 검증을 함께 만든다.

export const AI_JOB_KINDS = [
  'analyze',
  'spec_plan',
  'spec_doc',
  'spec_cross_check',
  'spec_optimize',
  'impl_plan',
  'implement',
  'guide',
  'claude_init',
  'import_claude_md',
  'failure_analysis',
] as const;
export type AiJobKind = (typeof AI_JOB_KINDS)[number];

const nonEmpty = z.string().trim().min(1);

export const SpecImpactSchema = z.object({
  userBehaviorChanged: z.boolean(),
  sensitiveChange: z.boolean(),
  reason: z.string(),
});
export type SpecImpact = z.infer<typeof SpecImpactSchema>;

export const DecisionSchema = z
  .object({
    stage: z.string(),
    summary: z.string(),
    options: z
      .array(
        z.object({
          no: z.number().int().min(1),
          text: nonEmpty,
          recommended: z.boolean(),
        }),
      )
      .min(1),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<number>();
    value.options.forEach((opt, i) => {
      if (seen.has(opt.no)) {
        ctx.addIssue({
          code: 'custom',
          path: ['options', i, 'no'],
          message: '선택지 번호가 중복됨',
        });
      }
      seen.add(opt.no);
    });
  });
export type Decision = z.infer<typeof DecisionSchema>;

export const AutoDecisionSchema = z.object({
  issue: z.string(),
  choice: z.string(),
  reason: z.string(),
  affectsSpec: z.boolean(),
});

export const SuggestedTicketSchema = z.object({
  title: nonEmpty,
  description: z.string(),
});

// ---- 유형별 data (08 6.2절) ----

export const AnalyzeDataSchema = z.object({
  causeSummary: nonEmpty,
  impactScope: nonEmpty,
  specVerdict: z.enum(SPEC_VERDICTS),
  verdictReason: nonEmpty,
});

export const SPEC_DOC_ACTIONS = ['create', 'modify', 'delete'] as const;

export const SpecPlanDocumentSchema = z.object({
  seq: z.number().int().min(1),
  title: nonEmpty,
  path: nonEmpty,
  action: z.enum(SPEC_DOC_ACTIONS),
  purpose: nonEmpty,
  contents: z.array(nonEmpty),
  dependsOn: z.array(z.number().int().min(1)),
  criteria: z.array(nonEmpty),
});
export type SpecPlanDocument = z.infer<typeof SpecPlanDocumentSchema>;

/** 경로 규칙(INH-11): 정규화 후 `spec/` 안의 `.md`, `..`·절대 경로·`spec/README.md` 거부. 심볼릭 링크 검사는 서버가 한다. */
export function validateSpecDocPath(path: string): string | null {
  if (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.includes('\\'))
    return '절대 경로 불가';
  const parts = path.split('/');
  if (parts.includes('..')) return "'..' 불가";
  const normalized = parts.filter((p) => p !== '' && p !== '.').join('/');
  if (!normalized.startsWith('spec/')) return 'spec/ 밖의 경로';
  if (!normalized.endsWith('.md')) return '.md 파일이 아님';
  if (normalized === 'spec/README.md') return 'spec/README.md는 계획 대상이 아님';
  return null;
}

export const SpecPlanDataSchema = z
  .object({ documents: z.array(SpecPlanDocumentSchema).min(1) })
  .superRefine((value, ctx) => {
    const seqs = new Set<number>();
    const paths = new Set<string>();
    value.documents.forEach((doc, i) => {
      if (seqs.has(doc.seq))
        ctx.addIssue({ code: 'custom', path: ['documents', i, 'seq'], message: '순번 중복' });
      seqs.add(doc.seq);
      const pathError = validateSpecDocPath(doc.path);
      if (pathError)
        ctx.addIssue({ code: 'custom', path: ['documents', i, 'path'], message: pathError });
      if (paths.has(doc.path))
        ctx.addIssue({ code: 'custom', path: ['documents', i, 'path'], message: '경로 중복' });
      paths.add(doc.path);
    });
  });

export const SpecDocDataSchema = z.object({
  path: nonEmpty,
  checks: z.array(z.object({ criterion: nonEmpty, passed: z.boolean(), note: z.string() })),
  specImpact: SpecImpactSchema,
});

export const SpecReviewDataSchema = z.object({
  changedDocs: z.array(z.string()),
  fixedIssues: z.array(z.string()),
  specImpact: SpecImpactSchema,
});

/** `role`·`changeFiles`는 형식 제한 없는 선택 필드로 받고 서버가 정규화한다(08 6.4절). */
export const ImplPlanItemSchema = z.object({
  seq: z.number().int().min(1),
  title: nonEmpty.max(TICKET_LIMITS.subtaskTitleMax),
  detail: z.string(),
  dependsOn: z.array(z.number().int().min(1)),
  role: z.unknown().optional(),
  changeFiles: z.unknown().optional(),
});

export const IMPL_PLAN_MAX_ITEMS = 100;
export const CHANGE_FILES_MAX = 50;

export const ImplPlanDataSchema = z
  .object({ items: z.array(ImplPlanItemSchema).min(1).max(IMPL_PLAN_MAX_ITEMS) })
  .superRefine((value, ctx) => {
    const seqs = new Set(value.items.map((item) => item.seq));
    if (seqs.size !== value.items.length) {
      ctx.addIssue({ code: 'custom', path: ['items'], message: '순번 중복' });
    }
    value.items.forEach((item, i) => {
      if (item.title.includes(' — ')) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', i, 'title'],
          message: "제목에 ' — ' 사용 불가",
        });
      }
      item.dependsOn.forEach((dep) => {
        if (dep === item.seq) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', i, 'dependsOn'],
            message: '자기 자신에 의존',
          });
        } else if (!seqs.has(dep)) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', i, 'dependsOn'],
            message: `없는 순번 ${dep}`,
          });
        }
      });
    });
    const cycle = findDependencyCycle(value.items);
    if (cycle) {
      ctx.addIssue({ code: 'custom', path: ['items'], message: `순환 의존: ${cycle.join(' → ')}` });
    }
  });

/** 순환이 있으면 순번 경로를, 없으면 null. */
export function findDependencyCycle(
  items: readonly { seq: number; dependsOn: readonly number[] }[],
): number[] | null {
  const deps = new Map(items.map((i) => [i.seq, i.dependsOn]));
  const state = new Map<number, 1 | 2>(); // 1=방문 중, 2=완료
  const stack: number[] = [];
  const visit = (seq: number): number[] | null => {
    if (state.get(seq) === 2) return null;
    if (state.get(seq) === 1) return [...stack.slice(stack.indexOf(seq)), seq];
    state.set(seq, 1);
    stack.push(seq);
    for (const next of deps.get(seq) ?? []) {
      if (!deps.has(next)) continue;
      const found = visit(next);
      if (found) return found;
    }
    stack.pop();
    state.set(seq, 2);
    return null;
  };
  for (const item of items) {
    const found = visit(item.seq);
    if (found) return found;
  }
  return null;
}

export interface NormalizedPlanItem {
  seq: number;
  title: string;
  detail: string;
  dependsOn: number[];
  persona: Persona;
  /** null = 알 수 없음(같은 상위의 모든 하위 티켓과 겹친다고 보고 직렬 실행). */
  changeFiles: string[] | null;
}

function normalizeChangeFiles(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > CHANGE_FILES_MAX) return null;
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) return null;
    if (/[*?[\]{}]/.test(entry)) return null;
    if (entry.startsWith('/') || /^[A-Za-z]:[\\/]/.test(entry)) return null;
    if (entry.split(/[\\/]/).includes('..')) return null;
  }
  return value as string[];
}

/** 검증을 통과한 `impl_plan`을 정규화한다: 잘못된 role → impl_general, 잘못된 changeFiles → null. */
export function normalizeImplPlan(data: z.infer<typeof ImplPlanDataSchema>): {
  items: NormalizedPlanItem[];
  unassignedRoleCount: number;
} {
  let unassignedRoleCount = 0;
  const items = data.items.map((item): NormalizedPlanItem => {
    const persona = normalizeSubtaskPersona(item.role);
    if (persona === 'impl_general' && item.role !== 'impl_general') unassignedRoleCount += 1;
    return {
      seq: item.seq,
      title: item.title,
      detail: item.detail,
      dependsOn: item.dependsOn,
      persona,
      changeFiles: normalizeChangeFiles(item.changeFiles),
    };
  });
  return { items, unassignedRoleCount };
}

export const ImplementDataSchema = z.object({
  // AI가 "해당 없음"을 null로 보내는 일이 잦다(2026-12-23 운영 형식 오류 4회). 없음과 같게 본다.
  noChangeReason: z
    .string()
    .nullish()
    .transform((v) => v ?? undefined),
  specImpact: SpecImpactSchema.optional(),
});

export const GuideDataSchema = z
  .object({
    guideUpdate: z.enum(['updated', 'not_needed']),
    reason: z.string().optional(),
    specImpact: SpecImpactSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.guideUpdate === 'not_needed' && !value.reason?.trim()) {
      ctx.addIssue({ code: 'custom', path: ['reason'], message: 'not_needed에는 reason이 필요함' });
    }
  });

export const EmptyDataSchema = z.object({}).strict();

export const FailureAnalysisDataSchema = z.object({
  causeSummary: nonEmpty,
  issueDraft: z.object({ title: nonEmpty, description: z.string() }),
});

export const AI_DATA_SCHEMAS = {
  analyze: AnalyzeDataSchema,
  spec_plan: SpecPlanDataSchema,
  spec_doc: SpecDocDataSchema,
  spec_cross_check: SpecReviewDataSchema,
  spec_optimize: SpecReviewDataSchema,
  impl_plan: ImplPlanDataSchema,
  implement: ImplementDataSchema,
  guide: GuideDataSchema,
  claude_init: EmptyDataSchema,
  import_claude_md: EmptyDataSchema,
  failure_analysis: FailureAnalysisDataSchema,
} as const satisfies Record<AiJobKind, z.ZodType>;

// ---- 공통 구조 (08 6.1절) ----

export const AI_OUTCOMES = ['completed', 'needs_decision'] as const;

export const AiOutputEnvelopeSchema = z.object({
  outcome: z.enum(AI_OUTCOMES),
  summary: z.string().min(1).max(4000),
  data: z.unknown().optional(),
  decision: DecisionSchema.optional(),
  autoDecisions: z.array(AutoDecisionSchema).optional(),
  suggestedTickets: z.array(SuggestedTicketSchema).max(5).optional(),
});
export type AiOutputEnvelope = z.infer<typeof AiOutputEnvelopeSchema>;

export type AiOutputParseResult<K extends AiJobKind> =
  | { ok: true; value: AiOutputEnvelope & { data?: z.infer<(typeof AI_DATA_SCHEMAS)[K]> } }
  | { ok: false; errors: { path: string; message: string }[] };

const MAX_REPORTED_ERRORS = 20;

function formatPath(segments: readonly PropertyKey[]): string {
  return segments
    .map((seg, i) =>
      typeof seg === 'number' ? `[${seg}]` : i === 0 ? String(seg) : `.${String(seg)}`,
    )
    .join('');
}

function toErrors(error: z.ZodError, prefix: readonly PropertyKey[] = []) {
  return error.issues.slice(0, MAX_REPORTED_ERRORS).map((issue) => ({
    path: formatPath([...prefix, ...issue.path]),
    message: issue.message,
  }));
}

/**
 * JSON 해석 이후 단계: 공통 구조 → 유형별 `data` 순으로 검증한다. 하나라도 실패하면 부분 적용하지 않는다(6.4절).
 * 오류는 최대 20개, `data.items[1].title: 80자 초과` 형식으로 돌려준다.
 */
export function parseAiOutput<K extends AiJobKind>(kind: K, raw: unknown): AiOutputParseResult<K> {
  const envelope = AiOutputEnvelopeSchema.safeParse(raw);
  if (!envelope.success) return { ok: false, errors: toErrors(envelope.error) };
  const value = envelope.data;
  if (value.outcome === 'needs_decision') {
    if (!value.decision) {
      return {
        ok: false,
        errors: [{ path: 'decision', message: 'needs_decision에는 decision이 필요함' }],
      };
    }
    return {
      ok: true,
      value: value as AiOutputEnvelope & { data?: z.infer<(typeof AI_DATA_SCHEMAS)[K]> },
    };
  }
  if (value.data === undefined) {
    return { ok: false, errors: [{ path: 'data', message: 'completed에는 data가 필요함' }] };
  }
  const data = AI_DATA_SCHEMAS[kind].safeParse(value.data);
  if (!data.success) return { ok: false, errors: toErrors(data.error, ['data']) };
  return {
    ok: true,
    value: { ...value, data: data.data } as AiOutputEnvelope & {
      data?: z.infer<(typeof AI_DATA_SCHEMAS)[K]>;
    },
  };
}

/** `claude --json-schema`에 넘길 JSON Schema(공통 구조). */
export function aiOutputJsonSchema(): Record<string, unknown> {
  const schema = z.toJSONSchema(AiOutputEnvelopeSchema, { unrepresentable: 'any' }) as Record<
    string,
    unknown
  >;
  // claude CLI(2.1.341)는 `$schema`(draft 2020-12)를 해석하지 못해 "no schema with key or ref"로
  // 종료 코드 1이 된다(2026-12-17 운영 analyze 3회 실패). 키를 빼면 기본 방언으로 검증한다.
  delete schema.$schema;
  return schema;
}
