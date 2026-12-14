import { Effect, Option, Schema } from 'effect';

import type { RetirePaymentTermPayload } from '../../shared/actions/retire-payment-term.ts';
import {
  PaymentTermAffectedUseAssessmentUnavailable,
  PaymentTermLifecycleConflict,
  PaymentTermNotFound,
  PaymentTermRevisionConflict,
} from '../../shared/domain/payment-term-errors.ts';
import type { PaymentTermRef } from '../../shared/resources/payment-term.ts';
import type { PaymentTermCatalogPersistence } from '../persistence/payment-term-catalog-persistence.ts';

const isPersistenceId = Schema.is(Schema.String.check(Schema.isUUID()));

export const paymentTermNotFound = (paymentTermRef: PaymentTermRef) =>
  new PaymentTermNotFound({
    code: 'payment_term_not_found',
    reason: `Payment Term ${paymentTermRef.resourceId} does not exist in the trusted scope`,
  });

/**
 * What a retirement must find in the Catalog before it may reserve or retire: the term at the expected revision,
 * and every identity that stands for it. The step before the transaction and the transaction itself both ask it.
 */
export const paymentTermRetirementBasis = Effect.fn('PaymentTermRetirement.basis')(function* retirementBasis(
  payload: RetirePaymentTermPayload,
  catalog: Pick<PaymentTermCatalogPersistence, 'getCurrent' | 'getHistory'>,
  tenantId: string,
) {
  const { paymentTermRef } = payload;
  if (paymentTermRef.tenantId !== tenantId || !isPersistenceId(paymentTermRef.resourceId)) {
    return yield* paymentTermNotFound(paymentTermRef);
  }
  const currentOption = yield* catalog.getCurrent(paymentTermRef.resourceId);
  if (Option.isNone(currentOption)) {
    return yield* paymentTermNotFound(paymentTermRef);
  }
  const current = currentOption.value;
  if (payload.effectiveAt < current.lifecycle.effectiveFrom) {
    return yield* new PaymentTermLifecycleConflict({
      code: 'payment_term_lifecycle_conflict',
      reason: 'Retirement cannot become effective before the Payment Term activation',
    });
  }
  if (current.metadataRevision !== payload.expectedMetadataRevision) {
    return yield* new PaymentTermRevisionConflict({
      actualRevision: current.metadataRevision,
      code: 'payment_term_revision_conflict',
      expectedRevision: payload.expectedMetadataRevision,
      reason: 'The Payment Term changed after the retirement was prepared',
    });
  }
  const historyOption = yield* catalog.getHistory(paymentTermRef.resourceId);
  if (Option.isNone(historyOption)) {
    return yield* new PaymentTermAffectedUseAssessmentUnavailable({
      code: 'payment_term_affected_use_assessment_unavailable',
      reason: 'Payment Term alias inventory is unavailable',
    });
  }
  const history = historyOption.value;
  if (history.aliases.some(({ aliasRef }) => aliasRef.resourceId === paymentTermRef.resourceId)) {
    return yield* new PaymentTermLifecycleConflict({
      code: 'payment_term_lifecycle_conflict',
      reason: 'A reconciled alias cannot be retired independently of its canonical Payment Term',
    });
  }
  const equivalentPaymentTermRefs = [
    ...new Map(
      [
        paymentTermRef,
        ...history.aliases.flatMap(({ aliasRef, canonicalRef }) =>
          canonicalRef.resourceId === paymentTermRef.resourceId ? [aliasRef] : [],
        ),
      ].map(
        (reference) =>
          [
            `${reference.tenantId}:${reference.moduleId}:${reference.resourceType}:${reference.resourceId}`,
            reference,
          ] as const,
      ),
    ).values(),
  ];
  if (equivalentPaymentTermRefs.length > 200) {
    return yield* new PaymentTermAffectedUseAssessmentUnavailable({
      code: 'payment_term_affected_use_assessment_unavailable',
      reason: 'The Payment Term alias inventory exceeds the safe atomic retirement batch size',
    });
  }
  return { current, equivalentPaymentTermRefs, history };
});

export type PaymentTermRetirementBasis = Effect.Success<ReturnType<typeof paymentTermRetirementBasis>>;
