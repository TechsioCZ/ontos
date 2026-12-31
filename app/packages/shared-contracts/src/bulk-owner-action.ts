import { Schema } from 'effect';

/**
 * The one shape every bulk owner Action of an integration engine shares (`party.registry.create-parties-bulk`,
 * `party.registry.onboard-counterparty-customers-bulk`, `commerce.customer-context.ensure-retail-customer-profiles-bulk`,
 * `commerce.customer-context.create-counterparty-purchasing-profiles-bulk`, `commerce.pricing.define-prices-bulk`).
 *
 * - The payload is a list of one to `BULK_OWNER_ACTION_ITEM_LIMIT` items. An item is the single Action's own payload
 *   under the caller's stable key for it; no two items share a key.
 * - The reply holds one answer per item, in request order: the single Action's result (`COMPLETED`), the single Action's
 *   typed refusal (`REFUSED`), or `UNAVAILABLE`.
 * - Every item runs in its own savepoint of the one Action transaction. An item that is not `COMPLETED` wrote nothing,
 *   and no item's end changes another's.
 * - `COMPLETED` and `REFUSED` are final. `UNAVAILABLE` says this item was rolled back for a reason that may pass: its
 *   caller may send it again, in a call of other items.
 * - A call that settled no item commits nothing and fails as the single Action would, so the same request may be sent
 *   again under its key. A committed reply therefore always settled at least one item.
 * - Core keeps the committed reply for its key and request, so a caller that lost it sends the same request once more
 *   and learns what became of every item without a second write.
 *
 * Each Action writes its payload and reply schemas out from the parts below, because the wire codecs of a published
 * Action are proven from its own source; `BulkOwnerActionAnswer` holds the replies to one shape.
 */

/** How many items one call carries. A tuning value of the owners and the engine; no partner request knows it. */
export const BULK_OWNER_ACTION_ITEM_LIMIT = 16;

/** The caller's stable key of one item: for an integration effect, the effect id a single call has as its key. */
export const BulkOwnerActionItemKeySchema = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
).pipe(Schema.brand('BulkOwnerActionItemKey'));
export type BulkOwnerActionItemKey = typeof BulkOwnerActionItemKeySchema.Type;

/** The one answer that is the same for every bulk Action; each states its own `COMPLETED` and `REFUSED` beside it. */
export const BulkOwnerActionUnavailableSchema = Schema.Struct({
  itemKey: BulkOwnerActionItemKeySchema,
  outcome: Schema.Literal('UNAVAILABLE'),
});

/** What the reply schema of every bulk Action decodes to, item by item. */
export type BulkOwnerActionAnswer<Result, Refusal> =
  | { readonly itemKey: BulkOwnerActionItemKey; readonly outcome: 'COMPLETED'; readonly result: Result }
  | { readonly itemKey: BulkOwnerActionItemKey; readonly outcome: 'REFUSED'; readonly refusal: Refusal }
  | { readonly itemKey: BulkOwnerActionItemKey; readonly outcome: 'UNAVAILABLE' };

/** What the audit record of a bulk Action states of its items. */
export const BulkOwnerActionAuditEvidenceSchema = Schema.Struct({
  completed: Schema.Finite,
  itemCount: Schema.Finite,
  /** The hash of every completed item's own audit evidence under its key; the owner rows hold the evidence itself. */
  itemEvidenceHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  refused: Schema.Finite,
  unavailable: Schema.Finite,
});

/** The audit evidence of a bulk Action: how its items ended, and the hash of what the completed ones recorded. */
export const bulkOwnerActionAuditEvidence = (
  answers: readonly { readonly itemKey: string; readonly outcome: string }[],
  itemEvidenceHash: string,
): typeof BulkOwnerActionAuditEvidenceSchema.Type => ({
  completed: answers.filter(({ outcome }) => outcome === 'COMPLETED').length,
  itemCount: answers.length,
  itemEvidenceHash,
  refused: answers.filter(({ outcome }) => outcome === 'REFUSED').length,
  unavailable: answers.filter(({ outcome }) => outcome === 'UNAVAILABLE').length,
});
