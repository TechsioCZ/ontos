import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { Effect, Match, Option, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { CreateConfigurationUnitPayloadSchema } from '../../shared/actions/create-configuration-unit.ts';
import type { CartOpenSelectionPopulationPort } from '../../shared/domain/catalog-open-selection-population.ts';
import { AttributeDefinitionRefSchema } from '../../shared/resources/attribute-definition.ts';
import { ControlledAttributeValueRefSchema } from '../../shared/resources/controlled-attribute-value.ts';
import { attributeApplicabilityPersistenceForScope } from '../../src/persistence/attribute-applicability-persistence.ts';
import { attributePersistenceForScope } from '../../src/persistence/attribute-persistence.ts';
import { attributeValuesPersistenceForScope } from '../../src/persistence/attribute-values-persistence.ts';
import { catalogPersistenceForScope } from '../../src/persistence/catalog-persistence.ts';
import { configurationUnitPersistenceForScope } from '../../src/persistence/configuration-unit-persistence.ts';
import { localizedProductFactsPersistenceForScope } from '../../src/persistence/localized-product-facts-persistence.ts';
import { productTypeAssignmentPersistenceForScope } from '../../src/persistence/product-type-assignment-persistence.ts';
import { productTypeCreatePersistenceForScope } from '../../src/persistence/product-type-create-persistence.ts';
import { variantAxisPersistenceForScope } from '../../src/persistence/variant-axis-persistence.ts';
import { variantPersistenceForScope } from '../../src/persistence/variant-persistence.ts';

class CustomerAxisProductFailure extends Schema.TaggedError<CustomerAxisProductFailure>()(
  'CustomerAxisProductFailure',
  { reason: Schema.String },
) {}

const demand = (condition: boolean, reason: string) =>
  condition ? Effect.void : Effect.fail(new CustomerAxisProductFailure({ reason }));
const catalogModuleKey = 'commerce.catalog' as const;
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const accepted = (outcome: { readonly _tag: string }, tag: string, reason: string) =>
  demand(Predicate.isTagged(outcome, tag), reason);

/**
 * An ACTIVE Product with three recorded Variants told apart by a Controlled colour and a measured length, written by
 * the real owner producers: red 10.25 cm, blue not applicable, red 20 cm. The length's canonical symbol `cm` has a
 * measurement Unit of the length dimension; no discovery grant, label or unit binding is made here.
 */
export const produceAxisProduct = Effect.fn('CustomerAxisProduct.produce')(function* produceAxisProduct(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  principalId: string,
  effectiveAt: Date,
) {
  const reason = 'Document an observed sample family and the parameters that tell its Variants apart';
  const evidenceRefs: readonly [string, ...string[]] = ['fixture:1303:observed-axis-sample'];
  const absentText = Option.getOrUndefined(Option.none<string>());
  const catalog = yield* catalogPersistenceForScope(transaction, scope);
  const created = yield* catalog.create({
    actionInvocationId: yield* nextId,
    description: absentText,
    name: 'Observed axis sample',
    principalId,
    reason,
    tenantId: scope.tenantId,
    variantId: absentText,
  });
  const createdResult = yield* Match.value(created).pipe(
    Match.tag('created', (result) => Effect.succeed(result)),
    Match.orElse(() => Effect.fail(new CustomerAxisProductFailure({ reason: 'Product was not created' }))),
  );
  const { productRef } = createdResult.product;
  const firstRef = yield* Schema.decodeUnknownEffect(VariantRefSchema)({
    moduleId: catalogModuleKey,
    resourceId: createdResult.variantId,
    resourceType: 'commerce.catalog.variant',
    tenantId: scope.tenantId,
  });
  const attributes = yield* attributePersistenceForScope(transaction, scope);
  const colourDefinition = yield* attributes.createDefinition({
    actionInvocationId: yield* nextId,
    allowsNone: false,
    allowsNotApplicable: false,
    allowsUnknown: false,
    applicableLevels: ['VARIANT'],
    controlledValueKind: 'GENERAL',
    effectiveAt,
    meaning: 'Observed colour distinguishing physical variants',
    multiplicity: 'SINGLE',
    name: 'Colour',
    principalId,
    reason,
    valueKind: 'CONTROLLED',
  });
  const lengthDefinition = yield* attributes.createDefinition({
    actionInvocationId: yield* nextId,
    allowsNone: false,
    allowsNotApplicable: true,
    allowsUnknown: false,
    applicableLevels: ['VARIANT'],
    canonicalUnit: 'cm',
    decimalPlaces: 2,
    effectiveAt,
    meaning: 'Observed outer length distinguishing physical variants',
    measuredQuantity: 'length',
    multiplicity: 'SINGLE',
    name: 'Length',
    principalId,
    reason,
    valueKind: 'MEASUREMENT',
  });
  const colourRef = yield* Schema.decodeUnknownEffect(AttributeDefinitionRefSchema)(
    colourDefinition.attributeDefinitionRef,
  );
  const lengthRef = yield* Schema.decodeUnknownEffect(AttributeDefinitionRefSchema)(
    lengthDefinition.attributeDefinitionRef,
  );
  const controlledValue = Effect.fn('CustomerAxisProduct.controlledValue')(function* controlledValue(name: string) {
    const made = yield* attributes.createControlledValue({
      actionInvocationId: yield* nextId,
      attributeDefinitionRef: colourRef,
      effectiveAt,
      meaning: `Observed ${name} colour`,
      name,
      principalId,
      reason,
      specialization: 'GENERAL',
    });
    return yield* Schema.decodeUnknownEffect(ControlledAttributeValueRefSchema)(made.controlledValueRef);
  });
  const red = yield* controlledValue('Red');
  const blue = yield* controlledValue('Blue');
  const type = yield* (yield* productTypeCreatePersistenceForScope(transaction, scope)).create({
    actionInvocationId: yield* nextId,
    effectiveAt,
    name: 'Observed axis sample type',
    principalId,
    reason,
    rules: [
      { attributeDefinitionRef: colourRef, level: 'VARIANT', required: true },
      { attributeDefinitionRef: lengthRef, level: 'VARIANT', required: true },
    ],
  });
  // Explicit bounded Cart TEST population prerequisite; no Cart call takes part in the reads under test.
  const population: CartOpenSelectionPopulationPort = {
    read: () =>
      Effect.succeed({
        complete: true,
        observedAt: effectiveAt.toISOString(),
        revisionToken: '1303-owned-empty-population',
        selections: [],
        tenantId: scope.tenantId,
      }),
  };
  const assigned = yield* (yield* productTypeAssignmentPersistenceForScope(transaction, scope, {
    openSelections: population,
  })).set({
    actionInvocationId: yield* nextId,
    expectedProductRevision: createdResult.product.revision,
    impactBasis: '1303-owned-empty-population',
    nextProductTypeRef: type.productTypeRef,
    principalId,
    productId: productRef.resourceId,
    reason,
  });
  const variants = variantPersistenceForScope(transaction, scope);
  const sibling = Effect.fn('CustomerAxisProduct.sibling')(function* sibling() {
    const variantRef = yield* Schema.decodeUnknownEffect(VariantRefSchema)({ ...firstRef, resourceId: yield* nextId });
    const outcome = yield* variants.create({
      actionInvocationId: yield* nextId,
      evidenceRefs,
      expectedProductRevision: assigned.revision,
      principalId,
      productRef,
      reason,
      variantRef,
    });
    yield* accepted(outcome, 'created', 'Variant was not created');
    return variantRef;
  });
  const secondRef = yield* sibling();
  const thirdRef = yield* sibling();
  const applicability = yield* attributeApplicabilityPersistenceForScope(transaction, scope);
  for (const attributeDefinitionRef of [colourRef, lengthRef]) {
    yield* applicability.change({
      actionInvocationId: yield* nextId,
      attributeDefinitionRef,
      expectedRevision: null,
      principalId,
      productLevel: false,
      productRef,
      reason,
      variantLevel: true,
    });
  }
  const values = yield* attributeValuesPersistenceForScope(transaction, scope);
  const observed = [
    [firstRef, red, { amount: 10.25, kind: 'MEASUREMENT', unit: 'cm' }],
    [secondRef, blue, { kind: 'SPECIAL', state: 'NOT_APPLICABLE' }],
    [thirdRef, red, { amount: 20, kind: 'MEASUREMENT', unit: 'cm' }],
  ] as const;
  for (const [variantRef, colour, length] of observed) {
    for (const [attributeDefinitionRef, value] of [
      [colourRef, { kind: 'CONTROLLED', valueRef: colour }],
      [lengthRef, length],
    ] as const) {
      yield* values.setVariantOverride({
        actionInvocationId: yield* nextId,
        attributeDefinitionRef,
        classification: { evidenceRefs, kind: 'NON_MATERIAL', reason: 'First observation of the sample family' },
        expectedRevision: null,
        principalId,
        productRef,
        reason,
        values: [value],
        variantRef,
      });
    }
  }
  const axes = variantAxisPersistenceForScope(transaction, scope);
  const governed = yield* axes.govern({
    actionInvocationId: yield* nextId,
    axes: [colourDefinition, lengthDefinition].map(({ attributeDefinitionRef, revision }) => ({
      attributeDefinitionId: attributeDefinitionRef.resourceId,
      definitionRevision: revision,
      expectedAllowanceRevision: 0,
    })),
    change: { evidenceRefs, kind: 'AXIS_ADDITION', reason },
    expectedAxisRevision: 0,
    principalId,
    productRef,
    reason,
  });
  yield* demand(governed.axisRevision === 1 && governed.changed, 'The axes were not established');
  for (const [definition, allowed] of [
    [
      colourDefinition,
      [
        { kind: 'CONTROLLED', valueRef: red },
        { kind: 'CONTROLLED', valueRef: blue },
      ],
    ],
    [
      lengthDefinition,
      [
        { amount: 10.25, kind: 'MEASUREMENT', unit: 'cm' },
        { amount: 20, kind: 'MEASUREMENT', unit: 'cm' },
        { kind: 'SPECIAL', state: 'NOT_APPLICABLE' },
      ],
    ],
  ] as const) {
    const allowance = yield* axes.governAllowedValues({
      actionInvocationId: yield* nextId,
      attributeDefinitionId: definition.attributeDefinitionRef.resourceId,
      definitionRevision: definition.revision,
      evidenceRefs,
      expectedAllowanceRevision: 0,
      expectedAxisRevision: 1,
      principalId,
      productRef,
      reason,
      values: allowed,
    });
    yield* accepted(allowance, 'governed', 'Allowed values were not governed');
  }
  for (const variantRef of [firstRef, secondRef, thirdRef]) {
    const confirmed = yield* variants.confirm({
      actionInvocationId: yield* nextId,
      evidenceRefs,
      expectedAxisRevision: 1,
      expectedVariantRevision: 1,
      principalId,
      productRef,
      reason,
      variantRef,
    });
    yield* accepted(confirmed, 'confirmed', 'Variant combination was not confirmed');
  }
  const localized = yield* localizedProductFactsPersistenceForScope(transaction, scope).changeProduct({
    actionInvocationId: yield* nextId,
    evidenceRefs,
    expectedRevision: 0,
    locale: 'en',
    principalId,
    productRef,
    reason,
    value: { facts: { name: 'Observed axis sample' }, kind: 'SET' },
  });
  yield* demand(localized.kind === 'CHANGED', 'Localized facts were not changed');
  const activated = yield* catalog.update({
    actionInvocationId: yield* nextId,
    activateVariantId: absentText,
    expectedRevision: assigned.revision,
    principalId,
    productId: productRef.resourceId,
    reason,
    targetLifecycle: 'ACTIVE',
    tenantId: scope.tenantId,
  });
  yield* accepted(activated, 'updated', 'Product was not activated');
  const unitRef = {
    moduleId: catalogModuleKey,
    resourceId: yield* nextId,
    resourceType: 'commerce.catalog.unit' as const,
    tenantId: scope.tenantId,
  };
  const unit = yield* configurationUnitPersistenceForScope(transaction, scope).create({
    actionInvocationId: yield* nextId,
    payload: yield* Schema.decodeUnknownEffect(CreateConfigurationUnitPayloadSchema)({
      code: `CM-${yield* nextId}`,
      dimension: 'length',
      // In force well before any discovery decision about it is evaluated.
      effectiveFrom: new Date(effectiveAt.getTime() - 86_400_000).toISOString(),
      evidenceRefs: [...evidenceRefs],
      meaning: 'Centimetre',
      reason,
      unitRef,
    }),
    principalId,
  });
  yield* demand(unit.status === 'CREATED', `Measurement Unit was not created: ${unit.status}`);
  return {
    blue,
    colourRef,
    lengthRef,
    productRef,
    red,
    unitRef,
    /** In the order written: red 10.25 cm, blue not applicable, red 20 cm. */
    variantRefs: [firstRef, secondRef, thirdRef] as const,
  };
});
