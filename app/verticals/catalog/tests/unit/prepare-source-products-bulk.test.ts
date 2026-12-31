import { BulkOwnerActionItemKeySchema } from '@app/shared-contracts/bulk-owner-action';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { SourceProductReadinessStepSchema } from '../../shared/actions/prepare-source-products-bulk.ts';
import { prepareSourceProductsBulkRequestIdentity } from '../../shared/domain/native-action-request-identity.ts';
import { confirmVariantCombinationAction } from '../../src/actions/confirm-variant-combination.action.ts';
import { decideProductTypeUnnecessaryAction } from '../../src/actions/decide-product-type-unnecessary.action.ts';
import { governVariantAxesAction } from '../../src/actions/govern-variant-axes.action.ts';
import { prepareSourceProductsBulkAction } from '../../src/actions/prepare-source-products-bulk.action.ts';
import { setProductLocalizedFactsAction } from '../../src/actions/set-product-localized-facts.action.ts';
import { setProductUnitTargetDivisibilityAction } from '../../src/actions/set-product-unit-target-divisibility.action.ts';
import { updateProductAction } from '../../src/actions/update-product.action.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.catalog.product',
  tenantId,
};
const reason = 'ERP product import';
const sourceProduct = {
  name: 'Card',
  sourceCorrelation: {
    initialVariantRecordId: 'variant:1',
    issuerId: 'erp',
    mappingRevision: 'v1',
    recordId: 'product:1',
    recordNamespace: 'cards',
    routeScope: 'route',
  },
};
const axes = {
  command: {
    axes: [],
    classification: { evidenceRefs: ['fixture:erp'], kind: 'AXIS_INITIALIZATION', reason },
    expectedAxisRevision: 0,
    productRef,
    reason,
    sourceProduct,
  },
  step: 'AXES',
};
const activation = {
  command: { expectedRevision: 1, productRef, reason, sourceProduct, targetLifecycle: 'ACTIVE' },
  step: 'ACTIVATE',
};
const variantRef = {
  ...productRef,
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'commerce.catalog.variant',
};
const unit = {
  command: {
    divisible: false,
    evidenceRefs: ['fixture:erp'],
    expectedSources: {
      product: { resourceRef: productRef, revision: 2 },
      variant: { resourceRef: variantRef, revision: 2 },
    },
    reason,
    sourceProduct,
    target: {
      targetId: variantRef.resourceId,
      targetType: 'commerce.catalog.variant',
      tenantId,
      unit: {
        ...productRef,
        resourceId: '55555555-5555-4555-8555-555555555555',
        resourceType: 'commerce.catalog.product-unit',
      },
    },
  },
  step: 'UNIT',
};
const accepts = Schema.is(SourceProductReadinessStepSchema);
const reads = (step: Schema.Json) =>
  Schema.decodeUnknownEffect(SourceProductReadinessStepSchema, { onExcessProperty: 'error' })(step).pipe(
    Effect.isSuccess,
  );

it.effect('takes only what readiness of a source Product needs', () =>
  Effect.gen(function* takesReadiness() {
    expect(yield* reads(axes)).toBe(true);
    expect(yield* reads(activation)).toBe(true);
    expect(yield* reads(unit)).toBe(true);
    // It names the Product among its expected sources alone.
    expect(yield* reads({ ...unit, command: { ...unit.command, productRef } })).toBe(false);
    const { sourceProduct: _source, ...unsourced } = activation.command;
    for (const step of [
      { ...activation, command: unsourced },
      { ...activation, command: { ...activation.command, targetLifecycle: 'RETIRED' } },
      {
        ...axes,
        command: { ...axes.command, classification: { ...axes.command.classification, kind: 'AXIS_REMOVAL' } },
      },
      { ...activation, step: 'AXES' },
    ]) {
      expect(yield* reads(step)).toBe(false);
      expect(accepts(step)).toBe(false);
    }
  }),
);

it('is run by exactly the workload every one of its steps is run by, and under a permission of its own', () => {
  const { descriptor } = prepareSourceProductsBulkAction;
  for (const { descriptor: single } of [
    governVariantAxesAction,
    confirmVariantCombinationAction,
    setProductLocalizedFactsAction,
    updateProductAction,
    setProductUnitTargetDivisibilityAction,
    decideProductTypeUnnecessaryAction,
  ]) {
    expect(descriptor.accessWorkload?.workloads).toEqual(single.accessWorkload?.workloads);
    expect(descriptor.policies).toEqual(single.policies);
    expect(descriptor.auditProfile).toBe(single.auditProfile);
    expect(descriptor.idempotency).toBe(single.idempotency);
    expect(descriptor.entrypoint.authorization).toEqual(single.entrypoint.authorization);
    expect(descriptor.accessDeclaration?.key).not.toBe(single.accessDeclaration?.key);
    expect(Object.keys(descriptor.domainEvents)).toEqual(expect.arrayContaining(Object.keys(single.domainEvents)));
  }
  expect(descriptor.accessDeclaration?.risk).toBe('sensitive');
  expect(descriptor.accessDeclaration?.placement).toEqual({ group: 'product', level: 'manage' });
});

it.effect('states the identity Core hashes for steps of several Products, and none for a repeated key', () =>
  Effect.gen(function* states() {
    const { descriptor } = prepareSourceProductsBulkAction;
    const items = [
      { itemKey: BulkOwnerActionItemKeySchema.make('effect-1'), payload: axes },
      { itemKey: BulkOwnerActionItemKeySchema.make('effect-2'), payload: activation },
    ];
    expect(yield* prepareSourceProductsBulkRequestIdentity({ items })).toEqual({
      actionKey: descriptor.actionKey,
      normalizedPayload: { items },
      owningModuleKey: descriptor.owningModuleKey,
      schemaVersion: descriptor.schemaVersion,
      target: {},
    });
    const repeated = items.map((item) => ({ ...item, itemKey: 'effect-1' }));
    expect(yield* Effect.isSuccess(prepareSourceProductsBulkRequestIdentity({ items: repeated }))).toBe(false);
  }),
);
