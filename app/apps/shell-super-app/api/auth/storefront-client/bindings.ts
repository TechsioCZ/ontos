import { LegalEntityIdSchema, PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { Config, Effect, Schema } from 'effect';

/*
 * Issuer-owned deployment enrollment of Storefront Clients: which service Principal is which Storefront
 * Application, and for which Selling Legal Entities. Allowed Channels, lifecycle and effective interval are not
 * copied here; Storefront Registry answers them.
 */

export const STOREFRONT_CLIENT_BINDINGS_VARIABLE = 'ONTOS_STOREFRONT_CLIENT_BINDINGS';

/** Identifiers are compared with what PostgreSQL answers, so only its canonical lower-case form is accepted. */
const canonicalCase = Schema.isPattern(/^[\da-f-]+$/u);
const StorefrontAppIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(300),
  Schema.isTrimmed(),
).pipe(Schema.brand('StorefrontAppId'));

const distinct = Schema.makeFilter((values: readonly string[]) =>
  new Set(values).size === values.length ? undefined : 'Selling Legal Entities must be listed once',
);

const StorefrontClientBindingSchema = Schema.Struct({
  principalId: PrincipalIdSchema.check(canonicalCase),
  sellingLegalEntityIds: Schema.Array(LegalEntityIdSchema.check(canonicalCase)).check(Schema.isMinLength(1), distinct),
  storefrontAppId: StorefrontAppIdSchema,
  tenantId: TenantIdSchema.check(canonicalCase),
});
export type StorefrontClientBinding = typeof StorefrontClientBindingSchema.Type;

const oneApplicationPerClient = Schema.makeFilter((bindings: readonly StorefrontClientBinding[]) =>
  new Set(bindings.map((binding) => binding.principalId)).size === bindings.length
    ? undefined
    : 'A Storefront Client Principal must have one binding',
);
const oneClientPerApplication = Schema.makeFilter((bindings: readonly StorefrontClientBinding[]) =>
  new Set(bindings.map((binding) => `${binding.tenantId} ${binding.storefrontAppId}`)).size === bindings.length
    ? undefined
    : 'A Storefront Application of a Tenant must have one client',
);

const bindingsJson = Schema.fromJsonString(
  Schema.Array(StorefrontClientBindingSchema).check(oneApplicationPerClient, oneClientPerApplication),
);

/** Required: an absent or malformed value fails the load. A deployment with no storefront client sets `[]`. */
export const loadStorefrontClientBindings = Config.String(STOREFRONT_CLIENT_BINDINGS_VARIABLE).pipe(
  Effect.flatMap((value) => Schema.decodeEffect(bindingsJson, { onExcessProperty: 'error' })(value)),
);
