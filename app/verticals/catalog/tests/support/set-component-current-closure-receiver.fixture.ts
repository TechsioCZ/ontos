import { fileURLToPath } from 'node:url';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { generateKeyPairSync, sign } from 'node:crypto';

import {
  TrustedPrincipalContextSchema,
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
  makeContextPermissionRelationshipMutationLive,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { HttpServerRequest, HttpServerResponse, FetchHttpClient } from 'effect/http';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { createCatalogDeniedAccess } from './live-access-authority.ts';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { deriveActualCatalogCompositionSnapshot } from './actual-catalog-composition.fixture.ts';
import { NodeChildProcessSpawner, NodeCrypto, NodeHttpServer, NodeRuntime, NodeServices } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { Config, ConfigProvider, Context, DateTime, Effect, Layer, Match, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { createSetCompositionActionApiLive } from '../../api/create-set-composition-action-server.ts';
import { CreateSetCompositionResultSchema } from '../../shared/actions/create-set-composition.ts';
import { requireExecutionResult } from './action-execution-result.ts';
import { standInDatabaseClock } from './trusted-clock.ts';
import { createSetCompositionAction } from '../../src/actions/create-set-composition.action.ts';
import { executeCreateSetCompositionWithAuthorization } from '../../src/api/create-set-composition-action-client.ts';
import { SetCompositionMutationPayloadSchema } from '../../shared/actions/set-composition-contract.ts';
import { setProductAttributeValuesActionApiLive } from '../../api/set-product-attribute-values-action-server.ts';
import { setProductAttributeValuesAction } from '../../src/actions/set-product-attribute-values.action.ts';
import { executeSetProductAttributeValuesWithAuthorization } from '../../src/api/set-product-attribute-values-action-client.ts';
import { SetProductAttributeValuesPayloadSchema } from '../../shared/actions/attribute-value-mutations.ts';
import { reviseProductTypeActionApiLive } from '../../api/revise-product-type-action-server.ts';
import { reviseProductTypeAction } from '../../src/actions/revise-product-type.action.ts';
import { executeReviseProductTypeWithAuthorization } from '../../src/api/revise-product-type-action-client.ts';
import { ReviseProductTypePayloadSchema } from '../../shared/actions/revise-product-type.ts';
import { productTypeImpactScanForScope } from '../../src/persistence/product-type-impact-scan.ts';
import { configurationUnitPersistenceForScope } from '../../src/persistence/configuration-unit-persistence.ts';
import { productConfigurationPersistenceForScope } from '../../src/persistence/product-configuration-persistence.ts';
import { productConfigurationSelectionImpactForScope } from '../../src/persistence/catalog-selection-change-impact.ts';
import { CreateConfigurationUnitPayloadSchema } from '../../shared/actions/create-configuration-unit.ts';
import { CartOpenSelectionPopulationService } from '../../shared/domain/catalog-open-selection-population.ts';
import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { governVariantAllowedValuesActionApiLive } from '../../api/govern-variant-allowed-values-action-server.ts';
import { governVariantAllowedValuesAction } from '../../src/actions/govern-variant-allowed-values.action.ts';
import { executeGovernVariantAllowedValuesWithAuthorization } from '../../src/api/govern-variant-allowed-values-action-client.ts';
import { GovernVariantAllowedValuesPayloadSchema } from '../../shared/actions/govern-variant-allowed-values.ts';
import {
  products,
  setCompositions,
  setCompositionRevisions,
  setCompositionComponents,
  productVariants,
  productVariantRevisions,
  attributeDefinitions,
  productVariantAxisAllowanceEvents,
  productVariantAxisAllowedValues,
} from '../../src/database/schema.ts';
import { selectionEvidenceReadApiLive } from '../../api/selection-evidence-read-server.ts';
import { catalogApi } from '../../shared/api.ts';
import { executeSelectionEvidenceWithAuthorization } from '../../src/api/selection-evidence-client.ts';
import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { AttributeDefinitionRefSchema } from '../../shared/resources/attribute-definition.ts';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type { CartOpenSelectionPopulationPort } from '../../shared/domain/catalog-open-selection-population.ts';
import type { ProductTypeRef } from '../../shared/resources/product-type.ts';
import type { AttributeDefinitionRef } from '../../shared/resources/attribute-definition.ts';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { attributeApplicabilityPersistenceForScope } from '../../src/persistence/attribute-applicability-persistence.ts';
import { attributePersistenceForScope } from '../../src/persistence/attribute-persistence.ts';
import { attributeValuesPersistenceForScope } from '../../src/persistence/attribute-values-persistence.ts';
import { catalogPersistenceForScope } from '../../src/persistence/catalog-persistence.ts';
import { catalogSelectionEvidenceForScope } from '../../src/persistence/catalog-selection-evidence-service.ts';
import { categoryPersistenceForScope } from '../../src/persistence/category-persistence.ts';
import { localizedProductFactsPersistenceForScope } from '../../src/persistence/localized-product-facts-persistence.ts';
import { productTypeAssignmentPersistenceForScope } from '../../src/persistence/product-type-assignment-persistence.ts';
import { productTypeCreatePersistenceForScope } from '../../src/persistence/product-type-create-persistence.ts';
import { productUnitPersistenceForScope } from '../../src/persistence/product-unit-persistence.ts';
import { productUnitTargetBasisForScope } from '../../src/persistence/product-unit-target-basis.ts';
import {
  GovernVariantAllowedValuesGovernedSchema,
  variantAxisPersistenceForScope,
} from '../../src/persistence/variant-axis-persistence.ts';
import { variantPersistenceForScope } from '../../src/persistence/variant-persistence.ts';

class SetComponentReceiverFailure extends Schema.TaggedError<SetComponentReceiverFailure>()(
  'SetComponentReceiverFailure',
  {
    reason: Schema.String,
  },
) {}

export const setComponentTestServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const demand = (condition: boolean, reason: string) =>
  condition ? Effect.void : Effect.fail(new SetComponentReceiverFailure({ reason }));
// TEST-only trust composition: the creator retains its private key locally,
// while the external consumer contributes public verification material only.
const SetComponentPublicVerificationKeySchema = Schema.Struct({
  alg: Schema.Literal('EdDSA'),
  crv: Schema.Literal('Ed25519'),
  d: Schema.optionalKey(Schema.Never),
  key_ops: Schema.optionalKey(Schema.Array(Schema.Literal('verify')).check(Schema.isMinLength(1))),
  kid: Schema.String.check(Schema.isMinLength(1)),
  kty: Schema.Literal('OKP'),
  use: Schema.Literal('sig'),
  x: Schema.String.check(Schema.isMinLength(1)),
});
const SetComponentPublicVerificationKeysSchema = Schema.Struct({
  keys: Schema.Array(SetComponentPublicVerificationKeySchema).check(
    Schema.isMinLength(1),
    Schema.makeFilter((keys) =>
      new Set(keys.map((key) => key.kid)).size === keys.length ? undefined : 'TEST verification key IDs must be unique',
    ),
  ),
});
const SetComponentPublicVerificationKeysJson = Schema.fromJsonString(SetComponentPublicVerificationKeysSchema);
export const makeSetComponentVerificationJwks = Effect.fn('SetComponentClosure.verificationJwks')(
  function* verificationJwks(
    localPublicKey: typeof SetComponentPublicVerificationKeySchema.Type,
    suppliedPublicJwks: string | undefined,
  ) {
    const local = yield* Schema.decodeUnknownEffect(SetComponentPublicVerificationKeySchema)(localPublicKey, {
      onExcessProperty: 'error',
    });
    const external =
      suppliedPublicJwks === undefined
        ? []
        : (yield* Schema.decodeUnknownEffect(SetComponentPublicVerificationKeysJson)(suppliedPublicJwks, {
            onExcessProperty: 'error',
          })).keys;
    const combined = yield* Schema.decodeUnknownEffect(SetComponentPublicVerificationKeysSchema)(
      { keys: [...external, local] },
      { onExcessProperty: 'error' },
    );
    return yield* Schema.encodeEffect(SetComponentPublicVerificationKeysJson)(combined);
  },
);
const catalogModuleKey = 'commerce.catalog' as const;
const populationToken = '1247-owned-empty-population';
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

const produceCatalogSelection = Effect.fn('SetComponentClosure.produceSelection')(function* produceSelection(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  principalId: string,
  effectiveAt: Date,
  existing:
    | {
        readonly attributeDefinitionRef: AttributeDefinitionRef;
        readonly definitionRevision: number;
        readonly productTypeRef: ProductTypeRef;
        readonly stagedDefinitionRef: AttributeDefinitionRef;
        readonly stagedDefinitionRevision: number;
      }
    | undefined,
  inheritance: 'DIRECT' | 'PRODUCT',
) {
  const reason = 'Document observed native fixture product and its permitted configuration';
  const evidenceRefs: readonly [string, ...string[]] = ['fixture:1247:observed-matte-sample'];
  const absentText = Option.getOrUndefined(Option.none<string>());
  const catalog = yield* catalogPersistenceForScope(transaction, scope);
  const created = yield* catalog.create({
    actionInvocationId: yield* nextId,
    description: absentText,
    name: 'Observed sample',
    principalId,
    reason,
    tenantId: scope.tenantId,
    variantId: absentText,
  });
  const createdResult = yield* Match.value(created).pipe(
    Match.tag('created', (result) => Effect.succeed(result)),
    Match.orElse(() =>
      Effect.fail(new SetComponentReceiverFailure({ reason: 'Catalog producer did not return created' })),
    ),
  );
  const { productRef } = createdResult.product;
  const variantRef = yield* Schema.decodeUnknownEffect(VariantRefSchema)({
    moduleId: catalogModuleKey,
    resourceId: createdResult.variantId,
    resourceType: 'commerce.catalog.variant',
    tenantId: scope.tenantId,
  });
  const attributes = yield* attributePersistenceForScope(transaction, scope);
  const definition =
    existing === undefined
      ? yield* attributes.createDefinition({
          actionInvocationId: yield* nextId,
          allowsNone: false,
          allowsNotApplicable: false,
          allowsUnknown: false,
          applicableLevels: ['VARIANT'],
          effectiveAt,
          meaning: 'Observed surface finish distinguishing physical variants',
          multiplicity: 'SINGLE',
          name: 'Surface finish',
          principalId,
          reason,
          valueKind: 'TEXT',
        })
      : { attributeDefinitionRef: existing.attributeDefinitionRef, revision: existing.definitionRevision };
  const attributeDefinitionRef = yield* Schema.decodeUnknownEffect(AttributeDefinitionRefSchema)(
    definition.attributeDefinitionRef,
  );
  const stagedDefinition =
    existing === undefined
      ? yield* attributes.createDefinition({
          actionInvocationId: yield* nextId,
          allowsNone: false,
          allowsNotApplicable: false,
          allowsUnknown: false,
          applicableLevels: inheritance === 'PRODUCT' ? ['PRODUCT', 'VARIANT'] : ['VARIANT'],
          effectiveAt,
          meaning: 'Undeclared sample label dimension prepared for later axis governance',
          multiplicity: 'SINGLE',
          name: 'Staged sample label',
          principalId,
          reason,
          valueKind: 'TEXT',
        })
      : { attributeDefinitionRef: existing.stagedDefinitionRef, revision: existing.stagedDefinitionRevision };
  const stagedDefinitionRef = yield* Schema.decodeUnknownEffect(AttributeDefinitionRefSchema)(
    stagedDefinition.attributeDefinitionRef,
  );
  const types = yield* productTypeCreatePersistenceForScope(transaction, scope);
  const type =
    existing === undefined
      ? yield* types.create({
          actionInvocationId: yield* nextId,
          effectiveAt,
          name: 'Observed sample type',
          principalId,
          reason,
          rules: [
            { attributeDefinitionRef, level: 'VARIANT', required: true },
            ...(inheritance === 'PRODUCT'
              ? [{ attributeDefinitionRef: stagedDefinitionRef, level: 'PRODUCT' as const, required: true }]
              : []),
            { attributeDefinitionRef: stagedDefinitionRef, level: 'VARIANT', required: inheritance === 'PRODUCT' },
          ],
        })
      : { productTypeRef: existing.productTypeRef };
  // Explicit bounded Cart TEST population prerequisite. Real Catalog validators consume
  // the token; production's absent Cart provider remains unavailable. No Cart call
  // participates in the eventual PRICING Selection Read.
  const population: CartOpenSelectionPopulationPort = {
    read: () =>
      Effect.succeed({
        complete: true,
        observedAt: effectiveAt.toISOString(),
        revisionToken: populationToken,
        selections: [],
        tenantId: scope.tenantId,
      }),
  };
  const assignment = yield* productTypeAssignmentPersistenceForScope(transaction, scope, {
    openSelections: population,
  });
  const assigned = yield* assignment.set({
    actionInvocationId: yield* nextId,
    expectedProductRevision: createdResult.product.revision,
    impactBasis: populationToken,
    nextProductTypeRef: type.productTypeRef,
    principalId,
    productId: productRef.resourceId,
    reason,
  });
  const alternateRef = yield* Schema.decodeUnknownEffect(VariantRefSchema)({
    ...variantRef,
    resourceId: yield* nextId,
  });
  const alternateCreated = yield* variantPersistenceForScope(transaction, scope).create({
    actionInvocationId: yield* nextId,
    evidenceRefs,
    expectedProductRevision: assigned.revision,
    principalId,
    productRef,
    reason,
    variantRef: alternateRef,
  });
  yield* demand(
    Match.value(alternateCreated).pipe(
      Match.tag('created', () => true),
      Match.orElse(() => false),
    ),
    'Catalog producer outcome was not accepted',
  );
  const applicability = yield* attributeApplicabilityPersistenceForScope(transaction, scope);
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
  yield* applicability.change({
    actionInvocationId: yield* nextId,
    attributeDefinitionRef: stagedDefinitionRef,
    expectedRevision: null,
    principalId,
    productLevel: inheritance === 'PRODUCT',
    productRef,
    reason,
    variantLevel: true,
  });
  const values = yield* attributeValuesPersistenceForScope(transaction, scope);
  let inheritedRevision: number | null = null;
  if (inheritance === 'PRODUCT') {
    const written = yield* values.setProductValues({
      actionInvocationId: yield* nextId,
      attributeDefinitionRef: stagedDefinitionRef,
      expectedRevision: null,
      principalId,
      productRef,
      reason,
      values: [{ kind: 'TEXT', text: 'recorded shared label' }],
    });
    inheritedRevision = written.revision;
  }
  for (const [observedVariant, text] of [
    [variantRef, 'matte'],
    [alternateRef, 'gloss'],
  ] as const) {
    yield* values.setVariantOverride({
      actionInvocationId: yield* nextId,
      attributeDefinitionRef,
      classification: {
        evidenceRefs,
        kind: 'NON_MATERIAL',
        reason: 'First observation of the existing WIP sample; no realization changed',
      },
      expectedRevision: null,
      principalId,
      productRef,
      reason,
      values: [{ kind: 'TEXT', text }],
      variantRef: observedVariant,
    });
  }
  const axes = variantAxisPersistenceForScope(transaction, scope);
  const governed = yield* axes.govern({
    actionInvocationId: yield* nextId,
    axes: [
      {
        attributeDefinitionId: definition.attributeDefinitionRef.resourceId,
        definitionRevision: definition.revision,
        expectedAllowanceRevision: 0,
      },
    ],
    change: { evidenceRefs, kind: 'AXIS_ADDITION', reason },
    expectedAxisRevision: 0,
    principalId,
    productRef,
    reason,
  });
  yield* demand(governed.axisRevision === 1 && governed.changed, 'Catalog initial axis revision was not established');
  const allowed = yield* axes.governAllowedValues({
    actionInvocationId: yield* nextId,
    attributeDefinitionId: definition.attributeDefinitionRef.resourceId,
    definitionRevision: definition.revision,
    evidenceRefs,
    expectedAllowanceRevision: 0,
    expectedAxisRevision: 1,
    principalId,
    productRef,
    reason,
    values: [
      { kind: 'TEXT', text: 'matte' },
      { kind: 'TEXT', text: 'gloss' },
    ],
  });
  const initialAllowanceClassification = Match.value(allowed).pipe(
    Match.tag('governed', () => 'governed'),
    Match.tag('invalid_input', ({ reason: invalidReason }) =>
      invalidReason === 'Single attribute has multiple values'
        ? 'single-assignment-cardinality-rejected'
        : 'invalid-input',
    ),
    Match.tag('axis_conflict', () => 'axis-conflict'),
    Match.tag('revision_conflict', () => 'allowance-conflict'),
    Match.tag('not_found', () => 'not-found'),
    Match.exhaustive,
  );
  yield* demand(
    initialAllowanceClassification === 'governed',
    `Initial allowance result: ${initialAllowanceClassification}`,
  );
  yield* demand(
    Schema.is(GovernVariantAllowedValuesGovernedSchema)(allowed),
    'Catalog initial allowance was not governed',
  );
  yield* demand(
    Match.value(allowed).pipe(
      Match.tag('governed', (result) => result.allowanceRevision === 1 && result.changed),
      Match.orElse(() => false),
    ),
    'Catalog initial allowance revision was not established',
  );
  const stagedAllowance = yield* axes.governAllowedValues({
    actionInvocationId: yield* nextId,
    attributeDefinitionId: stagedDefinition.attributeDefinitionRef.resourceId,
    definitionRevision: stagedDefinition.revision,
    evidenceRefs,
    expectedAllowanceRevision: 0,
    expectedAxisRevision: 1,
    principalId,
    productRef,
    reason,
    values: [{ kind: 'TEXT', text: 'later-label' }],
  });
  yield* demand(
    Match.value(stagedAllowance).pipe(
      Match.tag('governed', () => true),
      Match.orElse(() => false),
    ),
    'Catalog producer outcome was not accepted',
  );
  const confirmed = yield* variantPersistenceForScope(transaction, scope).confirm({
    actionInvocationId: yield* nextId,
    evidenceRefs,
    expectedAxisRevision: 1,
    expectedVariantRevision: 1,
    principalId,
    productRef,
    reason,
    variantRef,
  });
  const confirmedResult = yield* Match.value(confirmed).pipe(
    Match.tag('confirmed', (result) => Effect.succeed(result)),
    Match.orElse(() =>
      Effect.fail(new SetComponentReceiverFailure({ reason: 'Catalog producer did not return confirmed' })),
    ),
  );
  const alternateConfirmed = yield* variantPersistenceForScope(transaction, scope).confirm({
    actionInvocationId: yield* nextId,
    evidenceRefs,
    expectedAxisRevision: 1,
    expectedVariantRevision: 1,
    principalId,
    productRef,
    reason,
    variantRef: alternateRef,
  });
  const alternateResult = yield* Match.value(alternateConfirmed).pipe(
    Match.tag('confirmed', (result) => Effect.succeed(result)),
    Match.orElse(() =>
      Effect.fail(new SetComponentReceiverFailure({ reason: 'Catalog producer did not return confirmed' })),
    ),
  );
  const localized = yield* localizedProductFactsPersistenceForScope(transaction, scope).changeProduct({
    actionInvocationId: yield* nextId,
    evidenceRefs,
    expectedRevision: 0,
    locale: 'en',
    principalId,
    productRef,
    reason,
    value: { facts: { name: 'Observed sample' }, kind: 'SET' },
  });
  yield* demand(
    Match.value(localized).pipe(
      Match.when({ kind: 'CHANGED' }, () => true),
      Match.orElse(() => false),
    ),
    'Catalog localized facts were not changed',
  );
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
  const activatedResult = yield* Match.value(activated).pipe(
    Match.tag('updated', (result) => Effect.succeed(result)),
    Match.orElse(() =>
      Effect.fail(new SetComponentReceiverFailure({ reason: 'Catalog producer did not return updated' })),
    ),
  );
  const unitRef = yield* Schema.decodeUnknownEffect(ProductUnitRefSchema)({
    moduleId: catalogModuleKey,
    resourceId: yield* nextId,
    resourceType: 'commerce.catalog.product-unit',
    tenantId: scope.tenantId,
  });
  const units = productUnitPersistenceForScope(transaction, scope, productUnitTargetBasisForScope(transaction, scope));
  yield* units.create({
    actionInvocationId: yield* nextId,
    payload: {
      code: `sample-${yield* nextId}`,
      evidenceRefs,
      label: 'Sample piece',
      reason,
      rule: { rounding: 'UP', step: '1' },
      unitRef,
    },
    principalId,
  });
  for (const [unitVariant, unitRevision] of [
    [variantRef, confirmedResult.revision],
    [alternateRef, alternateResult.revision],
  ] as const) {
    yield* units.setTargetDivisibility({
      actionInvocationId: yield* nextId,
      payload: {
        divisible: false,
        evidenceRefs,
        expectedSources: {
          product: {
            resourceRef: productRef,
            revision: yield* Schema.decodeUnknownEffect(CatalogRevisionNumberSchema)(activatedResult.product.revision),
          },
          variant: {
            resourceRef: unitVariant,
            revision: yield* Schema.decodeUnknownEffect(CatalogRevisionNumberSchema)(unitRevision),
          },
        },
        reason,
        target: {
          targetId: unitVariant.resourceId,
          targetType: 'commerce.catalog.variant',
          tenantId: scope.tenantId,
          unit: unitRef,
        },
      },
      principalId,
    });
  }
  const categories = yield* categoryPersistenceForScope(transaction, scope);
  const categoryId = yield* nextId;
  yield* categories.createCategory({
    actionInvocationId: yield* nextId,
    categoryId,
    name: `Samples ${yield* nextId}`,
    principalId,
    reason,
    tenantId: scope.tenantId,
  });
  yield* categories.addAssignment({
    actionInvocationId: yield* nextId,
    categoryId,
    principalId,
    productId: productRef.resourceId,
    reason,
    tenantId: scope.tenantId,
  });
  return {
    alternate: yield* Schema.decodeUnknownEffect(CatalogSelectionSchema)({
      productRef,
      variantRef: alternateRef,
    }),
    attributeDefinitionRef,
    definitionRevision: definition.revision,
    inheritedDefinitionRef: stagedDefinitionRef,
    inheritedRevision,
    ownerDefinitions: {
      attributeDefinitionRef,
      definitionRevision: definition.revision,
      productTypeRef: type.productTypeRef,
      stagedDefinitionRef,
      stagedDefinitionRevision: stagedDefinition.revision,
    },
    productTypeRef: type.productTypeRef,
    selected: yield* Schema.decodeUnknownEffect(CatalogSelectionSchema)({ productRef, variantRef }),
    typeRevision: yield* Schema.decodeUnknownEffect(CatalogRevisionNumberSchema)(
      'revision' in type ? type.revision : null,
    ),
    unitRef,
  };
});

interface ReceiverOptions {
  readonly configuration?: 'OMITTED' | 'SELECTED';
  readonly verification?: { readonly issuer: string; readonly jwks: string };
}

/** Narrow Catalog-owned native receiver; no production provider is activated. */
export const makeSetComponentFixture = Effect.fn('SetComponentClosure.makeFixture')(function* makeFixture({
  configuration,
  verification,
}: ReceiverOptions = {}) {
  const composition = yield* deriveActualCatalogCompositionSnapshot(
    fileURLToPath(new URL('../../../../', import.meta.url)),
  );
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: composition,
    mode: 'schema-only',
    purpose: 'stabilization-1247-set-component-current-closure',
  });
  const fixture = yield* Effect.acquireRelease(
    makeLiveOperationFixture({
      access: 'allowed',
      actionExecutor: 'manager-only',
      actionKeys: [
        governVariantAllowedValuesAction.descriptor.actionKey,
        createSetCompositionAction.descriptor.actionKey,
        setProductAttributeValuesAction.descriptor.actionKey,
        reviseProductTypeAction.descriptor.actionKey,
      ],
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      allowedAudiences: ['catalog'],
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(composition)),
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      compositionRevision: composition.composition.revision,
      expectedDeployment: ultramodernDeliveryUnit,
      moduleKeys: ['commerce.catalog'],
      ownerRegistration: catalogRegistration,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    }),
    (value) => value.close().pipe(Effect.orDie),
  );
  // The one access gate this receiver scripts (the native database carries no v2 access intent and
  // reaches no engine), plus the per-principal refusal its suite names (see `live-access-authority`).
  const deniedAccess = createCatalogDeniedAccess();
  const accessLayer = fixture.layer.pipe(Layer.provide(deniedAccess.layer));
  const fixtureContext = yield* Layer.build(accessLayer);
  const permissions = yield* makeContextPermissionRelationshipMutationLive();
  const principal = { principalId: fixture.manager.principalId, tenantId: fixture.tenantId };
  const targets = [
    { moduleId: catalogModuleKey, permission: 'module.access' as const },
    { moduleId: catalogModuleKey, permission: 'commerce.catalog.read.selection-evidence' as const },
  ];
  yield* Effect.forEach(
    targets,
    (target) => permissions.mutate({ operation: 'grant', principal, target, tenantId: fixture.tenantId }),
    { concurrency: 1 },
  );
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      targets,
      (target) => permissions.mutate({ operation: 'revoke', principal, target, tenantId: fixture.tenantId }),
      { concurrency: 1 },
    ).pipe(Effect.asVoid, Effect.orDie),
  );
  const produce = (inheritance: 'DIRECT' | 'PRODUCT' = 'DIRECT') =>
    fixture
      .prepareOwner((transaction, scope) =>
        produceCatalogSelection(
          transaction,
          scope,
          fixture.manager.principalId,
          DateTime.toDateUtc(composition.observedAt),
          undefined,
          inheritance,
        ),
      )
      .pipe(Effect.provideContext(fixtureContext));
  const produced = yield* produce();
  const componentA = yield* produce();
  const componentSelection =
    configuration === undefined
      ? componentA.selected
      : yield* fixture
          .prepareOwner((transaction, scope) =>
            Effect.gen(function* configureComponent() {
              const { principalId } = fixture.manager;
              const effectiveFrom = DateTime.toDateUtc(composition.observedAt);
              const evidenceRefs = ['fixture:1263:shared-measured-unit'];
              const reason = 'Observed component with optional width and height in the same Unit';
              const payload = yield* Schema.decodeUnknownEffect(CreateConfigurationUnitPayloadSchema)({
                code: `cm-${yield* nextId}`,
                dimension: 'length',
                effectiveFrom: effectiveFrom.toISOString(),
                evidenceRefs,
                meaning: 'Centimetre',
                reason,
                unitRef: {
                  moduleId: catalogModuleKey,
                  resourceId: yield* nextId,
                  resourceType: 'commerce.catalog.unit',
                  tenantId: scope.tenantId,
                },
              });
              const unit = yield* configurationUnitPersistenceForScope(transaction, scope).create({
                actionInvocationId: yield* nextId,
                payload,
                principalId,
              });
              yield* demand(unit.status === 'CREATED', 'Shared Configuration Unit was not created');
              const definitionId = yield* nextId;
              // Explicit empty TEST Cart population, as for the rest of this native fixture.
              const population: CartOpenSelectionPopulationPort = {
                read: () =>
                  Effect.succeed({
                    complete: true,
                    observedAt: effectiveFrom.toISOString(),
                    revisionToken: populationToken,
                    selections: [],
                    tenantId: scope.tenantId,
                  }),
              };
              const published = yield* productConfigurationPersistenceForScope(
                transaction,
                scope,
                productConfigurationSelectionImpactForScope(transaction, scope, population),
              ).publish({
                actionInvocationId: yield* nextId,
                choices: [
                  {
                    choiceKey: 'mount',
                    kind: 'SINGLE_CHOICE',
                    label: 'Mount',
                    meaning: 'Mount',
                    options: [{ label: 'A', meaning: 'Mount A', optionKey: 'A' }],
                    required: true,
                  },
                  ...['width', 'height'].map((choiceKey) => ({
                    choiceKey,
                    kind: 'MEASURED_VALUE' as const,
                    label: choiceKey,
                    meaning: choiceKey,
                    required: false,
                    unitId: payload.unitRef.resourceId,
                  })),
                ],
                compatibilityRules: [],
                definitionId,
                effectiveFrom,
                evidenceRefs,
                expectedRevision: 0,
                measuredRules: ['width', 'height'].map((choiceKey) => ({
                  choiceKey,
                  evidenceRefs,
                  maximum: '100',
                  maximumInclusive: true,
                  minimum: '1',
                  minimumInclusive: true,
                })),
                optionAllowances: [{ allowed: true, choiceKey: 'mount', evidenceRefs, optionKey: 'A' }],
                principalId,
                productId: componentA.selected.productRef.resourceId,
                reason,
              });
              const revision = yield* Match.value(published).pipe(
                Match.tag('published', (value) => Effect.succeed(value.revision)),
                Match.orElse(() =>
                  Effect.fail(new SetComponentReceiverFailure({ reason: 'Component Configuration was not published' })),
                ),
              );
              return yield* Schema.decodeUnknownEffect(CatalogSelectionSchema)({
                ...componentA.selected,
                configuration: {
                  choices: [
                    { choiceKey: 'mount', value: 'A' },
                    ...(configuration === 'SELECTED'
                      ? ['width', 'height'].map((choiceKey) => ({
                          choiceKey,
                          unit: { resourceRef: payload.unitRef, revision: 1 },
                          value: '20',
                        }))
                      : []),
                  ],
                  definition: {
                    resourceRef: {
                      moduleId: catalogModuleKey,
                      resourceId: definitionId,
                      resourceType: 'commerce.catalog.configuration-definition',
                      tenantId: scope.tenantId,
                    },
                    revision,
                  },
                  productRef: componentA.selected.productRef,
                  variantRef: componentA.selected.variantRef,
                },
              });
            }),
          )
          .pipe(Effect.provideContext(fixtureContext));
  const componentB = yield* produce('PRODUCT');
  const otherProduct = componentB;
  const { alternate, selected } = produced;
  const nativeRead = (selection = selected) =>
    fixture
      .prepareOwner((transaction, scope) =>
        catalogSelectionEvidenceForScope(transaction, scope).assess({ purpose: 'PRICING', selection }),
      )
      .pipe(Effect.provideContext(fixtureContext));
  const initial = yield* nativeRead();
  yield* demand(
    'status' in initial.evidence && initial.evidence.status === 'VALID',
    'Catalog native selection was not valid',
  );
  const keyPair = yield* Effect.sync(() => generateKeyPairSync('ed25519'));
  const kid = 'catalog-optional-configuration';
  const tokenIssuer = verification?.issuer ?? 'https://disposable-shell.ontos.test';
  const creatorPublicKey = yield* Schema.decodeUnknownEffect(SetComponentPublicVerificationKeySchema)(
    { ...keyPair.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' },
    { onExcessProperty: 'error' },
  );
  const jwks = yield* makeSetComponentVerificationJwks(creatorPublicKey, verification?.jwks);
  const now = Math.floor(DateTime.toEpochMillis(composition.observedAt) / 1000);
  const authorization = Effect.fn('OptionalConfiguration.authorization')(function* authorization(
    actor = fixture.manager,
    audience: 'catalog' | 'pricing' = 'catalog',
  ) {
    const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid, typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        aud: audience,
        compositionRevision: composition.composition.revision,
        exp: now + 300,
        iat: now,
        iss: tokenIssuer,
        jti: yield* nextId,
        principal: actor,
        sub: actor.principalId,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
      }),
    ).toString('base64url');
    const content = `${header}.${payload}`;
    return `Bearer ${content}.${sign(null, Buffer.from(content), keyPair.privateKey).toString('base64url')}`;
  });
  // Explicit single-use TEST redemption store validates receiving transport, not
  // Catalog's currently unconfigured default production redemption provider.
  const redeemed = new Set<string>();
  const redemption = Layer.succeed(GatewayAssertionRedemptionService, {
    consume: ({ jti }) =>
      Effect.suspend(() => {
        if (redeemed.has(jti)) {
          return Effect.fail(new GatewayAssertionReplayError({ reason: 'Assertion already redeemed' }));
        }
        redeemed.add(jti);
        return Effect.void;
      }),
  });
  const handlers = Layer.mergeAll(
    selectionEvidenceReadApiLive,
    governVariantAllowedValuesActionApiLive,
    createSetCompositionActionApiLive,
    setProductAttributeValuesActionApiLive,
    reviseProductTypeActionApiLive,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ActionPrincipalVerifierLive,
        makeActiveApplicationCompositionLayer(Effect.succeed(composition)),
      ).pipe(Layer.provide(ActiveApplicationCompositionSourceLive), Layer.provide(FetchHttpClient.layer)),
    ),
    Layer.provide(redemption),
    Layer.provide(
      Layer.succeed(CartOpenSelectionPopulationService, {
        read: () =>
          Effect.succeed({
            complete: true,
            observedAt: DateTime.formatIso(composition.observedAt),
            revisionToken: populationToken,
            selections: [],
            tenantId: fixture.tenantId,
          }),
      }),
    ),
    Layer.provide(accessLayer),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ ONTOS_GATEWAY_ISSUER: tokenIssuer, ONTOS_GATEWAY_PUBLIC_JWKS: jwks }),
      ),
    ),
  );
  const app = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(
          HttpApi.make('CatalogApi')
            .add(catalogApi.groups.selectionEvidence)
            .add(catalogApi.groups.governVariantAllowedValuesAction)
            .add(catalogApi.groups.createSetCompositionAction)
            .add(catalogApi.groups.setProductAttributeValuesAction)
            .add(catalogApi.groups.reviseProductTypeAction),
        ).pipe(
          Layer.provide(handlers),
          Layer.provideMerge(accessLayer),
          Layer.provide(HttpServer.layerServices),
          Layer.provide(NodeCrypto.layer),
        ),
        { disableLogger: true },
      ),
    ),
    (value) => Effect.promise(value.dispose.bind(value)).pipe(Effect.orDie),
  );
  const emptyContext = Context.makeUnsafe<unknown>(new Map());
  const serverContext = yield* Layer.build(NodeHttpServer.layerTest);
  const server = Context.get(serverContext, HttpServer.HttpServer);
  yield* server.serve(
    Effect.gen(function* forwardCatalogRequest() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const webRequest = yield* HttpServerRequest.toWeb(request);
      const response = yield* Effect.tryPromise({
        catch: () => new SetComponentReceiverFailure({ reason: 'The Catalog test HTTP adapter failed' }),
        try: async () => await app.handler(webRequest, emptyContext),
      });
      return HttpServerResponse.fromWeb(response);
    }),
  );
  if (!Schema.is(Schema.Struct({ port: Schema.Number }))(server.address)) {
    return yield* new SetComponentReceiverFailure({ reason: 'A loopback receiver address is required' });
  }
  const { port } = server.address;
  const baseUrl = new URL(`http://127.0.0.1:${port}`);
  const nativeFetch = globalThis.fetch;
  const setRef = {
    moduleId: catalogModuleKey,
    resourceId: yield* nextId,
    resourceType: 'commerce.catalog.set-composition',
    tenantId: fixture.tenantId,
  };
  const createPayload = yield* Schema.decodeUnknownEffect(SetCompositionMutationPayloadSchema)({
    effectiveFrom: DateTime.formatIso(composition.observedAt),
    expectedRevision: 0,
    lifecycleState: 'ACTIVE',
    revision: {
      components: yield* Effect.forEach([componentA, componentB], (component, index) =>
        nextId.pipe(
          Effect.map((componentId) => ({
            componentId,
            quantity: { amount: index === 0 ? '1' : '2', unitRef: component.unitRef },
            selection: index === 0 ? componentSelection : component.selected,
          })),
        ),
      ),
      productRef: selected.productRef,
      provenance: {
        changeKind: 'INITIAL',
        evidenceRefs: ['fixture:1247:observed-fixed-set'],
        reason: 'Observed two fixed atomic component needs',
      },
      reference: { resourceRef: setRef, revision: 1 },
      variantRef: selected.variantRef,
    },
  });
  const createdSet = yield* requireExecutionResult(
    CreateSetCompositionResultSchema,
    executeCreateSetCompositionWithAuthorization(createPayload, yield* authorization(), yield* nextId, {
      baseUrl,
      compositionRevision: composition.composition.revision,
      idempotencyKey: yield* nextId,
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch)),
  );
  const setSelection = yield* Schema.decodeUnknownEffect(CatalogSelectionSchema)({
    ...selected,
    setComposition: createdSet.revision,
  });
  const read = Effect.fn('OptionalConfiguration.publicRead')(function* publicRead(
    selection = setSelection,
    actor = fixture.manager,
  ) {
    return yield* executeSelectionEvidenceWithAuthorization(
      { purpose: 'PRICING', selection },
      yield* authorization(actor),
      yield* nextId,
      {
        baseUrl,
        compositionRevision: composition.composition.revision,
      },
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
  });
  const observeHistory = () =>
    fixture
      .prepareOwner((transaction) =>
        Effect.all({
          definitions: transaction
            .select()
            .from(attributeDefinitions)
            .where(eq(attributeDefinitions.tenantId, fixture.tenantId))
            .orderBy(attributeDefinitions.attributeDefinitionId),
          revisions: transaction
            .select()
            .from(productVariantRevisions)
            .where(eq(productVariantRevisions.tenantId, fixture.tenantId))
            .orderBy(productVariantRevisions.variantId, productVariantRevisions.revision),
          variants: transaction
            .select()
            .from(productVariants)
            .where(eq(productVariants.tenantId, fixture.tenantId))
            .orderBy(productVariants.variantId),
        }),
      )
      .pipe(Effect.provideContext(fixtureContext));
  const restrict = Effect.fn('SetComponentClosure.restrict')(function* restrict(
    values: readonly string[],
    expectedAllowanceRevision: number,
    expectedAxisRevision = 1,
    idempotencyKey?: string,
  ) {
    const payload = yield* Schema.decodeUnknownEffect(GovernVariantAllowedValuesPayloadSchema)({
      attributeDefinitionRef: componentA.attributeDefinitionRef,
      definitionRevision: componentA.definitionRevision,
      evidenceRefs: ['fixture:1247:explicit-product-allowance-decision'],
      expectedAllowanceRevision,
      expectedAxisRevision,
      productRef: componentA.selected.productRef,
      reason: 'Explicitly replace this Product axis allowance without changing Variant identity',
      values: values.map((text) => ({ kind: 'TEXT', text })),
    });
    return yield* executeGovernVariantAllowedValuesWithAuthorization(payload, yield* authorization(), yield* nextId, {
      baseUrl,
      compositionRevision: composition.composition.revision,
      idempotencyKey: idempotencyKey ?? (yield* nextId),
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
  });
  const observeAllowance = () =>
    fixture
      .prepareOwner((transaction) =>
        Effect.all({
          events: transaction
            .select()
            .from(productVariantAxisAllowanceEvents)
            .where(
              and(
                eq(productVariantAxisAllowanceEvents.tenantId, fixture.tenantId),
                eq(productVariantAxisAllowanceEvents.productId, componentA.selected.productRef.resourceId),
                eq(
                  productVariantAxisAllowanceEvents.attributeDefinitionId,
                  componentA.attributeDefinitionRef.resourceId,
                ),
              ),
            )
            .orderBy(productVariantAxisAllowanceEvents.allowanceRevision),
          values: transaction
            .select()
            .from(productVariantAxisAllowedValues)
            .where(
              and(
                eq(productVariantAxisAllowedValues.tenantId, fixture.tenantId),
                eq(productVariantAxisAllowedValues.productId, componentA.selected.productRef.resourceId),
                eq(productVariantAxisAllowedValues.attributeDefinitionId, componentA.attributeDefinitionRef.resourceId),
              ),
            )
            .orderBy(productVariantAxisAllowedValues.allowanceRevision, productVariantAxisAllowedValues.valueKey),
        }),
      )
      .pipe(Effect.provideContext(fixtureContext));

  const observeOuter = () =>
    fixture
      .prepareOwner((transaction) =>
        Effect.all({
          components: transaction
            .select()
            .from(setCompositionComponents)
            .where(eq(setCompositionComponents.tenantId, fixture.tenantId))
            .orderBy(setCompositionComponents.componentId),
          compositions: transaction
            .select()
            .from(setCompositions)
            .where(eq(setCompositions.tenantId, fixture.tenantId)),
          products: transaction.select().from(products).where(eq(products.productId, selected.productRef.resourceId)),
          revisions: transaction
            .select()
            .from(setCompositionRevisions)
            .where(eq(setCompositionRevisions.tenantId, fixture.tenantId))
            .orderBy(setCompositionRevisions.revision),
          variants: transaction
            .select()
            .from(productVariants)
            .where(eq(productVariants.variantId, selected.variantRef.resourceId)),
        }),
      )
      .pipe(Effect.provideContext(fixtureContext));
  const correctInherited = Effect.fn('SetComponentClosure.correctInherited')(function* correctInherited() {
    const payload = yield* Schema.decodeUnknownEffect(SetProductAttributeValuesPayloadSchema)({
      attributeDefinitionRef: componentB.inheritedDefinitionRef,
      classification: {
        evidenceRefs: ['fixture:1247:verified-label-transcription-error'],
        kind: 'EVIDENCED_CORRECTION',
        reason: 'Correct the transcription of the same observed label without changing realization',
      },
      evidenceRefs: ['fixture:1247:verified-label-transcription-error'],
      expectedRevision: componentB.inheritedRevision,
      productRef: componentB.selected.productRef,
      reason: 'Correct observed label transcription',
      values: [{ kind: 'TEXT', text: 'corrected shared label' }],
    });
    return yield* executeSetProductAttributeValuesWithAuthorization(payload, yield* authorization(), yield* nextId, {
      baseUrl,
      compositionRevision: composition.composition.revision,
      idempotencyKey: yield* nextId,
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
  });
  const reviseType = Effect.fn('SetComponentClosure.reviseType')(function* reviseType() {
    const proposedRules = [
      { attributeDefinitionRef: componentA.attributeDefinitionRef, level: 'VARIANT' as const, required: true },
      { attributeDefinitionRef: componentA.inheritedDefinitionRef, level: 'VARIANT' as const, required: true },
    ];
    const snapshot = yield* fixture
      .prepareOwner((transaction, scope) =>
        productTypeImpactScanForScope(transaction, scope, {
          openSelections: {
            read: () =>
              Effect.succeed({
                complete: true,
                observedAt: DateTime.formatIso(composition.observedAt),
                revisionToken: populationToken,
                selections: [],
                tenantId: fixture.tenantId,
              }),
          },
        }).scan({
          candidateRules: proposedRules.map((rule) => ({
            attributeDefinitionId: rule.attributeDefinitionRef.resourceId,
            level: rule.level,
            required: rule.required,
          })),
          expectedCurrentRevision: componentA.typeRevision,
          productTypeId: componentA.productTypeRef.resourceId,
        }),
      )
      .pipe(Effect.provideContext(fixtureContext));
    const payload = yield* Schema.decodeUnknownEffect(ReviseProductTypePayloadSchema)({
      effectiveFrom: DateTime.formatIso(composition.observedAt),
      expectedCurrentRevision: componentA.typeRevision,
      impactBasisToken: snapshot.token,
      productTypeRef: componentA.productTypeRef,
      proposedRules,
      unresolvedProductRefs: snapshot.preview.affectedProductIds.map((resourceId) => ({
        moduleId: catalogModuleKey,
        resourceId,
        resourceType: 'commerce.catalog.product',
        tenantId: fixture.tenantId,
      })),
    });
    return yield* executeReviseProductTypeWithAuthorization(payload, yield* authorization(), yield* nextId, {
      baseUrl,
      compositionRevision: composition.composition.revision,
      idempotencyKey: yield* nextId,
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
  });

  return {
    alternate,
    authorization,
    baseUrl,
    componentA: { ...componentA, selected: componentSelection },
    componentB,
    composition,
    correctInherited,
    createPayload,
    deniedAccess,
    fixture,
    nativeFetch,
    nativeRead,
    observeAllowance,
    observeHistory,
    observeOuter,
    otherProduct,
    port,
    produced,
    read,
    restrict,
    reviseType,
    selected: setSelection,
  };
});

const ReceiverReadySchema = Schema.Struct({
  actor: TrustedPrincipalContextSchema,
  alternate: CatalogSelectionSchema,
  attributeDefinitionRef: AttributeDefinitionRefSchema,
  buildMarker: Schema.String,
  component: CatalogSelectionSchema,
  compositionRevision: Schema.String,
  definitionRevision: CatalogRevisionNumberSchema,
  legalEntityId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('LegalEntityId')),
  observedAt: Schema.DateTimeUtcFromString,
  otherSelection: CatalogSelectionSchema,
  port: Schema.Int,
  selected: CatalogSelectionSchema,
  type: Schema.Literal('ready'),
  unitRef: ProductUnitRefSchema,
});
const serveReceiver = Effect.gen(function* serveProductAxisReceiver() {
  const issuer = yield* Config.String('ONTOS_TEST_CATALOG_SET_COMPONENT_ISSUER');
  const jwks = yield* Config.String('ONTOS_TEST_CATALOG_SET_COMPONENT_JWKS');
  const receiver = yield* makeSetComponentFixture({ verification: { issuer, jwks } });
  // Bounded stdout protocol contains only non-secret fixture identities/public references.
  // Pricing owns its signing key; credentials never enter stdout or diagnostics.
  const document = yield* Schema.decodeUnknownEffect(ReceiverReadySchema)({
    actor: receiver.fixture.manager,
    alternate: receiver.componentB.selected,
    attributeDefinitionRef: receiver.componentA.attributeDefinitionRef,
    buildMarker: ultramodernApiMarker.buildMarker,
    component: receiver.componentA.selected,
    compositionRevision: receiver.composition.composition.revision,
    definitionRevision: receiver.componentA.definitionRevision,
    legalEntityId: receiver.fixture.legalEntityId,
    observedAt: DateTime.formatIso(receiver.composition.observedAt),
    otherSelection: receiver.otherProduct.selected,
    port: receiver.port,
    selected: receiver.selected,
    type: 'ready',
    unitRef: receiver.produced.unitRef,
  });
  const ready = yield* Schema.encodeEffect(Schema.fromJsonString(ReceiverReadySchema))(document);
  yield* Effect.sync(() => process.stdout.write(`${ready}\n`));
  return yield* Effect.never;
});
if (process.argv.includes('--serve-set-component')) {
  NodeRuntime.runMain(
    Effect.scoped(
      Effect.gen(function* serveWithTestServices() {
        const context = yield* Layer.build(Layer.merge(setComponentTestServices, standInDatabaseClock));
        return yield* serveReceiver.pipe(Effect.provideContext(context));
      }),
    ),
  );
}
