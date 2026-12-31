import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Layer, Order, Predicate, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';

import { CustomerProductIdSchema } from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import {
  CustomerProductDetailResponseSchema,
  variantAxesDescribeVariants,
} from '@app/catalog-customer-product-contracts/customer-product-detail';
import type { CustomerProductDetailResponse } from '@app/catalog-customer-product-contracts/customer-product-detail';
import {
  DISCOVERY_FIELD_GRANT_CHANGE,
  DISCOVERY_LOCALIZED_LABEL_CHANGE,
  DISCOVERY_UNIT_BINDING_CHANGE,
} from '../../shared/actions/govern-discovery-authority.ts';
import { DISCOVERY_SCOPE } from '../../shared/domain/discovery-field-use.ts';
import { BindMeasurementUnitSchema } from '../../shared/domain/discovery-measurement.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { readCustomerProductDetail } from '../../src/api/customer-product-detail.read.ts';
import { customerProductReadsForScope } from '../../src/persistence/customer-product-reads.ts';
import { discoveryAuthorityChangesForScope } from '../../src/persistence/discovery-authority-changes.ts';
import type { DiscoveryAuthorityChange } from '../../src/persistence/discovery-authority-changes.ts';
import { variantPersistenceForScope } from '../../src/persistence/variant-persistence.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { produceAxisProduct } from '../support/customer-axis-product.fixture.ts';
import { createCatalogDeniedAccess } from '../support/live-access-authority.ts';
import { retiredSiblingTestServices } from '../support/retired-sibling-receiver.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const reason = 'Observed sample disclosure decided for customers';
const attributeType = 'commerce.catalog.attribute-definition' as const;
const controlledType = 'commerce.catalog.controlled-attribute-value' as const;
const unitType = 'commerce.catalog.unit' as const;
const hexKey = expect.stringMatching(/^[0-9a-f]{64}$/u);

type GrantChange = Extract<DiscoveryAuthorityChange, { readonly kind: typeof DISCOVERY_FIELD_GRANT_CHANGE }>;
type GrantTarget = GrantChange['decision']['target'];
type LabelledType = typeof attributeType | typeof controlledType | typeof unitType;
/** The head a later revision of a grant or a label revises. */
interface Head {
  readonly id: string;
  readonly revision: number;
}
interface Window {
  readonly effectiveFrom: DateTime.Utc;
  readonly effectiveTo?: DateTime.Utc;
}

const grantChange = (
  target: GrantTarget,
  use: 'DISPLAY' | 'FACET',
  previous: Head | null,
  window: Window,
  state: 'GRANTED' | 'REVOKED',
): DiscoveryAuthorityChange => {
  const decision = { ...window, revision: (previous?.revision ?? 0) + 1, state, target, use };
  return {
    decision: previous === null ? decision : { ...decision, grantId: previous.id },
    evidenceRefs: [],
    expectedRevision: previous?.revision ?? 0,
    kind: DISCOVERY_FIELD_GRANT_CHANGE,
  };
};

const labelChange = (
  tenantId: string,
  resource: { readonly resourceId: string; readonly resourceType: LabelledType },
  label: string,
  previous: Head | null,
  state: 'APPROVED' | 'RETIRED',
): DiscoveryAuthorityChange => {
  const decision = { ...resource, label, locale: 'en', revision: (previous?.revision ?? 0) + 1, state, tenantId };
  return {
    decision: previous === null ? decision : { ...decision, labelId: previous.id },
    expectedRevision: previous?.revision ?? 0,
    kind: DISCOVERY_LOCALIZED_LABEL_CHANGE,
  };
};

const axisValueTarget = (tenantId: string, variantId: string, attributeDefinitionId: string): GrantTarget => ({
  attributeDefinitionId,
  field: 'VARIANT_AXIS_VALUE',
  memberVariantId: variantId,
  resourceId: variantId,
  resourceType: 'commerce.catalog.variant',
  scope: DISCOVERY_SCOPE,
  tenantId,
});

const labelTarget = (
  tenantId: string,
  field: 'ATTRIBUTE_LABEL' | 'CONTROLLED_VALUE_LABEL' | 'UNIT_LABEL',
  { resourceId, resourceType }: { readonly resourceId: string; readonly resourceType: LabelledType },
): GrantTarget => ({ field, language: 'en', resourceId, resourceType, scope: DISCOVERY_SCOPE, tenantId });

const bindingChange = (decision: typeof BindMeasurementUnitSchema.Encoded): DiscoveryAuthorityChange => ({
  decision: Schema.decodeUnknownSync(BindMeasurementUnitSchema)(decision),
  kind: DISCOVERY_UNIT_BINDING_CHANGE,
});

const axesOf = (detail: CustomerProductDetailResponse) => detail.variantAxes?.map(({ axisId }) => axisId) ?? [];
const keyOn = (detail: CustomerProductDetailResponse, variantId: string, axisId: string) =>
  detail.variants
    .find((variant) => variant.variantId === variantId)
    ?.axisValues?.find((value) => value.axisId === axisId)?.key;
const itemsOf = (detail: CustomerProductDetailResponse, position: number) =>
  detail.variantAxes?.[position]?.values.map(({ items }) => items);

/** A real Catalog Product with a colour and a length axis, and the means to decide its disclosure and read it. */
const axisWorld = Effect.fn('CustomerProductAxes.world')(function* axisWorld() {
  const composition = yield* makeApplicationCompositionSnapshotFixture(['catalog'], ultramodernApiMarker.buildMarker);
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: composition,
    mode: 'schema-only',
    purpose: 'stabilization-1252-retired-sibling',
  });
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      allowedAudiences: ['catalog'],
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: composition.composition.revision,
      moduleKeys: ['commerce.catalog'],
      ownerRegistration: catalogRegistration,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    }),
    (value) => value.close().pipe(Effect.orDie),
  );
  const accessContext = yield* Layer.build(fixture.layer.pipe(Layer.provide(createCatalogDeniedAccess().layer)));
  const { principalId } = fixture.manager;
  /** Runs on the runtime role under row-level security, in the Tenant's installed scope. */
  const owner = <A, E, R>(
    producer: (transaction: ScopedTransactionExecutor, scope: OperationalScope) => Effect.Effect<A, E, R>,
  ) => fixture.prepareOwner(producer).pipe(Effect.provideContext(accessContext));
  const sample = yield* owner((transaction, scope) =>
    produceAxisProduct(transaction, scope, principalId, DateTime.toDateUtc(composition.observedAt)),
  );
  const now = yield* DateTime.now;
  const at = DateTime.subtract(now, { minutes: 1 });
  const govern = (change: DiscoveryAuthorityChange) =>
    owner((transaction, scope) =>
      Effect.gen(function* governDisclosure() {
        const changes = discoveryAuthorityChangesForScope(transaction, scope, yield* nextId, at);
        const prepared = yield* changes.prepare(change, reason);
        return yield* prepared.write;
      }),
    );
  const productId: CustomerProductId = CustomerProductIdSchema.make(sample.productRef.resourceId);
  // The readiness of the Product is the other suite's concern; this one reads every axis fact on real rows.
  const detail = (locale: string) =>
    owner((transaction, scope) =>
      readCustomerProductDetail(
        { locale, productId },
        { ...customerProductReadsForScope(transaction, scope), isCatalogReady: () => Effect.succeed(true) },
      ),
    );
  const retire = (index: 0 | 1 | 2) =>
    owner((transaction, scope) =>
      Effect.gen(function* retireVariant() {
        return yield* variantPersistenceForScope(transaction, scope).retire({
          actionInvocationId: yield* nextId,
          evidenceRefs: [],
          expectedRevision: 2,
          principalId,
          reason: 'The sample is withdrawn',
          variantRef: sample.variantRefs[index],
        });
      }),
    );
  const [redLong, blueUnmeasured, redLonger] = sample.variantRefs.map(({ resourceId }) => resourceId);
  assert(redLong !== undefined && blueUnmeasured !== undefined && redLonger !== undefined);
  return { at, blueUnmeasured, detail, govern, now, redLong, redLonger, retire, sample };
});

type World = Effect.Success<ReturnType<typeof axisWorld>>;

/** Nothing granted, then the colour for display and the length only as a facet, then the length for display too. */
const grantedStage = Effect.fn('CustomerProductAxes.granted')(function* grantedStage(world: World) {
  const { at, blueUnmeasured, detail, govern, redLong, redLonger, sample } = world;
  const { tenantId } = sample.productRef;
  const colourId = sample.colourRef.resourceId;
  const lengthId = sample.lengthRef.resourceId;
  const unitId = sample.unitRef.resourceId;
  const listedIds = [redLong, blueUnmeasured, redLonger].toSorted(Order.String);

  // Nothing is granted yet: the three recorded Variants are listed and no value of theirs is stated.
  const ungranted = yield* detail('en');
  expect(ungranted.variants.map(({ variantId }) => variantId)).toEqual(listedIds);
  expect('variantAxes' in ungranted).toBe(false);
  expect(ungranted.variants.every((variant) => !('axisValues' in variant))).toBe(true);

  // The colour is granted for display on every Variant; the length only as a facet, and its unit is bound.
  for (const variantId of listedIds) {
    yield* govern(
      grantChange(axisValueTarget(tenantId, variantId, colourId), 'DISPLAY', null, { effectiveFrom: at }, 'GRANTED'),
    );
    yield* govern(
      grantChange(axisValueTarget(tenantId, variantId, lengthId), 'FACET', null, { effectiveFrom: at }, 'GRANTED'),
    );
  }
  yield* govern(
    bindingChange({
      definitionRef: sample.lengthRef,
      expectedRevision: 0,
      unit: { revision: 1, unitRef: sample.unitRef },
      unitSymbol: 'cm',
    }),
  );
  const colourOnly = yield* detail('en');
  expect(axesOf(colourOnly)).toEqual([colourId]);
  const colours = [sample.red, sample.blue].map(({ resourceId }) => resourceId).toSorted(Order.String);
  expect(itemsOf(colourOnly, 0)).toEqual(colours.map((valueId) => [{ kind: 'CONTROLLED', valueId }]));

  // Granted for display on every Variant: the length is stated as Search publishes it, in its bound Unit, by exact
  // amount, with the special state last; the stored numeric amount keeps its exact decimal form.
  const lengthGrants = new Map<string, Head>();
  for (const variantId of listedIds) {
    const target = axisValueTarget(tenantId, variantId, lengthId);
    lengthGrants.set(variantId, yield* govern(grantChange(target, 'DISPLAY', null, { effectiveFrom: at }, 'GRANTED')));
  }
  const both = yield* detail('en');
  expect(axesOf(both)).toEqual([colourId, lengthId]);
  expect(both.variantAxes?.[1]).toEqual({
    axisId: lengthId,
    values: [
      { items: [{ amount: '10.25', kind: 'MEASUREMENT', unitId }], key: hexKey },
      { items: [{ amount: '20', kind: 'MEASUREMENT', unitId }], key: hexKey },
      { items: [{ kind: 'SPECIAL', state: 'NOT_APPLICABLE' }], key: hexKey },
    ],
  });
  expect(JSON.stringify(both)).not.toContain('"cm"');
  expect(variantAxesDescribeVariants(both)).toBe(true);
  expect(Schema.is(CustomerProductDetailResponseSchema)(both)).toBe(true);
  expect(keyOn(both, redLong, colourId)).toBe(keyOn(both, redLonger, colourId));
  expect(keyOn(both, redLong, colourId)).not.toBe(keyOn(both, blueUnmeasured, colourId));
  expect(both.variantAxes?.[1]?.values[2]?.key).toBe(keyOn(both, blueUnmeasured, lengthId));
  return lengthGrants;
});

/** Labels approved and granted for display in English only; a facet-only label grant and a retired label are none. */
const labelStage = Effect.fn('CustomerProductAxes.labels')(function* labelStage(world: World) {
  const { at, detail, govern, sample } = world;
  const { tenantId } = sample.productRef;
  const unitId = sample.unitRef.resourceId;
  const red = { resourceId: sample.red.resourceId, resourceType: controlledType };
  const blue = { resourceId: sample.blue.resourceId, resourceType: controlledType };
  const labelled = [
    ['ATTRIBUTE_LABEL', { resourceId: sample.colourRef.resourceId, resourceType: attributeType }, 'Colour', 'DISPLAY'],
    ['UNIT_LABEL', { resourceId: unitId, resourceType: unitType }, 'cm', 'DISPLAY'],
    ['CONTROLLED_VALUE_LABEL', red, 'Red', 'DISPLAY'],
    // The blue value has an approved label granted only as a facet: it is never stated.
    ['CONTROLLED_VALUE_LABEL', blue, 'Blue', 'FACET'],
  ] as const;
  const heads = new Map<string, Head>();
  for (const [field, resource, text, use] of labelled) {
    heads.set(text, yield* govern(labelChange(tenantId, resource, text, null, 'APPROVED')));
    yield* govern(grantChange(labelTarget(tenantId, field, resource), use, null, { effectiveFrom: at }, 'GRANTED'));
  }
  const english = yield* detail('en');
  expect(english.variantAxes?.[0]?.label).toBe('Colour');
  const colourItems = english.variantAxes?.[0]?.values.flatMap(({ items }) => items);
  expect(colourItems).toContainEqual({ kind: 'CONTROLLED', label: 'Red', valueId: sample.red.resourceId });
  expect(colourItems).toContainEqual({ kind: 'CONTROLLED', valueId: sample.blue.resourceId });
  expect(itemsOf(english, 1)?.[0]).toEqual([{ amount: '10.25', kind: 'MEASUREMENT', unitId, unitLabel: 'cm' }]);
  // No label is borrowed for another locale, and the keys are the same in every locale.
  const czech = yield* detail('cs');
  expect(JSON.stringify(czech)).not.toContain('abel');
  expect(czech.variants.map(({ axisValues }) => axisValues)).toEqual(
    english.variants.map(({ axisValues }) => axisValues),
  );
  // A retired label is no label.
  const redLabel = heads.get('Red');
  assert(redLabel !== undefined);
  yield* govern(labelChange(tenantId, red, 'Red', redLabel, 'RETIRED'));
  expect(JSON.stringify((yield* detail('en')).variantAxes?.[0])).not.toContain('Red');
});

/** One Variant's length grant revoked, then granted for a window that already ended, then granted for good. */
const revocationStage = Effect.fn('CustomerProductAxes.revocation')(function* revocationStage(
  world: World,
  lengthGrants: ReadonlyMap<string, Head>,
) {
  const { at, blueUnmeasured, detail, govern, now, sample } = world;
  const colourId = sample.colourRef.resourceId;
  const lengthId = sample.lengthRef.resourceId;
  const head = lengthGrants.get(blueUnmeasured);
  assert(head !== undefined);
  const target = axisValueTarget(sample.productRef.tenantId, blueUnmeasured, lengthId);
  // The whole length axis is withheld while one listed Variant's value on it is; the colour stays.
  yield* govern(grantChange(target, 'DISPLAY', head, { effectiveFrom: at }, 'REVOKED'));
  expect(axesOf(yield* detail('en'))).toEqual([colourId]);
  const ended = {
    effectiveFrom: DateTime.subtract(now, { minutes: 10 }),
    effectiveTo: DateTime.subtract(now, { minutes: 5 }),
  };
  yield* govern(grantChange(target, 'DISPLAY', { ...head, revision: 2 }, ended, 'GRANTED'));
  expect(axesOf(yield* detail('en'))).toEqual([colourId]);
  yield* govern(grantChange(target, 'DISPLAY', { ...head, revision: 3 }, { effectiveFrom: at }, 'GRANTED'));
  expect(axesOf(yield* detail('en'))).toEqual([colourId, lengthId]);
});

/** The blue Variant retired, then the length's unit binding retired. */
const retirementStage = Effect.fn('CustomerProductAxes.retirement')(function* retirementStage(world: World) {
  const { blueUnmeasured, detail, govern, redLong, redLonger, retire, sample } = world;
  const unitId = sample.unitRef.resourceId;
  const remaining = [redLong, redLonger].toSorted(Order.String);
  expect(Predicate.isTagged(yield* retire(1), 'retired')).toBe(true);
  // No value, count or gap tells of the retired Variant. Every listed Variant is red now, so the colour tells nothing
  // apart and is not stated.
  const afterRetirement = yield* detail('en');
  expect(afterRetirement.variants.map(({ variantId }) => variantId)).toEqual(remaining);
  expect(axesOf(afterRetirement)).toEqual([sample.lengthRef.resourceId]);
  expect(itemsOf(afterRetirement, 0)).toEqual([
    [{ amount: '10.25', kind: 'MEASUREMENT', unitId, unitLabel: 'cm' }],
    [{ amount: '20', kind: 'MEASUREMENT', unitId, unitLabel: 'cm' }],
  ]);
  const serialized = JSON.stringify(afterRetirement);
  expect(serialized).not.toContain(blueUnmeasured);
  expect(serialized).not.toContain(sample.blue.resourceId);
  expect(serialized).not.toContain('NOT_APPLICABLE');
  // The unit binding retired: no measurement is published any more, so the length is withheld as a whole.
  yield* govern(
    bindingChange({ definitionRef: sample.lengthRef, expectedRevision: 1, state: 'RETIRED', unitSymbol: 'cm' }),
  );
  const unbound = yield* detail('en');
  expect('variantAxes' in unbound).toBe(false);
  expect(unbound.variants.map(({ variantId }) => variantId)).toEqual(remaining);
});

it.layer(Layer.merge(retiredSiblingTestServices, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'discloses only the granted, effective and bound Variant Axis values of the listed Variants, in value order',
    () =>
      Effect.gen(function* customerProductAxesPostgres() {
        const world = yield* axisWorld();
        const lengthGrants = yield* grantedStage(world);
        yield* labelStage(world);
        yield* revocationStage(world, lengthGrants);
        yield* retirementStage(world);
      }),
    120_000,
  );
});
