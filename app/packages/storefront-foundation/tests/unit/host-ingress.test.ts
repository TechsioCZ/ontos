import { expect, it } from 'effect-rstest';

import { resolveIngress } from '@app/storefront-foundation/host';
import { Result } from 'effect';

import { multilingualProfile } from './support/host-fixtures.ts';

const direct = multilingualProfile();
const behindProxy = multilingualProfile({ ingress: { hostSource: 'TRUSTED_FORWARDED_HOST' } });

const reasonOf = (result: ReturnType<typeof resolveIngress>): string | undefined =>
  Result.isFailure(result) ? result.failure.reason : undefined;
const admitted = (result: ReturnType<typeof resolveIngress>) => (Result.isSuccess(result) ? result.success : undefined);

it('reads the host of a direct deployment from Host alone, and its scheme from the approved origin', () => {
  const answer = admitted(resolveIngress(direct, { host: 'Obchod.Example.Test' }));
  expect(answer).toEqual({ host: 'obchod.example.test', origin: 'https://obchod.example.test', scheme: 'https' });
});

it('does not let a forwarded host, a forwarded protocol or any alias of them change a direct deployment', () => {
  const answer = admitted(
    resolveIngress(direct, {
      forwarded: 'for=203.0.113.9;host=obchod.example.sk;proto=http',
      host: 'obchod.example.test',
      'x-forwarded-host': 'obchod.example.sk',
      'x-forwarded-port': '8080',
      'x-forwarded-proto': 'http',
      'x-forwarded-server': 'obchod.example.sk',
      'x-host': 'obchod.example.sk',
      'x-original-host': 'obchod.example.sk',
      'x-original-url': 'https://obchod.example.sk/',
      'x-rewrite-url': '/cs',
    }),
  );
  expect(answer?.host).toBe('obchod.example.test');
  expect(answer?.origin).toBe('https://obchod.example.test');
  expect(answer?.scheme).toBe('https');
});

it('reads a proxied deployment from the one forwarded host its proxy overwrites, never from Host or Forwarded', () => {
  const answer = admitted(
    resolveIngress(behindProxy, {
      forwarded: 'host=obchod.example.test',
      host: 'internal.cluster.local',
      'x-forwarded-host': 'obchod.example.sk',
      'x-forwarded-proto': 'http',
    }),
  );
  expect(answer).toEqual({ host: 'obchod.example.sk', origin: 'https://obchod.example.sk', scheme: 'https' });
});

it('refuses a proxied request that states no forwarded host rather than falling back to Host', () => {
  expect(reasonOf(resolveIngress(behindProxy, { host: 'obchod.example.test' }))).toBe('HOST_MISSING');
  expect(reasonOf(resolveIngress(behindProxy, { forwarded: 'host=obchod.example.test' }))).toBe('HOST_MISSING');
});

it('refuses a forwarded host that is a chain, because its proxy did not overwrite it', () => {
  expect(reasonOf(resolveIngress(behindProxy, { 'x-forwarded-host': 'evil.example.test, obchod.example.test' }))).toBe(
    'HOST_AMBIGUOUS',
  );
  expect(
    reasonOf(resolveIngress(behindProxy, { 'x-forwarded-host': ['obchod.example.test', 'evil.example.test'] })),
  ).toBe('HOST_AMBIGUOUS');
});

it('refuses a missing, repeated or empty Host and names a reason for each', () => {
  expect(reasonOf(resolveIngress(direct, {}))).toBe('HOST_MISSING');
  expect(reasonOf(resolveIngress(direct, { host: '' }))).toBe('HOST_INVALID');
  expect(reasonOf(resolveIngress(direct, { host: ['obchod.example.test', 'obchod.example.sk'] }))).toBe(
    'HOST_AMBIGUOUS',
  );
  expect(reasonOf(resolveIngress(direct, { HOST: 'obchod.example.test', host: 'obchod.example.test' }))).toBe(
    'HOST_AMBIGUOUS',
  );
});

it('finds the header whatever its case', () => {
  expect(admitted(resolveIngress(direct, { HOST: 'obchod.example.test' }))?.host).toBe('obchod.example.test');
});

it('refuses a host the deployment does not approve, whatever its spelling, and names no other host', () => {
  for (const host of [
    'evil.example.test',
    'obchod.example.test.evil.test',
    'xobchod.example.test',
    'obchod-example.test',
    '127.0.0.1',
    '*.example.test',
    'obchod.example.test/evil',
    'user@obchod.example.test',
  ]) {
    expect(Result.isFailure(resolveIngress(direct, { host }))).toBe(true);
  }
  expect(reasonOf(resolveIngress(direct, { host: 'evil.example.test' }))).toBe('HOST_NOT_APPROVED');
  expect(reasonOf(resolveIngress(direct, { host: '127.0.0.1' }))).toBe('HOST_INVALID');
});

it('admits a respelled approved host as the approved one', () => {
  for (const host of ['OBCHOD.EXAMPLE.TEST.', 'obchod.example.test:443', 'Obchod.Example.Test.:443']) {
    expect(admitted(resolveIngress(direct, { host }))?.host).toBe('obchod.example.test');
  }
});

it('refuses a port that is not the approved origin port', () => {
  expect(reasonOf(resolveIngress(direct, { host: 'obchod.example.test:8443' }))).toBe('PORT_MISMATCH');
  expect(reasonOf(resolveIngress(direct, { host: 'obchod.example.test:80' }))).toBe('PORT_MISMATCH');
});

it('takes a loopback development origin with its own port from the profile and not from the request', () => {
  const local = multilingualProfile({
    approvedHosts: [{ host: 'localhost', origin: 'http://localhost:3000' }],
    languages: [
      {
        catalogLocale: 'cs-CZ',
        language: 'cs',
        namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
        preferredHost: 'localhost',
        urlSegment: 'cs',
      },
    ],
  });
  expect(admitted(resolveIngress(local, { host: 'localhost:3000' }))).toEqual({
    host: 'localhost',
    origin: 'http://localhost:3000',
    scheme: 'http',
  });
  expect(reasonOf(resolveIngress(local, { host: 'localhost:3001' }))).toBe('PORT_MISMATCH');
  expect(reasonOf(resolveIngress(local, { host: 'localhost:80' }))).toBe('PORT_MISMATCH');
});

it('takes only an ASCII Host: a Unicode or fullwidth spelling is refused, however it would reduce', () => {
  for (const host of [
    'ｏbchod.example.test',
    'ｏｂｃｈｏｄ.example.test',
    'obchod.example.test。',
    'obchod\u200B.example.test',
    'obchod.exampl\u0435.test',
    'café.example.test',
    'OBCHOD.EXAMPLE.TEST\u3002',
  ]) {
    expect(reasonOf(resolveIngress(direct, { host })), host).toBe('HOST_INVALID');
    expect(reasonOf(resolveIngress(behindProxy, { 'x-forwarded-host': host })), host).toBe('HOST_INVALID');
  }
  // The browser sends the A-label form, which is ASCII, and that is admitted.
  expect(admitted(resolveIngress(direct, { host: 'OBCHOD.EXAMPLE.TEST' }))?.host).toBe('obchod.example.test');
});
