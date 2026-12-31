import { CatalogRetailSearchPricingResponseSchema } from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import type {
  CatalogRetailSearchPricingRequest,
  CatalogRetailSearchPricingResponse,
} from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { makeCatalogSearchPricingWire } from '@app/catalog-selection-contracts/testing/catalog-search-pricing';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { DateTime, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { discoveryMemberKey } from '../../src/projection/document/evidence.ts';
import { listingStockRoster } from '../../src/query/listing.ts';
import { catalogStockRoster } from '../../src/services/stock-roster.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const assessedAt = DateTime.makeUnsafe(1_800_000_000_000);
const wire = makeCatalogSearchPricingWire({
  amount: '1',
  assessedAt,
  tenantId,
  validUntil: DateTime.add(assessedAt, { seconds: 5 }),
});
const expectedBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)(wire.expectedBasis);
const productRefs = Schema.decodeUnknownSync(Schema.Array(ProductRefSchema))(wire.request.productRefs);
const verified = Schema.decodeUnknownSync(CatalogRetailSearchPricingResponseSchema.members[0])({
  kind: 'verified',
  pricing: wire.response,
  selections: { basis: wire.expectedBasis, kind: 'verified', products: wire.response.products },
});

const read = (outcome: CallOutcome<unknown>, refs: readonly ProductRef[] = productRefs) => {
  const asked: CatalogRetailSearchPricingRequest[] = [];
  const roster = catalogStockRoster((request) => {
    asked.push(request);
    return Effect.succeed(outcome);
  });
  return { answer: roster(refs, expectedBasis), asked };
};

const ok = (value: CatalogRetailSearchPricingResponse): CallOutcome<unknown> => ({ _tag: 'Ok', value }) as const;
const forbidden: CallOutcome<unknown> = { _tag: 'Forbidden', reason: 'x' } as const;
const unavailable: CallOutcome<unknown> = { _tag: 'Unavailable', reason: 'x', retryable: true } as const;

describe('Catalog stock roster', () => {
  it.effect('names the verified roster for the asked Products and baseline', () =>
    Effect.gen(function* readRoster() {
      yield* TestClock.setTime(DateTime.toEpochMillis(assessedAt));
      const { answer, asked } = read(ok(verified));
      expect(yield* answer).toEqual({ kind: 'named', products: verified.selections.products });
      expect(asked).toEqual([{ amount: '1', expectedBasis, productRefs }]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('reports too_many as a fact about the question', () =>
    Effect.gen(function* readRoster() {
      yield* TestClock.setTime(DateTime.toEpochMillis(assessedAt));
      const { answer } = read(ok({ kind: 'too_many' }));
      expect(yield* answer).toEqual({ kind: 'too_many' });
    }),
  );

  it.effect('answers unavailable for an unavailable roster and for a refused or failed call', () =>
    Effect.gen(function* readRoster() {
      yield* TestClock.setTime(DateTime.toEpochMillis(assessedAt));
      for (const outcome of [ok({ kind: 'unavailable' }), forbidden, unavailable]) {
        const { answer } = read(outcome);
        expect(yield* answer).toEqual({ kind: 'unavailable' });
      }
    }),
  );

  it.effect('refuses a verified roster for another Product', () =>
    Effect.gen(function* readRoster() {
      yield* TestClock.setTime(DateTime.toEpochMillis(assessedAt));
      const other = [{ ...wire.productRef, resourceId: '11111111-1111-4111-8111-000000000099' }];
      const { answer } = read(ok(verified), yield* Schema.decodeUnknownEffect(Schema.Array(ProductRefSchema))(other));
      expect(yield* answer).toEqual({ kind: 'unavailable' });
    }),
  );

  it.effect('refuses a verified roster after its evidence expired', () =>
    Effect.gen(function* readRoster() {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.add(assessedAt, { seconds: 10 })));
      const { answer } = read(ok(verified));
      expect(yield* answer).toEqual({ kind: 'unavailable' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses to ask for no Products', () =>
    Effect.gen(function* readRoster() {
      yield* TestClock.setTime(DateTime.toEpochMillis(assessedAt));
      const { answer, asked } = read(ok(verified), []);
      expect(yield* answer).toEqual({ kind: 'unavailable' });
      expect(asked).toEqual([]);
    }),
  );
});

describe('Listing stock roster (#1767)', () => {
  const pageHits = (matched: boolean) => [
    {
      document: { ref: wire.productRef },
      matchedMembers: matched ? [discoveryMemberKey(wire.variantRef, ['DISPLAY', 'MATCH'])] : [],
    },
  ];
  const hits = (exactTarget?: {
    readonly packageDefinitionRef?: typeof wire.optionRef;
    readonly variantRef: typeof wire.variantRef;
  }) => [
    exactTarget === undefined
      ? { identity: { productRef: wire.productRef } }
      : { exactTarget, identity: { productRef: wire.productRef } },
  ];
  const roster = (
    priceAvailabilityPolicy: 'MATCHING_SELECTIONS' | 'PRODUCT_LEVEL',
    variantPolicy: 'STRICT_COMPATIBILITY' | 'BROAD_PRODUCT',
    matched: boolean,
    exactTarget?: {
      readonly packageDefinitionRef?: typeof wire.optionRef;
      readonly variantRef: typeof wire.variantRef;
    },
  ) =>
    listingStockRoster(
      { priceAvailabilityPolicy, variantPolicy },
      pageHits(matched),
      hits(exactTarget),
      verified.selections.products,
    );
  const variant = { unitRef: wire.unitRef, variantRef: wire.variantRef };

  it('keeps the non-package Variants of the relevant prices with their Catalog Units', () => {
    expect(roster('MATCHING_SELECTIONS', 'BROAD_PRODUCT', true)).toEqual([
      { productRef: wire.productRef, variants: [variant] },
    ]);
  });

  it('keeps no Variant when nothing matched under MATCHING_SELECTIONS', () => {
    expect(roster('MATCHING_SELECTIONS', 'BROAD_PRODUCT', false)).toEqual([
      { productRef: wire.productRef, variants: [] },
    ]);
  });

  it('keeps the Variant under PRODUCT_LEVEL whatever matched', () => {
    expect(roster('PRODUCT_LEVEL', 'BROAD_PRODUCT', false)).toEqual([
      { productRef: wire.productRef, variants: [variant] },
    ]);
  });

  it('narrows to the exact target only under STRICT_COMPATIBILITY and names no Variant for a package target', () => {
    expect(
      roster('MATCHING_SELECTIONS', 'STRICT_COMPATIBILITY', true, {
        packageDefinitionRef: wire.optionRef,
        variantRef: wire.variantRef,
      }),
    ).toEqual([{ productRef: wire.productRef, variants: [] }]);
    expect(roster('MATCHING_SELECTIONS', 'STRICT_COMPATIBILITY', true, { variantRef: wire.variantRef })).toEqual([
      { productRef: wire.productRef, variants: [variant] },
    ]);
  });
});
