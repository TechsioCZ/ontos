import { Schema } from 'effect';

const refusedFields = {
  code: Schema.Literals(['handoff_intent_unknown', 'handoff_not_first']),
  reason: Schema.String,
};
const refusedContract = Schema.TaggedStruct('RelayMessageHandoffRefused', refusedFields);

/**
 * Nothing is requested.
 * - `handoff_not_first`: the intent of this request is not pending or was already evaluated, so the relay is done;
 * - `handoff_intent_unknown`: this Tenant has no such intent of this request. The ask was committed with the intent, so
 *   this is a wrong credential or request, never a finished relay.
 */
export const RelayMessageHandoffRefused = Schema.TaggedError<typeof refusedContract.Type>()(
  'RelayMessageHandoffRefused',
  refusedFields,
);

const unavailableFields = {
  cause: Schema.optionalKey(Schema.Unknown),
  code: Schema.Literal('message_handoff_relay_store_unavailable'),
  reason: Schema.String,
};
const unavailableContract = Schema.TaggedStruct('RelayMessageHandoffStoreUnavailable', unavailableFields);

/** The intent could not be read: the relay may ask again. */
export const RelayMessageHandoffStoreUnavailable = Schema.TaggedError<typeof unavailableContract.Type>()(
  'RelayMessageHandoffStoreUnavailable',
  unavailableFields,
);

export const RelayMessageHandoffErrorSchema = Schema.Union([
  RelayMessageHandoffRefused,
  RelayMessageHandoffStoreUnavailable,
]);
