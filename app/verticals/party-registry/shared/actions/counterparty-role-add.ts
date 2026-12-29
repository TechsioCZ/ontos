// Canonical schema-only contract extracted from the generated counterparty-role-add Action.
import { Schema } from 'effect';

import {
  CounterpartyIsoTimestampSchema,
  CounterpartyProvenanceSchema,
  CounterpartyRoleTypeSchema,
} from '../domain/counterparty-contract.ts';
import { CounterpartyRolePeriodRefSchema } from '../resources/counterparty-role-period.ts';
import { CounterpartyRefSchema } from '@app/party-registry-contracts/resources/counterparty';

export const CounterpartyRoleAddPayloadSchema = Schema.Struct({
  counterpartyRef: CounterpartyRefSchema,
  provenance: CounterpartyProvenanceSchema,
  roleType: CounterpartyRoleTypeSchema,
  validFrom: CounterpartyIsoTimestampSchema,
  validTo: Schema.optionalKey(CounterpartyIsoTimestampSchema),
}).check(
  Schema.makeFilter((payload) =>
    payload.validTo === undefined || payload.validTo >= payload.validFrom
      ? undefined
      : [{ issue: 'validTo must not precede validFrom', path: ['validTo'] }],
  ),
);
export type CounterpartyRoleAddPayload = typeof CounterpartyRoleAddPayloadSchema.Type;

export const CounterpartyRoleAddResultSchema = Schema.Struct({
  counterpartyRef: CounterpartyRefSchema,
  rolePeriodRef: CounterpartyRolePeriodRefSchema,
  roleType: CounterpartyRoleTypeSchema,
  validFrom: CounterpartyIsoTimestampSchema,
  validTo: CounterpartyIsoTimestampSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
});
