import { Effect, Schema } from 'effect';

import { ProvisionSourceStockItemsBulkPayloadSchema } from './actions/provision-source-stock-items-bulk.ts';

/** What Core hashes of a `provision-source-stock-items-bulk` request beside its principal. */
export const provisionSourceStockItemsBulkRequestIdentity = Effect.fn(
  'Inventory.provisionSourceStockItemsBulkRequestIdentity',
)(function* provisionSourceStockItemsBulkIdentity(payload: Schema.Json) {
  const decoded = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemsBulkPayloadSchema, {
    onExcessProperty: 'error',
  })(payload);
  return {
    actionKey: 'commerce.inventory.provision-source-stock-items-bulk',
    normalizedPayload: yield* Schema.encodeUnknownEffect(ProvisionSourceStockItemsBulkPayloadSchema)(decoded),
    owningModuleKey: 'commerce.inventory',
    schemaVersion: '1',
    target: Object.freeze({}),
  } as const;
});
