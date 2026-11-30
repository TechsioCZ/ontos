import { Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  AssortmentCategoryExistenceV1RequestSchema,
  AssortmentCategoryExistenceV1ResponseSchema,
} from '../../shared/apis/assortment-category-existence-v1.ts';
import { assortmentCategoryExistenceV1Read } from '../../src/api/assortment-category-existence-v1.read.ts';

const id = '00000000-0000-4000-8000-000000000001';
const categoryRef = {
  moduleId: 'commerce.catalog',
  resourceId: id,
  resourceType: 'commerce.catalog.product-category',
  tenantId: id,
};
const decode = <Value, Wire>(schema: Schema.Codec<Value, Wire>) =>
  Schema.decodeUnknownResult(schema, { onExcessProperty: 'error' });

it('admits only Assortment, relaying the rights of the requester, at Tenant scope', () => {
  const { descriptor } = assortmentCategoryExistenceV1Read;
  expect(descriptor.legalEntityScope).toBe('forbidden');
  expect(descriptor.accessActor).toMatchObject({ callers: ['assortment'], subject: 'rights' });
  expect(descriptor.accessActor).not.toHaveProperty('subjectWorkloads');
  expect(descriptor.accessDeclaration?.key).toBe('commerce.catalog.assortment-category-existence-v1.read');
});

it('asks about one Category by its identity', () => {
  const request = decode(AssortmentCategoryExistenceV1RequestSchema);
  expect(Result.isSuccess(request({ categoryId: id }))).toBe(true);
  for (const refused of [{}, { categoryId: 'not-a-category' }, { categoryId: id, includeHistory: true }]) {
    expect(Result.isFailure(request(refused))).toBe(true);
  }
});

it('discloses existence and nothing else about the Category', () => {
  const response = decode(AssortmentCategoryExistenceV1ResponseSchema);
  for (const status of ['EXISTS', 'NOT_FOUND']) {
    expect(Result.isSuccess(response({ categoryRef, status }))).toBe(true);
  }
  for (const extra of [{ name: 'Wine' }, { lifecycle: 'RETIRED' }, { parentRef: categoryRef }]) {
    expect(Result.isFailure(response({ categoryRef, status: 'EXISTS', ...extra }))).toBe(true);
  }
});
