import { describe, expect, it } from 'vitest';
import { loginPathFor, safeNext } from './safe-next';

describe('safeNext', () => {
  it.each([
    ['/t/SHOP-1#comment-3', '/t/SHOP-1#comment-3'],
    ['/system/cleanup?tab=history', '/system/cleanup?tab=history'],
    ['//evil.example', '/'],
    ['https://evil.example', '/'],
    ['/\\evil.example', '/'],
    ['javascript:alert(1)', '/'],
    ['/a\nb', '/'],
    ['', '/'],
    [null, '/'],
    [undefined, '/'],
  ])('%j → %j', (input, out) => {
    expect(safeNext(input)).toBe(out);
  });

  it('로그인 경로에 원래 경로를 담는다', () => {
    expect(loginPathFor('/t/A-1')).toBe('/login?next=%2Ft%2FA-1');
    expect(loginPathFor('/')).toBe('/login');
    expect(loginPathFor('//x')).toBe('/login');
  });
});
