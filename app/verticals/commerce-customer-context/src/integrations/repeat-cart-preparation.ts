/**
 * The Cart preparation of a historical line in production (E29 #1976): the line is handed on as the Order states it.
 *
 * Judging a line against Current rules (Catalog's equivalence and Quantity Normalization, Assortment, Availability and
 * Pricing) belongs to the Cart's verification of the whole repeat, which the public request runs once with every owner.
 * Doing it here too would be a second, unsealed judgement from a module that cannot ask those owners as the customer.
 * The line therefore stays `REPEATABLE` with its historical selection; the Cart skips or keeps it with a reason.
 */
import { Effect } from 'effect';
import type { CartPreparationPort } from '../../shared/domain/history-ports.ts';

export const repeatCartPreparationLive: CartPreparationPort = {
  prepareLine: (_subject, line) =>
    Effect.succeed({
      catalogSelection: line.catalogSelection,
      requestedQuantity: line.requestedQuantity,
      sourceLineRef: line.sourceLineRef,
      status: 'REPEATABLE',
    }),
};
