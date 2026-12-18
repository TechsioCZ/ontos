import { StorefrontApplicationIdSchema, StorefrontRegistryResourceIdSchema } from '@app/storefront-registry-contracts';
import { StorefrontHostSchema } from '@app/storefront-registry-contracts/storefront-host';
import { Schema } from 'effect';
import { StorefrontApplicationRefSchema } from '../resources/storefront-application.ts';

/** A revision is stored as a 32-bit integer, so an observed one above that can only be stale: it is refused at the door. */
const MAX_REVISION = 2_147_483_647;
const positiveRevision = Schema.Int.check(Schema.isBetween({ maximum: MAX_REVISION, minimum: 1 }));
const reason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500), Schema.isTrimmed());
const actingPrincipalId = Schema.String.check(Schema.isUUID());
/** The authenticated Principal the Action ran as: the scope's plain identifier, branded only for the owner contract. */
const ActingPrincipalIdSchema = actingPrincipalId.pipe(
  Schema.brand('StorefrontHostActingPrincipalId'),
  Schema.decodeTo(actingPrincipalId),
);

/**
 * The host as an operator or a tool states it. The handler reduces it with the one normalizer a request resolution also
 * uses, so no spelling of a host other than its normalized one is ever stored, and a host that is not a public hostname
 * is refused.
 */
export const StorefrontHostInputSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

/** Both identities of the application, as the Registry knows them: the claim is refused unless they belong together. */
const applicationIdentity = {
  storefrontAppId: StorefrontApplicationIdSchema,
  storefrontApplicationId: StorefrontRegistryResourceIdSchema,
} as const;

export const ClaimStorefrontHostPayloadSchema = Schema.Struct({
  ...applicationIdentity,
  /** Stated only to take back a host this application released: the revision of the reservation as observed. */
  expectedRevision: Schema.optionalKey(positiveRevision),
  host: StorefrontHostInputSchema,
  reason,
});
export type ClaimStorefrontHostPayload = typeof ClaimStorefrontHostPayloadSchema.Type;

export const ClaimStorefrontHostResultSchema = Schema.Struct({
  actingPrincipalId: ActingPrincipalIdSchema,
  changed: Schema.Boolean,
  host: StorefrontHostSchema,
  revision: positiveRevision,
  storefrontApplicationRef: StorefrontApplicationRefSchema,
});

export const ReleaseStorefrontHostPayloadSchema = Schema.Struct({
  expectedRevision: positiveRevision,
  host: StorefrontHostInputSchema,
  reason,
});
export type ReleaseStorefrontHostPayload = typeof ReleaseStorefrontHostPayloadSchema.Type;

export const ReleaseStorefrontHostResultSchema = Schema.Struct({
  actingPrincipalId: ActingPrincipalIdSchema,
  changed: Schema.Boolean,
  host: StorefrontHostSchema,
  previousRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  revision: positiveRevision,
  storefrontApplicationRef: StorefrontApplicationRefSchema,
});

/** Only a released host with no routing or address history can change applications within a Tenant. */
export const TransferStorefrontHostPayloadSchema = Schema.Struct({
  expectedRevision: positiveRevision,
  host: StorefrontHostInputSchema,
  reason,
  toStorefrontAppId: StorefrontApplicationIdSchema,
  toStorefrontApplicationId: StorefrontRegistryResourceIdSchema,
});
export type TransferStorefrontHostPayload = typeof TransferStorefrontHostPayloadSchema.Type;

export const TransferStorefrontHostResultSchema = Schema.Struct({
  actingPrincipalId: ActingPrincipalIdSchema,
  host: StorefrontHostSchema,
  revision: positiveRevision,
  storefrontApplicationRef: StorefrontApplicationRefSchema,
});

export class StorefrontHostCommandRejected extends Schema.TaggedError<StorefrontHostCommandRejected>()(
  'StorefrontHostCommandRejected',
  {
    code: Schema.Literals([
      'application_identity_mismatch',
      'application_not_current',
      'application_not_found',
      'host_already_claimed',
      'host_history_protected',
      'host_invalid',
      'host_limit_reached',
      'host_not_found',
      'reservation_preservation_unproven',
      'revision_conflict',
    ]),
    reason,
  },
) {}
