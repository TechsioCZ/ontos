import { ReadHandlerUnavailable } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { AssortmentProductClassificationObservationV1Schema } from '@app/catalog-selection-contracts/assortment-product-classification-v1';
import {
  DiscoveryDisclosureRequestSchema,
  MAX_DISCOVERY_DISCLOSURE_PRODUCTS,
} from '@app/assortment-contracts/discovery-disclosure';
import { CatalogProductRefSchema } from '../../shared/domain/decision-contracts.ts';
import { discoveryClassificationFromObservation } from '../../src/adapters/discovery-category-classification.ts';
import { discoveryDisclosureRead } from '../../src/api/discovery-disclosure.read.ts';

const tenantId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a11';
const effectiveAt = '2026-09-22T10:00:00.000Z';
const at = DateTime.makeUnsafe(effectiveAt);
const productRef = Schema.decodeUnknownSync(CatalogProductRefSchema)({
  moduleId: 'commerce.catalog',
  resourceId: '018f8b4e-35a2-7b51-8d56-91a4f37d6a12',
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const category = (resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product-category',
  tenantId,
});
const direct = category('018f8b4e-35a2-7b51-8d56-91a4f37d6a13');
const ancestor = category('018f8b4e-35a2-7b51-8d56-91a4f37d6a14');
const observation = Schema.decodeUnknownSync(AssortmentProductClassificationObservationV1Schema)({
  completeness: {
    observedAt: effectiveAt,
    ownerRevision: 'assignments:1;hierarchy:5',
    scope: {
      declaredScopeRef: `tenant-category-classification:${tenantId}`,
      kind: 'SAFELY_BROADER_SCOPE',
      predicateRef: `product-classification:${tenantId}:${productRef.resourceId}:effective-at:${effectiveAt}`,
    },
  },
  effectiveAt,
  facts: {
    ancestors: [{ ancestorRef: ancestor, viaDirectCategories: [direct] }],
    directCategories: [direct],
    revision: { assignments: 1, hierarchy: 5 },
  },
  observedAt: effectiveAt,
  productRef,
});

it('bounds exact reference batches to public Guest and admits only the Search caller', () => {
  const request = { channel: 'B2C', languageTag: 'cs-CZ', productRefs: [productRef] };
  const decode = Schema.decodeUnknownOption(DiscoveryDisclosureRequestSchema, { onExcessProperty: 'error' });
  expect(Option.isSome(decode(request))).toBe(true);
  expect(Option.isNone(decode({ ...request, channel: 'B2B' }))).toBe(true);
  expect(Option.isNone(decode({ ...request, trustedStorefrontId: 'shop' }))).toBe(true);
  expect(Option.isNone(decode({ ...request, productRefs: [productRef, productRef] }))).toBe(true);
  expect(
    Option.isNone(
      decode({
        ...request,
        productRefs: Array.from({ length: MAX_DISCOVERY_DISCLOSURE_PRODUCTS + 1 }, (_, index) => ({
          ...productRef,
          resourceId: `018f8b4e-35a2-7b51-8d56-${String(index).padStart(12, '0')}`,
        })),
      }),
    ),
  ).toBe(true);
  expect(discoveryDisclosureRead.descriptor.accessActor).toMatchObject({
    callers: ['commerce-search'],
    subjectWorkloads: ['commerce.storefront.guest-discovery'],
  });
});

it.effect('retains the Catalog revision and exact ancestry without treating wrong facts as empty', () =>
  Effect.gen(function* checkClassification() {
    const classified = yield* discoveryClassificationFromObservation(observation, productRef, at);
    expect(classified.ancestries).toEqual([{ ancestors: [ancestor], categoryRef: direct }]);
    expect(classified.completeness.proof.sourceRevision?.revision).toBe('assignments:1;hierarchy:5');
    const wrongTime = yield* Effect.flip(
      discoveryClassificationFromObservation(observation, productRef, DateTime.makeUnsafe('2026-09-22T10:01:00.000Z')),
    );
    expect(Schema.is(ReadHandlerUnavailable)(wrongTime)).toBe(true);
    const wrongScope = yield* Effect.flip(
      discoveryClassificationFromObservation(
        {
          ...observation,
          completeness: {
            ...observation.completeness,
            scope: { declaredScopeRef: 'different', kind: 'SAFELY_BROADER_SCOPE', predicateRef: 'different' },
          },
        },
        productRef,
        at,
      ),
    );
    expect(Schema.is(ReadHandlerUnavailable)(wrongScope)).toBe(true);
  }),
);
