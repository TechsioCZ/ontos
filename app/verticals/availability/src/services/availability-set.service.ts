import { AvailabilitySetResponseSchema } from '@app/availability-contracts/current-availability-values';
import type { AvailabilitySetRequest } from '@app/availability-contracts/current-availability-values';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';

import type { AvailabilityCurrentDecision } from '../../shared/domain/availability-currentness.ts';
import type { AvailabilityPurchasingContextOwner } from '../../shared/domain/availability-purchasing-context-owner.ts';
import { AvailabilitySubjectSchema } from '../../shared/domain/availability-subject.ts';
import { availabilitySetItem } from '../domain/availability-set-item.ts';
import { availabilityPublicContext } from './availability-consumer-contract.service.ts';
import { availabilityCurrentnessService } from './availability-currentness.service.ts';
import type { AvailabilitySetRounds } from './availability-set-rounds.ts';

const unavailable = (reason: string, cause?: unknown) => {
  const failure = new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

interface AvailabilitySetExecution {
  readonly purchasingContext: AvailabilityPurchasingContextOwner;
  readonly rounds: Pick<AvailabilitySetRounds, 'forItems'>;
}

/**
 * Answers a set of exact Selection and Unit questions from live owner facts in one read. Every item is asked for its
 * required amount, or one unit, INFORMATIONAL through the currentness pipeline, all items step by step together; no
 * answer is retained beyond this call.
 */
export const availabilitySetService = Effect.fn('availabilitySetService')(function* availabilitySetService(
  request: AvailabilitySetRequest,
  { purchasingContext, rounds }: AvailabilitySetExecution,
  scope: OperationalScope,
) {
  const resolved = yield* purchasingContext
    .resolve({ contextResolutionRef: request.contextResolutionRef, scope })
    .pipe(Effect.mapError((cause) => unavailable('The Commerce Purchasing Context cannot be verified', cause)));
  const verification = resolved.contextVerification;
  if (scope.trustedStorefrontId !== undefined && resolved.dimensions?.storefrontRef !== scope.trustedStorefrontId) {
    return yield* unavailable('The Commerce Purchasing Context belongs to another storefront');
  }
  if (
    verification.request.tenantId !== scope.tenantId ||
    verification.evidence.verifiedScope.legalEntityId !== scope.legalEntityId ||
    verification.request.purchasingContext.contextRef !== request.contextResolutionRef
  ) {
    return yield* unavailable('The Commerce Purchasing Context does not match the trusted scope');
  }
  const requiredAt = verification.request.operationTime;
  const answerItem = Effect.fn('availabilitySetService.answerItem')(function* answerItem(
    item: AvailabilitySetRequest['items'][number],
  ) {
    if (
      item.selection.productRef.tenantId !== scope.tenantId ||
      item.selection.variantRef.tenantId !== scope.tenantId ||
      item.unitRef.tenantId !== scope.tenantId
    ) {
      return availabilitySetItem(item, Option.none());
    }
    const decoded = yield* Schema.decodeUnknownEffect(Schema.toType(AvailabilitySubjectSchema))({
      purchasingContext: resolved,
      quantity: { amount: item.requiredAmount ?? '1', unitRef: item.unitRef },
      selection: item.selection,
    }).pipe(Effect.option);
    if (Option.isNone(decoded)) {
      return availabilitySetItem(item, Option.none());
    }
    const current = yield* availabilityCurrentnessService({
      evaluatedAt: requiredAt,
      representedInBundle: false,
      subject: decoded.value,
      useBoundary: { kind: 'INFORMATIONAL', requiredAt },
    }).pipe(
      Effect.map((value): Option.Option<AvailabilityCurrentDecision> => Option.some(value.currentDecision)),
      Effect.catchTags({
        AvailabilityOwnerEvidenceUnavailable: () => Effect.succeed(Option.none<AvailabilityCurrentDecision>()),
        AvailabilityOwnerEvidenceUnverifiable: () => Effect.succeed(Option.none<AvailabilityCurrentDecision>()),
      }),
      Effect.mapError((cause) => unavailable('The Availability answer cannot be established for this item', cause)),
    );
    return availabilitySetItem(item, current);
  });
  const items = yield* rounds.forItems(request.items, answerItem);
  return yield* Schema.decodeEffect(Schema.toType(AvailabilitySetResponseSchema))({
    evaluatedAt: requiredAt,
    items,
    purchasingContext: availabilityPublicContext(resolved),
  }).pipe(Effect.mapError((cause) => unavailable('The Availability set answer cannot be established', cause)));
});
