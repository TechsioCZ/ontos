import { Schema } from 'effect';

/**
 * The one shape every bulk owner Action of an integration engine shares, such as `party.registry.create-parties-bulk`
 * or `commerce.pricing.define-prices-bulk`.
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

/** The ids of the records the completed items acted on, each once, under the type of the record. */
const BulkOwnerActionAuditRecordsSchema = Schema.Record(
  Schema.String,
  Schema.Array(Schema.String.pipe(Schema.brand('BulkOwnerActionResourceId'))),
);
interface BulkOwnerActionAuditRef {
  readonly resourceId: string;
  readonly resourceType: string;
}

/** What the audit record of a bulk Action states of its items. */
export const BulkOwnerActionAuditEvidenceSchema = Schema.Struct({
  completed: Schema.Finite,
  itemCount: Schema.Finite,
  /** The hash of every completed item's own audit evidence under its key; the owner rows hold the evidence itself. */
  itemEvidenceHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  /**
   * Every record the completed items acted on; the domain events of the call say which of them changed. Ids alone: Core
   * takes at most 4096 bytes of evidence, and a full call names two records for each of its 16 items.
   */
  records: Schema.optionalKey(BulkOwnerActionAuditRecordsSchema),
  refused: Schema.Finite,
  /** The caller's keys of the refused items, when there are any: for an integration effect, its effect id. */
  refusedItems: BulkOwnerActionItemKeySchema.pipe(Schema.Array, Schema.optionalKey),
  unavailable: Schema.Finite,
});

/**
 * The audit evidence of a bulk Action: how its items ended, which were refused, the hash of what the completed ones recorded and, when the
 * owner names them, the records each completed item acted on; `recordsOf` names none for an item that ended otherwise.
 */
export const bulkOwnerActionAuditEvidence = <Answer extends { readonly itemKey: string; readonly outcome: string }>(
  answers: readonly Answer[],
  itemEvidenceHash: string,
  recordsOf?: (answer: Answer) => readonly BulkOwnerActionAuditRef[],
): typeof BulkOwnerActionAuditEvidenceSchema.Encoded => {
  const refusedItems = answers.flatMap(({ itemKey, outcome }) => (outcome === 'REFUSED' ? [itemKey] : []));
  const counted = {
    completed: answers.filter(({ outcome }) => outcome === 'COMPLETED').length,
    itemCount: answers.length,
    itemEvidenceHash,
    refused: refusedItems.length,
    unavailable: answers.filter(({ outcome }) => outcome === 'UNAVAILABLE').length,
  };
  const evidence = refusedItems.length === 0 ? counted : { ...counted, refusedItems };
  if (recordsOf === undefined) {
    return evidence;
  }
  const records = new Map<string, Set<string>>();
  for (const { resourceId, resourceType } of answers.flatMap((answer) => recordsOf(answer))) {
    records.set(resourceType, (records.get(resourceType) ?? new Set()).add(resourceId));
  }
  return {
    ...evidence,
    records: Object.fromEntries([...records].map(([resourceType, ids]) => [resourceType, [...ids]])),
  };
};
