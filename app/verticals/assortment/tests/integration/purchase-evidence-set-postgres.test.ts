import { randomUUID } from 'node:crypto';
import { issueAfterAdmission } from '../support/purchase-admission.ts';

import { asStorefrontWorkload } from '../support/storefront-workload-scope.ts';

import {
  PurchasePurposeContextOutcomeSchema,
  PurchasePurposeContextRefSchema,
  PurchasePurposeContextRequestSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { PurchasePurposeScope } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { cannotVerify } from '../../src/services/purchase-decision-source.ts';
import type { PurchaseContextVerifier } from '../../src/services/purchase-context-owner-evidence.ts';
import { verifyPurchaseEvidence } from '../../src/services/purchase-evidence-issuance.service.ts';
import type {
  PurchaseEvidencePorts,
  PurchaseEvidenceTransaction,
} from '../../src/services/purchase-evidence-issuance.service.ts';
import { TransactionAborted } from '@app/core-runtime/sdk';
import type { ForeignOwnerReaders } from '../../src/services/purchase-owner-snapshot.ts';

import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../shared/actions/policy-administration.ts';
import {
  AssortmentCatalogSelectionSchema,
  AssortmentPurchaseConstituentSchema,
  CatalogSetCompositionRevisionReferenceSchema,
} from '../../shared/domain/decision-contracts.ts';
import {
  AssortmentCatalogSelectionResolutionSchema,
  AssortmentSetCompositionResolutionSchema,
  AssortmentCategoryClassificationSchema,
  AssortmentCustomerGroupMembershipSetSchema,
} from '../../shared/domain/ports/owner-evidence.ts';
import {
  assortmentPolicyPersistenceForScope,
  ruleRevisionRef,
} from '../../src/services/policy-administration.service.ts';

const tenantId = randomUUID();
const legalEntityId = randomUUID();
const principalId = randomUUID();
const storefrontId = randomUUID();
const scope = {
  authContextRef: `job:assortment-purchase-source:${randomUUID()}`,
  authMethod: 'system',
  correlationId: randomUUID(),
  legalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: storefrontId,
} satisfies OperationalScope;

const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const channelRef = ref('commerce.channel', 'commerce.channel.channel', 'B2C');
const sellingLegalEntityRef = ref('party.registry', 'party.registry.legal-entity', legalEntityId);
const productRef = ref('commerce.catalog', 'commerce.catalog.product', randomUUID());
const variantRef = ref('commerce.catalog', 'commerce.catalog.variant', randomUUID());
const profileRef = ref('commerce.customer-context', 'commerce.customer-context.retail-customer-profile', randomUUID());
const setVariantRef = ref('commerce.catalog', 'commerce.catalog.variant', randomUUID());
const componentVariantA = ref('commerce.catalog', 'commerce.catalog.variant', randomUUID());
const componentVariantB = ref('commerce.catalog', 'commerce.catalog.variant', randomUUID());
const compositionRevision = Schema.decodeUnknownSync(CatalogSetCompositionRevisionReferenceSchema)({
  ownerModuleId: 'commerce.catalog',
  revision: 'composition-r1',
  sourceRef: ref('commerce.catalog', 'commerce.catalog.set-composition-revision', 'composition-r1'),
});
const componentOf = (variant: typeof variantRef) =>
  Schema.decodeUnknownSync(AssortmentPurchaseConstituentSchema)({
    catalogSelection: { configuration: { kind: 'NONE' }, productRef, variantKind: 'ATOMIC', variantRef: variant },
    role: 'REQUIRED_COMPONENT',
  });
const componentA = componentOf(componentVariantA);
const componentB = componentOf(componentVariantB);
const setSelection = Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
  configuration: { kind: 'NONE' },
  productRef,
  setCompositionRevision: compositionRevision,
  variantKind: 'SET',
  variantRef: setVariantRef,
});

const candidateDigest = 'a'.repeat(64);
const contextRef = Schema.decodeUnknownSync(PurchasePurposeContextRefSchema)(`ccc:purchase:${'x'.repeat(40)}`);
const claimOf = (
  holder: PurchasePurposeScope['holder'],
  digest = candidateDigest,
  operation: 'READ' | 'PREPARE' = 'PREPARE',
) =>
  Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
    candidateDigest: digest,
    operation,
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder,
      marketId: randomUUID(),
      sellingLegalEntityId: legalEntityId,
      storefrontId,
      tenantId,
    },
  });
const retailHolder = {
  kind: 'PRINCIPAL',
  principalId,
  purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: profileRef.resourceId },
} as const;
const ContextState = Schema.Literals(['DOWN', 'MISMATCH', 'NOT_AUTHORIZED', 'UNAVAILABLE', 'VERIFIED']);

/** Customer Context verifies exactly the claim it is given, for as long as the test says so. */
const verifierFor =
  (state: { current: typeof ContextState.Type }): PurchaseContextVerifier =>
  (claim) => {
    if (state.current === 'DOWN') {
      return Effect.fail(cannotVerify());
    }
    const { holder } = claim.scope;
    const subjectAuthority =
      holder.kind === 'GUEST'
        ? { guestSessionRef: holder.continuity.guestSessionRef, kind: 'GUEST', revision: 1 }
        : {
            kind: 'PROFILE',
            permission: 'cart.prepare',
            principalId: holder.principalId,
            subjectResourceId:
              holder.purchasingSubject.kind === 'RETAIL_PROFILE'
                ? holder.purchasingSubject.profileResourceId
                : holder.purchasingSubject.counterpartyResourceId,
          };
    const outcomes = {
      MISMATCH: { _tag: 'PURCHASE_CONTEXT_MISMATCH', reason: 'ACTOR_MISMATCH' },
      NOT_AUTHORIZED: { _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED', reason: 'PERMISSION_NOT_HELD' },
      UNAVAILABLE: { _tag: 'PURCHASE_CONTEXT_UNAVAILABLE', reason: 'OWNER_UNAVAILABLE', retryable: true },
      VERIFIED: {
        _tag: 'PURCHASE_CONTEXT_VERIFIED',
        evidence: {
          candidateDigest: claim.candidateDigest,
          contextRef,
          contextRevision: 'purchase-purpose.v1',
          currentness: {
            evaluatedAt: '2030-02-01T00:00:00.000Z',
            validFrom: '2030-02-01T00:00:00.000Z',
            validTo: '2099-02-01T00:05:00.000Z',
          },
          operation: claim.operation,
          purpose: claim.purpose,
          scope: claim.scope,
          subjectAuthority,
        },
      },
    } as const;
    return Effect.succeed(Schema.decodeUnknownSync(PurchasePurposeContextOutcomeSchema)(outcomes[state.current]));
  };

const classificationOf = (revision: string) =>
  Schema.decodeUnknownSync(Schema.toType(AssortmentCategoryClassificationSchema))({
    ancestries: [],
    classifications: [],
    completeness: {
      predicate: 'all current product category classifications',
      proof: {
        evidenceRef: productRef,
        ownerModuleId: 'commerce.catalog',
        sourceRevision: { ownerModuleId: 'commerce.catalog', revision, sourceRef: productRef },
      },
      scope: 'catalog.product-classification',
      state: 'COMPLETE',
    },
    currentness: [
      {
        factRef: productRef,
        proof: {
          evidenceRef: productRef,
          ownerModuleId: 'commerce.catalog',
          sourceRevision: { ownerModuleId: 'commerce.catalog', revision, sourceRef: productRef },
        },
        state: 'CURRENT',
      },
    ],
    productRef,
  });

const membershipsOf = (asOf: DateTime.Utc) =>
  Schema.decodeUnknownSync(AssortmentCustomerGroupMembershipSetSchema)({
    asOf: DateTime.formatIso(asOf),
    completeness: {
      predicate: 'all current customer-group memberships',
      proof: { evidenceRef: profileRef, ownerModuleId: 'commerce.customer-context' },
      scope: 'customer-context.memberships',
      state: 'COMPLETE',
    },
    items: [],
    profileRef,
  });

/** Catalog and Customer Context answer from fixtures; Assortment's decision sets, evidence and bindings are real. */
const readers = (state: { classificationRevision: string; selectionKnown: boolean }): ForeignOwnerReaders => ({
  resolveCatalogSelection: ({ selection }) =>
    state.selectionKnown
      ? Effect.succeed(
          Schema.decodeUnknownSync(AssortmentCatalogSelectionResolutionSchema)({
            selection,
            source: {
              evidenceRef: ref('commerce.catalog', 'commerce.catalog.selection-evidence', 'selection-evidence'),
              ownerModuleId: 'commerce.catalog',
            },
          }),
        )
      : Effect.fail(cannotVerify()),
  resolveCategoryClassification: () => Effect.succeed(classificationOf(state.classificationRevision)),
  resolveCustomerGroupMemberships: ({ asOf }) => Effect.succeed(membershipsOf(asOf)),
  resolveSetComposition: ({ selection }) =>
    selection.variantKind === 'SET'
      ? Effect.succeed(
          Schema.decodeUnknownSync(AssortmentSetCompositionResolutionSchema)({
            composition: {
              requiredComponents: [componentA, componentB],
              setCompositionRevision: selection.setCompositionRevision,
            },
            source: {
              evidenceRef: ref('commerce.catalog', 'commerce.catalog.set-composition-evidence', 'composition-evidence'),
              ownerModuleId: 'commerce.catalog',
              sourceRevision: compositionRevision,
            },
          }),
        )
      : Effect.fail(cannotVerify()),
});

const ruleFor = (variant: typeof variantRef, effect: 'ALLOW' | 'DENY', name: string) =>
  Schema.decodeUnknownSync(CreateRulePayloadSchema)({
    effect,
    provenanceRef: `purchase-evidence-set:${name}`,
    purpose: 'PURCHASE',
    reason: `The ${name} Variant`,
    selector: { kind: 'VARIANT', variantRef: variant },
    stableCode: `purchase-evidence-set.${name}.${tenantId}`,
  });

type OwnerDatabase = Effect.Success<ReturnType<typeof makeTestDatabaseFromClient<typeof coreRelations>>>;
/** One scoped transaction of the owner's request login, as the Read runs its own. */
const inTransactionOf =
  (ownerDatabase: OwnerDatabase) =>
  <Value, Failure>(body: (services: PurchaseEvidenceTransaction) => Effect.Effect<Value, Failure>) =>
    ownerDatabase
      .transaction((transaction) =>
        Effect.gen(function* scoped() {
          const installed = yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
          return yield* body({ scope, transaction: installed });
        }),
      )
      .pipe(Effect.mapError(() => new TransactionAborted({ reason: 'database_unavailable' })));

/** The real Assortment decision sets, evidence and bindings over PostgreSQL, with the foreign owners' readers given. */
const setFixture = (setReaders: ForeignOwnerReaders) =>
  Effect.gen(function* fixture() {
    const { admin: adminClient } = yield* testDatabaseClients;
    const ownerDatabase = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
    const inTransaction = inTransactionOf(ownerDatabase);
    const runScoped = <Value, Failure>(
      operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure>,
    ) => inTransaction(({ transaction }) => operation(transaction));
    const context = { current: ContextState.make('VERIFIED') };
    const ports: PurchaseEvidencePorts = {
      inTransaction,
      readers: setReaders,
      scope: asStorefrontWorkload(scope),
      verifyContext: verifierFor(context),
    };
    const bind = Effect.fn('bind')(function* bind(variant: typeof variantRef, effect: 'ALLOW' | 'DENY', name: string) {
      const created = yield* runScoped((transaction) =>
        assortmentPolicyPersistenceForScope(transaction, scope).createRule({
          ...ruleFor(variant, effect, name),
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
            provenanceRef: `purchase-evidence-set:bind-${name}`,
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
    return { bind, ports };
  });

it.live('issues and verifies a Set only from every required component, over real PostgreSQL', () =>
  Effect.scoped(
    Effect.gen(function* setEvidence() {
      const { bind, ports } = yield* setFixture(
        readers({ classificationRevision: 'assignments:1;hierarchy:1', selectionKnown: true }),
      );
      const claim = claimOf(retailHolder, 'f'.repeat(64));
      const issue = () =>
        issueAfterAdmission(
          {
            claim,
            contextRef,
            selection: setSelection,
            setComposition: {
              requiredComponents: [componentA, componentB],
              setCompositionRevision: compositionRevision,
            },
          },
          ports,
        );

      // the Set and one component allowed, the other component without any rule: undecided, so nothing is issued
      yield* bind(setVariantRef, 'ALLOW', 'set');
      yield* bind(componentVariantA, 'ALLOW', 'a');
      expect(yield* issue()).toEqual({ status: 'INDETERMINATE' });

      // every required component allowed: the Set is ELIGIBLE, verified through the Set and each of its components
      yield* bind(componentVariantB, 'ALLOW', 'b');
      const eligible = yield* issue();
      if (eligible.status !== 'ANSWERED') {
        throw new Error(`Expected an answered Set decision, got ${eligible.status}`);
      }
      expect(eligible.outcome).toBe('ELIGIBLE');
      const verified = yield* verifyPurchaseEvidence(
        { candidateDigest: claim.candidateDigest, claim, contextRef, evidenceRef: eligible.evidenceRef },
        ports,
      );
      expect(verified).toMatchObject({ outcome: 'ELIGIBLE', status: 'CURRENT' });

      // a required component denied afterwards ends the Set's evidence: it is STALE, never CURRENT
      yield* bind(componentVariantB, 'DENY', 'b-deny');
      expect(
        yield* verifyPurchaseEvidence(
          { candidateDigest: claim.candidateDigest, claim, contextRef, evidenceRef: eligible.evidenceRef },
          ports,
        ),
      ).toEqual({ status: 'STALE' });
    }),
  ),
);

const refusedSetVariant = ref('commerce.catalog', 'commerce.catalog.variant', randomUUID());
const refusedVariantA = ref('commerce.catalog', 'commerce.catalog.variant', randomUUID());
const refusedVariantB = ref('commerce.catalog', 'commerce.catalog.variant', randomUUID());
const refusedA = componentOf(refusedVariantA);
const refusedB = componentOf(refusedVariantB);

it.live('decides a Set INELIGIBLE from one refused component whatever the undecided ones, over real PostgreSQL', () =>
  Effect.scoped(
    Effect.gen(function* setEvidence() {
      const { bind, ports } = yield* setFixture({
        ...readers({ classificationRevision: 'assignments:1;hierarchy:1', selectionKnown: true }),
        resolveSetComposition: ({ selection }) =>
          selection.variantKind === 'SET'
            ? Effect.succeed(
                Schema.decodeUnknownSync(AssortmentSetCompositionResolutionSchema)({
                  composition: {
                    requiredComponents: [refusedA, refusedB],
                    setCompositionRevision: selection.setCompositionRevision,
                  },
                  source: {
                    evidenceRef: ref(
                      'commerce.catalog',
                      'commerce.catalog.set-composition-evidence',
                      'composition-evidence',
                    ),
                    ownerModuleId: 'commerce.catalog',
                    sourceRevision: compositionRevision,
                  },
                }),
              )
            : Effect.fail(cannotVerify()),
      });
      const claim = claimOf(retailHolder, 'e'.repeat(64));
      const refusedSet = Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
        ...Schema.encodeSync(AssortmentCatalogSelectionSchema)(setSelection),
        variantRef: refusedSetVariant,
      });
      const issue = () =>
        issueAfterAdmission(
          {
            claim,
            contextRef,
            selection: refusedSet,
            setComposition: {
              requiredComponents: [refusedA, refusedB],
              setCompositionRevision: compositionRevision,
            },
          },
          ports,
        );

      // nothing decided: undecided, never a default
      expect(yield* issue()).toEqual({ status: 'INDETERMINATE' });

      // only the second component is refused; the Set's own decision and the first component are undecided: the owner's
      // conjunction is INELIGIBLE, as the domain resolver composes it, and it is issued and verified as the Set it was for
      yield* bind(refusedVariantB, 'DENY', 'refused-b');
      const refused = yield* issue();
      if (refused.status !== 'ANSWERED') {
        throw new Error(`Expected a refused Set to be answered, got ${refused.status}`);
      }
      expect(refused.outcome).toBe('INELIGIBLE');
      const verified = yield* verifyPurchaseEvidence(
        { candidateDigest: claim.candidateDigest, claim, contextRef, evidenceRef: refused.evidenceRef },
        ports,
      );
      expect(verified).toMatchObject({ outcome: 'INELIGIBLE', selection: refusedSet, status: 'CURRENT' });
    }),
  ),
);
