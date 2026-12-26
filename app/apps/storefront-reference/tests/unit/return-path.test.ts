import { expect, it } from 'effect-rstest';

import { safeReturnPath, signInAddress } from '../../src/session/return-path.ts';

it('keeps a path of this storefront, with its query, so the visitor returns to where they were', () => {
  expect(safeReturnPath('/cart')).toBe('/cart');
  expect(safeReturnPath('/cs/cs-p/kladivo?variant=0198c000-0000-7000-8000-0000000000f2')).toBe(
    '/cs/cs-p/kladivo?variant=0198c000-0000-7000-8000-0000000000f2',
  );
  expect(safeReturnPath('/cart?repeat=abc#frag')).toBe('/cart?repeat=abc');
});

it('refuses everything that would leave this origin, and falls back to the homepage', () => {
  const hostile = [
    'https://evil.example.test/',
    'http://evil.example.test',
    '//evil.example.test/path',
    String.raw`/\evil.example.test`,
    String.raw`\\evil.example.test`,
    '/\t/evil.example.test',
    '/\n/evil.example.test',
    '/\r/evil.example.test',
    '/\u0000/x',
    'blob:https://evil.example.test/x',
    'data:text/html,x',
    'cart',
    '',
    ' /cart',
    '/cart\u007F',
    `/${'a'.repeat(3000)}`,
  ];
  for (const raw of hostile) {
    expect(safeReturnPath(raw)).toBe('/');
  }
  expect(safeReturnPath(null)).toBe('/');
  expect(safeReturnPath('//evil.example.test', '/cart')).toBe('/cart');
});

it('never returns to the sign-in page itself or to the backend routes', () => {
  for (const raw of ['/sign-in', '/sign-in?return=/cart', '/sign-in/x', '/_bff/session', '/_bff']) {
    expect(safeReturnPath(raw)).toBe('/');
  }
});

it('writes the address of the sign-in page that returns here, encoded, and a reason when there is one', () => {
  expect(signInAddress('/cart')).toBe('/sign-in?return=%2Fcart');
  expect(signInAddress('/p?a=1&b=2', 'expired')).toBe('/sign-in?return=%2Fp%3Fa%3D1%26b%3D2&reason=expired');
  expect(signInAddress('//evil.example.test')).toBe('/sign-in?return=%2F');
});
