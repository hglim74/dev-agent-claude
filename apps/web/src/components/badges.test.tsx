// @vitest-environment jsdom
import '../test/dom';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ApplyStateBadge, GradeBadge, StatusBadge, blockedByText, primaryBadge } from './badges';

describe('primaryBadge (13 8.2절 순위)', () => {
  it('완료·취소가 최우선', () => {
    expect(primaryBadge({ status: 'done', waitingFor: 'answer' })?.key).toBe('done');
    expect(primaryBadge({ status: 'canceled' })?.key).toBe('canceled');
  });
  it('응답 대기(답변) > 응답 대기(승인) > 실패 > 조치 > 한도 > 자원 > 실행 중 > 대기열', () => {
    expect(primaryBadge({ status: 'planning', waitingFor: 'answer', running: true })?.key).toBe(
      'answer',
    );
    expect(primaryBadge({ status: 'planning', waitingFor: 'approval' })?.key).toBe('approval');
    expect(
      primaryBadge({ status: 'planning', waitingFor: 'action', holdReason: 'failed' })?.key,
    ).toBe('failed');
    expect(
      primaryBadge({ status: 'planning', waitingFor: 'action', holdReason: 'paused' })?.label,
    ).toBe('일시정지');
    expect(primaryBadge({ status: 'planning', waitingFor: 'action', holdReason: 'x' })?.label).toBe(
      '조치 필요',
    );
    expect(primaryBadge({ status: 'planning', waitingFor: 'limit' })?.key).toBe('limit');
    expect(primaryBadge({ status: 'planning', waitingFor: 'resource' })?.key).toBe('resource');
    expect(primaryBadge({ status: 'planning', running: true })?.label).toBe('AI 실행 중');
    expect(primaryBadge({ status: 'building', running: true })?.label).toBe('실행 중');
    expect(primaryBadge({ status: 'planning', blockedBy: 'slot' })?.key).toBe('queued');
    expect(primaryBadge({ status: 'planning' })).toBeNull();
  });
  it('상태명은 항상 따로 보이고 아이콘은 글자와 함께다', () => {
    render(<StatusBadge ticket={{ status: 'done' }} />);
    expect(screen.getByText('완료', { selector: '.badge-ok' })).toBeInTheDocument();
  });
  it('하위 대기는 보조 배지', () => {
    render(<StatusBadge ticket={{ status: 'planning', childWaiting: true }} />);
    expect(screen.getByText(/하위 대기/)).toBeInTheDocument();
  });
});

describe('배지 문구', () => {
  it('blockedBy 문구', () => {
    expect(blockedByText('dependency')).toBe('선행 티켓·앞 단계 대기');
    expect(blockedByText('slot', '상세')).toBe('상세');
    expect(blockedByText(null)).toBeNull();
  });
  it('등급·반영 상태', () => {
    render(
      <>
        <GradeBadge grade="critical" />
        <ApplyStateBadge state="rolled_back" />
      </>,
    );
    expect(screen.getByText(/긴급/)).toBeInTheDocument();
    expect(screen.getByText(/롤백됨/)).toBeInTheDocument();
  });
});
