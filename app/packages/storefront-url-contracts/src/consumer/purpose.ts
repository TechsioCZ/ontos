import { Schema } from 'effect';

/** Each workload uses its own Registry principal. */
export const ConsumerPurposeSchema = Schema.Literals(['CHANNEL_PUBLICATION', 'SEARCH']);
export type ConsumerPurpose = typeof ConsumerPurposeSchema.Type;
