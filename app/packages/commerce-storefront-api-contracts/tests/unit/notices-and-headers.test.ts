import { Effect, Exit, Schema, Struct } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  StorefrontActionRequestHeadersSchema,
  StorefrontCorrelationIdSchema,
  StorefrontIdempotencyKeySchema,
  StorefrontNoticeSchema,
  StorefrontNoticesSchema,
  StorefrontReadRequestHeadersSchema,
  storefrontNotice,
  storefrontNoticeCatalogue,
} from '../../src/index.ts';

const noticeCodes = Struct.keys(storefrontNoticeCatalogue);

const rejects = <Value>(schema: Schema.ConstraintDecoder<Value>, input: Schema.Json) =>
  Effect.exit(Schema.decodeUnknownEffect(schema)(input, { onExcessProperty: 'error' })).pipe(
    Effect.map(Exit.isFailure),
  );

describe('Commerce Storefront partial notices', () => {
  it.effect('publishes exactly the #1422 notice shape for every code', () =>
    Effect.gen(function* everyNotice() {
      for (const code of noticeCodes) {
        const notice = storefrontNotice(code);
        expect(Object.keys(notice).toSorted()).toEqual(['code', 'component', 'messageKey', 'retryable', 'severity']);
        const decoded = yield* Schema.decodeUnknownEffect(StorefrontNoticeSchema)(notice, {
          onExcessProperty: 'error',
        });
        expect(decoded).toEqual(notice);
      }
      expect(storefrontNotice('PRICE_TEMPORARILY_UNAVAILABLE')).toEqual({
        code: 'PRICE_TEMPORARILY_UNAVAILABLE',
        component: 'price',
        messageKey: 'storefront.price.temporarilyUnavailable',
        retryable: true,
        severity: 'warning',
      });
    }),
  );

  it.effect('refuses an error severity, an incoherent combination and private detail', () =>
    Effect.gen(function* refusedNotices() {
      const notice = storefrontNotice('PRICE_NOT_APPLICABLE');
      expect(yield* rejects(StorefrontNoticeSchema, { ...notice, severity: 'error' })).toBe(true);
      expect(yield* rejects(StorefrontNoticeSchema, { ...notice, retryable: true })).toBe(true);
      expect(yield* rejects(StorefrontNoticeSchema, { ...notice, component: 'availability' })).toBe(true);
      expect(yield* rejects(StorefrontNoticeSchema, { ...notice, ownerReason: 'private' })).toBe(true);
    }),
  );

  it.effect('bounds the notice list to one notice per code', () =>
    Effect.gen(function* boundedNotices() {
      const all = noticeCodes.map((code) => storefrontNotice(code));
      expect(yield* rejects(StorefrontNoticesSchema, all)).toBe(false);
      expect(
        yield* rejects(StorefrontNoticesSchema, [storefrontNotice('PRICE_STALE'), storefrontNotice('PRICE_STALE')]),
      ).toBe(true);
    }),
  );
});

describe('Commerce Storefront request headers', () => {
  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

  it.effect('requires a known Channel and bounds the optional transport identifiers', () =>
    Effect.gen(function* readHeaders() {
      const valid = { 'ontos-channel': 'B2C', traceparent, 'x-correlation-id': 'order-42' };
      expect(yield* rejects(StorefrontReadRequestHeadersSchema, valid)).toBe(false);
      expect(yield* rejects(StorefrontReadRequestHeadersSchema, { 'ontos-channel': 'B2B' })).toBe(false);
      expect(yield* rejects(StorefrontReadRequestHeadersSchema, {})).toBe(true);
      expect(yield* rejects(StorefrontReadRequestHeadersSchema, { 'ontos-channel': 'B2C, B2B' })).toBe(true);
      expect(yield* rejects(StorefrontReadRequestHeadersSchema, { ...valid, 'x-correlation-id': 'a b' })).toBe(true);
      expect(
        yield* rejects(StorefrontReadRequestHeadersSchema, { ...valid, 'x-correlation-id': 'x'.repeat(129) }),
      ).toBe(true);
      expect(yield* rejects(StorefrontReadRequestHeadersSchema, { ...valid, traceparent: 'not-a-trace' })).toBe(true);
      expect(
        yield* rejects(StorefrontReadRequestHeadersSchema, {
          ...valid,
          traceparent: `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`,
        }),
      ).toBe(true);
    }),
  );

  it('applies the same bound to a type guard as to decoding', () => {
    expect(Schema.is(StorefrontCorrelationIdSchema)('order-42')).toBe(true);
    expect(Schema.is(StorefrontCorrelationIdSchema)('a b')).toBe(false);
    expect(Schema.is(StorefrontIdempotencyKeySchema)('a\nb')).toBe(false);
  });

  it.effect('requires a bounded idempotency key for a change', () =>
    Effect.gen(function* actionHeaders() {
      const headers = { 'idempotency-key': 'intent-1', 'ontos-channel': 'B2C' };
      expect(yield* rejects(StorefrontActionRequestHeadersSchema, headers)).toBe(false);
      expect(yield* rejects(StorefrontActionRequestHeadersSchema, { 'ontos-channel': 'B2C' })).toBe(true);
      expect(yield* rejects(StorefrontActionRequestHeadersSchema, { ...headers, 'idempotency-key': '' })).toBe(true);
      expect(
        yield* rejects(StorefrontActionRequestHeadersSchema, { ...headers, 'idempotency-key': 'x'.repeat(201) }),
      ).toBe(true);
      expect(yield* rejects(StorefrontActionRequestHeadersSchema, { ...headers, 'idempotency-key': 'a\nb' })).toBe(
        true,
      );
    }),
  );
});
