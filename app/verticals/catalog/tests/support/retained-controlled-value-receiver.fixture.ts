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
import { standInDatabaseClock } from './trusted-clock.ts';
import { NodeChildProcessSpawner, NodeCrypto, NodeHttpServer, NodeRuntime, NodeServices } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { Config, ConfigProvider, Context, DateTime, Effect, Layer, Match, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { retireControlledAttributeValueActionApiLive } from '../../api/retire-controlled-attribute-value-action-server.ts';
import { setVariantAttributeOverrideActionApiLive } from '../../api/set-variant-attribute-override-action-server.ts';
import { retireControlledAttributeValueAction } from '../../src/actions/retire-controlled-attribute-value.action.ts';
import { setVariantAttributeOverrideAction } from '../../src/actions/set-variant-attribute-override.action.ts';
import { executeRetireControlledAttributeValueWithAuthorization } from '../../src/api/retire-controlled-attribute-value-action-client.ts';
import { executeSetVariantAttributeOverrideWithAuthorization } from '../../src/api/set-variant-attribute-override-action-client.ts';
import { ControlledAttributeValueRefSchema } from '../../shared/resources/controlled-attribute-value.ts';
import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { governVariantAllowedValuesActionApiLive } from '../../api/govern-variant-allowed-values-action-server.ts';
import { governVariantAllowedValuesAction } from '../../src/actions/govern-variant-allowed-values.action.ts';
import { executeGovernVariantAllowedValuesWithAuthorization } from '../../src/api/govern-variant-allowed-values-action-client.ts';
import { GovernVariantAllowedValuesPayloadSchema } from '../../shared/actions/govern-variant-allowed-values.ts';
import {
  attributeValueSets,
  attributeValueItems,
  attributeValueRevisions,
  controlledAttributeValues,
  controlledAttributeValueRevisions,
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

class RetainedControlledReceiverFailure extends Schema.TaggedError<RetainedControlledReceiverFailure>()(
  'RetainedControlledReceiverFailure',
  {
    reason: Schema.String,
  },
) {}

export const retainedControlledValueTestServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const demand = (condition: boolean, reason: string) =>
  condition ? Effect.void : Effect.fail(new RetainedControlledReceiverFailure({ reason }));
const catalogModuleKey = 'commerce.catalog' as const;
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

const produceCatalogSelection = Effect.fn('RetainedControlledValue.produceSelection')(function* produceSelection(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  principalId: string,
  effectiveAt: Date,
  existing?: {
    readonly attributeDefinitionRef: AttributeDefinitionRef;
    readonly definitionRevision: number;
    readonly productTypeRef: ProductTypeRef;
    readonly stagedDefinitionRef: AttributeDefinitionRef;
    readonly stagedDefinitionRevision: number;
  },
) {
  const reason = 'Document observed native fixture product and its permitted configuration';
  const evidenceRefs: readonly [string, ...string[]] = ['fixture:1254:observed-matte-sample'];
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
      Effect.fail(new RetainedControlledReceiverFailure({ reason: 'Catalog producer did not return created' })),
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
          applicableLevels: ['PRODUCT', 'VARIANT'],
          controlledValueKind: 'GENERAL',
          effectiveAt,
          meaning: 'Stable observed material identity retained after vocabulary retirement',
          multiplicity: 'SINGLE',
          name: 'Material',
          principalId,
          reason,
          valueKind: 'CONTROLLED',
        })
      : { attributeDefinitionRef: existing.stagedDefinitionRef, revision: existing.stagedDefinitionRevision };
  const stagedDefinitionRef = yield* Schema.decodeUnknownEffect(AttributeDefinitionRefSchema)(
    stagedDefinition.attributeDefinitionRef,
  );
  const controlled = yield* attributes.createControlledValue({
    actionInvocationId: yield* nextId,
    attributeDefinitionRef: stagedDefinitionRef,
    effectiveAt,
    meaning: 'Observed steel material',
    name: 'Steel',
    principalId,
    reason,
    specialization: 'GENERAL',
  });
  const controlledValueRef = yield* Schema.decodeUnknownEffect(ControlledAttributeValueRefSchema)(
    controlled.controlledValueRef,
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
            { attributeDefinitionRef: stagedDefinitionRef, level: 'PRODUCT', required: false },
            { attributeDefinitionRef: stagedDefinitionRef, level: 'VARIANT', required: true },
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
        revisionToken: '1254-owned-empty-population',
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
    impactBasis: '1254-owned-empty-population',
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
    productLevel: true,
    productRef,
    reason,
    variantLevel: true,
  });
  const values = yield* attributeValuesPersistenceForScope(transaction, scope);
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
  // Supported owner writes while the vocabulary value is ACTIVE. One Variant
  // overrides the Product set; its sibling legitimately inherits that same set.
  yield* values.setProductValues({
    actionInvocationId: yield* nextId,
    attributeDefinitionRef: stagedDefinitionRef,
    expectedRevision: null,
    principalId,
    productRef,
    reason,
    values: [{ kind: 'CONTROLLED', valueRef: controlledValueRef }],
  });
  yield* values.setVariantOverride({
    actionInvocationId: yield* nextId,
    attributeDefinitionRef: stagedDefinitionRef,
    classification: { evidenceRefs, kind: 'NON_MATERIAL', reason },
    expectedRevision: null,
    principalId,
    productRef,
    reason,
    values: [{ kind: 'CONTROLLED', valueRef: controlledValueRef }],
    variantRef,
  });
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
      Effect.fail(new RetainedControlledReceiverFailure({ reason: 'Catalog producer did not return confirmed' })),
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
      Effect.fail(new RetainedControlledReceiverFailure({ reason: 'Catalog producer did not return confirmed' })),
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
      Effect.fail(new RetainedControlledReceiverFailure({ reason: 'Catalog producer did not return updated' })),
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
    controlledValueRef,
    definitionRevision: definition.revision,
    retainedDefinitionRef: stagedDefinitionRef,
    selected: yield* Schema.decodeUnknownEffect(CatalogSelectionSchema)({ productRef, variantRef }),
    unitRef,
  };
});

/** Narrow Catalog-owned native receiver; no production provider is activated. */
export const makeRetainedControlledValueFixture = Effect.fn('RetainedControlledValue.makeFixture')(
  function* makeFixture(verification?: { readonly issuer: string; readonly jwks: string }) {
    const composition = yield* deriveActualCatalogCompositionSnapshot(
      fileURLToPath(new URL('../../../../', import.meta.url)),
    );
    const isolated = yield* makeIsolatedNativeDatabaseFixture({
      compositionSnapshot: composition,
      mode: 'schema-only',
      purpose: 'stabilization-1254-retained-controlled-values',
    });
    const fixture = yield* Effect.acquireRelease(
      makeLiveOperationFixture({
        access: 'allowed',
        actionKeys: [
          governVariantAllowedValuesAction.descriptor.actionKey,
          retireControlledAttributeValueAction.descriptor.actionKey,
          setVariantAttributeOverrideAction.descriptor.actionKey,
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
    const produce = (existing?: Parameters<typeof produceCatalogSelection>[4]) =>
      fixture
        .prepareOwner((transaction, scope) =>
          produceCatalogSelection(
            transaction,
            scope,
            fixture.manager.principalId,
            DateTime.toDateUtc(composition.observedAt),
            existing,
          ),
        )
        .pipe(Effect.provideContext(fixtureContext));
    const produced = yield* produce();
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
    const jwks =
      verification?.jwks ??
      JSON.stringify({
        keys: [{ ...keyPair.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' }],
      });
    const now = Math.floor(DateTime.toEpochMillis(composition.observedAt) / 1000);
    const authorization = Effect.fn('OptionalConfiguration.authorization')(function* authorization(
      actor = fixture.manager,
    ) {
      const header = Buffer.from(JSON.stringify({ alg: 'EdDSA', kid, typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(
        JSON.stringify({
          aud: 'catalog',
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
      retireControlledAttributeValueActionApiLive,
      setVariantAttributeOverrideActionApiLive,
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          ActionPrincipalVerifierLive,
          makeActiveApplicationCompositionLayer(Effect.succeed(composition)),
        ).pipe(Layer.provide(ActiveApplicationCompositionSourceLive), Layer.provide(FetchHttpClient.layer)),
      ),
      Layer.provide(redemption),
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
              .add(catalogApi.groups.retireControlledAttributeValueAction)
              .add(catalogApi.groups.setVariantAttributeOverrideAction),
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
          catch: () => new RetainedControlledReceiverFailure({ reason: 'The Catalog test HTTP adapter failed' }),
          try: async () => await app.handler(webRequest, emptyContext),
        });
        return HttpServerResponse.fromWeb(response);
      }),
    );
    if (!Schema.is(Schema.Struct({ port: Schema.Number }))(server.address)) {
      return yield* new RetainedControlledReceiverFailure({ reason: 'A loopback receiver address is required' });
    }
    const { port } = server.address;
    const baseUrl = new URL(`http://127.0.0.1:${port}`);
    const nativeFetch = globalThis.fetch;
    const read = Effect.fn('OptionalConfiguration.publicRead')(function* publicRead(
      selection = selected,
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
    const restrict = Effect.fn('RetainedControlledValue.restrict')(function* restrict(
      values: readonly string[],
      expectedAllowanceRevision: number,
      expectedAxisRevision = 1,
    ) {
      const payload = yield* Schema.decodeUnknownEffect(GovernVariantAllowedValuesPayloadSchema)({
        attributeDefinitionRef: produced.attributeDefinitionRef,
        definitionRevision: produced.definitionRevision,
        evidenceRefs: ['fixture:1254:explicit-product-allowance-decision'],
        expectedAllowanceRevision,
        expectedAxisRevision,
        productRef: selected.productRef,
        reason: 'Explicitly replace this Product axis allowance without changing Variant identity',
        values: values.map((text) => ({ kind: 'TEXT', text })),
      });
      return yield* executeGovernVariantAllowedValuesWithAuthorization(payload, yield* authorization(), yield* nextId, {
        baseUrl,
        compositionRevision: composition.composition.revision,
        idempotencyKey: yield* nextId,
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
    });
    const retire = Effect.fn('RetainedControlledValue.retire')(function* retire() {
      return yield* executeRetireControlledAttributeValueWithAuthorization(
        {
          controlledValueRef: produced.controlledValueRef,
          expectedRevision: yield* Schema.decodeUnknownEffect(CatalogRevisionNumberSchema)(1),
          reason: 'Prevent new vocabulary assignments without changing retained material truth',
        },
        yield* authorization(),
        yield* nextId,
        { baseUrl, compositionRevision: composition.composition.revision, idempotencyKey: yield* nextId },
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
    });
    const attemptNewAssignment = Effect.fn('RetainedControlledValue.newAssignment')(function* attemptNewAssignment() {
      return yield* executeSetVariantAttributeOverrideWithAuthorization(
        {
          attributeDefinitionRef: produced.retainedDefinitionRef,
          classification: {
            evidenceRefs: ['fixture:1254:observed-material'],
            kind: 'NON_MATERIAL',
            reason: 'New direct assignment of the inherited material',
          },
          expectedRevision: null,
          productRef: selected.productRef,
          reason: 'New direct assignment of retired vocabulary value must fail',
          values: [{ kind: 'CONTROLLED', valueRef: produced.controlledValueRef }],
          variantRef: alternate.variantRef,
        },
        yield* authorization(),
        yield* nextId,
        { baseUrl, compositionRevision: composition.composition.revision, idempotencyKey: yield* nextId },
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, nativeFetch));
    });
    const observeRetained = () =>
      fixture
        .prepareOwner((transaction) =>
          Effect.all({
            controlled: transaction
              .select()
              .from(controlledAttributeValues)
              .where(eq(controlledAttributeValues.tenantId, fixture.tenantId)),
            controlledRevisions: transaction
              .select()
              .from(controlledAttributeValueRevisions)
              .where(eq(controlledAttributeValueRevisions.tenantId, fixture.tenantId))
              .orderBy(controlledAttributeValueRevisions.revision),
            items: transaction
              .select()
              .from(attributeValueItems)
              .where(eq(attributeValueItems.tenantId, fixture.tenantId))
              .orderBy(attributeValueItems.attributeValueSetId, attributeValueItems.ordinal),
            revisions: transaction
              .select()
              .from(attributeValueRevisions)
              .where(eq(attributeValueRevisions.tenantId, fixture.tenantId))
              .orderBy(attributeValueRevisions.attributeValueSetId, attributeValueRevisions.revision),
            sets: transaction
              .select()
              .from(attributeValueSets)
              .where(eq(attributeValueSets.tenantId, fixture.tenantId))
              .orderBy(attributeValueSets.attributeValueSetId),
          }),
        )
        .pipe(Effect.provideContext(fixtureContext));

    return {
      alternate,
      attemptNewAssignment,
      authorization,
      baseUrl,
      composition,
      deniedAccess,
      fixture,
      nativeFetch,
      nativeRead,
      observeRetained,
      port,
      produced,
      read,
      restrict,
      retire,
      selected,
    };
  },
);

const ReceiverReadySchema = Schema.Struct({
  actor: TrustedPrincipalContextSchema,
  alternate: CatalogSelectionSchema,
  attributeDefinitionRef: AttributeDefinitionRefSchema,
  buildMarker: Schema.String,
  compositionRevision: Schema.String,
  controlledValueRef: ControlledAttributeValueRefSchema,
  definitionRevision: CatalogRevisionNumberSchema,
  legalEntityId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('LegalEntityId')),
  observedAt: Schema.DateTimeUtcFromString,
  port: Schema.Int,
  selected: CatalogSelectionSchema,
  type: Schema.Literal('ready'),
  unitRef: ProductUnitRefSchema,
});
const serveReceiver = Effect.gen(function* serveProductAxisReceiver() {
  const issuer = yield* Config.String('ONTOS_TEST_CATALOG_RETAINED_ISSUER');
  const jwks = yield* Config.String('ONTOS_TEST_CATALOG_RETAINED_JWKS');
  const receiver = yield* makeRetainedControlledValueFixture({ issuer, jwks });
  // Bounded stdout protocol contains only non-secret fixture identities/public references.
  // Pricing owns its signing key; credentials never enter stdout or diagnostics.
  const document = yield* Schema.decodeUnknownEffect(ReceiverReadySchema)({
    actor: receiver.fixture.manager,
    alternate: receiver.alternate,
    attributeDefinitionRef: receiver.produced.attributeDefinitionRef,
    buildMarker: ultramodernApiMarker.buildMarker,
    compositionRevision: receiver.composition.composition.revision,
    controlledValueRef: receiver.produced.controlledValueRef,
    definitionRevision: receiver.produced.definitionRevision,
    legalEntityId: receiver.fixture.legalEntityId,
    observedAt: DateTime.formatIso(receiver.composition.observedAt),
    port: receiver.port,
    selected: receiver.selected,
    type: 'ready',
    unitRef: receiver.produced.unitRef,
  });
  const ready = yield* Schema.encodeEffect(Schema.fromJsonString(ReceiverReadySchema))(document);
  yield* Effect.sync(() => process.stdout.write(`${ready}\n`));
  return yield* Effect.never;
});
if (process.argv.includes('--serve-retained-controlled')) {
  NodeRuntime.runMain(
    Effect.scoped(
      Effect.gen(function* serveWithTestServices() {
        const context = yield* Layer.build(Layer.merge(retainedControlledValueTestServices, standInDatabaseClock));
        return yield* serveReceiver.pipe(Effect.provideContext(context));
      }),
    ),
  );
}
