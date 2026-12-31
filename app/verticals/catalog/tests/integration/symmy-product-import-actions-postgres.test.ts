import {
  ActionAuthorizationPreflightDatabaseLive,
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
} from '@app/core-runtime';
import type { ActionRegistration, DomainEventContractMap } from '@app/core-runtime';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { NodeCrypto } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import { Context, Layer, Effect, Option, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { sealSelectedWorkloadDecision } from '../../../../packages/core-runtime/src/access/enforcement/workload-admission.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  coreRelations,
  principalAuthBindings,
  principals,
  tenants,
} from '../../../../packages/core-runtime/src/db/schema.ts';
import type { BoundAccessGate } from '../../../../packages/core-runtime/src/operations/access-gate.ts';
import { makeScriptedBoundAccessGate } from '../../../../packages/core-runtime/src/testing/access-gate.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import {
  allowTenantPermissions,
  openActionRuntimeOptions,
} from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { assignSkusBulkAction } from '../../src/actions/assign-skus-bulk.action.ts';
import { confirmGtinAction } from '../../src/actions/confirm-gtin.action.ts';
import { confirmVariantCombinationAction } from '../../src/actions/confirm-variant-combination.action.ts';
import { correctProductAction } from '../../src/actions/correct-product.action.ts';
import { createProductAction } from '../../src/actions/create-product.action.ts';
import { createProductCategoryAction } from '../../src/actions/create-product-category.action.ts';
import { createProductsBulkAction } from '../../src/actions/create-products-bulk.action.ts';
import { createProductUnitAction } from '../../src/actions/create-product-unit.action.ts';
import { createVariantAction } from '../../src/actions/create-variant.action.ts';
import { decideProductTypeUnnecessaryAction } from '../../src/actions/decide-product-type-unnecessary.action.ts';
import { governVariantAxesAction } from '../../src/actions/govern-variant-axes.action.ts';
import { reactivateProductAction } from '../../src/actions/reactivate-product.action.ts';
import { reactivateProductCategoryAction } from '../../src/actions/reactivate-product-category.action.ts';
import { reactivateVariantAction } from '../../src/actions/reactivate-variant.action.ts';
import { removeVariantLocalizedFactsAction } from '../../src/actions/remove-variant-localized-facts.action.ts';
import { renameProductCategoryAction } from '../../src/actions/rename-product-category.action.ts';
import { retireProductAction } from '../../src/actions/retire-product.action.ts';
import { retireProductCategoryAction } from '../../src/actions/retire-product-category.action.ts';
import { retireVariantAction } from '../../src/actions/retire-variant.action.ts';
import { setProductCategoryAssignmentsAction } from '../../src/actions/set-product-category-assignments.action.ts';
import { setProductLocalizedFactsAction } from '../../src/actions/set-product-localized-facts.action.ts';
import { setProductLocalizedFactsBulkAction } from '../../src/actions/set-product-localized-facts-bulk.action.ts';
import { setProductUnitTargetDivisibilityAction } from '../../src/actions/set-product-unit-target-divisibility.action.ts';
import { setVariantLocalizedFactsBulkAction } from '../../src/actions/set-variant-localized-facts-bulk.action.ts';
import { setVariantLocalizedFactsAction } from '../../src/actions/set-variant-localized-facts.action.ts';
import { updateProductAction } from '../../src/actions/update-product.action.ts';
import {
  catalogRelations,
  catalogResultSnapshots,
  catalogSourceFactHeads,
  productCategories,
  productLocalizedFacts,
  products,
} from '../../src/database/schema.ts';
import { CartOpenSelectionPopulationService } from '../../shared/domain/cart-open-selection-population-service.ts';
import { productImportStateReadsForScope } from '../../src/persistence/product-import-state-reads.ts';
import {
  CatalogItemSavepoints,
  CatalogItemSavepointsLive,
} from '../../src/services/catalog-item-savepoints.service.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import { withUnrecordedStaffWrites } from '../support/recording-staff-writers.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const reason = 'ERP product import';
const evidenceRefs = ['fixture:erp'] as const;

const refused = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  effect.pipe(Effect.result, Effect.map(Result.isFailure));

/*
 * The Catalog writes a source re-import makes, run through the Action runtime on the workload branch of each Action
 * against the real tables: a held draft is taken to ACTIVE with the revisions the import state returns and without
 * `sourceProduct`, retired records come back, and stale or impossible statements change nothing.
 */
/** The Action runtime of the import workload on a Tenant of its own, against the real tables. */
const importWorkload = Effect.fnUntraced(function* importWorkload() {
  const tenantId = randomUUID();
  const principalId = randomUUID();
  const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
  const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
  const core = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
  const executor = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  yield* core
    .insert(tenants)
    .values({ defaultLocale: 'cs', name: 'Import', slug: `import-${tenantId}`, status: 'active', tenantId });
  const enroll = Effect.fnUntraced(function* enrollPrincipal(displayName: string, enrolledId: string) {
    yield* core
      .insert(principals)
      .values({ displayName, kind: 'integration', principalId: enrolledId, status: 'active', tenantId });
    const authBindingId = randomUUID();
    yield* core.insert(principalAuthBindings).values({
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      principalAuthBindingId: authBindingId,
      principalId: enrolledId,
      provider: 'better_auth',
      providerSubjectId: authBindingId,
      status: 'active',
      subjectType: 'api_key',
      tenantId,
    });
    return yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId,
      authContextRef: `better-auth-api-key:${enrolledId}`,
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key',
      principalId: enrolledId,
      tenantId,
    });
  });
  // The integration principal. Its workload branch is what the gate below seals on each decision.
  const principal = yield* enroll('Symmy', principalId);
  const scripted = makeScriptedBoundAccessGate('allowed').bound;
  // The live gate seals the Action's registered import workload on an allowed decision.
  const accessDecision: BoundAccessGate = {
    ...scripted,
    decide: (input, transaction, operationAt) =>
      scripted
        .decide(input, transaction, operationAt)
        .pipe(
          Effect.map((answer) =>
            sealSelectedWorkloadDecision(answer, { carrier: input.carrier, scope: input.scope }, [
              'commerce.catalog.symmy-product-import',
              'commerce.catalog.symmy-variant-localized-facts',
              'commerce.catalog.symmy-variant-sku',
            ]),
          ),
        ),
  };
  const runtime = makeActionRuntime(
    { executor },
    makeActionRepository(yield* SecureRandom.SecureRandom),
    { checkActionPermission: () => Effect.succeed('allowed' as const) },
    testOperationalScopeResolver,
    {
      ...openActionRuntimeOptions,
      accessDecision,
      contextAccess: allowTenantPermissions,
      // The scripted gate has no authority rows to pin.
      lockAccessExecutionFence: () => Effect.void,
      ownerRegistration: catalogRegistration,
    },
  );
  // The production composition: the savepoints run on the database the Action runtime holds its transaction on.
  const savepoints = Context.get(
    yield* Layer.build(
      CatalogItemSavepointsLive.pipe(
        Layer.provide(ActionAuthorizationPreflightDatabaseLive),
        Layer.provide(Layer.succeed(CoreDatabase, { executor })),
        Layer.provide(makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]))),
      ),
    ),
    CatalogItemSavepoints,
  );
  const run = <
    Payload extends Schema.ConstraintDecoder<unknown>,
    Value extends Schema.ConstraintDecoder<unknown>,
    DomainError extends Schema.ConstraintDecoder<{ readonly _tag: string }>,
    Events extends DomainEventContractMap,
    Owner extends string,
    Services,
    Requirements,
  >(
    registration: ActionRegistration<Payload, Value, DomainError, Events, Owner, Services, Requirements>,
    payload: typeof Schema.Json.Type,
    actor = principal,
    idempotencyKey: string = randomUUID(),
  ) =>
    runtime
      .runAction({
        payload,
        principal: actor,
        registration,
        transport: { correlationId: randomUUID(), idempotencyKey },
      })
      .pipe(
        withUnrecordedStaffWrites,
        Effect.provideService(CatalogItemSavepoints, savepoints),
        // What the deployment's Cart bridge attests: no open selection holds any of these Variants.
        Effect.provideService(CartOpenSelectionPopulationService, {
          read: () =>
            Effect.succeed({
              complete: true as const,
              observedAt: '2026-01-01T00:00:00.000Z',
              revisionToken: 'cart:none',
              selections: [],
              tenantId,
            }),
        }),
      );
  return { admin, enroll, executor, principal, run, tenantId };
});

const outcomes = (reply: { readonly items: readonly { readonly outcome: string }[] }) =>
  reply.items.map(({ outcome }) => outcome);

/** What the import reads of a Product before each write it fences. */
const importStateReader = (
  { executor, principal }: Pick<Effect.Success<ReturnType<typeof importWorkload>>, 'executor' | 'principal'>,
  productRef: typeof ProductRefSchema.Type,
) => {
  const readState = executor.transaction((transaction) =>
    installOperationalScope(
      transaction,
      { ...principal, correlationId: 'read-state' },
      defineDatabaseIdentityEnrollment([]),
    ).pipe(
      Effect.flatMap((scoped) =>
        productImportStateReadsForScope(scoped, { ...principal, correlationId: 'read-state' }),
      ),
      Effect.flatMap((reads) => reads.find(productRef)),
      Effect.map(Option.getOrThrow),
    ),
  );
  const variantStateOf = (resourceId: string) =>
    readState.pipe(
      Effect.map((state) => state.variants.find(({ variantRef }) => variantRef.resourceId === resourceId)),
      Effect.flatMap(Effect.fromNullishOr),
    );
  return { readState, variantStateOf };
};

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('takes a held draft to ACTIVE and brings retired records back with the revisions Catalog returns', () =>
    Effect.scoped(
      Effect.gen(function* sourceImport() {
        const workload = yield* importWorkload();
        const { admin, run, tenantId } = workload;
        const { product } = yield* run(createProductAction, { description: 'Old description', name: 'Chair' });
        const productRef = yield* Schema.decodeUnknownEffect(ProductRefSchema)(product.productRef);
        const { readState, variantStateOf } = importStateReader(workload, productRef);
        const created = yield* readState;
        const initialRef = yield* Effect.fromNullishOr(created.variants[0]?.variantRef);
        const furtherRef = yield* Schema.decodeUnknownEffect(VariantRefSchema)({
          ...initialRef,
          resourceId: randomUUID(),
        });
        yield* run(createVariantAction, {
          classification: {
            affectsOpenSelection: true,
            evidenceRefs,
            kind: 'NEW_REALIZATION',
            newVariantRef: furtherRef,
            productRef,
            reason,
          },
          evidenceRefs,
          expectedProductRevision: created.revision,
          productRef,
          reason,
          variantRef: furtherRef,
        });

        // The readiness of a held draft, each step fenced on what the import state returns right before it.
        let state = yield* readState;
        yield* run(governVariantAxesAction, {
          axes: [],
          classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
          expectedAxisRevision: state.axisRevision,
          productRef,
          reason,
        });
        const confirm = (variantRef: typeof furtherRef) =>
          Effect.gen(function* confirmVariant() {
            const current = yield* readState;
            const variant = yield* variantStateOf(variantRef.resourceId);
            return yield* run(confirmVariantCombinationAction, {
              evidenceRefs,
              expectedAxisRevision: current.axisRevision,
              expectedVariantRevision: variant.revision,
              productRef,
              reason,
              variantRef,
            });
          });
        yield* confirm(yield* Schema.decodeUnknownEffect(VariantRefSchema)(initialRef));
        // Without variant axes two variants have the same combination, so Catalog keeps only one of them ACTIVE.
        expect(yield* refused(confirm(furtherRef))).toBe(true);
        expect((yield* variantStateOf(furtherRef.resourceId)).lifecycle).toBe('WORK_IN_PROGRESS');
        yield* run(setProductLocalizedFactsAction, {
          evidenceRefs,
          expectedRevision: 0,
          facts: { description: 'Old description', name: 'Židle' },
          locale: 'cs-CZ',
          productRef,
          reason,
        });
        yield* run(updateProductAction, {
          expectedRevision: (yield* readState).revision,
          productRef,
          reason,
          targetLifecycle: 'ACTIVE',
        });
        const unitRef = {
          moduleId: 'commerce.catalog',
          resourceId: randomUUID(),
          resourceType: 'commerce.catalog.product-unit',
          tenantId,
        };
        yield* run(createProductUnitAction, {
          code: 'ks',
          evidenceRefs,
          label: 'ks',
          reason,
          rule: { rounding: 'HALF_UP', step: '1' },
          unitRef,
        });
        state = yield* readState;
        yield* run(setProductUnitTargetDivisibilityAction, {
          divisible: false,
          evidenceRefs,
          expectedSources: {
            product: { resourceRef: productRef, revision: state.revision },
            variant: { resourceRef: initialRef, revision: (yield* variantStateOf(initialRef.resourceId)).revision },
          },
          reason,
          target: {
            targetId: initialRef.resourceId,
            targetType: 'commerce.catalog.variant',
            tenantId,
            unit: unitRef,
          },
        });
        state = yield* readState;
        yield* run(decideProductTypeUnnecessaryAction, {
          decisionState: 'CONFIRMED',
          evidenceRefs,
          expectedAxisRevision: state.axisRevision,
          expectedDecisionRevision: state.untypedDecision.revision,
          expectedProductRevision: state.revision,
          expectedValueRevisionTokens: state.untypedDecision.expectedValueRevisionTokens,
          expectedVariantRevisionTokens: state.untypedDecision.expectedVariantRevisionTokens,
          productRef,
          reason,
          structuredAttributesRequired: false,
          variantAxesRequired: false,
        });
        state = yield* readState;
        expect([state.lifecycle, state.untypedDecision.state]).toEqual(['ACTIVE', 'CONFIRMED']);
        expect((yield* variantStateOf(initialRef.resourceId)).unit?.unitRef.resourceId).toBe(unitRef.resourceId);

        // A variant text the ERP no longer sends is removed, and its revision stays to fence the next write.
        const initial = yield* Schema.decodeUnknownEffect(VariantRefSchema)(initialRef);
        yield* run(setVariantLocalizedFactsAction, {
          evidenceRefs,
          expectedRevision: 0,
          facts: { name: 'Červená' },
          locale: 'cs-CZ',
          productRef,
          reason,
          variantRef: initial,
        });
        yield* run(removeVariantLocalizedFactsAction, {
          evidenceRefs,
          expectedRevision: 1,
          locale: 'cs-CZ',
          productRef,
          reason,
          variantRef: initial,
        });
        expect((yield* variantStateOf(initialRef.resourceId)).localized).toEqual([{ locale: 'cs-CZ', revision: 2 }]);

        // A retired variant, then the whole product retired: both come back from the revisions the state returns.
        yield* run(retireVariantAction, {
          expectedVariantRevision: (yield* variantStateOf(furtherRef.resourceId)).revision,
          reason,
          variantRef: furtherRef,
        });
        yield* run(retireProductAction, { expectedRevision: (yield* readState).revision, productRef, reason });
        const reactivate = (extra: { readonly untypedEvidenceRefs?: typeof evidenceRefs }) =>
          readState.pipe(
            Effect.flatMap(({ revision }) =>
              run(reactivateProductAction, { ...extra, expectedRevision: revision, productRef, reason }),
            ),
          );
        // The confirmed "needs no Product Type" decision is bound to the revision the reactivation moves.
        expect(yield* refused(reactivate({}))).toBe(true);
        yield* reactivate({ untypedEvidenceRefs: evidenceRefs });
        expect((yield* readState).lifecycle).toBe('ACTIVE');
        yield* run(retireVariantAction, {
          expectedVariantRevision: (yield* variantStateOf(initialRef.resourceId)).revision,
          reason,
          variantRef: initial,
        });
        yield* run(reactivateVariantAction, {
          evidenceRefs,
          expectedVariantRevision: (yield* variantStateOf(initialRef.resourceId)).revision,
          reason,
          variantRef: initial,
        });
        expect((yield* variantStateOf(initialRef.resourceId)).lifecycle).toBe('ACTIVE');

        yield* run(correctProductAction, {
          classification: {
            affectsOpenSelection: true,
            evidenceRefs,
            kind: 'COSMETIC_CORRECTION',
            productRef,
            reason,
          },
          clearDescription: true,
          expectedRevision: (yield* readState).revision,
          productRef,
          reason,
        });
        const [row] = yield* admin
          .select({ description: products.description })
          .from(products)
          .where(eq(products.productId, productRef.resourceId));
        expect(row?.description).toBeNull();

        const createCategory = (name: string) =>
          run(createProductCategoryAction, { name, reason }).pipe(
            Effect.flatMap(({ category }) =>
              Schema.decodeUnknownEffect(ProductCategoryRefSchema)(category.categoryRef),
            ),
          );
        const first = yield* createCategory('First');
        const second = yield* createCategory('Second');
        const assign = (categoryRefs: readonly (typeof first)[]) =>
          run(setProductCategoryAssignmentsAction, { categoryRefs, productRef, reason });
        expect((yield* assign([first])).changed).toBe(true);
        const swapped = yield* assign([second]);
        expect([swapped.added, swapped.removed]).toEqual([[second], [first]]);
        expect((yield* assign([second])).changed).toBe(false);
        expect((yield* assign([])).removed).toEqual([second]);

        // A rename planned on an outdated revision is refused and writes nothing.
        const rename = (expectedRevision: number, name: string) =>
          run(renameProductCategoryAction, { categoryRef: first, expectedRevision, name, reason });
        yield* rename(1, 'Renamed');
        expect(yield* refused(rename(1, 'Lost'))).toBe(true);
        const heldCategory = admin
          .select({
            lifecycle: productCategories.lifecycleState,
            name: productCategories.name,
            revision: productCategories.currentRevision,
          })
          .from(productCategories)
          .where(eq(productCategories.categoryId, first.resourceId));
        expect(yield* heldCategory).toEqual([{ lifecycle: 'ACTIVE', name: 'Renamed', revision: 2 }]);

        yield* run(retireProductCategoryAction, { categoryRef: first, expectedRevision: 2, reason });
        expect(yield* refused(assign([first]))).toBe(true);
        const reactivateCategory = (expectedRevision: number) =>
          run(reactivateProductCategoryAction, { categoryRef: first, expectedRevision, reason });
        expect(yield* refused(reactivateCategory(2))).toBe(true);
        expect((yield* reactivateCategory(3)).changed).toBe(true);
        expect((yield* reactivateCategory(4)).changed).toBe(false);
        expect(yield* heldCategory).toEqual([{ lifecycle: 'ACTIVE', name: 'Renamed', revision: 4 }]);
        expect((yield* assign([first])).changed).toBe(true);
      }),
    ),
  );

  /*
   * Every stock card of the ERP is sold on its own: the source record a Variant was created from distinguishes it, so all
   * Variants of an untyped Product are ACTIVE together, and the cards the ERP stops sending are retired.
   */
  suite.effect('makes all three Variants of a source Product ACTIVE, then retires one and the Product', () =>
    Effect.scoped(
      Effect.gen(function* everyVariant() {
        const workload = yield* importWorkload();
        const { run, tenantId } = workload;
        const source = {
          issuerId: 'erp-issuer',
          mappingRevision: 'mapping-v1',
          recordNamespace: 'erp-namespace',
          routeScope: randomUUID(),
        };
        const initialId = randomUUID();
        const { product } = yield* run(createProductAction, {
          name: 'Shirt',
          sourceCorrelation: { ...source, initialVariantRecordId: 'variant:sku:S', recordId: 'product:sku:SHIRT' },
          variantId: initialId,
        });
        const productRef = yield* Schema.decodeUnknownEffect(ProductRefSchema)(product.productRef);
        const { readState, variantStateOf } = importStateReader(workload, productRef);
        const variantRefOf = (resourceId: string) =>
          Schema.decodeUnknownEffect(VariantRefSchema)({
            moduleId: 'commerce.catalog',
            resourceId,
            resourceType: 'commerce.catalog.variant',
            tenantId,
          });
        const variantRefs = [yield* variantRefOf(initialId)];
        for (const card of ['M', 'L']) {
          const variantRef = yield* variantRefOf(randomUUID());
          variantRefs.push(variantRef);
          yield* run(createVariantAction, {
            classification: {
              affectsOpenSelection: true,
              evidenceRefs,
              kind: 'NEW_REALIZATION',
              newVariantRef: variantRef,
              productRef,
              reason,
            },
            evidenceRefs,
            expectedProductRevision: 1,
            productRef,
            reason,
            sourceCorrelation: { ...source, recordId: `variant:sku:${card}` },
            variantRef,
          });
        }
        yield* run(governVariantAxesAction, {
          axes: [],
          classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
          expectedAxisRevision: 0,
          productRef,
          reason,
        });
        for (const variantRef of variantRefs) {
          yield* run(confirmVariantCombinationAction, {
            evidenceRefs,
            expectedAxisRevision: 1,
            expectedVariantRevision: (yield* variantStateOf(variantRef.resourceId)).revision,
            productRef,
            reason,
            variantRef,
          });
        }
        yield* run(setProductLocalizedFactsAction, {
          evidenceRefs,
          expectedRevision: 0,
          facts: { name: 'Košile' },
          locale: 'cs-CZ',
          productRef,
          reason,
        });
        yield* run(updateProductAction, {
          expectedRevision: (yield* readState).revision,
          productRef,
          reason,
          targetLifecycle: 'ACTIVE',
        });
        const decide = Effect.gen(function* decideUntyped() {
          const state = yield* readState;
          yield* run(decideProductTypeUnnecessaryAction, {
            decisionState: 'CONFIRMED',
            evidenceRefs,
            expectedAxisRevision: state.axisRevision,
            expectedDecisionRevision: state.untypedDecision.revision,
            expectedProductRevision: state.revision,
            expectedValueRevisionTokens: state.untypedDecision.expectedValueRevisionTokens,
            expectedVariantRevisionTokens: state.untypedDecision.expectedVariantRevisionTokens,
            productRef,
            reason,
            structuredAttributesRequired: false,
            variantAxesRequired: false,
          });
        });
        yield* decide;
        const lifecycles = readState.pipe(Effect.map(({ variants }) => variants.map(({ lifecycle }) => lifecycle)));
        expect(yield* lifecycles).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE']);

        // A code confirmed as new again is refused with the Variant that holds it, whichever Variant asks.
        const confirmGtin = (variantId: string) =>
          run(confirmGtinAction, {
            attributionEvidenceRef: 'fixture:erp',
            code: '4006381333931',
            effectiveAt: '2026-01-01T00:00:00.000Z',
            expectedRevision: 0,
            reason,
            target: { kind: 'VARIANT', tenantId: workload.tenantId, variantId },
          });
        expect(yield* confirmGtin(initialId)).toEqual({ revision: 1 });
        for (const variantRef of variantRefs) {
          expect(yield* confirmGtin(variantRef.resourceId).pipe(Effect.flip)).toMatchObject({
            code: 'gtin_action_stale',
            holder: { state: 'CONFIRMED', target: { kind: 'VARIANT', variantId: initialId }, targetEligible: true },
          });
        }

        // A card the ERP stops sending is retired, and the decision is stated again for what is left.
        const omitted = yield* Effect.fromNullishOr(variantRefs[1]);
        yield* run(retireVariantAction, {
          expectedVariantRevision: (yield* variantStateOf(omitted.resourceId)).revision,
          reason,
          variantRef: omitted,
        });
        yield* decide;
        expect((yield* variantStateOf(omitted.resourceId)).lifecycle).toBe('RETIRED');
        yield* run(retireProductAction, { expectedRevision: (yield* readState).revision, productRef, reason });
        expect((yield* readState).lifecycle).toBe('RETIRED');
      }),
    ),
  );

  const productTextOf = Effect.fnUntraced(function* textOf(
    { admin, tenantId }: Pick<Effect.Success<ReturnType<typeof importWorkload>>, 'admin' | 'tenantId'>,
    productId: string,
  ) {
    const [row] = yield* admin
      .select({ name: productLocalizedFacts.name, revision: productLocalizedFacts.currentRevision })
      .from(productLocalizedFacts)
      .where(and(eq(productLocalizedFacts.tenantId, tenantId), eq(productLocalizedFacts.productId, productId)));
    return row;
  });

  /*
   * The bulk forms of the four commands an import makes for every card: an item that is refused after it wrote leaves
   * nothing behind, its neighbours keep what they wrote, and the same request under its key writes nothing twice.
   */
  suite.effect('imports several cards in one call of each bulk Action, each item in its own savepoint', () =>
    Effect.scoped(
      Effect.gen(function* bulkImport() {
        const { admin, principal, run, tenantId } = yield* importWorkload();
        const source = {
          issuerId: 'erp-issuer',
          mappingRevision: 'mapping-v1',
          recordNamespace: 'erp-namespace',
          routeScope: randomUUID(),
        };
        const { variantId: takenVariantId } = yield* run(createProductAction, { name: 'Taken' });
        const variantSource = (card: string) => ({ ...source, recordId: `variant:${card}` });
        const card = (name: string, variantId: string) => ({
          itemKey: `effect:${name}`,
          payload: {
            name,
            sourceCorrelation: {
              ...source,
              initialVariantRecordId: variantSource(name).recordId,
              recordId: `product:${name}`,
            },
            variantId,
          },
        });
        const tenantProducts = admin
          .select({ name: products.name })
          .from(products)
          .where(eq(products.tenantId, tenantId))
          .orderBy(products.name);

        // The refused card had written its Product before its Variant met the one that exists.
        const cards = { items: [card('A', randomUUID()), card('B', takenVariantId), card('C', randomUUID())] };
        const createKey = randomUUID();
        const created = yield* run(createProductsBulkAction, cards, principal, createKey);
        expect(outcomes(created)).toEqual(['COMPLETED', 'REFUSED', 'COMPLETED']);
        expect(yield* tenantProducts).toEqual([{ name: 'A' }, { name: 'C' }, { name: 'Taken' }]);
        const results = created.items.flatMap((item) => (item.outcome === 'COMPLETED' ? [item.result] : []));
        // Each card keeps its own result, under the id its source binding names as its original creation.
        const originals = results.map(({ businessOriginalCreateInvocationId }) => businessOriginalCreateInvocationId);
        expect(new Set(originals).size).toBe(2);
        const kept = yield* admin
          .select({ actionKey: catalogResultSnapshots.actionKey, id: catalogResultSnapshots.actionInvocationId })
          .from(catalogResultSnapshots)
          .where(eq(catalogResultSnapshots.tenantId, tenantId));
        expect(kept).toEqual(
          expect.arrayContaining(originals.map((id) => ({ actionKey: 'commerce.catalog.create-product', id }))),
        );
        expect(kept).toHaveLength(3);
        expect(yield* run(createProductsBulkAction, cards, principal, createKey)).toEqual(created);
        expect(yield* tenantProducts).toHaveLength(3);
        // The next import of a card, alone, gets the Product and the original id its bulk creation gave it.
        const again = yield* run(createProductAction, card('A', randomUUID()).payload);
        expect(again.product.productRef).toEqual(results[0]?.product.productRef);
        expect(again.businessOriginalCreateInvocationId).toBe(originals[0]);

        const [first, last] = results;
        const variants = yield* Effect.fromNullishOr(first !== undefined && last !== undefined ? [first, last] : null);
        const names = ['A', 'C'];
        const skus = yield* run(assignSkusBulkAction, {
          items: variants.map(({ variantId }, index) => ({
            itemKey: `sku:${names[index]}`,
            payload: {
              // Both cards state one code: the first keeps it and the second is refused by itself.
              code: 'SKU-SAME',
              evidenceRefs,
              expectedRevision: 0,
              reason,
              sourceCorrelation: variantSource(names[index] ?? ''),
              target: { kind: 'VARIANT', tenantId, variantId },
            },
          })),
        });
        expect(outcomes(skus)).toEqual(['COMPLETED', 'REFUSED']);

        const texts = yield* run(setProductLocalizedFactsBulkAction, {
          items: variants.map(({ product }, index) => ({
            itemKey: `text:${names[index]}`,
            payload: {
              evidenceRefs,
              // The second one names a revision nobody wrote.
              expectedRevision: index === 0 ? 0 : 7,
              facts: { name: `Karta ${names[index]}` },
              locale: 'cs-CZ',
              productRef: product.productRef,
              reason,
            },
          })),
        });
        expect(outcomes(texts)).toEqual(['COMPLETED', 'REFUSED']);
        const written = yield* admin
          .select({ name: productLocalizedFacts.name })
          .from(productLocalizedFacts)
          .where(eq(productLocalizedFacts.tenantId, tenantId));
        expect(written).toEqual([{ name: 'Karta A' }]);

        const variantTexts = yield* run(setVariantLocalizedFactsBulkAction, {
          items: variants.map(({ product, variantId }, index) => ({
            itemKey: `variant-text:${names[index]}`,
            payload: {
              evidenceRefs,
              expectedRevision: 0,
              facts: { name: `Varianta ${names[index]}` },
              locale: 'cs-CZ',
              productRef: product.productRef,
              reason,
              variantRef: {
                moduleId: 'commerce.catalog',
                resourceId: variantId,
                resourceType: 'commerce.catalog.variant',
                tenantId,
              },
            },
          })),
        });
        expect(outcomes(variantTexts)).toEqual(['COMPLETED', 'COMPLETED']);
      }),
    ),
  );

  suite.effect(
    'takes what a source states as current unless somebody else changed the fact or a later import came first',
    () =>
      Effect.scoped(
        Effect.gen(function* sourceCurrent() {
          const workload = yield* importWorkload();
          const { admin, enroll, run, tenantId } = workload;
          const staff = yield* enroll('Staff', randomUUID());
          const foreign = yield* enroll('Another integration', randomUUID());
          const source = {
            issuerId: 'fixture-erp',
            mappingRevision: 'fixture-mapping',
            recordId: 'card-1',
            recordNamespace: 'cards',
            routeScope: 'fixture-route',
          };
          const variantSource = { ...source, recordId: 'card-1-variant' };
          const { product, variantId } = yield* run(createProductAction, {
            name: 'Hammer',
            sourceCorrelation: { ...source, initialVariantRecordId: variantSource.recordId },
          });
          const productRef = yield* Schema.decodeUnknownEffect(ProductRefSchema)(product.productRef);
          const current = (order: number, record = source) => ({
            kind: 'CURRENT_OF_SOURCE',
            order: String(order),
            source: record,
          });
          const text = (name: string, expectedRevision: typeof Schema.Json.Type, actor?: typeof staff) =>
            run(
              setProductLocalizedFactsAction,
              { evidenceRefs, expectedRevision, facts: { name }, locale: 'cs-CZ', productRef, reason },
              actor,
            );
          const held = productTextOf(workload, productRef.resourceId);

          // The first text and a changed one need no read, and an unchanged one writes nothing.
          expect(yield* text('A', current(10))).toEqual({ changed: true, revision: 1 });
          expect(yield* text('B', current(30))).toEqual({ changed: true, revision: 2 });
          expect(yield* text('B', current(40))).toEqual({ changed: false, revision: 2 });
          // The import admitted before the one that confirmed B runs late: its older value is not written.
          expect(yield* text('C', current(35))).toEqual({ changed: false, revision: 2 });
          expect(yield* held).toEqual({ name: 'B', revision: 2 });

          // A staff edit stays: the unchanged source value says nothing new, a changed one is the conflict of a stale one.
          yield* text('Staff', 2, staff);
          expect(yield* text('B', current(50))).toEqual({ changed: false, revision: 3 });
          expect(yield* refused(text('D', current(60)))).toBe(true);
          expect(yield* held).toEqual({ name: 'Staff', revision: 3 });
          // Once the source states the staff value itself, it has seen the edit and may change it again.
          expect(yield* text('Staff', current(70))).toEqual({ changed: false, revision: 3 });
          expect(yield* text('D', current(80))).toEqual({ changed: true, revision: 4 });

          // Only the caller that bound the record may claim it, and only for the Product it is bound to.
          expect(yield* refused(text('E', current(90), foreign))).toBe(true);
          expect(yield* refused(text('E', current(90, { ...source, recordId: 'card-2' })))).toBe(true);
          expect(yield* refused(text('E', current(90, { ...source, mappingRevision: 'other' })))).toBe(true);
          const other = yield* run(createProductAction, { name: 'Other' });
          expect(
            yield* refused(
              run(setProductLocalizedFactsAction, {
                evidenceRefs,
                expectedRevision: current(90),
                facts: { name: 'E' },
                locale: 'cs-CZ',
                productRef: other.product.productRef,
                reason,
              }),
            ),
          ).toBe(true);
          expect(yield* held).toEqual({ name: 'D', revision: 4 });

          // Text written by the source before its statements were ordered has no head: the source goes on from it.
          const forgetHeads = admin.transaction((transaction) =>
            transaction
              .execute(sql`set local session_replication_role = replica`)
              .pipe(
                Effect.andThen(
                  transaction.delete(catalogSourceFactHeads).where(eq(catalogSourceFactHeads.tenantId, tenantId)),
                ),
              ),
          );
          yield* forgetHeads;
          expect(yield* text('E', current(5))).toEqual({ changed: true, revision: 5 });
          yield* text('Staff again', 5, staff);
          yield* forgetHeads;
          expect(yield* refused(text('F', current(6)))).toBe(true);
          expect(yield* text('E', current(6))).toEqual({ changed: false, revision: 6 });

          const variantRef = { ...productRef, resourceId: variantId, resourceType: 'commerce.catalog.variant' };
          const variantText = (name: string, expectedRevision: typeof Schema.Json.Type, actor?: typeof staff) =>
            run(
              setVariantLocalizedFactsAction,
              { evidenceRefs, expectedRevision, facts: { name }, locale: 'cs-CZ', productRef, reason, variantRef },
              actor,
            );
          expect(yield* variantText('Red', current(10, variantSource))).toEqual({ changed: true, revision: 1 });
          expect(yield* variantText('Blue', current(20, variantSource))).toEqual({ changed: true, revision: 2 });
          expect(yield* variantText('Red', current(15, variantSource))).toEqual({ changed: false, revision: 2 });
          yield* variantText('Staff red', 2, staff);
          expect(yield* refused(variantText('Green', current(30, variantSource)))).toBe(true);
          // The Product's own record is not the Variant's.
          expect(yield* refused(variantText('Green', current(30)))).toBe(true);

          const lifecycle = (targetLifecycle: 'ACTIVE' | 'RETIRED', order: number, actor?: typeof staff) =>
            run(
              updateProductAction,
              { expectedRevision: current(order), productRef, reason, targetLifecycle },
              actor,
            ).pipe(
              Effect.map(({ changed, product: { lifecycle: state, revision } }) => ({ changed, revision, state })),
            );
          // A staff correction of another field is not a change of the lifecycle.
          yield* run(
            correctProductAction,
            {
              classification: {
                affectsOpenSelection: true,
                evidenceRefs,
                kind: 'COSMETIC_CORRECTION',
                productRef,
                reason,
              },
              description: 'Staff description',
              expectedRevision: 1,
              productRef,
              reason,
            },
            staff,
          );
          expect(yield* refused(lifecycle('RETIRED', 20, foreign))).toBe(true);
          expect(yield* lifecycle('RETIRED', 20)).toEqual({ changed: true, revision: 3, state: 'RETIRED' });
          expect(yield* lifecycle('RETIRED', 30)).toEqual({ changed: false, revision: 3, state: 'RETIRED' });
          expect(yield* refused(lifecycle('ACTIVE', 40))).toBe(true);
          const heads = yield* admin
            .select({ fact: catalogSourceFactHeads.fact, order: catalogSourceFactHeads.sourceOrder })
            .from(catalogSourceFactHeads)
            .where(eq(catalogSourceFactHeads.tenantId, tenantId))
            .orderBy(catalogSourceFactHeads.fact, catalogSourceFactHeads.entityKind);
          expect(heads).toEqual([
            { fact: 'LIFECYCLE', order: 30n },
            { fact: 'TEXT:cs-CZ', order: 6n },
            { fact: 'TEXT:cs-CZ', order: 20n },
          ]);
        }),
      ),
  );
});
