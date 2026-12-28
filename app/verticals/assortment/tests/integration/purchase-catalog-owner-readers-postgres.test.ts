import { randomUUID } from 'node:crypto';
import { issueAfterAdmission } from '../support/purchase-admission.ts';

import { asStorefrontWorkload } from '../support/storefront-workload-scope.ts';

import { assortmentProductClassificationBatchV1Operation } from '@app/catalog/api/assortment-product-classification-batch-v1';
import { assortmentSelectionAssessmentV1Operation } from '@app/catalog/api/assortment-selection-assessment-v1';
import { assortmentSetCompositionV1Operation } from '@app/catalog/api/assortment-set-composition-v1';
import { purchaseCustomerGroupMembershipSetOperation } from '@app/commerce-customer-context/api/purchase-customer-group-membership-set';
import { verifyPurchasePurposeContextOperation } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import {
  PurchasePurposeContextOutcomeSchema,
  PurchasePurposeContextRefSchema,
  PurchasePurposeContextRequestSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { PurchasePurposeScope } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CallUnavailableSchema, TransactionAborted } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { NodeCrypto } from '@effect/platform-node';
import type { SecureRandom } from 'effect/crypto';
import { DateTime, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { and, eq, sql } from 'drizzle-orm';

import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { CatalogTransaction } from '../../../catalog/src/database/types.ts';
import {
  catalogRelations,
  packageContentRevisions,
  packageDefinitions,
  packageOptionRoleRevisions,
  packageUnitDivisibility,
  productCategories,
  productCategoryAssignments,
  productCategoryHierarchyRevisions,
  products,
  productTypeAssignmentEvents,
  productTypeAssignments,
  productTypeRevisions,
  productTypes,
  productUnitRuleRevisions,
  productUnits,
  productVariantAxisEvents,
  productVariants,
  setCompositionComponents,
  setCompositionRevisions,
  setCompositions,
  variantUnitDivisibility,
} from '../../../catalog/src/database/schema.ts';
import {
  assortmentProductClassificationBatchV1SourceForScope,
  observeOrVerifyAssortmentProductClassificationBatchV1,
} from '../../../catalog/src/persistence/assortment-product-classification-batch-v1.ts';
import { readAssortmentSelectionAssessmentV1 } from '../../../catalog/src/api/assortment-selection-assessment-v1.read.ts';
import { readAssortmentSetCompositionV1 } from '../../../catalog/src/api/assortment-set-composition-v1.read.ts';
import { catalogSelectionEvidenceForScope } from '../../../catalog/src/persistence/catalog-selection-evidence-service.ts';
import { assortmentSetCompositionV1SourceForScope } from '../../../catalog/src/persistence/assortment-set-composition-v1.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../shared/actions/policy-administration.ts';
import {
  AssortmentCatalogSelectionSchema,
  AssortmentOwnerResourceRefSchema,
  AssortmentTenantIdSchema,
} from '../../shared/domain/decision-contracts.ts';
import type {
  PurchaseEvidencePorts,
  PurchaseEvidenceTransaction,
} from '../../src/services/purchase-evidence-issuance.service.ts';
import {
  assortmentPolicyPersistenceForScope,
  ruleRevisionRef,
} from '../../src/services/policy-administration.service.ts';
import type { PurchaseContextVerifier } from '../../src/services/purchase-context-owner-evidence.ts';
import { catalogForeignOwnerReaders } from '../../src/integrations/catalog-purchase-owner-readers.ts';
import {
  customerContextMembershipReader,
  customerContextPurchaseContextVerifier,
} from '../../src/integrations/customer-context-purchase-owner-readers.ts';
import { computeEffectiveCustomerGroupMembershipSetProof } from '../../../commerce-customer-context/src/api/effective-customer-group-membership-set-v1.read.ts';
import { issuePurchaseEligibilityCalls } from '../../src/api/issue-purchase-eligibility.read.ts';

/*
 * Assortment's PURCHASE decision through the REAL Catalog Reads (selection assessment, Set composition, classification)
 * on PostgreSQL: Catalog answers under its own request login for a Tenant, a foreign Tenant's rows are invisible, and
 * Assortment's decision sets, evidence and bindings are real. Customer-group memberships stay with Customer Context.
 */
const tenantId = randomUUID();
const ownerTenantId = Schema.decodeUnknownSync(AssortmentTenantIdSchema)(tenantId);
const ownerRef = Schema.decodeUnknownSync(AssortmentOwnerResourceRefSchema);
const foreignTenantId = randomUUID();
const legalEntityId = randomUUID();
const principalId = randomUUID();
const storefrontId = randomUUID();
const baseIds = () => ({
  categoryId: randomUUID(),
  typeId: randomUUID(),
  typeRevisionId: randomUUID(),
  unitId: randomUUID(),
});
const base = baseIds();
const foreignBase = baseIds();
const { unitId } = base;
const productId = randomUUID();
const variantId = randomUUID();
const packageId = randomUUID();
/** Two Sets of two component Products each: the first is refused through one component, the second is allowed. */
const makeSet = () => ({
  components: [
    { product: randomUUID(), variant: randomUUID() },
    { product: randomUUID(), variant: randomUUID() },
  ] as const,
  compositionId: randomUUID(),
  setProductId: randomUUID(),
  setVariantId: randomUUID(),
});
const refusedSet = makeSet();
const allowedSet = makeSet();
const foreignProductId = randomUUID();
const foreignVariantId = randomUUID();
const evidenceRefs = ['assortment:purchase-catalog-readers'];
const effectiveAt = new Date('2026-09-01T00:00:00.000Z');

const scope = {
  authContextRef: 'job:assortment-purchase-catalog:run:1',
  authMethod: 'system',
  correlationId: randomUUID(),
  legalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: storefrontId,
} satisfies OperationalScope;
/** Catalog forbids a company, so it answers under the Tenant alone. */
const catalogScope: OperationalScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: scope.authContextRef,
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: scope.correlationId,
};

const ref = (moduleId: string, resourceType: string, resourceId: string, tenant = tenantId) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId: tenant,
});
const catalogRef = (resourceType: string, resourceId: string, tenant = tenantId) =>
  ref('commerce.catalog', `commerce.catalog.${resourceType}`, resourceId, tenant);
const channelRef = ref('commerce.channel', 'commerce.channel.channel', 'B2C');
const sellingLegalEntityRef = ref('party.registry', 'party.registry.legal-entity', legalEntityId);
const profileRef = ref('commerce.customer-context', 'commerce.customer-context.retail-customer-profile', randomUUID());
const revisionOf = (resourceType: string, resourceId: string, revision: number) => ({
  ownerModuleId: 'commerce.catalog',
  revision: String(revision),
  sourceRef: catalogRef(resourceType, resourceId),
});

const variantSelection = (variant: string, product = productId, tenant = tenantId) =>
  Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
    configuration: { kind: 'NONE' },
    productRef: catalogRef('product', product, tenant),
    variantKind: 'ATOMIC',
    variantRef: catalogRef('variant', variant, tenant),
  });
const packageSelection = (contentRevision: number) =>
  Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
    configuration: { kind: 'NONE' },
    packageOption: {
      contentRevision: revisionOf('package-definition', packageId, contentRevision),
      packageOptionRef: catalogRef('package-definition', packageId),
    },
    productRef: catalogRef('product', productId),
    variantKind: 'ATOMIC',
    variantRef: catalogRef('variant', variantId),
  });
const setSelection = (set: ReturnType<typeof makeSet>, revision: number) =>
  Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
    configuration: { kind: 'NONE' },
    productRef: catalogRef('product', set.setProductId),
    setCompositionRevision: revisionOf('set-composition', set.compositionId, revision),
    variantKind: 'SET',
    variantRef: catalogRef('variant', set.setVariantId),
  });

const candidateDigest = 'a'.repeat(64);
const contextRef = Schema.decodeUnknownSync(PurchasePurposeContextRefSchema)(`ccc:purchase:${'x'.repeat(40)}`);
const claimOf = (digest = candidateDigest) =>
  Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
    candidateDigest: digest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder: {
        kind: 'PRINCIPAL',
        principalId,
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: profileRef.resourceId },
      },
      marketId: randomUUID(),
      sellingLegalEntityId: legalEntityId,
      storefrontId,
      tenantId,
    },
  });
/** Customer Context verifies exactly the claim it is given. */
const verifyContext: PurchaseContextVerifier = (claim, askedContextRef) =>
  Effect.succeed(
    Schema.decodeUnknownSync(PurchasePurposeContextOutcomeSchema)({
      _tag: 'PURCHASE_CONTEXT_VERIFIED',
      evidence: {
        candidateDigest: claim.candidateDigest,
        contextRef: askedContextRef,
        contextRevision: 'purchase-purpose.v1',
        currentness: {
          evaluatedAt: '2030-02-01T00:00:00.000Z',
          validFrom: '2030-02-01T00:00:00.000Z',
          validTo: '2099-02-01T00:05:00.000Z',
        },
        operation: claim.operation,
        purpose: claim.purpose,
        scope: claim.scope satisfies PurchasePurposeScope,
        subjectAuthority: {
          kind: 'PROFILE',
          permission: 'cart.prepare',
          principalId,
          subjectResourceId: profileRef.resourceId,
        },
      },
    }),
  );
const down = Effect.succeed(CallUnavailableSchema.make({ reason: 'catalog unavailable', retryable: true }));
/** Customer Context answers unless the test says it is down, asked at each call. */
const customerContext = <A>(isDown: () => boolean, answer: () => Effect.Effect<CallOutcome<A>>) =>
  Effect.suspend(() => (isDown() ? down : answer()));
/** The read's result as Core's route puts it on the wire and the caller decodes it again. */
const answered = <A, I>(schema: Schema.Codec<A, I>, result: A): Effect.Effect<CallOutcome<A>> =>
  Schema.encodeEffect(schema)(result).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.orDie,
    Effect.map((value) => ({ _tag: 'Ok', value })),
  );

const seedGraph = (
  tx: CatalogTransaction,
  tenant: string,
  ids: typeof base,
  graph: readonly { readonly product: string; readonly variants: readonly string[] }[],
) =>
  Effect.gen(function* seed() {
    for (const { product, variants } of graph) {
      yield* tx.insert(products).values({
        createdByActionInvocationId: product,
        createdByPrincipalId: principalId,
        currentRevision: 1,
        lifecycleState: 'ACTIVE',
        name: `Product ${product}`,
        productId: product,
        tenantId: tenant,
      });
      yield* tx.insert(productVariantAxisEvents).values({
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        attributeDefinitionIds: [],
        attributeDefinitionRevisions: [],
        axisRevision: 1,
        evidenceRefs,
        productId: product,
        reason: 'No variant axes',
        tenantId: tenant,
      });
      yield* tx.insert(productVariants).values(
        variants.map((variant, index) => ({
          combinationAxisRevision: 1,
          combinationKey: String(index).repeat(64).slice(0, 64),
          createdByActionInvocationId: randomUUID(),
          createdByPrincipalId: principalId,
          currentRevision: 1,
          lifecycleState: 'ACTIVE' as const,
          productId: product,
          tenantId: tenant,
          variantId: variant,
        })),
      );
      yield* tx.insert(productTypeAssignmentEvents).values({
        actingPrincipalId: principalId,
        actionInvocationId: randomUUID(),
        assignmentRevision: 1,
        nextProductTypeId: ids.typeId,
        previousProductTypeId: null,
        productId: product,
        reason: 'Initial Product Type assignment',
        tenantId: tenant,
      });
      yield* tx.insert(productTypeAssignments).values({
        assignedByActionInvocationId: randomUUID(),
        assignedByPrincipalId: principalId,
        assignmentRevision: 1,
        productId: product,
        productTypeId: ids.typeId,
        tenantId: tenant,
      });
      yield* tx.insert(productCategoryAssignments).values({
        assignedByActionInvocationId: randomUUID(),
        assignedByPrincipalId: principalId,
        categoryId: ids.categoryId,
        productId: product,
        tenantId: tenant,
      });
      yield* tx.insert(variantUnitDivisibility).values(
        variants.map((variant) => ({
          currentRevision: 1,
          divisible: false,
          tenantId: tenant,
          unitId: ids.unitId,
          variantId: variant,
        })),
      );
    }
  });
const seedTenantFacts = (tx: CatalogTransaction, tenant: string, ids: typeof base) =>
  Effect.gen(function* tenantFacts() {
    yield* tx.insert(productCategoryHierarchyRevisions).values({
      assignmentRevision: 1,
      hierarchyRevision: 1,
      tenantId: tenant,
    });
    yield* tx.insert(productCategories).values({
      categoryId: ids.categoryId,
      createdByActionInvocationId: randomUUID(),
      createdByPrincipalId: principalId,
      name: 'Samples',
      tenantId: tenant,
    });
    yield* tx.insert(productTypes).values({
      createdByActionInvocationId: ids.typeId,
      createdByPrincipalId: principalId,
      currentRevision: 1,
      name: 'Purchase type',
      productTypeId: ids.typeId,
      tenantId: tenant,
    });
    yield* tx.insert(productTypeRevisions).values({
      actingPrincipalId: principalId,
      actionInvocationId: ids.typeRevisionId,
      effectiveAt,
      productTypeId: ids.typeId,
      productTypeRevisionId: ids.typeRevisionId,
      reason: 'Initial type revision',
      revision: 1,
      tenantId: tenant,
    });
    yield* tx.insert(productUnits).values({
      code: `piece-${tenant}`,
      currentRuleRevision: 1,
      label: 'piece',
      lifecycleState: 'ACTIVE',
      tenantId: tenant,
      unitId: ids.unitId,
    });
    yield* tx.insert(productUnitRuleRevisions).values({
      actingPrincipalId: principalId,
      actionInvocationId: randomUUID(),
      changeKind: 'CREATED',
      evidenceRefs,
      lifecycleState: 'ACTIVE',
      reason: 'Whole pieces',
      revision: 1,
      rounding: 'UP',
      step: '1',
      tenantId: tenant,
      unitId: ids.unitId,
    });
  });

const catalogGraph = [
  { product: productId, variants: [variantId] },
  ...[refusedSet, allowedSet].flatMap((set) => [
    { product: set.setProductId, variants: [set.setVariantId] },
    ...set.components.map(({ product, variant }) => ({ product, variants: [variant] })),
  ]),
];

it.live('decides PURCHASE for a Variant, Package Option and Set from the real Catalog Reads', () =>
  Effect.scoped(
    Effect.gen(function* purchaseThroughCatalog() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, catalogRelations);
      const catalogRuntime = yield* makeTestDatabaseFromClient(runtimeClient, catalogRelations);
      const ownerDatabase = yield* makeTestDatabaseFromClient(adminClient, coreRelations);

      // ---- seed Catalog: a Product with a Package Option, a Set of two component Products and a foreign Tenant row ----
      yield* admin.transaction((tx) =>
        Effect.gen(function* seedCatalog() {
          yield* seedTenantFacts(tx, tenantId, base);
          yield* seedGraph(tx, tenantId, base, catalogGraph);
          yield* tx.insert(packageDefinitions).values({
            createdByActionInvocationId: randomUUID(),
            createdByPrincipalId: principalId,
            currentOptionRevision: 1,
            currentRevision: 1,
            lifecycleState: 'ACTIVE',
            optionState: 'ACTIVE',
            packageDefinitionId: packageId,
            productId,
            tenantId,
            variantId,
          });
          yield* tx.insert(packageContentRevisions).values({
            actingPrincipalId: principalId,
            actionInvocationId: randomUUID(),
            amount: '10',
            effectiveAt,
            evidenceRefs,
            lifecycleState: 'ACTIVE',
            packageDefinitionId: packageId,
            productId,
            reason: 'Pinned package content',
            revision: 1,
            tenantId,
            unitResourceId: unitId,
            unitResourceType: 'commerce.catalog.product-unit',
            variantId,
          });
          yield* tx.insert(packageUnitDivisibility).values({
            currentRevision: 1,
            divisible: false,
            packageDefinitionId: packageId,
            tenantId,
            unitId,
          });
          yield* tx.insert(packageOptionRoleRevisions).values({
            actingPrincipalId: principalId,
            actionInvocationId: randomUUID(),
            contentRevision: 1,
            effectiveAt,
            evidenceRefs,
            independentlyRequested: true,
            looseUnitsSubstitutable: false,
            packageDefinitionId: packageId,
            productId,
            revision: 1,
            state: 'ACTIVE',
            tenantId,
            validationReason: 'Independently selectable package',
            variantId,
          });
          for (const set of [refusedSet, allowedSet]) {
            yield* tx.insert(setCompositions).values({
              compositionId: set.compositionId,
              currentRevision: 1,
              productId: set.setProductId,
              tenantId,
              variantId: set.setVariantId,
            });
            yield* tx.insert(setCompositionRevisions).values({
              actingPrincipalId: principalId,
              actionInvocationId: randomUUID(),
              changeKind: 'INITIAL',
              compositionId: set.compositionId,
              effectiveFrom: effectiveAt,
              evidenceRefs,
              lifecycleState: 'ACTIVE',
              predecessorRevision: null,
              productId: set.setProductId,
              reason: 'Set composition revision 1',
              revision: 1,
              tenantId,
              variantId: set.setVariantId,
            });
            yield* tx.insert(setCompositionComponents).values(
              set.components.map(({ product, variant }) => ({
                componentId: randomUUID(),
                componentProductId: product,
                componentVariantId: variant,
                compositionId: set.compositionId,
                quantityAmount: '1',
                quantityUnitId: unitId,
                revision: 1,
                tenantId,
              })),
            );
          }
        }),
      );
      // A foreign Tenant owns a Product and Variant of its own; the Tenant under test must never see them.
      yield* admin.transaction((tx) =>
        Effect.gen(function* seedForeign() {
          yield* seedTenantFacts(tx, foreignTenantId, foreignBase);
          yield* seedGraph(tx, foreignTenantId, foreignBase, [
            { product: foreignProductId, variants: [foreignVariantId] },
          ]);
        }),
      );

      // ---- the real Catalog Reads under the request login, as Core's route decodes them ----
      const catalogTransaction = <Value, Failure>(
        body: (transaction: CatalogTransaction) => Effect.Effect<Value, Failure, SecureRandom.SecureRandom>,
      ) =>
        catalogRuntime
          .transaction((transaction) =>
            Effect.gen(function* tenantScoped() {
              yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`, 'objects');
              return yield* body(transaction);
            }),
          )
          .pipe(Effect.provide(NodeCrypto.layer));
      const outage = { context: false, current: false, memberships: false };
      const owner = <A>(answer: () => Effect.Effect<CallOutcome<A>>) =>
        Effect.suspend(() => (outage.current ? down : answer()));
      const standIn = makeExecutionStandIn(issuePurchaseEligibilityCalls, {
        answers: {
          classification: (request) =>
            owner(() =>
              catalogTransaction((transaction) =>
                observeOrVerifyAssortmentProductClassificationBatchV1(
                  request.request,
                  tenantId,
                  // @ts-expect-error The integration transaction lacks only Core's private scope brand.
                  assortmentProductClassificationBatchV1SourceForScope(transaction, catalogScope),
                ),
              ).pipe(
                Effect.flatMap((wire) => answered(assortmentProductClassificationBatchV1Operation.response, wire)),
                Effect.catch(() => down),
              ),
            ),
          memberships: (request) =>
            // Customer Context's own answer: an empty effective set with the owner's proof, as its Read computes it.
            customerContext(
              () => outage.memberships,
              () =>
                Effect.gen(function* membershipsAnswer() {
                  const response = {
                    asOf: request.asOf,
                    legalEntityId,
                    memberships: [],
                    predicateRef: 'commerce.customer-context.customer-group-memberships.effective.v1' as const,
                    profile: request.profile,
                  };
                  const proof = yield* computeEffectiveCustomerGroupMembershipSetProof(response);
                  return yield* answered(purchaseCustomerGroupMembershipSetOperation.response, { ...response, proof });
                }).pipe(Effect.catch(() => down)),
            ),
          purchaseContext: (request) =>
            customerContext(
              () => outage.context,
              () =>
                verifyContext(request.request, request.contextRef).pipe(
                  Effect.flatMap((outcome) => answered(verifyPurchasePurposeContextOperation.response, outcome)),
                  Effect.catch(() => down),
                ),
            ),
          selectionAssessment: (request) =>
            owner(() =>
              catalogTransaction((transaction) =>
                readAssortmentSelectionAssessmentV1(
                  request,
                  tenantId,
                  // @ts-expect-error The integration transaction lacks only Core's private scope brand.
                  catalogSelectionEvidenceForScope(transaction, catalogScope),
                ),
              ).pipe(
                Effect.flatMap((wire) => answered(assortmentSelectionAssessmentV1Operation.response, wire)),
                Effect.catch(() => down),
              ),
            ),
          setComposition: (request) =>
            owner(() =>
              catalogTransaction((transaction) =>
                readAssortmentSetCompositionV1(
                  request,
                  tenantId,
                  // @ts-expect-error The integration transaction lacks only Core's private scope brand.
                  assortmentSetCompositionV1SourceForScope(transaction, catalogScope),
                ),
              ).pipe(
                Effect.flatMap((wire) => answered(assortmentSetCompositionV1Operation.response, wire)),
                Effect.catch(() => down),
              ),
            ),
        },
        operationAt: DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
        services: () => null,
      });
      const catalog = catalogForeignOwnerReaders({ call: standIn.call, scope });
      const readers = {
        ...catalog,
        ...customerContextMembershipReader({ call: standIn.call, scope }, { claim: claimOf(), contextRef }),
      };

      // Variant, Package Option and Set resolve; an unknown Selection and a foreign Tenant's row do not.
      const resolves = (selection: ReturnType<typeof variantSelection>) =>
        catalog.resolveCatalogSelection({ selection, tenantId: ownerTenantId }).pipe(Effect.result);
      expect(Result.isSuccess(yield* resolves(variantSelection(variantId)))).toBe(true);
      expect(Result.isSuccess(yield* resolves(packageSelection(1)))).toBe(true);
      expect(Result.isSuccess(yield* resolves(setSelection(allowedSet, 1)))).toBe(true);
      expect(Result.isFailure(yield* resolves(variantSelection(randomUUID())))).toBe(true);
      expect(Result.isFailure(yield* resolves(packageSelection(2)))).toBe(true);
      // The foreign Tenant's Variant exists, yet named under this Tenant's references it is invisible to Catalog's request login.
      expect(
        yield* admin
          .select({ variantId: productVariants.variantId })
          .from(productVariants)
          .where(and(eq(productVariants.tenantId, foreignTenantId), eq(productVariants.variantId, foreignVariantId))),
      ).toEqual([{ variantId: foreignVariantId }]);
      expect(Result.isFailure(yield* resolves(variantSelection(foreignVariantId, foreignProductId)))).toBe(true);
      expect(
        Result.isFailure(
          yield* catalog
            .resolveCatalogSelection({
              selection: variantSelection(foreignVariantId, foreignProductId, foreignTenantId),
              tenantId: ownerTenantId,
            })
            .pipe(Effect.result),
        ),
      ).toBe(true);

      const composition = yield* catalog.resolveSetComposition({
        selection: setSelection(allowedSet, 1),
        tenantId: ownerTenantId,
      });
      expect(
        composition.composition.requiredComponents
          .map(({ catalogSelection }) => catalogSelection.variantRef.resourceId)
          .toSorted(),
      ).toEqual(allowedSet.components.map(({ variant }) => variant).toSorted());
      expect(
        Result.isFailure(
          yield* catalog
            .resolveSetComposition({ selection: setSelection(allowedSet, 2), tenantId: ownerTenantId })
            .pipe(Effect.result),
        ),
      ).toBe(true);
      const classification = yield* catalog.resolveCategoryClassification({
        productRef: ownerRef(catalogRef('product', productId)),
        tenantId: ownerTenantId,
        trustedAt: DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
      });
      expect(classification.productRef.resourceId).toBe(productId);

      // ---- Assortment's decisions over those answers ----
      const inTransaction = <Value, Failure>(
        body: (services: PurchaseEvidenceTransaction) => Effect.Effect<Value, Failure>,
      ) =>
        ownerDatabase
          .transaction((transaction) =>
            Effect.gen(function* scoped() {
              const installed = yield* installOperationalScope(
                transaction,
                scope,
                defineDatabaseIdentityEnrollment([]),
              );
              return yield* body({ scope, transaction: installed });
            }),
          )
          .pipe(Effect.mapError(() => new TransactionAborted({ reason: 'database_unavailable' })));
      const runScoped = <Value, Failure>(
        operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure>,
      ) => inTransaction(({ transaction }) => operation(transaction));
      const ports: PurchaseEvidencePorts = {
        inTransaction,
        readers,
        scope: asStorefrontWorkload(scope),
        verifyContext: customerContextPurchaseContextVerifier({ call: standIn.call, scope }),
      };
      const bind = Effect.fn('bind')(function* bind(
        selector: { readonly kind: 'VARIANT'; readonly variantRef: ReturnType<typeof catalogRef> },
        effect: 'ALLOW' | 'DENY',
        name: string,
      ) {
        const created = yield* runScoped((transaction) =>
          assortmentPolicyPersistenceForScope(transaction, scope).createRule({
            ...Schema.decodeUnknownSync(CreateRulePayloadSchema)({
              effect,
              provenanceRef: `purchase-catalog-readers:${name}`,
              purpose: 'PURCHASE',
              reason: `The ${name} Variant`,
              selector,
              stableCode: `purchase-catalog-readers.${name}.${tenantId}`,
            }),
            actionInvocationId: randomUUID(),
            actorPrincipalId: principalId,
            tenantId,
          }),
        );
        if (!('initialRuleRevisionId' in created)) {
          throw new Error('Expected a new Rule Revision');
        }
        yield* runScoped((transaction) =>
          assortmentPolicyPersistenceForScope(transaction, scope).createBinding({
            ...Schema.decodeUnknownSync(CreateApplicabilityBindingPayloadSchema)({
              audience: { kind: 'SHARED' },
              commercialScope: { channelRef, sellingLegalEntityRef },
              effectiveFrom: '2020-01-01T00:00:00.000Z',
              provenanceRef: `purchase-catalog-readers:bind-${name}`,
              reason: 'Make the rule applicable',
              ruleRevisionRef: ruleRevisionRef(tenantId, created.initialRuleRevisionId, 1),
            }),
            actionInvocationId: randomUUID(),
            actorPrincipalId: principalId,
            legalEntityId,
            tenantId,
          }),
        );
      });
      const variantOf = (variant: string) => ({ kind: 'VARIANT' as const, variantRef: catalogRef('variant', variant) });
      const issue = (selection: ReturnType<typeof variantSelection>, digest: string, withComposition = false) =>
        Effect.gen(function* issueFor() {
          const setComposition = withComposition
            ? (yield* catalog.resolveSetComposition({ selection, tenantId: ownerTenantId })).composition
            : undefined;
          return yield* issueAfterAdmission(
            {
              claim: claimOf(digest),
              contextRef,
              selection,
              ...(setComposition === undefined ? undefined : { setComposition }),
            },
            ports,
          );
        });

      // No rule at all: undecided, nothing is issued.
      expect(yield* issue(variantSelection(variantId), '1'.repeat(64))).toEqual({ status: 'INDETERMINATE' });
      yield* bind(variantOf(variantId), 'ALLOW', 'variant');
      const variant = yield* issue(variantSelection(variantId), '2'.repeat(64));
      expect(variant).toMatchObject({ outcome: 'ELIGIBLE', status: 'ANSWERED' });
      // A selection Catalog does not know is never decided, whatever the rules say.
      expect(yield* issue(variantSelection(randomUUID()), '3'.repeat(64))).toEqual({ status: 'INDETERMINATE' });

      // A Set is conjunctive over its Catalog-pinned components: a component without a rule leaves it undecided,
      // a refused one never allows it, and only every component allowed makes it ELIGIBLE.
      yield* bind(variantOf(refusedSet.setVariantId), 'ALLOW', 'refused-set');
      yield* bind(variantOf(refusedSet.components[0].variant), 'ALLOW', 'refused-set-a');
      expect(yield* issue(setSelection(refusedSet, 1), '4'.repeat(64), true)).toEqual({ status: 'INDETERMINATE' });
      yield* bind(variantOf(refusedSet.components[1].variant), 'DENY', 'refused-set-b');
      // A refused component never makes the Set ELIGIBLE (the Set's evaluation currently states no INELIGIBLE here).
      expect(yield* issue(setSelection(refusedSet, 1), '5'.repeat(64), true)).not.toMatchObject({
        outcome: 'ELIGIBLE',
      });
      yield* bind(variantOf(allowedSet.setVariantId), 'ALLOW', 'allowed-set');
      yield* bind(variantOf(allowedSet.components[0].variant), 'ALLOW', 'allowed-set-a');
      yield* bind(variantOf(allowedSet.components[1].variant), 'ALLOW', 'allowed-set-b');
      expect(yield* issue(setSelection(allowedSet, 1), '6'.repeat(64), true)).toMatchObject({
        outcome: 'ELIGIBLE',
        status: 'ANSWERED',
      });

      // Catalog down: nothing is decided from stale or missing facts.
      outage.current = true;
      expect(yield* issue(variantSelection(variantId), '7'.repeat(64))).toEqual({ status: 'INDETERMINATE' });
      outage.current = false;

      // Customer Context's verification down: the context is not verified, so nothing is issued (UNAVAILABLE).
      outage.context = true;
      expect(yield* issue(variantSelection(variantId), '8'.repeat(64))).toEqual({ status: 'UNAVAILABLE' });
      outage.context = false;

      // Customer Context's memberships down: a Retail decision cannot be made from missing groups (INDETERMINATE).
      outage.memberships = true;
      expect(yield* issue(variantSelection(variantId), '9'.repeat(64))).toEqual({ status: 'INDETERMINATE' });
      outage.memberships = false;
    }),
  ),
);
