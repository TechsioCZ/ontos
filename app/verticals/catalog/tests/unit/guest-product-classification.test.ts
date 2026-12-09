import { AssortmentProductClassificationV1RequestSchema } from '@app/catalog-selection-contracts/assortment-product-classification-v1';
import { guestProductClassificationOperation } from '@app/catalog-selection-contracts/guest-product-classification';

import { Effect, Exit, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const expectedBasis = {
  incarnation: '88888888-8888-4888-8888-888888888888',
  inventoryEpoch: '2',
  locale: 'cs',
  schemaVersion: '1',
  sourceEpoch: '5',
  tenantId: '11111111-1111-4111-8111-111111111111',
};

it.effect('decodes an exact B2C fence exchange without widening the Product endpoint', () =>
  Effect.gen(function* closedGuestFence() {
    const request = {
      channel: 'B2C',
      request: { expectedBasis, operation: 'OBSERVE_FENCE' },
      storefrontAppId: 'storefront',
    };
    const encodeRequest = Schema.encodeUnknownEffect(guestProductClassificationOperation.request);
    const decodeResponse = Schema.decodeUnknownEffect(guestProductClassificationOperation.response);
    const observed = {
      classificationBasis: 'assignments:0;hierarchy:0',
      operation: 'OBSERVE_FENCE',
      searchBasis: 'CURRENT',
      status: 'OBSERVED',
    };
    const unavailable = { operation: 'OBSERVE_FENCE', status: 'UNAVAILABLE' };
    expect(yield* encodeRequest(request)).toEqual(request);
    expect(yield* decodeResponse(observed)).toEqual(observed);
    expect(yield* decodeResponse(unavailable)).toEqual(unavailable);
    expect(Exit.isFailure(yield* Effect.exit(encodeRequest({ ...request, channel: 'B2B' })))).toBe(true);
    // The fence names the exact presented basis and answers a verdict on it; neither is optional.
    expect(
      Exit.isFailure(yield* Effect.exit(encodeRequest({ ...request, request: { operation: 'OBSERVE_FENCE' } }))),
    ).toBe(true);
    expect(
      Exit.isFailure(
        yield* Effect.exit(encodeRequest({ ...request, request: { ...request.request, expectedBasis: 'v1|basis' } })),
      ),
    ).toBe(true);
    expect(yield* decodeResponse({ ...observed, searchBasis: 'STALE' })).toMatchObject({ searchBasis: 'STALE' });
    const { searchBasis: _verdict, ...withoutVerdict } = observed;
    expect(Exit.isFailure(yield* Effect.exit(decodeResponse(withoutVerdict)))).toBe(true);
    expect(Exit.isFailure(yield* Effect.exit(decodeResponse({ ...observed, searchBasis: 'UNAVAILABLE' })))).toBe(true);
    yield* Effect.forEach(
      [{ tenantId: 'tenant' }, { productRefs: [] }, { effectiveAt: '2026-12-01T00:00:00Z' }, { revision: 0 }],
      (extra) =>
        Effect.gen(function* checkExtra() {
          expect(Exit.isFailure(yield* Effect.exit(encodeRequest({ ...request, ...extra })))).toBe(true);
          expect(
            Exit.isFailure(
              yield* Effect.exit(encodeRequest({ ...request, request: { ...request.request, ...extra } })),
            ),
          ).toBe(true);
          expect(Exit.isFailure(yield* Effect.exit(decodeResponse({ ...observed, ...extra })))).toBe(true);
          expect(Exit.isFailure(yield* Effect.exit(decodeResponse({ ...unavailable, ...extra })))).toBe(true);
        }),
      { discard: true },
    );
    expect(
      Option.isNone(
        Schema.decodeUnknownOption(AssortmentProductClassificationV1RequestSchema)({ request: request.request }),
      ),
    ).toBe(true);
    expect(Exit.isFailure(yield* Effect.exit(decodeResponse({ ...observed, operation: 'OBSERVE' })))).toBe(true);
    expect(
      Exit.isFailure(
        yield* Effect.exit(decodeResponse({ ...observed, classificationBasis: 'assignments:00;hierarchy:0' })),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        yield* Effect.exit(decodeResponse({ ...unavailable, classificationBasis: observed.classificationBasis })),
      ),
    ).toBe(true);
  }),
);
