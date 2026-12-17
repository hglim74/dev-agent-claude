import type { BlockedBy } from '@devserver/shared';
import type { BlockReason } from './scheduler.js';

// 스케줄러 내부 사유(`BlockReason`) → API `queue.blockedBy`(19 10절)와 한국어 설명.
// `no_executor`처럼 API 값에 없는 사유는 가장 가까운 기존 값으로 매핑하고, 정확한 사유는 설명 문구에 담는다.

export interface BlockExplanation {
  blockedBy: BlockedBy;
  detail: string;
}

const TABLE: Record<BlockReason, BlockExplanation> = {
  no_executor: {
    blockedBy: 'ai_blocked',
    detail: '이 작업을 실행할 실행기가 등록되어 있지 않습니다(서버 설정 확인 필요)',
  },
  project: {
    blockedBy: 'dispatch_paused',
    detail: '프로젝트가 작업을 받을 수 있는 상태가 아닙니다',
  },
  dispatch_paused: { blockedBy: 'dispatch_paused', detail: '배정이 일시중지되어 있습니다' },
  disk_blocked: {
    blockedBy: 'disk_blocked',
    detail: '디스크 여유 공간이 부족해 배정을 멈췄습니다',
  },
  ai_blocked: { blockedBy: 'ai_blocked', detail: 'AI 실행 환경 점검이 필요해 배정을 멈췄습니다' },
  ticket_running: { blockedBy: 'slot', detail: '같은 티켓의 다른 작업이 실행 중입니다' },
  family_running: { blockedBy: 'parent_busy', detail: '상위·하위 티켓의 작업이 실행 중입니다' },
  merge_running: { blockedBy: 'merge_queue', detail: '다른 머지 작업이 실행 중입니다' },
  project_exclusive: { blockedBy: 'slot', detail: '프로젝트 폴더를 단독으로 쓰는 작업이 있습니다' },
  exclusive_tests: {
    blockedBy: 'slot',
    detail: '프로젝트의 시험 단독 실행 설정 때문에 대기 중입니다',
  },
  incident_running: { blockedBy: 'slot', detail: '다른 자가 장애 티켓이 진행 중입니다' },
  dependency: { blockedBy: 'dependency', detail: '선행 티켓이 끝나기를 기다립니다' },
  subtask_start: { blockedBy: 'parent_busy', detail: '상위 티켓의 착수 조건을 기다립니다' },
  file_overlap: { blockedBy: 'file_overlap', detail: '같은 파일을 바꾸는 다른 티켓을 기다립니다' },
  external_script: {
    blockedBy: 'script_lock',
    detail: '기존 스크립트가 프로젝트 폴더를 쓰는 중입니다',
  },
  cleanup: { blockedBy: 'cleanup', detail: '디스크 정리가 진행 중입니다' },
  limit: { blockedBy: 'limit', detail: 'AI 사용량 한도가 풀리기를 기다립니다' },
  ai_slot: { blockedBy: 'slot', detail: 'AI 동시 실행 한도에 도달했습니다' },
  ai_rate: { blockedBy: 'slot', detail: 'AI 실행 시작 간격을 기다립니다' },
  build_slot: { blockedBy: 'build_slot', detail: '빌드 슬롯이 비기를 기다립니다' },
  slot: { blockedBy: 'slot', detail: '시험 포트 슬롯이 비기를 기다립니다' },
  resources: { blockedBy: 'resource', detail: '메모리·부하 여유가 생기기를 기다립니다' },
  resource_paused: {
    blockedBy: 'resource',
    detail: '자원 부족으로 멈춘 작업이 먼저 재개되어야 합니다',
  },
};

export function explainBlockReason(reason: BlockReason): BlockExplanation {
  return TABLE[reason];
}

/** 로그 수준: 설정·구성 문제로 오래 막히는 사유만 warn */
export function isConfigBlock(reason: BlockReason): boolean {
  return reason === 'no_executor' || reason === 'project' || reason === 'ai_blocked';
}
