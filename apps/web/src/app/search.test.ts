import { describe, expect, it } from 'vitest';
import { resolveSearch } from './search';

describe('resolveSearch', () => {
  it('티켓키는 상세로', () => expect(resolveSearch('shop-12', null)).toBe('/t/SHOP-12'));
  it('16진수 7자 이상은 프로젝트가 있을 때만 commit 조회', () => {
    expect(resolveSearch('abc1234', 'shop')).toBe('/p/shop/spec/history?commit=abc1234');
    expect(resolveSearch('abc1234', null)).toBe('/tickets?q=abc1234');
  });
  it('그 밖의 2자 이상은 목록 검색, 1자는 무시', () => {
    expect(resolveSearch('로그인 오류', null)).toBe(
      `/tickets?q=${encodeURIComponent('로그인 오류')}`,
    );
    expect(resolveSearch('a', null)).toBeNull();
    expect(resolveSearch('  ', null)).toBeNull();
  });
});
