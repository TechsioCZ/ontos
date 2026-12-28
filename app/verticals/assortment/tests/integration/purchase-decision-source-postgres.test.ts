import { randomUUID } from 'node:crypto';

import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { CreateClosedAssortmentBoundaryPayloadSchema } from '../../shared/actions/boundary-administration.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../shared/actions/policy-administration.ts';
import {
  AssortmentCatalogSelectionSchema,
  AssortmentDecisionSubjectSchema,
  AssortmentTrustedCommerceContextSchema,
} from '../../shared/domain/decision-contracts.ts';
import { AssortmentPurchaseEvaluationRequestSchema } from '../../shared/domain/ports/decision-evaluation.ts';
import {
  AssortmentCatalogSelectionResolutionSchema,
  AssortmentCustomerGroupMembershipSetSchema,
  makeUnavailableAssortmentOwnerEvidencePort,
} from '../../shared/domain/ports/owner-evidence.ts';
import type { AssortmentOwnerEvidencePort } from '../../shared/domain/ports/owner-evidence.ts';
import { boundaryAdministrationPersistenceForScope } from '../../src/services/boundary-administration.service.ts';
import {
  assortmentDecisionEvaluationForScope,
  assortmentPurchaseEvidenceAnswerForScope,
} from '../../src/services/decision-evidence.repository.ts';
import {
  assortmentPolicyPersistenceForScope,
  ruleRevisionRef,
} from '../../src/services/policy-administration.service.ts';

const tenantId = randomUUID();
const legalEntityId = randomUUID();
const principalId = randomUUID();
const operationTime = '2030-02-01T00:00:00.000Z';
const scope = {
  authContextRef: `job:assortment-purchase-source:${randomUUID()}`,
  authMethod: 'system',
  correlationId: randomUUID(),
  legalEntityId,
  principalId,
  tenantId,
} satisfies OperationalScope;
const read = { correlationId: scope.correlationId, legalEntityId, principalId, tenantId };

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
const retail = Schema.decodeUnknownSync(Schema.toType(AssortmentDecisionSubjectSchema))({
  kind: 'IDENTIFIED',
  subject: { kind: 'RETAIL_CUSTOMER_PROFILE', profileRef },
});
const counterparty = Schema.decodeUnknownSync(Schema.toType(AssortmentDecisionSubjectSchema))({
  kind: 'IDENTIFIED',
  subject: { counterpartyRef, kind: 'COUNTERPARTY' },
});
const trustedContext = Schema.decodeUnknownSync(AssortmentTrustedCommerceContextSchema)({
  channelRef,
  operationTime,
  sellingLegalEntityRef,
  tenantId,
});

/** The foreign owners answer from fixtures; Assortment's own decision sets and evidence store are the real database. */
const owners = (): AssortmentOwnerEvidencePort => ({
  ...makeUnavailableAssortmentOwnerEvidencePort(),
  resolveCatalogSelection: ({ selection }) =>
    Effect.succeed(
      Schema.decodeUnknownSync(AssortmentCatalogSelectionResolutionSchema)({
        selection,
        source: {
          evidenceRef: ref('commerce.catalog', 'commerce.catalog.selection-evidence', 'selection-evidence'),
          ownerModuleId: 'commerce.catalog',
        },
      }),
    ),
  resolveCustomerGroupMemberships: ({ asOf }) =>
    Effect.succeed(
      Schema.decodeUnknownSync(AssortmentCustomerGroupMembershipSetSchema)({
        asOf: DateTime.formatIso(asOf),
        completeness: {
          predicate: 'all current customer-group memberships',
          proof: {
            evidenceRef: profileRef,
            ownerModuleId: 'commerce.customer-context',
          },
          scope: 'customer-context.memberships',
          state: 'COMPLETE',
        },
        items: [],
        profileRef,
      }),
    ),
  resolveSubject: ({ subject }) => Effect.succeed(subject),
  resolveTrustedCommerceContext: () => Effect.succeed(trustedContext),
});

const requestFor = (subject: typeof retail, variant: typeof variantRef) =>
  Schema.decodeUnknownSync(AssortmentPurchaseEvaluationRequestSchema)({
    constituent: { catalogSelection: selectionOf(variant), role: 'TOP_LEVEL' },
    decisionPurpose: 'PURCHASE',
    subject,
    trustedContextRef: ref('commerce.gateway', 'commerce.gateway.trusted-context', 'context-1'),
  });

it.live('decides PURCHASE over the real decision sets, stores and re-verifies its evidence, and isolates tenants', () =>
  Effect.scoped(
    Effect.gen(function* purchaseSourcePostgres() {
      const { admin: adminClient } = yield* testDatabaseClients;
      const ownerDatabase = yield* makeTestDatabaseFromClient(adminClient, coreRelations);
      const runScoped = <Value, Failure>(
        operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure>,
        as: OperationalScope = scope,
      ) =>
        ownerDatabase.transaction((transaction) =>
          Effect.gen(function* scopedOperation() {
            const scoped = yield* installOperationalScope(transaction, as, defineDatabaseIdentityEnrollment([]));
            return yield* operation(scoped);
          }),
        );
      const evaluate = (subject: typeof retail, variant: typeof variantRef) =>
        runScoped((transaction) =>
          assortmentDecisionEvaluationForScope(transaction, scope, owners()).evaluatePurchase(
            requestFor(subject, variant),
            read,
          ),
        );

      // A shared PURCHASE ALLOW for exactly this Variant.
      const allowRule = Schema.decodeUnknownSync(CreateRulePayloadSchema)({
        effect: 'ALLOW',
        provenanceRef: 'purchase-source-postgres:allow',
        purpose: 'PURCHASE',
        reason: 'The Variant may be purchased',
        selector: { kind: 'VARIANT', variantRef },
        stableCode: `purchase-source.allow.${tenantId}`,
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
        effectiveFrom: '2030-01-01T00:00:00.000Z',
        provenanceRef: 'purchase-source-postgres:bind-allow',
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

      // Retail: real Candidate reader and a real evidence insert inside the transaction.
      const eligible = yield* evaluate(retail, variantRef);
      expect(eligible.decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
      const [first] = eligible.consumerEvidence?.evaluatedConstituents ?? [];
      if (first === undefined || first.outcome !== 'ELIGIBLE') {
        throw new Error('Expected stored ELIGIBLE evidence');
      }
      const evidenceId = first.decisionEvidence.evidenceRef.resourceId;
      const answerOf = (id: string, as: OperationalScope = scope) =>
        runScoped((transaction) => assortmentPurchaseEvidenceAnswerForScope(transaction, as, owners())(id), as);
      expect(yield* answerOf(evidenceId)).toMatchObject({
        currentness: 'CURRENT',
        outcome: 'ELIGIBLE',
        purpose: 'PURCHASE',
        subject: { kind: 'RETAIL_PROFILE', profileRef: profileRef.resourceId },
      });

      // Another tenant never reads this evidence.
      const foreign = { ...scope, tenantId: randomUUID() } satisfies OperationalScope;
      expect(Result.isFailure(yield* Effect.result(answerOf(evidenceId, foreign)))).toBe(true);
      // Without the owners' evidence nothing is stated CURRENT.
      const failClosed = yield* Effect.result(
        runScoped((transaction) => assortmentPurchaseEvidenceAnswerForScope(transaction, scope)(evidenceId)),
      );
      expect(Result.isFailure(failClosed)).toBe(true);

      // A DENY of the same Variant added afterwards changes the Candidate set: the earlier evidence is STALE.
      const denyRule = Schema.decodeUnknownSync(CreateRulePayloadSchema)({
        effect: 'DENY',
        provenanceRef: 'purchase-source-postgres:deny',
        purpose: 'PURCHASE',
        reason: 'The Variant may no longer be purchased',
        selector: { kind: 'VARIANT', variantRef },
        stableCode: `purchase-source.deny.${tenantId}`,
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
            provenanceRef: 'purchase-source-postgres:bind-deny',
            ruleRevisionRef: ruleRevisionRef(tenantId, denied.initialRuleRevisionId, 1),
          }),
          actionInvocationId: randomUUID(),
          actorPrincipalId: principalId,
          legalEntityId,
          tenantId,
        }),
      );
      expect((yield* answerOf(evidenceId)).currentness).toBe('STALE');

      // Counterparty: a Closed Assortment Boundary that does not admit the Variant decides alone (BOUNDARY_EXCLUDED).
      const boundary = Schema.decodeUnknownSync(CreateClosedAssortmentBoundaryPayloadSchema)({
        admissionSet: { entries: [{ kind: 'VARIANT', variantRef: otherVariantRef }] },
        commercialScope: { channelRef, sellingLegalEntityRef },
        decisionPurpose: 'PURCHASE',
        effectiveFrom: '2030-01-01T00:00:00.000Z',
        provenanceRef: 'purchase-source-postgres:boundary',
        reason: 'The Counterparty may buy another Variant only',
        subject: { counterpartyRef, kind: 'COUNTERPARTY' },
      });
      yield* runScoped((transaction) =>
        boundaryAdministrationPersistenceForScope(transaction, scope).create({
          ...boundary,
          actionInvocationId: randomUUID(),
          actorPrincipalId: principalId,
          legalEntityId,
          tenantId,
        }),
      );
      const excluded = yield* evaluate(counterparty, variantRef);
      expect(excluded.decision).toEqual({
        outcome: 'INELIGIBLE',
        retryable: false,
        safeReasonCode: 'BOUNDARY_EXCLUDED',
      });
      const [boundaryOnly] = excluded.consumerEvidence?.evaluatedConstituents ?? [];
      if (boundaryOnly === undefined || boundaryOnly.outcome === 'INDETERMINATE') {
        throw new Error('Expected stored INELIGIBLE evidence');
      }
      expect(yield* answerOf(boundaryOnly.decisionEvidence.evidenceRef.resourceId)).toMatchObject({
        currentness: 'CURRENT',
        outcome: 'INELIGIBLE',
        subject: { counterpartyRef: counterpartyRef.resourceId, kind: 'COUNTERPARTY' },
      });
    }),
  ),
);
