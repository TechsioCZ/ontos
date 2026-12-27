import { DirectSubmissionResponseSchema } from '@app/commerce-cart-finalization-contracts/direct-submission';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context/portal-auth/contracts';
import {
  OrderRecoveryRequestSchema,
  OrderTerminalNonCommitRequestSchema,
} from '../../shared/apis/order-commitment-state.ts';
import { FrozenOrderSubmissionSchema } from '../../shared/actions/receive-order-submission.ts';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { OrderCommitmentReadServices } from '../../src/api/order-commitment-read-support.ts';
import { orderCommitmentCalls, runCommitmentState } from '../../src/api/order-commitment-state.read.ts';
import { matchesRecovery } from '../../src/services/direct-order-persistence.ts';
import { directOrderInput, submissionFor } from '../support/direct-order.ts';
import { moduleActor, verifiedScope } from '../support/verified-gateway-scope.ts';

const storefrontId = '70000000-0000-4000-8000-000000000001';
const scope = verifiedScope({ trustedStorefrontId: storefrontId }, { actor: moduleActor('commerce-order') });
const cartId = '80000000-0000-4000-8000-000000000001';
const reference = '90000000-0000-4000-8000-000000000001';
const request = Schema.decodeUnknownSync(OrderRecoveryRequestSchema)({
  recovery: {
    cartRef: {
      moduleId: 'commerce.cart',
      resourceId: cartId,
      resourceType: 'commerce.cart.cart',
      tenantId: scope.tenantId,
    },
    contextRef: 'ccc:purchase:abcdefghijklmnopqrst',
    revision: 2,
    scope: {
      channelId: 'B2C',
      holder: { continuity: { guestEvidenceRef: 'GuestPurchaseContext-1', guestSessionRef: 'guest-1' }, kind: 'GUEST' },
      marketId: '70000000-0000-4000-8000-000000000002',
      sellingLegalEntityId: scope.legalEntityId,
      storefrontId,
      tenantId: scope.tenantId,
    },
    submissionRef: reference,
  },
});

it.effect('checks caller and holder before Cart, and never opens an Order transaction on missing evidence', () =>
  Effect.gen(function* test() {
    const owner = makeExecutionStandIn<OrderCommitmentReadServices, typeof orderCommitmentCalls>(orderCommitmentCalls, {
      answers: { directSubmission: () => Effect.succeed({ _tag: 'NotFound', reason: 'missing' }) },
      operationAt: DateTime.makeUnsafe(0),
      services: () => {
        throw new Error('unexpected transaction');
      },
    });
    const run = (subject: typeof scope, input = request) => runCommitmentState(input, { ...owner, scope: subject });
    const payment = verifiedScope({ trustedStorefrontId: storefrontId }, { actor: moduleActor('payment') });
    expect(yield* run(payment).pipe(Effect.flip)).toMatchObject({ code: 'read_handler_not_found' });
    const other = Schema.decodeUnknownSync(OrderRecoveryRequestSchema)({
      recovery: {
        ...request.recovery,
        scope: {
          ...request.recovery.scope,
          holder: {
            kind: 'PRINCIPAL',
            principalId: storefrontId,
            purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile' },
          },
        },
      },
    });
    expect((yield* run(scope, other)).result).toEqual({ status: 'UNKNOWN' });
    expect(owner.steps).toEqual([]);
    expect((yield* run(scope)).result).toEqual({ status: 'UNKNOWN' });
    expect(owner.steps).toMatchObject([{ kind: 'call', name: 'directSubmission' }]);
  }),
);

it.effect('requires the frozen holder, aliases, T and both exact revisions', () =>
  Effect.gen(function* test() {
    const { prepare } = yield* directOrderInput(scope);
    const { submission } = yield* submissionFor(prepare.bundle);
    const { intent } = submission;
    const cart = request.recovery.scope;
    const stored = yield* Schema.decodeUnknownEffect(Schema.toType(FrozenOrderSubmissionSchema))({
      ...submission,
      intent: {
        ...intent,
        cartId,
        channel: { ...intent.channel, id: cart.channelId },
        market: { ...intent.market, id: cart.marketId },
        storefrontId,
      },
      reviewId: reference,
    });
    const frozen = {
      closingRevision: { revision: intent.closedCartRevision, revisionId: stored.closingRevisionId },
      orderCommitmentTime: intent.orderCommitmentTime,
      reviewId: reference,
      sourceRevision: { revision: intent.cartRevision, revisionId: stored.sourceRevisionId },
      submissionId: intent.submissionId,
    };
    const evidence = {
      cartId,
      frozen,
      legalEntityId: cart.sellingLegalEntityId,
      reference,
      scope: cart,
      tenantId: cart.tenantId,
    };
    expect(matchesRecovery(stored, evidence)).toBe(true);
    for (const change of [
      { reviewId: 'other' },
      { submissionId: 'other' },
      { orderCommitmentTime: 'other' },
      { sourceRevision: { ...frozen.sourceRevision, revisionId: 'other' } },
      { closingRevision: { ...frozen.closingRevision, revisionId: 'other' } },
      { sourceRevision: { ...frozen.sourceRevision, revision: 8 } },
      { closingRevision: { ...frozen.closingRevision, revision: 9 } },
    ]) {
      expect(matchesRecovery(stored, { ...evidence, frozen: { ...frozen, ...change } })).toBe(false);
    }
    expect(
      matchesRecovery(stored, {
        ...evidence,
        scope: {
          ...cart,
          holder: {
            continuity: { guestEvidenceRef: 'GuestPurchaseContext-1', guestSessionRef: 'other' },
            kind: 'GUEST',
          },
        },
      }),
    ).toBe(false);
  }),
);

it.effect('calls Cart before the buyer lookup and releases only the original Order number', () =>
  Effect.gen(function* test() {
    const owner = makeExecutionStandIn<OrderCommitmentReadServices, typeof orderCommitmentCalls>(orderCommitmentCalls, {
      answers: {
        directSubmission: (payload) => {
          expect(payload).toEqual({ ...request.recovery, recoveryOnly: true });
          const value = Schema.decodeUnknownSync(DirectSubmissionResponseSchema)({
            cartRef: payload.cartRef,
            recoveryOnly: true,
            submission: {
              closingRevision: { revision: 3, revisionId: '90000000-0000-4000-8000-000000000004' },
              orderCommitmentTime: '2026-01-01T10:00:00.000Z',
              reviewId: reference,
              sourceRevision: { revision: 2, revisionId: '90000000-0000-4000-8000-000000000003' },
              submissionId: '90000000-0000-4000-8000-000000000002',
            },
          });
          return Effect.succeed({ _tag: 'Ok', value });
        },
      },
      operationAt: DateTime.makeUnsafe(0),
      services: () => ({
        load: () => Effect.die('unexpected load'),
        loadState: () => Effect.die('unexpected state'),
        recover: (evidence) => {
          expect(evidence.reference).toBe(reference);
          expect(evidence.frozen).not.toHaveProperty('choices');
          return Effect.succeed({ orderNumber: '0000000123', status: 'ACCEPTED' });
        },
        verifyBinding: () => Effect.die('unexpected verification'),
      }),
    });
    const result = yield* runCommitmentState(request, {
      ...owner,
      scope: verifiedScope({ trustedStorefrontId: storefrontId }, { actor: moduleActor('commerce-storefront-api') }),
    });
    expect(owner.steps).toMatchObject([{ kind: 'call', name: 'directSubmission' }, { kind: 'begin' }, { kind: 'end' }]);
    expect(result.result).toEqual({ orderNumber: '0000000123', status: 'ACCEPTED' });
  }),
);

it.effect('admits only own recovery for a first-hop Commerce session and denies all internal lookups', () =>
  Effect.gen(function* portalRecovery() {
    const customer = verifiedScope({
      authContextRef: 'better-auth-session:ontos.commerce.portal.better-auth.v1:recovery',
      authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'session',
      trustedStorefrontId: storefrontId,
    });
    const owner = makeExecutionStandIn<OrderCommitmentReadServices, typeof orderCommitmentCalls>(orderCommitmentCalls, {
      answers: { directSubmission: () => Effect.succeed({ _tag: 'NotFound', reason: 'missing' }) },
      operationAt: DateTime.makeUnsafe(0),
      services: () => {
        throw new Error('unexpected transaction');
      },
    });
    const runtime = { ...owner, scope: customer };
    const terminal = Schema.decodeUnknownSync(OrderTerminalNonCommitRequestSchema)({
      terminalNonCommit: { attemptId: 'attempt', purchaseCorrelationId: reference },
    });
    expect(yield* runCommitmentState(terminal, runtime).pipe(Effect.flip)).toMatchObject({
      code: 'read_handler_not_found',
    });
    expect((yield* runCommitmentState(request, runtime)).result).toEqual({ status: 'UNKNOWN' });
    const forBuyer = (principalId: string) =>
      Schema.decodeUnknownSync(OrderRecoveryRequestSchema)({
        recovery: {
          ...request.recovery,
          scope: {
            ...request.recovery.scope,
            holder: {
              kind: 'PRINCIPAL',
              principalId,
              purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile' },
            },
          },
        },
      });
    expect((yield* runCommitmentState(forBuyer(storefrontId), runtime)).result).toEqual({ status: 'UNKNOWN' });
    expect(owner.steps).toEqual([]);
    expect((yield* runCommitmentState(forBuyer(customer.principalId), runtime)).result).toEqual({ status: 'UNKNOWN' });
    expect(owner.steps).toMatchObject([{ kind: 'call', name: 'directSubmission' }]);
  }),
);
