import { Schema } from 'effect';
import { BuyerCounterpartyRefSchema } from './buyer-vat-status-declaration.ts';

export const SourceIdentifier = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(512));
export const ImportBuyerVatStatusPayloadSchema = Schema.Struct({
  counterpartyRef: BuyerCounterpartyRefSchema,
  issuerId: SourceIdentifier.pipe(Schema.brand('TaxIssuerId')),
  observedAt: Schema.DateTimeUtcFromString,
  routeId: SourceIdentifier.pipe(Schema.brand('TaxRouteId')),
  sourceEffectId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TaxSourceEffectId')),
  sourceNamespace: SourceIdentifier,
  sourceRecordId: SourceIdentifier.pipe(Schema.brand('TaxSourceRecordId')),
  sourceRevision: SourceIdentifier,
  vatPayer: Schema.Boolean,
});
export type ImportBuyerVatStatusPayload = typeof ImportBuyerVatStatusPayloadSchema.Type;
export const ImportBuyerVatStatusResultSchema = Schema.Union([
  Schema.TaggedStruct('RECORDED', {
    created: Schema.Boolean,
    revision: Schema.Int.check(Schema.isGreaterThan(0)),
    sourceEffectSettlement: Schema.Struct({ changed: Schema.Boolean, key: Schema.String.check(Schema.isUUID()) }),
  }),
  Schema.TaggedStruct('DECLARATION_REJECTED', { reason: Schema.NonEmptyString }),
]);
export type ImportBuyerVatStatusResult = typeof ImportBuyerVatStatusResultSchema.Type;
