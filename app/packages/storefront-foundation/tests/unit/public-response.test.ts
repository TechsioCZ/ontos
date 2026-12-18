import { expect, it } from 'effect-rstest';

import { publicResponseOf, responseFor } from '@app/storefront-foundation/resolution';
import type { StorefrontPublicOutcome } from '@app/storefront-url-contracts';
import { Schema } from 'effect';

import { choices } from './support/url-world.ts';
import { CanonicalPublicUrlSchema, PublicUrlSchema } from '@app/storefront-url-contracts';

const origins = ['https://shop.example.test'];
const canonical = Schema.decodeSync(CanonicalPublicUrlSchema)('https://shop.example.test/cs/produkt/vrtacka');
const location = Schema.decodeSync(PublicUrlSchema)('https://shop.example.test/cs/produkt/vrtacka');
const elsewhere = Schema.decodeSync(PublicUrlSchema)('https://evil.example.test/cs/produkt/vrtacka');

const respond = (outcome: StorefrontPublicOutcome) => publicResponseOf(outcome, origins);

// B3-F17: every public outcome has one status; nothing but a page is 200 and every answer is no-store
it('gives each public outcome its one status and never lets one be cached', () => {
  const statuses: readonly (readonly [StorefrontPublicOutcome, number])[] = [
    [{ outcome: 'NOT_FOUND', reason: 'UNKNOWN' }, 404],
    [{ outcome: 'NOT_FOUND', reason: 'MASKED' }, 404],
    [{ outcome: 'NOT_FOUND', reason: 'UNPUBLISHED' }, 404],
    [{ outcome: 'NOT_FOUND', reason: 'LANGUAGE_MISSING' }, 404],
    [{ outcome: 'NOT_FOUND', reason: 'VARIANT_INVALID' }, 404],
    [{ outcome: 'FORBIDDEN' }, 403],
    [{ outcome: 'GONE' }, 410],
    [{ outcome: 'UNAVAILABLE', reason: 'OWNER_UNAVAILABLE' }, 503],
    [{ outcome: 'UNAVAILABLE', reason: 'INDETERMINATE' }, 503],
    [{ outcome: 'UNAVAILABLE', reason: 'CONFIGURATION' }, 503],
    [{ outcome: 'UNAVAILABLE', reason: 'CAPABILITY_MISSING' }, 503],
    [{ outcome: 'RATE_LIMITED' }, 429],
    [{ location, outcome: 'PERMANENT_REDIRECT', status: 308 }, 308],
    [{ location, outcome: 'PERMANENT_REDIRECT', status: 301 }, 301],
    [{ location, outcome: 'TEMPORARY_REDIRECT', status: 307 }, 307],
  ];
  for (const [outcome, status] of statuses) {
    const response = respond(outcome);
    expect(response.status).toBe(status);
    expect(response.headers['cache-control']).toBe('no-store');
  }
});

// B3-F04, B3-F18: a hidden target, an unpublished page and an unknown path are one answer, byte for byte
it('answers every kind of not found with the same bytes, headers and no link', () => {
  const kinds = ['UNKNOWN', 'MASKED', 'UNPUBLISHED', 'LANGUAGE_MISSING'] as const;
  const [first, ...rest] = kinds.map((reason) => respond({ outcome: 'NOT_FOUND', reason }));
  for (const other of rest) {
    expect(other).toEqual(first);
  }
  expect(first?.headers).not.toHaveProperty('location');
});

// T8, B3-D4: an exact Variant no disclosed Product lists is the plain 404, with no other Variant, no link and no canonical
it('answers an invalid exact Variant with the same 404 as an absent address', () => {
  const response = respond({ canonicalProduct: canonical, outcome: 'NOT_FOUND', reason: 'VARIANT_INVALID' });
  expect(response).toEqual(respond({ outcome: 'NOT_FOUND', reason: 'UNKNOWN' }));
  expect(response.headers).not.toHaveProperty('location');
  expect(JSON.stringify(response)).not.toContain(canonical);
});

// T7, IC-01: a Market selection is a 409 with a fixed body that says nothing of a target, never indexable
it('answers a required Market selection with a 409 that search engines are told to leave', () => {
  const response = respond({ choices, outcome: 'SELECTION_REQUIRED' });
  expect(response.status).toBe(409);
  expect(response.headers['x-robots-tag']).toBe('noindex');
  expect(response.body).toEqual({ kind: 'FIXED', text: 'Market selection required' });
  expect(JSON.stringify(response)).not.toContain(choices[0].marketId);
});

it('passes on only the wait an owner stated', () => {
  expect(respond({ outcome: 'UNAVAILABLE', reason: 'OWNER_UNAVAILABLE', retryAfterSeconds: 30 }).headers).toMatchObject(
    {
      'retry-after': '30',
    },
  );
  expect(respond({ outcome: 'RATE_LIMITED', retryAfterSeconds: 7 }).headers).toMatchObject({ 'retry-after': '7' });
  expect(respond({ outcome: 'UNAVAILABLE', reason: 'CAPABILITY_MISSING' }).headers).not.toHaveProperty('retry-after');
});

it('never asks a visitor to wait longer than the longest wait it states', () => {
  for (const outcome of [
    { outcome: 'UNAVAILABLE', reason: 'OWNER_UNAVAILABLE', retryAfterSeconds: 86_400 },
    { outcome: 'RATE_LIMITED', retryAfterSeconds: 86_400 },
  ] as const) {
    expect(respond(outcome).headers).toMatchObject({ 'retry-after': '300' });
  }
});

// B3-F14, F18, F19: a Location is sent only to an origin the application approved; anything else is no redirect at all
it('refuses to send a Location to an origin the application did not approve', () => {
  const ok = respond({ location, outcome: 'PERMANENT_REDIRECT', status: 308 });
  expect(ok.headers['location']).toBe(location);
  const bad = respond({ location: elsewhere, outcome: 'PERMANENT_REDIRECT', status: 308 });
  expect(bad.status).toBe(503);
  expect(bad.headers).not.toHaveProperty('location');
});

// B3-F19: HEAD carries exactly the status and headers of GET and no body
it('gives HEAD the status and headers of GET without a body', () => {
  const get = responseFor(respond({ outcome: 'GONE' }), 'GET');
  const head = responseFor(respond({ outcome: 'GONE' }), 'HEAD');
  expect(head.status).toBe(get.status);
  expect(head.headers).toEqual(get.headers);
  expect(get.body).not.toBe(null);
  expect(head.body).toBe(null);
  expect(head.headers['content-length']).toBe(get.headers['content-length']);
});
