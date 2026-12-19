import { Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ASSORTMENT_CLASSIFICATION_BATCH_MAXIMUM,
  AssortmentClassificationBatchObservationV1Schema,
  AssortmentProductClassificationBatchV1RequestSchema,
} from '../../shared/apis/assortment-product-classification-batch-v1.ts';
import { assortmentProductClassificationBatchV1Read } from '../../src/api/assortment-product-classification-batch-v1.read.ts';

const productId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const observe = (productIds: readonly string[]) =>
  Schema.decodeUnknownResult(AssortmentProductClassificationBatchV1RequestSchema)({
    request: { effectiveAt: '2030-01-01T00:00:00.000Z', operation: 'OBSERVE', productIds },
  });

it('admits only Assortment, relaying the storefront or the publication builder workload, at Tenant scope', () => {
  const { descriptor } = assortmentProductClassificationBatchV1Read;
  expect(descriptor.legalEntityScope).toBe('forbidden');
  expect(descriptor.accessActor).toMatchObject({
    callers: ['assortment'],
    subject: 'rights',
    subjectWorkloads: ['commerce.storefront-client', 'commerce.channel-publication.owner-reads'],
  });
  expect(descriptor).toMatchObject({ accessWorkload: { workloads: ['commerce.channel-publication.owner-reads'] } });
});

it('bounds one batch to distinct Product ids', () => {
  const full = Array.from({ length: ASSORTMENT_CLASSIFICATION_BATCH_MAXIMUM }, (_value, index) => productId(index));
  expect(Result.isSuccess(observe(full))).toBe(true);
  for (const refused of [[], [...full, productId(999)], [productId(1), productId(1)]]) {
    expect(Result.isFailure(observe(refused))).toBe(true);
  }
});

it('refuses a classification claimed without its completeness proof', () => {
  const decoded = Schema.decodeUnknownResult(AssortmentClassificationBatchObservationV1Schema)({
    classification: { state: 'UNPROVEN' },
    effectiveAt: '2030-01-01T00:00:00.000Z',
    observedAt: '2030-01-01T00:00:00.000Z',
    products: [
      {
        ancestries: [],
        directCategories: [],
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: productId(1),
          resourceType: 'commerce.catalog.product',
          tenantId: productId(2),
        },
        status: 'CLASSIFIED',
      },
    ],
  });
  expect(Result.isFailure(decoded)).toBe(true);
});
