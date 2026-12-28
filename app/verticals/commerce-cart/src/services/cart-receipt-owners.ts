/**
 * The owners a candidate is judged with when the caller presented a candidate receipt (E29 AD-1, ADR-0041): the sealed
 * answers of a receipt that opens for exactly this scope, candidate, context and moment, or every owner unavailable when
 * it does not. One rule serves every Cart operation that states a candidate: the writes, the current read and the reads
 * of a held historical revision.
 */
import { Effect, Option } from 'effect';
import { cartCandidateReceiptKey, openCartCandidateReceipt, receiptOwnerPorts } from './cart-candidate-receipt.ts';
import type { CartCandidateAnswers } from './cart-candidate-receipt.ts';
import type { HistoricalSelectionPort } from './cart-handoff-ports.ts';
import { receiptHistoricalPort } from './cart-historical-selection-port.ts';
import { unavailableOwnerPorts } from './cart-owner-ports.ts';
import type { CartOwnerPortSet } from './cart-owner-ports.ts';

interface ReceiptPresentationInput {
  readonly candidateReceipt?: string | undefined;
  readonly contextRef: string;
  readonly digest: string;
  readonly operation: 'PREPARE' | 'READ';
  readonly scope: {
    readonly sellingLegalEntityId: string;
    readonly storefrontId: string;
    readonly tenantId: string;
  };
}

/** The sealed answers of a presented receipt, or none when it is absent or does not open for exactly this candidate. */
export const openedAnswers = Effect.fn('cartReceiptOwners.answers')(function* answersOf(
  input: ReceiptPresentationInput,
) {
  const { candidateReceipt } = input;
  if (candidateReceipt === undefined) {
    return Option.none<CartCandidateAnswers>();
  }
  return yield* cartCandidateReceiptKey.pipe(
    Effect.flatMap((key) =>
      openCartCandidateReceipt(
        key,
        {
          sellingLegalEntityId: input.scope.sellingLegalEntityId,
          storefrontId: input.scope.storefrontId,
          tenantId: input.scope.tenantId,
        },
        { contextRef: input.contextRef, digest: input.digest, operation: input.operation, receipt: candidateReceipt },
      ),
    ),
    Effect.orElseSucceed(() => Option.none<CartCandidateAnswers>()),
  );
});

export const ownersFromReceipt = Effect.fn('cartReceiptOwners.open')(function* resolveOwners(
  fallback: CartOwnerPortSet,
  input: ReceiptPresentationInput,
) {
  if (input.candidateReceipt === undefined) {
    return fallback;
  }
  const opened = yield* openedAnswers(input);
  return Option.isSome(opened) ? receiptOwnerPorts(opened.value) : unavailableOwnerPorts;
});

/**
 * How a Repeat Order resolves the Catalog equivalence of its lines: from the answers a valid receipt sealed, and from
 * nothing else; a receipt that holds none (or none for a line) leaves the line to the fallback, which fails closed
 * unless a deployment installs a port.
 */
export const historicalFromReceipt = Effect.fn('cartReceiptOwners.historical')(function* resolveHistorical(
  fallback: HistoricalSelectionPort,
  input: ReceiptPresentationInput,
) {
  const opened = yield* openedAnswers(input);
  return Option.isSome(opened) && opened.value.historical !== undefined
    ? receiptHistoricalPort(opened.value.historical)
    : fallback;
});
