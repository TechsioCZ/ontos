import { randomUUID } from 'node:crypto';

import { PurchasePurposeContextRequestSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { verifyPurchasePurposeContextOperation } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import type { OperationalScope } from '@app/core-runtime';
import { CallForbiddenSchema, CallUnavailableSchema } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { DateTime, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { issuePurchaseEligibilityCalls } from '../../src/api/issue-purchase-eligibility.read.ts';
import { AssortmentCustomerGroupMembershipRequestSchema } from '../../shared/domain/ports/owner-evidence.ts';
import {
  customerContextMembershipReader,
  customerContextPurchaseContextVerifier,
} from '../../src/integrations/customer-context-purchase-owner-readers.ts';

const tenantId = randomUUID();
const legalEntityId = randomUUID();
const principalId = randomUUID();
const baseScope = {
  authContextRef: 'api-key:storefront-client',
  authMethod: 'api_key',
  correlationId: 'correlation-1',
  principalId,
  tenantId,
} satisfies OperationalScope;
const scopeOf = (legalEntity: string | null): OperationalScope =>
  legalEntity === null ? baseScope : { ...baseScope, legalEntityId: legalEntity };

const unavailable = CallUnavailableSchema.make({ reason: 'down', retryable: true });
const verifyOutcome = Schema.decodeUnknownSync(verifyPurchasePurposeContextOperation.response)({
  _tag: 'PURCHASE_CONTEXT_MISMATCH',
  reason: 'ACTOR_MISMATCH',
});

/** Customer Context answers its two declared calls as the test says, at the published-client boundary; Catalog is down. */
const contextAnswering = (
  purchaseContext: CallOutcome<typeof verifyOutcome>,
  legalEntity: string | null = legalEntityId,
) => {
  const down = Effect.succeed(unavailable);
  const standIn = makeExecutionStandIn(issuePurchaseEligibilityCalls, {
    answers: {
      classification: () => down,
      memberships: () => down,
      purchaseContext: () => Effect.succeed(purchaseContext),
      selectionAssessment: () => down,
      setComposition: () => down,
    },
    operationAt: DateTime.makeUnsafe('2030-01-01T00:00:00.000Z'),
    services: () => null,
  });
  return { call: standIn.call, scope: scopeOf(legalEntity) };
};

const claim = Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
  candidateDigest: 'a'.repeat(64),
  operation: 'PREPARE',
  purpose: 'PURCHASE',
  scope: {
    channelId: 'B2C',
    holder: {
      kind: 'PRINCIPAL',
      principalId,
      purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: randomUUID() },
    },
    marketId: randomUUID(),
    sellingLegalEntityId: legalEntityId,
    storefrontId: randomUUID(),
    tenantId,
  },
});
const contextRef = `ccc:purchase:${'x'.repeat(40)}`;

/*
 * Customer Context answers the verification of a context and the memberships of a profile; whatever else comes back
 * (unavailable, forbidden, not found, rejected) is no answer, and an owner that does not answer is never read as a
 * verified context or an empty membership set.
 */
it.effect('takes the outcome of Customer Context verbatim and fails closed on any other answer', () =>
  Effect.gen(function* verifier() {
    const outcome = yield* Schema.decodeUnknownEffect(verifyPurchasePurposeContextOperation.response)({
      _tag: 'PURCHASE_CONTEXT_MISMATCH',
      reason: 'ACTOR_MISMATCH',
    });
    expect(
      yield* customerContextPurchaseContextVerifier(contextAnswering({ _tag: 'Ok', value: outcome }))(
        claim,
        contextRef,
      ),
    ).toEqual(outcome);
    for (const failure of [
      CallUnavailableSchema.make({ reason: 'down', retryable: true }),
      CallForbiddenSchema.make({ reason: 'not admitted' }),
    ]) {
      const result = yield* customerContextPurchaseContextVerifier(contextAnswering(failure))(claim, contextRef).pipe(
        Effect.result,
      );
      expect(Result.isFailure(result)).toBe(true);
    }
  }),
);

const profileRef = {
  moduleId: 'commerce.customer-context',
  resourceId: randomUUID(),
  resourceType: 'commerce.customer-context.retail-customer-profile',
  tenantId,
};
const request = Schema.decodeUnknownSync(AssortmentCustomerGroupMembershipRequestSchema)({
  asOf: '2030-01-01T00:00:00.000Z',
  profileRef,
  tenantId,
});

/** The context Customer Context verifies again for the memberships of its holder (E29 Q2). */
const purchaseContext = {
  claim: Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
    candidateDigest: 'a'.repeat(64),
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder: {
        kind: 'PRINCIPAL',
        principalId: randomUUID(),
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: profileRef.resourceId },
      },
      marketId: randomUUID(),
      sellingLegalEntityId: randomUUID(),
      storefrontId: randomUUID(),
      tenantId,
    },
  }),
  contextRef: `ccc:purchase:${'x'.repeat(40)}`,
};

it.effect('reads no membership without a trusted company or an owner answer', () =>
  Effect.gen(function* memberships() {
    // Without a trusted company nothing is asked; with the owner down nothing is read as an empty set.
    for (const reader of [
      customerContextMembershipReader(contextAnswering(unavailable, null), purchaseContext),
      customerContextMembershipReader(contextAnswering(unavailable), purchaseContext),
    ]) {
      expect(Result.isFailure(yield* reader.resolveCustomerGroupMemberships(request).pipe(Effect.result))).toBe(true);
    }
  }),
);
