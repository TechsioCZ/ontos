import {
  OrderTerminalNonCommitRequestSchema,
  OrderTerminalNonCommitSchema,
} from '@app/commerce-order-contracts/order-terminal-non-commit';
import type { OrderTerminalNonCommit } from '@app/commerce-order-contracts/order-terminal-non-commit';
import { executeOrderTerminalNonCommitWithAuthorization } from '@app/commerce-order-contracts/order-terminal-non-commit/client';
import { requireModuleOperation } from '@app/core-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect, Layer, Match, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { CommitmentOutcomePort, PaymentCommitmentOutcomeSchema } from '../ports/commitment-outcome-port.ts';
import type { PaymentCommitmentOutcomeService } from '../ports/commitment-outcome-port.ts';
import { ownerEvidenceUnavailable } from '../ports/owner-evidence-unavailable.ts';

type VerifyInput = Parameters<PaymentCommitmentOutcomeService['verifyTerminalNonCommit']>[0];

/** The refund Action asks Order only while this exact owner dependency is Current. */
export const commitmentOutcomeRequirement = 'payment.core.requirement.refund-terminal-non-commit' as const;

const unavailable = (reason: string, cause?: unknown) => {
  const failure = ownerEvidenceUnavailable('COMMITMENT_OUTCOME', reason);
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const isTerminalAnswer = Schema.is(OrderTerminalNonCommitSchema);
const decodeOutcome = Schema.decodeUnknownEffect(PaymentCommitmentOutcomeSchema);
const decodeTerminalQuery = Schema.decodeUnknownEffect(OrderTerminalNonCommitRequestSchema);

/**
 * Order's answer for exactly the asked Attempt, in Payment's own vocabulary. Any other answer, or one
 * about another Attempt, is unavailable evidence and never closure.
 */
const paymentCommitmentOutcomeOf = (input: VerifyInput, response: OrderTerminalNonCommit) => {
  if (!isTerminalAnswer(response) || response.attemptId !== input.attemptRef) {
    return Effect.fail(unavailable('Order did not answer for the exact requested Attempt'));
  }
  return Match.valueTags(response, {
    ORDER_NOT_COMMITTED_CLOSED: (closed) =>
      decodeOutcome({
        _tag: 'NOT_COMMITTED_CLOSED',
        attemptRef: closed.attemptId,
        terminalNonCommitEvidenceRef: closed.terminalNonCommitEvidenceRef,
      }),
    ORDER_TERMINAL_NON_COMMIT_NOT_ESTABLISHED: (open) =>
      decodeOutcome({ _tag: 'NOT_ESTABLISHED', attemptRef: open.attemptId, reason: open.reason }),
  }).pipe(Effect.mapError((cause) => unavailable('Order closure evidence does not fit the Payment contract', cause)));
};

/**
 * #2188: Payment asks the Order owner, as the calling operation's own verified actor, whether the exact
 * Attempt of this Payment's purchase is definitively closed without an Order. Payment never derives
 * closure from a timeout, a missing callback or an unavailable read.
 */
const makeGovernedCommitmentOutcome = Effect.fn('CommitmentOutcomeEvidence.makeGoverned')(function* makeGoverned() {
  const crypto = yield* SecureRandom.SecureRandom;
  const verifyTerminalNonCommit = Effect.fn('CommitmentOutcomeEvidence.verifyTerminalNonCommit')(function* verify(
    input: VerifyInput,
  ) {
    const { operationScope } = input;
    if (
      operationScope === undefined ||
      operationScope.tenantId !== input.scope.tenantId ||
      operationScope.legalEntityId !== input.scope.legalEntityId
    ) {
      return yield* unavailable('The trusted Payment operation scope is required to ask Order about the Attempt');
    }
    yield* requireModuleOperation(commitmentOutcomeRequirement).pipe(
      Effect.mapError((cause) => unavailable('The Current Order closure operation is unavailable', cause)),
    );
    const payload = yield* decodeTerminalQuery({
      terminalNonCommit: { attemptId: input.attemptRef, purchaseCorrelationId: input.purchaseCorrelationId },
    }).pipe(Effect.mapError((cause) => unavailable('The Attempt or purchase reference does not fit Order', cause)));
    const issued = yield* acquireDelegatedGatewayContext(
      {
        audience: 'commerce-order',
        callingAppId: 'payment',
        legalEntityScope: 'subject',
        requestCorrelation: operationScope.correlationId,
        subject: { _tag: 'Assertion', scope: operationScope },
      },
      crypto,
    ).pipe(Effect.mapError((cause) => unavailable('The Order delegation is unavailable', cause)));
    const response = yield* executeOrderTerminalNonCommitWithAuthorization(
      payload,
      issued.authorization,
      operationScope.correlationId,
      {
        baseUrl: issued.apiBaseUrl,
        compositionRevision: issued.compositionRevision,
      },
    ).pipe(Effect.mapError((cause) => unavailable('Order could not verify the terminal non-commit', cause)));
    return yield* paymentCommitmentOutcomeOf(input, response);
  });
  return { verifyTerminalNonCommit } satisfies PaymentCommitmentOutcomeService;
});

export const governedCommitmentOutcomeLive = Layer.effect(CommitmentOutcomePort, makeGovernedCommitmentOutcome());
