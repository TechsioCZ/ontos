import { selectionStockMeaningOperation } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { CatalogToStockBindingResolutionRequestSchema } from '@app/inventory/api/catalog-to-stock-binding-resolution';
import { Effect, Schema } from 'effect';

import type { AvailabilityCatalogOwner } from '../../shared/domain/availability-catalog-owner.ts';
import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilitySubject } from '../../shared/domain/availability-subject.ts';
import { ownerFailures } from './availability-owner-failures.ts';

type SelectionStockMeaningRequest = typeof selectionStockMeaningOperation.request.Type;
type SelectionStockMeaningResponse = typeof selectionStockMeaningOperation.response.Type;

/** Catalog's published selection stock meaning, for one exact Selection, Unit and Quantity. */
export type AvailabilityCatalogRead = (
  request: SelectionStockMeaningRequest,
) => Effect.Effect<CallOutcome<SelectionStockMeaningResponse>>;

const owner = 'CATALOG' as const;
const { answerOf, unverifiable } = ownerFailures(owner);

const decodeMeaning = Schema.decodeUnknownEffect(
  Schema.toType(CatalogToStockBindingResolutionRequestSchema.fields.demand.fields.exactSelectionMeaning),
);

/**
 * Commerce Catalog of one governed execution. It is asked again for every use, so an earlier answer never stands for a
 * later one, and Availability never derives a meaning from the Selection itself.
 */
export const availabilityCatalogOwnerService = (readMeaning: AvailabilityCatalogRead): AvailabilityCatalogOwner => {
  const ask = Effect.fn('AvailabilityCatalogOwner.ask')(function* ask({
    quantity,
    selection,
  }: AvailabilitySubject): Effect.fn.Return<SelectionStockMeaningResponse, AvailabilityOwnerFailure> {
    const request = yield* Schema.decodeUnknownEffect(Schema.toType(selectionStockMeaningOperation.request))({
      amount: quantity.amount,
      selection,
      unitRef: quantity.unitRef,
    }).pipe(Effect.mapError(unverifiable));
    const answer = yield* answerOf(yield* readMeaning(request));
    if (answer.outcome !== 'STATED') {
      // The decision stays INDETERMINATE and keeps why only here: Catalog's outcome kind, never an identifier.
      yield* Effect.logWarning('Catalog states no stock meaning', { outcome: answer.outcome });
    }
    return answer;
  });

  return {
    attest: Effect.fn('AvailabilityCatalogOwner.attest')(function* attest({ subject, useBoundary }) {
      const answer = yield* ask(subject);
      if (answer.outcome === 'UNVERIFIABLE') {
        return yield* unverifiable(answer.outcome);
      }
      if (answer.outcome !== 'STATED') {
        return { _tag: 'NOT_CURRENT' as const, reason: `CATALOG_${answer.outcome}` };
      }
      const exactSelectionMeaning = yield* decodeMeaning(answer.exactSelectionMeaning).pipe(
        Effect.mapError(unverifiable),
      );
      const materialEvidence = {
        businessAt: useBoundary.requiredAt,
        contractRef: 'commerce.catalog.api.selection-stock-meaning@1',
        evidenceRef: exactSelectionMeaning.id,
        invalidationConditions: ['CATALOG_SELECTION_CHANGED', 'CATALOG_UNIT_RULE_CHANGED'],
        observedAt: answer.assessedAt,
        owner,
        sourceRevisionRefs: answer.sourceRevisionRefs,
        validFrom: useBoundary.requiredAt,
      };
      return {
        _tag: 'CURRENT' as const,
        exactSelectionMeaning,
        materialEvidence:
          answer.validUntil === undefined ? materialEvidence : { ...materialEvidence, validUntil: answer.validUntil },
      };
    }),
    resolveStockMeaning: Effect.fn('AvailabilityCatalogOwner.resolveStockMeaning')(function* resolveStockMeaning({
      subject,
    }) {
      const answer = yield* ask(subject);
      if (answer.outcome !== 'STATED') {
        return yield* unverifiable(answer.outcome);
      }
      return yield* decodeMeaning(answer.exactSelectionMeaning).pipe(Effect.mapError(unverifiable));
    }),
  };
};
