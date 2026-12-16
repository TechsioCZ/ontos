import { Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { refusalBeforeFramework } from '../../src/bff/early-refusal.ts';
import type { RawRequest } from '../../src/bff/early-refusal.ts';

const SECURITY = {} as const;

const request = (overrides: Partial<RawRequest> = {}): RawRequest => ({
  authority: 'shop.example.test',
  method: 'GET',
  protocol: 'https',
  target: '/cs',
  ...overrides,
});

const HOSTLESS: RawRequest = { method: 'GET', protocol: 'http', target: '/cs' };

const refusalOf = (raw: RawRequest) => refusalBeforeFramework(raw, SECURITY);

it('lets a request the framework can read through, whatever its host', () => {
  for (const raw of [
    request(),
    request({ authority: 'shop.example.test:8443' }),
    request({ authority: '127.0.0.1:4180', protocol: 'http' }),
    request({ authority: '[::1]:4180', protocol: 'http' }),
    HOSTLESS,
    request({ method: 'POST', target: '/cs?x=1' }),
    request({ method: 'OPTIONS' }),
  ]) {
    expect(refusalOf(raw), JSON.stringify(raw)).toEqual(Option.none());
  }
});

it('answers the methods the framework refuses to read as not allowed, with the allowed ones named', () => {
  for (const method of ['TRACE', 'TRACK', 'CONNECT']) {
    const refusal = Option.getOrThrow(refusalOf(request({ method })));
    expect(refusal.status, method).toBe(405);
    expect(refusal.headers.get('allow'), method).toBe('GET, HEAD');
    expect(refusal.headers.get('x-content-type-options'), method).toBe('nosniff');
    expect(refusal.headers.get('cache-control'), method).toBe('no-store');
    expect(refusal.headers.get('strict-transport-security'), method).toBe('max-age=31536000; includeSubDomains');
    expect(refusal.headers.get('content-security-policy'), method).toContain("frame-ancestors 'none'");
    expect(refusal.body, method).toBe('Method not allowed');
  }
});

it('answers a host the framework cannot read as an absent address and says nothing of what was sent', () => {
  for (const authority of [
    'shop.example.test@evil.test',
    'a, b',
    'user:pw@shop.example.test',
    'a b',
    'a%b',
    '[::1',
    'a:99999',
  ]) {
    const refusal = Option.getOrThrow(refusalOf(request({ authority })));
    expect(refusal.status, authority).toBe(404);
    expect(refusal.body, authority).toBe('Not found');
    expect(refusal.headers.get('x-content-type-options'), authority).toBe('nosniff');
    expect(refusal.headers.get('content-type'), authority).toBe('text/plain; charset=utf-8');
    expect(refusal.body, authority).not.toContain('evil');
  }
});

it('leaves no body to a refused HEAD request', () => {
  const refusal = Option.getOrThrow(refusalOf(request({ authority: 'a, b', method: 'HEAD' })));
  expect(refusal.status).toBe(404);
  expect(refusal.body).toBe('');
  expect(refusal.headers.get('content-length')).toBe('9');
});
