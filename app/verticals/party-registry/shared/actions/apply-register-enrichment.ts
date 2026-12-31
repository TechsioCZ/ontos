import { Schema } from 'effect';
import { AresSubjectEvidenceSchema } from '../domain/ares-evidence.ts';
import { ViesObservationSchema } from '../domain/vies.ts';
import { PartyRefSchema } from '../resources/party.ts';

export const RegisterResultSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('ARES'), evidence: AresSubjectEvidenceSchema }),
  Schema.Struct({ kind: Schema.Literal('VIES'), observation: ViesObservationSchema }),
  Schema.Struct({ kind: Schema.Literals(['NOT_FOUND', 'UNAVAILABLE']) }),
]);
export const ApplyRegisterEnrichmentPayloadSchema = Schema.Struct({
  partyRef: PartyRefSchema,
  revision: Schema.Int,
  attempts: Schema.Int,
  register: Schema.Literals(['ARES', 'VIES']),
  identifier: Schema.String.check(Schema.isMaxLength(12)),
  result: RegisterResultSchema,
});
export type ApplyRegisterEnrichmentPayload = typeof ApplyRegisterEnrichmentPayloadSchema.Type;
export const ApplyRegisterEnrichmentResultSchema = Schema.Struct({
  status: Schema.Literals(['pending', 'failed', 'filled', 'difference', 'no_difference', 'not_found']),
});
export type ApplyRegisterEnrichmentResult = typeof ApplyRegisterEnrichmentResultSchema.Type;
