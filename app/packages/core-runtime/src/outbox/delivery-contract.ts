/**
 * What a delivery of one worker key depends on beyond its subscription descriptor: the payload schema its handler
 * decodes with, and the attempt budget its claim enforces. A release publishes these with its subscriptions, and a
 * retried delivery crosses to the next release only when both are identical (`releaseCarryOverKeys`).
 */
import { Schema } from 'effect';

import { computeCanonicalValueHash } from '../actions/canonical-value-hash.ts';
import type { OutboxDeliveryContract } from '../modules/manifest.ts';

/**
 * The canonical SHA-256 (`computeCanonicalValueHash`, key order independent) of a payload schema's JSON Schema
 * document (draft 2020-12, as `Schema.toJsonSchemaDocument` derives it from the schema's JSON codec). Two schemas with
 * the same fingerprint accept and produce the same JSON, which is what a stored Outbox message is.
 */
export const outboxPayloadSchemaSha256 = (payloadSchema: Schema.Constraint): string =>
  computeCanonicalValueHash(Schema.toJsonSchemaDocument(payloadSchema));

/** The delivery contract of one worker descriptor. */
export const outboxDeliveryContractOf = (descriptor: {
  readonly payloadSchema: Schema.Constraint;
  readonly retryPolicy: { readonly maxAttempts: number };
  readonly workerKey: string;
}): OutboxDeliveryContract =>
  Object.freeze({
    maxAttempts: descriptor.retryPolicy.maxAttempts,
    payloadSchemaSha256: outboxPayloadSchemaSha256(descriptor.payloadSchema),
    workerKey: descriptor.workerKey,
  });
