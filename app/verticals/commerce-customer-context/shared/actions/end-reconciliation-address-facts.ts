import { Schema } from 'effect';
import { ProfileRevisionSchema } from '../domain/profile-contracts.ts';
import { CommerceCustomerProfileRefSchema } from '../domain/profile-decisions.ts';
import { ProfileReconciliationCaseRefSchema } from '../resources/profile-reconciliation-case.ts';
import { SavedAddressRefSchema } from '../resources/saved-address.ts';

const RetiringAddressSchema = Schema.Struct({
  expectedRevision: ProfileRevisionSchema,
  savedAddressRef: SavedAddressRefSchema,
});

const AddressDefaultIdSchema = Schema.toEncoded(
  Schema.String.check(Schema.isUUID()).pipe(Schema.brand('CustomerAddressDefaultId')),
);

const RetiringAddressDefaultSchema = Schema.Struct({
  addressDefaultId: AddressDefaultIdSchema,
  expectedRevision: ProfileRevisionSchema,
});

/** Exactly the Active addresses and defaults of one retiring profile, as the case's blocking facts name them. */
export const EndReconciliationAddressFactsPayloadSchema = Schema.Struct({
  addresses: Schema.Array(RetiringAddressSchema).check(Schema.isMaxLength(500)),
  caseRef: ProfileReconciliationCaseRefSchema,
  defaults: Schema.Array(RetiringAddressDefaultSchema).check(Schema.isMaxLength(500)),
  expectedEventVersion: Schema.BigIntFromString.check(Schema.isGreaterThanOrEqualToBigInt(0n)),
  expectedRevision: ProfileRevisionSchema,
  losingProfileRef: CommerceCustomerProfileRefSchema,
  reason: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  survivorProfileRef: CommerceCustomerProfileRefSchema,
});
export type EndReconciliationAddressFactsPayload = typeof EndReconciliationAddressFactsPayloadSchema.Type;

export const EndReconciliationAddressFactsResultSchema = Schema.Struct({
  caseRef: ProfileReconciliationCaseRefSchema,
  outcome: Schema.Literal('RECONCILIATION_ADDRESS_FACTS_ENDED'),
  removedAddresses: Schema.Array(
    Schema.Struct({ revision: ProfileRevisionSchema, savedAddressRef: SavedAddressRefSchema }),
  ),
});
export type EndReconciliationAddressFactsResult = typeof EndReconciliationAddressFactsResultSchema.Type;
