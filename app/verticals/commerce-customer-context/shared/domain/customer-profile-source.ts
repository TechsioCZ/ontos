import { Schema } from 'effect';
import { CustomerProfileSourceKeySchema } from '@app/commerce-customer-context-contracts/domain/customer-profile-source-authority';
import {
  SourcePersonAdmissionReferenceSchema,
  SourcePersonAdmissionResponseSchema,
} from '@app/party-registry/apis/source-person-admission';

import { SourceCounterpartyAdmissionResponseSchema } from '@app/party-registry/apis/source-counterparty-admission';

export const CustomerProfilePartySourceReferenceSchema = SourcePersonAdmissionReferenceSchema;
export type CustomerProfilePartySourceReference = typeof CustomerProfilePartySourceReferenceSchema.Type;

export const CustomerProfileCurrentPersonAdmissionSchema = Schema.Struct({
  ...SourcePersonAdmissionResponseSchema.members[1].fields,
  sourceReference: CustomerProfilePartySourceReferenceSchema,
});
export type CustomerProfileCurrentPersonAdmission = typeof CustomerProfileCurrentPersonAdmissionSchema.Type;
export const CustomerProfileCurrentCounterpartyAdmissionSchema = Schema.Struct({
  ...SourceCounterpartyAdmissionResponseSchema.members[1].fields,
  sourceReference: CustomerProfilePartySourceReferenceSchema,
});
export type CustomerProfileCurrentCounterpartyAdmission = typeof CustomerProfileCurrentCounterpartyAdmissionSchema.Type;
export const CustomerProfileCurrentAdmissionSchema = Schema.Union([
  CustomerProfileCurrentPersonAdmissionSchema,
  CustomerProfileCurrentCounterpartyAdmissionSchema,
]);

/** Source-owned effective dealer discount: hundredths of one percent, not a price-list selector. */
export const DealerDiscountBpsSchema = Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 0 }));

export {
  CustomerProfileSourceAssertionSchema,
  CustomerProfileSourceAuthoritySchema,
} from '@app/commerce-customer-context-contracts/domain/customer-profile-source-authority';
export type { CustomerProfileSourceAssertion } from '@app/commerce-customer-context-contracts/domain/customer-profile-source-authority';
export const CustomerProfileSourceEffectSchema = Schema.Struct({
  effectId: CustomerProfileSourceKeySchema,
  replayed: Schema.Boolean,
});
