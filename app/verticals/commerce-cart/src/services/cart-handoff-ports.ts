/**
 * The typed ports of the Cart's handoffs and lifecycle that wait for an owner (E29 #1934, #1976, #1978, #1992, #1995,
 * #1996).
 *
 * Each port is one foreign owner's public operation, seen from the Cart. Where that operation or its admission does not
 * exist yet, the port answers `UNAVAILABLE`, which fails closed: it is never a positive answer, never a mock pass, and
 * it is replaced only by a layer over the owner's real operation. A port never reads a foreign table.
 */
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import type { CartHandoffPurpose, CommitmentEvidenceAnswer } from '@app/commerce-cart-contracts/domain/cart-handoff';
import type { CartRetentionAnswer } from '@app/commerce-cart-contracts/domain/cart-lifecycle';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { RepeatHistoricalLine, RepeatRecordRef } from '@app/commerce-cart-contracts/domain/cart-repeat';
import type { CartRef } from '@app/commerce-cart-contracts/resources/cart';
import { Context, Effect } from 'effect';
import type { SecureRandom } from 'effect/crypto';

const unavailable = Effect.succeed({ status: 'UNAVAILABLE' } as const);

/**
 * Privacy's RetentionDispositionAuthority (#1781, O16): the Disposition Decision for the record content scopes of one
 * CLOSED Cart. Its production wiring is `RetentionDispositionAuthorityUnavailableLive`, so every answer is
 * `UNAVAILABLE`, every destructive measure stays blocked and no erasure is claimed.
 */
export interface CartRetentionPort {
  readonly evaluate: (input: {
    readonly cartRef: CartRef;
    readonly closedAt: string;
  }) => Effect.Effect<CartRetentionAnswer>;
}
export const unavailableCartRetentionPort: CartRetentionPort = { evaluate: () => unavailable };

/**
 * The recipient's authority for one handoff purpose (Delivery Offer, Checkout, Order commitment): the public contract
 * that proves a consumer, a purpose and the exact Commerce Purchasing Context. No Delivery, Checkout or Order owner
 * publishes such an operation yet (E30 #343, E33 #2152, E34 #1935); the handoff service binds the customer's own first
 * hop to Customer Context's verification of the presented context instead, and a caller-supplied port overrides it.
 * This default is the port of a service that supplies none: unavailable, so no handoff is released.
 */
export interface HandoffRecipientPort {
  readonly verify: (input: {
    readonly cartRef: CartRef;
    readonly contextRef: string;
    readonly purpose: CartHandoffPurpose;
    readonly revision: number;
    readonly scope: CartScope;
  }) => Effect.Effect<{ readonly status: 'AUTHORIZED' | 'DENIED' | 'UNAVAILABLE' }, never, SecureRandom.SecureRandom>;
}
export const unavailableHandoffRecipientPort: HandoffRecipientPort = { verify: () => unavailable };

/**
 * The single Commerce producer of Order commitment evidence (#1935) for the existing Inventory acceptance port (#1286).
 * Until it exists the Cart has no evidence to refer to and offers none.
 */
export interface CommitmentEvidencePort {
  readonly issue: (input: {
    readonly cartRef: CartRef;
    /** The purchasing context the customer holds for this exact revision; the producer verifies it, the Cart never does. */
    readonly contextRef: string;
    readonly revision: number;
    readonly scope: CartScope;
    readonly submissionRef: string;
  }) => Effect.Effect<CommitmentEvidenceAnswer>;
}
export const unavailableCommitmentEvidencePort: CommitmentEvidencePort = { issue: () => unavailable };

/**
 * Catalog's equivalence of one historical selection (package content, Set composition and configuration revisions of
 * #479) with a purchasable native selection today. The Cart never matches by name, SKU or latest revision; with no
 * public Catalog operation for it the answer is `UNAVAILABLE` and the line is skipped as unreadable, not as invalid.
 */
export type HistoricalSelectionAnswer =
  | { readonly selection: CatalogSelection; readonly status: 'EQUIVALENT' }
  | {
      readonly reason: 'CONFIGURATION_CHANGED' | 'CURRENT_SELECTION_REQUIRED' | 'SELECTION_NOT_EQUIVALENT';
      readonly status: 'NOT_EQUIVALENT';
    }
  | { readonly status: 'UNAVAILABLE' };

export interface HistoricalSelectionPort {
  readonly resolve: (input: {
    readonly line: Extract<RepeatHistoricalLine, { status: 'REPEATABLE' }>;
    readonly sourceOrderRef: RepeatRecordRef;
    readonly tenantId: string;
  }) => Effect.Effect<HistoricalSelectionAnswer>;
}
export const unavailableHistoricalSelectionPort: HistoricalSelectionPort = { resolve: () => unavailable };

/**
 * Every port of the Cart's handoffs and lifecycle as one service, as the owner ports of a Cart judgement are. Each member
 * is one owner's public operation; the default of each is `UNAVAILABLE` until that owner publishes its operation.
 */
export class CartHandoffPorts extends Context.Service<
  CartHandoffPorts,
  {
    readonly commitmentEvidence: CommitmentEvidencePort;
    readonly historicalSelection: HistoricalSelectionPort;
    readonly recipient: HandoffRecipientPort;
    readonly retention: CartRetentionPort;
  }
>()('@app/commerce-cart/services/cart-handoff-ports/CartHandoffPorts') {}

export type CartHandoffPortSet = typeof CartHandoffPorts.Service;

/** The ports no owner has published an operation for yet: each fails closed. */
export const unavailableHandoffPorts: CartHandoffPortSet = {
  commitmentEvidence: unavailableCommitmentEvidencePort,
  historicalSelection: unavailableHistoricalSelectionPort,
  recipient: unavailableHandoffRecipientPort,
  retention: unavailableCartRetentionPort,
};
