import {
  SELECTION_STOCK_MEANING_ITEMS_MAXIMUM,
  SelectionStockMeaningItemSchema,
} from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type {
  SelectionStockMeaningAnswer,
  SelectionStockMeaningItem,
  SelectionStockMeaningRequest,
  SelectionStockMeaningResponse,
} from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { CatalogStockDemandSchema } from '@app/inventory/api/catalog-to-stock-binding-resolution';
import { Effect, Schema } from 'effect';

import type { AvailabilityCatalogOwner } from '../../shared/domain/availability-catalog-owner.ts';
import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilitySubject } from '../../shared/domain/availability-subject.ts';
import { ownerFailures } from './availability-owner-failures.ts';
import { mapAnswer, ok, outcomesForSet } from './availability-owner-set-call.ts';
import type { AskOwnerTogether } from './availability-owner-set-call.ts';

/** Catalog's published selection stock meaning of several exact Selections, Units and Quantities. */
export type AvailabilityCatalogRead = (
  request: SelectionStockMeaningRequest,
) => Effect.Effect<CallOutcome<SelectionStockMeaningResponse>>;

/** What Catalog itself says of one item, once it holds the Product and could read its facts. */
type StockMeaning = Exclude<SelectionStockMeaningAnswer, { readonly outcome: 'NOT_FOUND' | 'UNAVAILABLE' }>;

/** What Catalog says of the one Selection, Unit and Quantity an item names. */
export type AvailabilityStockMeaningRead = (
  item: SelectionStockMeaningItem,
) => Effect.Effect<CallOutcome<StockMeaning>>;

/* One item's answer reads as the outcome of a call that asked for that item alone. */
const meaningOutcome = (answer: SelectionStockMeaningAnswer): CallOutcome<StockMeaning> => {
  if (answer.outcome === 'NOT_FOUND') {
    return { _tag: 'NotFound', reason: 'Catalog holds no such Product' };
  }
  return answer.outcome === 'UNAVAILABLE'
    ? { _tag: 'Unavailable', reason: 'Catalog cannot establish the facts of the Selection now', retryable: true }
    : ok(answer);
};

/** The Selections of one set are put in one read; Catalog states the meaning of each on its own. */
export const stockMeaningsForSet = (readMeanings: AvailabilityCatalogRead) => {
  const ask: AskOwnerTogether<SelectionStockMeaningItem, StockMeaning> = (items) =>
    readMeanings({ items }).pipe(
      Effect.map((outcome) => mapAnswer(outcome, ({ answers }) => answers.map(meaningOutcome))),
    );
  return (items: readonly SelectionStockMeaningItem[]) =>
    // Catalog's read names nothing the items would have to share.
    outcomesForSet(items, { ask, askersMaximum: SELECTION_STOCK_MEANING_ITEMS_MAXIMUM, same: () => true });
};

const owner = 'CATALOG' as const;
const { answerOf, unverifiable } = ownerFailures(owner);

const decodeItem = Schema.decodeUnknownEffect(Schema.toType(SelectionStockMeaningItemSchema));
const decodeMeaning = Schema.decodeUnknownEffect(Schema.toType(CatalogStockDemandSchema.fields.exactSelectionMeaning));

/**
 * Commerce Catalog of one governed execution. It is asked again for every use, so an earlier answer never stands for a
 * later one, and Availability never derives a meaning from the Selection itself.
 */
export const availabilityCatalogOwnerService = (
  readMeaning: AvailabilityStockMeaningRead,
): AvailabilityCatalogOwner => {
  const ask = Effect.fn('AvailabilityCatalogOwner.ask')(function* ask({
    quantity,
    selection,
  }: AvailabilitySubject): Effect.fn.Return<StockMeaning, AvailabilityOwnerFailure> {
    const item = yield* decodeItem({ amount: quantity.amount, selection, unitRef: quantity.unitRef }).pipe(
      Effect.mapError(unverifiable),
    );
    const answer = yield* answerOf(yield* readMeaning(item));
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
