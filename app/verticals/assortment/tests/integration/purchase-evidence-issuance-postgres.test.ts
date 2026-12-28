import { randomUUID } from 'node:crypto';
import { issueAfterAdmission } from '../support/purchase-admission.ts';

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
import { AssortmentPurchaseEvidenceRefSchema } from '@app/assortment-contracts/purchase-evidence-wire';
import { TransactionAborted } from '@app/core-runtime/sdk';
import type { ForeignOwnerReaders } from '../../src/services/purchase-owner-snapshot.ts';

import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../shared/actions/policy-administration.ts';
import { AssortmentCatalogSelectionSchema } from '../../shared/domain/decision-contracts.ts';
import {
  AssortmentCatalogSelectionResolutionSchema,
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
/**
 * The Commerce Storefront API's own workload as the owner receives it (E29 D2): the managed storefront client's API key,
 * relayed by `commerce-storefront-api`, for a Guest and for a signed-in customer alike. Its Principal is not the holder.
 */
const clientPrincipalId = randomUUID();
const workloadScope = trustVerifiedGatewayPrincipalContext(
  {
    ...scope,
    authBindingId: randomUUID(),
    authContextRef: 'api-key:storefront-client',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    principalId: clientPrincipalId,
  },
  'c'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'test-build', principalId: clientPrincipalId },
);
/** The customer's own session on the same operation: never the first hop. */
const customerSessionScope = { ...scope, authMethod: 'session' } satisfies OperationalScope;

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
const otherVariantRef = ref('commerce.catalog', 'commerce.catalog.variant', randomUUID());
const profileRef = ref('commerce.customer-context', 'commerce.customer-context.retail-customer-profile', randomUUID());
const counterpartyRef = ref('party.registry', 'party.registry.counterparty', randomUUID());

const selectionOf = (variant: typeof variantRef) =>
  Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
    configuration: { kind: 'NONE' },
    productRef,
    variantKind: 'ATOMIC',
    variantRef: variant,
  });
const candidateDigest = 'a'.repeat(64);
const otherDigest = 'b'.repeat(64);
const contextRef = Schema.decodeUnknownSync(PurchasePurposeContextRefSchema)(`ccc:purchase:${'x'.repeat(40)}`);
const evidenceRefOf = Schema.decodeUnknownSync(AssortmentPurchaseEvidenceRefSchema);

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
const counterpartyHolder = {
  kind: 'PRINCIPAL',
  principalId,
  purchasingSubject: { counterpartyResourceId: counterpartyRef.resourceId, kind: 'COUNTERPARTY' },
} as const;
const guestHolder = {
  continuity: {
    guestEvidenceRef: `ccc:guest-evidence:${randomUUID()}`,
    guestSessionRef: `ccc:guest-session:${randomUUID()}`,
  },
  kind: 'GUEST',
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
  resolveSetComposition: () => Effect.fail(cannotVerify()),
});

const inTransactionOf =
  (ownerDatabase: TestDatabaseFromClient<typeof coreRelations>, transactionScope: OperationalScope) =>
  <Value, Failure>(body: (services: PurchaseEvidenceTransaction) => Effect.Effect<Value, Failure>) =>
    ownerDatabase
      .transaction((transaction) =>
        installOperationalScope(transaction, transactionScope, defineDatabaseIdentityEnrollment([])).pipe(
          Effect.flatMap((installed) => body({ scope: transactionScope, transaction: installed })),
        ),
      )
      .pipe(Effect.mapError(() => new TransactionAborted({ reason: 'database_unavailable' })));

const flowThrough = () =>
  Effect.scoped(
    Effect.gen(function* issueAndVerify() {
      const clients = yield* testDatabaseClients;
      const ownerDatabase = yield* makeTestDatabaseFromClient(clients.admin, coreRelations);
      const inTransaction = inTransactionOf(ownerDatabase, scope);
      const runScoped = <Value, Failure>(
        operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure>,
      ) => inTransaction(({ transaction }) => operation(transaction));
      const context = { current: ContextState.make('VERIFIED') };
      const owners = { classificationRevision: 'assignments:1;hierarchy:1', selectionKnown: true };
      const contextReads = { count: 0 };
      const verifyContext: PurchaseContextVerifier = (...asked) => {
        contextReads.count += 1;
        return verifierFor(context)(...asked);
      };
      const ports = (overrides: Partial<PurchaseEvidencePorts> = {}): PurchaseEvidencePorts => ({
        inTransaction: inTransactionOf(ownerDatabase, workloadScope),
        readers: readers(owners),
        scope: workloadScope,
        verifyContext,
        ...overrides,
      });
      const selection = selectionOf(variantRef);
      const issue = (claim: ReturnType<typeof claimOf>, overrides: Partial<PurchaseEvidencePorts> = {}) =>
        issueAfterAdmission({ claim, contextRef, selection }, ports(overrides));
      const verify = (
        evidenceRef: string,
        claim: ReturnType<typeof claimOf>,
        digest = claim.candidateDigest,
        overrides: Partial<PurchaseEvidencePorts> = {},
      ) =>
        verifyPurchaseEvidence(
          { candidateDigest: digest, claim, contextRef, evidenceRef: evidenceRefOf(evidenceRef) },
          ports(overrides),
        );

      // The shared PURCHASE ALLOW for exactly this Variant.
      const allowRule = Schema.decodeUnknownSync(CreateRulePayloadSchema)({
        effect: 'ALLOW',
        provenanceRef: 'purchase-evidence-postgres:allow',
        purpose: 'PURCHASE',
        reason: 'The Variant may be purchased',
        selector: { kind: 'VARIANT', variantRef },
        stableCode: `purchase-evidence.allow.${tenantId}`,
      });
      const created = yield* runScoped((transaction) =>
        assortmentPolicyPersistenceForScope(transaction, scope).createRule({
          ...allowRule,
          actionInvocationId: randomUUID(),
          actorPrincipalId: principalId,
          tenantId,
        }),
      );
      if (!('initialRuleRevisionId' in created)) {
        throw new Error('Expected a new Rule Revision');
      }
      const bindingInput = Schema.decodeUnknownSync(CreateApplicabilityBindingPayloadSchema)({
        audience: { kind: 'SHARED' },
        commercialScope: { channelRef, sellingLegalEntityRef },
        effectiveFrom: '2020-01-01T00:00:00.000Z',
        provenanceRef: 'purchase-evidence-postgres:bind-allow',
        reason: 'Make the ALLOW applicable',
        ruleRevisionRef: ruleRevisionRef(tenantId, created.initialRuleRevisionId, 1),
      });
      yield* runScoped((transaction) =>
        assortmentPolicyPersistenceForScope(transaction, scope).createBinding({
          ...bindingInput,
          actionInvocationId: randomUUID(),
          actorPrincipalId: principalId,
          legalEntityId,
          tenantId,
        }),
      );

      // Retail: issued, bound to the candidate, and verified CURRENT for a registered workload.
      const retailClaim = claimOf(retailHolder);
      const answered = yield* issue(retailClaim);
      if (answered.status !== 'ANSWERED') {
        throw new Error(`Expected an answered decision, got ${answered.status}`);
      }
      expect(answered).toMatchObject({ candidateDigest, outcome: 'ELIGIBLE', purpose: 'PURCHASE' });
      expect(answered.evidenceRef).toMatch(/^assortment:purchase:[0-9a-f-]{36}$/u);
      expect(yield* verify(answered.evidenceRef, retailClaim)).toMatchObject({
        outcome: 'ELIGIBLE',
        status: 'CURRENT',
        subject: { kind: 'RETAIL_PROFILE', profileRef: profileRef.resourceId },
      });

      // The evidence names the holder the verified context names, never the workload that asked, and another holder's
      // context for the same candidate is not that holder's evidence.
      expect(yield* verify(answered.evidenceRef, retailClaim)).toMatchObject({
        issuedTo: { kind: 'PRINCIPAL', principalId },
      });
      const strangerPrincipalId = randomUUID();
      const stranger = claimOf({ ...retailHolder, principalId: strangerPrincipalId });
      const strangerAnswer = yield* issue(stranger);
      expect(strangerAnswer.status).toBe('ANSWERED');
      if (strangerAnswer.status === 'ANSWERED') {
        expect(yield* verify(strangerAnswer.evidenceRef, stranger)).toMatchObject({
          issuedTo: { kind: 'PRINCIPAL', principalId: strangerPrincipalId },
        });
      }
      expect(yield* verify(answered.evidenceRef, stranger)).toEqual({ reason: 'SUBJECT', status: 'MISMATCH' });
      // A customer's own session is refused before the context is read, even for the holder's own claim.
      const readsBefore = contextReads.count;
      const sessionPorts = {
        inTransaction: inTransactionOf(ownerDatabase, customerSessionScope),
        scope: customerSessionScope,
      };
      expect(yield* issue(retailClaim, sessionPorts)).toEqual({ reason: 'CONTEXT_MISMATCH', status: 'REJECTED' });
      expect(yield* issue(claimOf(counterpartyHolder, '2'.repeat(64)), sessionPorts)).toEqual({
        reason: 'CONTEXT_MISMATCH',
        status: 'REJECTED',
      });
      expect(contextReads.count).toBe(readsBefore);
      // Another Storefront than the trusted one is refused on issue and on verify.
      const otherStorefront = Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
        ...retailClaim,
        scope: { ...retailClaim.scope, storefrontId: randomUUID() },
      });
      expect(yield* issue(otherStorefront)).toEqual({ reason: 'CONTEXT_MISMATCH', status: 'REJECTED' });
      expect(yield* verify(answered.evidenceRef, otherStorefront)).toEqual({ reason: 'CONTEXT', status: 'MISMATCH' });
      // Another context reference is another context digest: the issued evidence is not that one's.
      const otherContext = Schema.decodeUnknownSync(PurchasePurposeContextRefSchema)(`ccc:purchase:${'y'.repeat(40)}`);
      expect(
        yield* verifyPurchaseEvidence(
          {
            candidateDigest,
            claim: retailClaim,
            contextRef: otherContext,
            evidenceRef: evidenceRefOf(answered.evidenceRef),
          },
          ports(),
        ),
      ).toEqual({ reason: 'CONTEXT', status: 'MISMATCH' });
      // A Tenant that did not issue the reference cannot see the row: no answer, not a leak.
      const foreignTenant = randomUUID();
      const foreignScope = {
        ...scope,
        legalEntityId: randomUUID(),
        tenantId: foreignTenant,
      } satisfies OperationalScope;
      const foreignInTransaction = inTransactionOf(ownerDatabase, foreignScope);
      const otherTenantClaim = Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
        ...retailClaim,
        scope: { ...retailClaim.scope, sellingLegalEntityId: foreignScope.legalEntityId, tenantId: foreignTenant },
      });
      expect(
        yield* verify(answered.evidenceRef, otherTenantClaim, otherTenantClaim.candidateDigest, {
          inTransaction: foreignInTransaction,
          scope: foreignScope,
        }),
      ).toEqual({ reason: 'CANDIDATE', status: 'MISMATCH' });

      // A Counterparty is decided and verified for its own reference too.
      const counterpartyClaim = claimOf(counterpartyHolder, '1'.repeat(64));
      const counterpartyAnswer = yield* issue(counterpartyClaim);
      if (counterpartyAnswer.status !== 'ANSWERED') {
        throw new Error(`Expected an answered Counterparty decision, got ${counterpartyAnswer.status}`);
      }
      expect(yield* verify(counterpartyAnswer.evidenceRef, counterpartyClaim)).toMatchObject({
        issuedTo: { kind: 'PRINCIPAL', principalId },
        outcome: 'ELIGIBLE',
        status: 'CURRENT',
        subject: { counterpartyRef: counterpartyRef.resourceId, kind: 'COUNTERPARTY' },
      });

      // Another candidate, another operation or another subject never verifies the reference.
      expect(yield* verify(answered.evidenceRef, claimOf(retailHolder, otherDigest))).toEqual({
        reason: 'CANDIDATE',
        status: 'MISMATCH',
      });
      expect(yield* verify(answered.evidenceRef, claimOf(retailHolder, candidateDigest, 'READ'))).toEqual({
        reason: 'OPERATION',
        status: 'MISMATCH',
      });
      expect(yield* verify(answered.evidenceRef, claimOf(counterpartyHolder))).toEqual({
        reason: 'SUBJECT',
        status: 'MISMATCH',
      });
      // A reference this Tenant never issued is no answer.
      expect(yield* verify(`assortment:purchase:${randomUUID()}`, retailClaim)).toEqual({
        reason: 'CANDIDATE',
        status: 'MISMATCH',
      });

      // Customer Context refusing or failing the context ends the reference: nothing is stated.
      context.current = 'MISMATCH';
      expect(yield* verify(answered.evidenceRef, retailClaim)).toEqual({ reason: 'CONTEXT', status: 'MISMATCH' });
      expect(yield* issue(retailClaim)).toEqual({ reason: 'CONTEXT_MISMATCH', status: 'REJECTED' });
      context.current = 'NOT_AUTHORIZED';
      expect(yield* issue(retailClaim)).toEqual({ reason: 'CONTEXT_NOT_AUTHORIZED', status: 'REJECTED' });
      context.current = 'UNAVAILABLE';
      expect(yield* issue(retailClaim)).toEqual({ status: 'UNAVAILABLE' });
      expect(yield* verify(answered.evidenceRef, retailClaim)).toEqual({ status: 'UNAVAILABLE' });
      context.current = 'DOWN';
      expect(yield* issue(retailClaim)).toEqual({ status: 'UNAVAILABLE' });
      context.current = 'VERIFIED';

      // The claim of another Tenant or company is a mismatch before any owner is asked.
      const foreignClaim = Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
        ...claimOf(retailHolder),
        scope: { ...claimOf(retailHolder).scope, sellingLegalEntityId: randomUUID() },
      });
      expect(yield* issue(foreignClaim)).toEqual({ reason: 'CONTEXT_MISMATCH', status: 'REJECTED' });

      // Catalog's classification changing after the issue makes the evidence STALE, never CURRENT.
      owners.classificationRevision = 'assignments:2;hierarchy:1';
      // Only a rule of the CATEGORY kind rests on the classification, so this decision is unchanged.
      expect((yield* verify(answered.evidenceRef, retailClaim)).status).toBe('CURRENT');
      owners.classificationRevision = 'assignments:1;hierarchy:1';

      // An owner that cannot confirm the Selection leaves the decision INDETERMINATE and issues nothing.
      owners.selectionKnown = false;
      expect(yield* issue(claimOf(retailHolder, otherDigest))).toEqual({ status: 'INDETERMINATE' });
      expect(yield* verify(answered.evidenceRef, retailClaim)).toEqual({ status: 'UNAVAILABLE' });
      owners.selectionKnown = true;

      // A Guest is decided by its verified continuity alone.
      const guestClaim = claimOf(guestHolder, 'c'.repeat(64));
      expect(yield* issue(guestClaim)).toMatchObject({
        outcome: 'ELIGIBLE',
        status: 'ANSWERED',
      });
      // A Guest claim presented through a relayed customer session is not the operation's own holder.
      expect(yield* issue(claimOf(guestHolder, 'f'.repeat(64)), sessionPorts)).toEqual({
        reason: 'CONTEXT_MISMATCH',
        status: 'REJECTED',
      });

      // A DENY of the same Variant added afterwards ends the earlier evidence: it is STALE, and a new decision refuses.
      const denyRule = Schema.decodeUnknownSync(CreateRulePayloadSchema)({
        effect: 'DENY',
        provenanceRef: 'purchase-evidence-postgres:deny',
        purpose: 'PURCHASE',
        reason: 'The Variant may no longer be purchased',
        selector: { kind: 'VARIANT', variantRef },
        stableCode: `purchase-evidence.deny.${tenantId}`,
      });
      const denied = yield* runScoped((transaction) =>
        assortmentPolicyPersistenceForScope(transaction, scope).createRule({
          ...denyRule,
          actionInvocationId: randomUUID(),
          actorPrincipalId: principalId,
          tenantId,
        }),
      );
      if (!('initialRuleRevisionId' in denied)) {
        throw new Error('Expected a new DENY Rule Revision');
      }
      yield* runScoped((transaction) =>
        assortmentPolicyPersistenceForScope(transaction, scope).createBinding({
          ...Schema.decodeUnknownSync(Schema.toType(CreateApplicabilityBindingPayloadSchema))({
            ...bindingInput,
            provenanceRef: 'purchase-evidence-postgres:bind-deny',
            ruleRevisionRef: ruleRevisionRef(tenantId, denied.initialRuleRevisionId, 1),
          }),
          actionInvocationId: randomUUID(),
          actorPrincipalId: principalId,
          legalEntityId,
          tenantId,
        }),
      );
      expect(yield* verify(answered.evidenceRef, retailClaim)).toEqual({ status: 'STALE' });
      // Conflicting applicable rules are not a refusal and not an allow: nothing is issued.
      expect(yield* issue(claimOf(retailHolder, 'd'.repeat(64)))).toEqual({ status: 'INDETERMINATE' });

      // A known refusal is recorded and issued as INELIGIBLE, which is not an outage.
      const otherDeny = Schema.decodeUnknownSync(CreateRulePayloadSchema)({
        effect: 'DENY',
        provenanceRef: 'purchase-evidence-postgres:deny-other',
        purpose: 'PURCHASE',
        reason: 'The other Variant may not be purchased',
        selector: { kind: 'VARIANT', variantRef: otherVariantRef },
        stableCode: `purchase-evidence.deny-other.${tenantId}`,
      });
      const otherCreated = yield* runScoped((transaction) =>
        assortmentPolicyPersistenceForScope(transaction, scope).createRule({
          ...otherDeny,
          actionInvocationId: randomUUID(),
          actorPrincipalId: principalId,
          tenantId,
        }),
      );
      if (!('initialRuleRevisionId' in otherCreated)) {
        throw new Error('Expected a new DENY Rule Revision');
      }
      yield* runScoped((transaction) =>
        assortmentPolicyPersistenceForScope(transaction, scope).createBinding({
          ...Schema.decodeUnknownSync(Schema.toType(CreateApplicabilityBindingPayloadSchema))({
            ...bindingInput,
            provenanceRef: 'purchase-evidence-postgres:bind-deny-other',
            ruleRevisionRef: ruleRevisionRef(tenantId, otherCreated.initialRuleRevisionId, 1),
          }),
          actionInvocationId: randomUUID(),
          actorPrincipalId: principalId,
          legalEntityId,
          tenantId,
        }),
      );
      const refused = yield* issueAfterAdmission(
        {
          claim: claimOf(retailHolder, 'e'.repeat(64)),
          contextRef,
          selection: selectionOf(otherVariantRef),
        },
        ports(),
      );
      if (refused.status !== 'ANSWERED') {
        throw new Error(`Expected a recorded refusal, got ${refused.status}`);
      }
      expect(refused.outcome).toBe('INELIGIBLE');
      expect(yield* verify(refused.evidenceRef, claimOf(retailHolder, 'e'.repeat(64)))).toMatchObject({
        outcome: 'INELIGIBLE',
        status: 'CURRENT',
      });
    }),
  );

it.live('issues a candidate-bound PURCHASE evidence and verifies it for another workload, over real PostgreSQL', () =>
  flowThrough(),
);
