import { LegalEntityIdSchema, PrincipalIdSchema } from '@app/core-runtime/access/ids';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Schema } from 'effect';
import { StorefrontApplicationRefSchema } from '../resources/storefront-application.ts';

const positiveRevision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const reason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500), Schema.isTrimmed());
/** Identifiers are compared with what PostgreSQL answers, so only its canonical lower-case form is accepted. */
const canonicalCase = Schema.isPattern(/^[\da-f-]+$/u);
export const ClientPrincipalIdSchema = PrincipalIdSchema.check(canonicalCase);
const actingPrincipalId = Schema.String.check(Schema.isUUID());
/** The authenticated Principal the Action ran as: the scope's plain identifier, branded only for the owner contract. */
const ActingPrincipalIdSchema = actingPrincipalId.pipe(
  Schema.brand('StorefrontClientBindingActingPrincipalId'),
  Schema.decodeTo(actingPrincipalId),
);
const SellingLegalEntityIdSchema = LegalEntityIdSchema.check(canonicalCase);
const distinctEntities = Schema.makeFilter((values: readonly string[]) =>
  new Set(values).size === values.length ? undefined : 'Selling Legal Entities must be listed once',
);

export const RegisterStorefrontClientBindingPayloadSchema = Schema.Struct({
  clientPrincipalId: ClientPrincipalIdSchema,
  reason,
  sellingLegalEntityIds: Schema.Array(SellingLegalEntityIdSchema).check(Schema.isMinLength(1), distinctEntities),
  storefrontAppId: StorefrontApplicationIdSchema,
});
export type RegisterStorefrontClientBindingPayload = typeof RegisterStorefrontClientBindingPayloadSchema.Type;

export const RegisterStorefrontClientBindingResultSchema = Schema.Struct({
  actingPrincipalId: ActingPrincipalIdSchema,
  clientPrincipalId: ClientPrincipalIdSchema,
  created: Schema.Boolean,
  revision: positiveRevision,
  storefrontApplicationRef: StorefrontApplicationRefSchema,
});

export const RevokeStorefrontClientBindingPayloadSchema = Schema.Struct({
  clientPrincipalId: ClientPrincipalIdSchema,
  expectedRevision: positiveRevision,
  reason,
});
export type RevokeStorefrontClientBindingPayload = typeof RevokeStorefrontClientBindingPayloadSchema.Type;

export const RevokeStorefrontClientBindingResultSchema = Schema.Struct({
  actingPrincipalId: ActingPrincipalIdSchema,
  changed: Schema.Boolean,
  clientPrincipalId: ClientPrincipalIdSchema,
  previousRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  revision: positiveRevision,
  storefrontApplicationRef: StorefrontApplicationRefSchema,
});

export class StorefrontClientBindingCommandRejected extends Schema.TaggedError<StorefrontClientBindingCommandRejected>()(
  'StorefrontClientBindingCommandRejected',
  {
    code: Schema.Literals([
      'application_already_bound',
      'application_not_found',
      'binding_not_found',
      'binding_revoked',
      'principal_already_bound',
      'revision_conflict',
    ]),
    reason,
  },
) {}
