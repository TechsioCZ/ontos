import { expect, it } from 'effect-rstest';

import { AddressStoreUnavailableError } from '@app/storefront-foundation/address';
import { HostAdmissionUnavailableError, StorefrontProfileInvalidError } from '@app/storefront-foundation/host';
import {
  MarketFacts,
  OwnerCapabilityMissingError,
  OwnerConfigurationError,
  OwnerIndeterminateError,
  OwnerRateLimitedError,
  OwnerResponseMismatchError,
  OwnerUnavailableError,
  StorefrontUrlResolution,
} from '@app/storefront-foundation/resolution';
import { marketFactsDouble, urlResolutionDouble } from '@app/storefront-foundation/testing';
import {
  NormalizedHostSchema,
  StorefrontMarketSelectionSchema,
  StorefrontRequestContextSchema,
} from '@app/storefront-url-contracts';
import { Effect, Layer, Redacted, Schema } from 'effect';

const application = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId: '0198c000-0000-7000-8000-000000000001',
};
const host = NormalizedHostSchema.make('shop.example.test');
const context = Schema.decodeUnknownSync(StorefrontRequestContextSchema)({
  application,
  channel: 'B2C',
  host,
  language: 'cs',
});

const secret = 'Bearer must-never-be-encoded';
const cause = Redacted.make({ headers: { authorization: secret } });
const stated = { cause, reason: 'Test failure' };

const failures = [
  [AddressStoreUnavailableError, new AddressStoreUnavailableError(stated)],
  [HostAdmissionUnavailableError, new HostAdmissionUnavailableError(stated)],
  [StorefrontProfileInvalidError, new StorefrontProfileInvalidError(stated)],
  [OwnerCapabilityMissingError, new OwnerCapabilityMissingError({ ...stated, capability: 'SCOPED_CONTENT' })],
  [OwnerConfigurationError, new OwnerConfigurationError(stated)],
  [OwnerIndeterminateError, new OwnerIndeterminateError(stated)],
  [OwnerRateLimitedError, new OwnerRateLimitedError(stated)],
  [OwnerResponseMismatchError, new OwnerResponseMismatchError(stated)],
  [OwnerUnavailableError, new OwnerUnavailableError(stated)],
] as const;

it('never encodes or prints the cause of a failure', () => {
  for (const [schema, failure] of failures) {
    const encoded = Schema.encodeUnknownSync(Schema.toCodecJson(schema))(failure);
    expect(JSON.stringify(encoded), failure._tag).not.toContain(secret);
    expect(JSON.stringify(failure), failure._tag).not.toContain(secret);
  }
});

it('keeps the owner code and correlation id of a failure', () => {
  const failure = new OwnerUnavailableError({
    correlationId: 'correlation-1',
    ownerCode: 'CONTENT_UNAVAILABLE',
    reason: 'Test outage',
  });
  expect(Schema.encodeUnknownSync(OwnerUnavailableError)(failure)).toMatchObject({
    correlationId: 'correlation-1',
    ownerCode: 'CONTENT_UNAVAILABLE',
  });
});

it.effect('answer the Market choices and the internal reason it was given', () =>
  Effect.gen(function* resolutionDoubles() {
    const markets = yield* MarketFacts;
    expect(yield* markets.read({ context })).toEqual({ outcome: 'NOT_DISCLOSED' });
    const resolution = yield* StorefrontUrlResolution;
    const answer = yield* resolution.resolve({
      customerSession: Redacted.make('session'),
      marketSelection: Schema.decodeUnknownSync(StorefrontMarketSelectionSchema)({
        marketId: 'cz',
        sellingLegalEntityId: '0198c000-0000-7000-8000-000000000008',
      }),
      rawHost: 'unknown.example.test',
      rawPath: '/',
      rawQuery: '',
    });
    expect(answer).toEqual({
      diagnostic: { reason: 'HOST_UNKNOWN' },
      publicOutcome: { outcome: 'NOT_FOUND', reason: 'UNKNOWN' },
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        marketFactsDouble(),
        urlResolutionDouble({
          diagnostic: { reason: 'HOST_UNKNOWN' },
          publicOutcome: { outcome: 'NOT_FOUND', reason: 'UNKNOWN' },
        }),
      ),
    ),
  ),
);
