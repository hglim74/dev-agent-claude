import { describe, expect, it } from 'vitest';
import { AI_DATA_SCHEMAS } from '@devserver/shared';
import { z } from 'zod';
import { KIND_BODIES } from './templates.js';

// 작업 본문이 AI 출력 스키마(ai-output.ts)의 data 필드명을 모두 안내하는지 확인한다.
describe('KIND_BODIES data 필드 안내', () => {
  it('impl_plan 본문이 항목 필드명을 모두 포함한다', () => {
    for (const f of ['items', 'seq', 'title', 'detail', 'dependsOn', 'role', 'changeFiles']) {
      expect(KIND_BODIES.impl_plan).toContain(f);
    }
    expect(KIND_BODIES.impl_plan).toContain('80자');
  });

  it('implement 본문이 data 필드명을 포함한다', () => {
    for (const f of ['data', 'noChangeReason', 'specImpact', 'summary']) {
      expect(KIND_BODIES.implement).toContain(f);
    }
  });
});

type JsonSchemaNode = {
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  items?: JsonSchemaNode;
};

/** JSON 스키마에서 필수 키 이름을 중첩까지 모아 반환한다. */
function collectRequiredKeys(node: JsonSchemaNode | undefined, out: Set<string>): Set<string> {
  if (!node) return out;
  for (const key of node.required ?? []) out.add(key);
  // 선택 속성의 하위 키는 속성이 있을 때만 필수이므로 필수 속성만 내려간다.
  for (const [name, child] of Object.entries(node.properties ?? {})) {
    if (node.required?.includes(name)) collectRequiredKeys(child, out);
  }
  collectRequiredKeys(node.items, out);
  return out;
}

// 스키마에 필수 키가 추가되면 본문 갱신 없이는 이 시험이 실패한다.
const SCHEMA_KINDS = [
  'analyze',
  'spec_plan',
  'spec_doc',
  'spec_cross_check',
  'spec_optimize',
  'impl_plan',
  'implement',
  'guide',
  'failure_analysis',
] as const;

// 스키마상 선택이지만 본문이 안내해야 하는 키(서버가 정규화하거나 조건부로 요구함).
const EXTRA_KEYS: Partial<Record<(typeof SCHEMA_KINDS)[number], string[]>> = {
  impl_plan: ['role', 'changeFiles'],
  implement: ['noChangeReason', 'specImpact', 'userBehaviorChanged', 'sensitiveChange'],
  guide: ['reason'],
};

describe('KIND_BODIES와 AI_DATA_SCHEMAS 대조', () => {
  for (const kind of SCHEMA_KINDS) {
    it(`${kind} 본문이 data 스키마의 필수 키를 모두 언급한다`, () => {
      const json = z.toJSONSchema(AI_DATA_SCHEMAS[kind], {
        io: 'input',
        unrepresentable: 'any',
      }) as JsonSchemaNode;
      const keys = collectRequiredKeys(json, new Set(EXTRA_KEYS[kind] ?? []));
      const missing = [...keys].filter((k) => !KIND_BODIES[kind].includes(k));
      expect(missing, `${kind} 본문에 빠진 data 키`).toEqual([]);
    });
  }
});
