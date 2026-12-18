import { normalizeStorefrontHost } from '@app/storefront-registry-contracts/storefront-host';
import { Result, Schema } from 'effect';

import { StorefrontApplicationIdentitySchema } from './identity.ts';

/**
 * A hostname already normalized by its producer: lower-case A-labels, no port, trailing dot, wildcard or IP literal.
 * Decoding only checks the form; it never rewrites an input. The check is the Registry's own normalizer, imported and not
 * copied, so a host a claim can store is exactly a host a request can be served on.
 */
export const NormalizedHostSchema = Schema.String.check(
  Schema.makeFilter((host) =>
    Result.match(normalizeStorefrontHost(host), {
      onFailure: () => 'Expected a normalized hostname',
      onSuccess: (normalized) => (normalized === host ? undefined : 'Expected a normalized hostname'),
    }),
  ),
).pipe(Schema.brand('StorefrontNormalizedHost'));
export type NormalizedHost = typeof NormalizedHostSchema.Type;

export const HostBindingRevisionSchema = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand('StorefrontHostBindingRevision'),
);
export type HostBindingRevision = typeof HostBindingRevisionSchema.Type;

export const HostBindingSchema = Schema.Struct({
  application: StorefrontApplicationIdentitySchema,
  bindingRevision: HostBindingRevisionSchema,
  host: NormalizedHostSchema,
  state: Schema.Literals(['CURRENT', 'RELEASED']),
});
export type HostBinding = typeof HostBindingSchema.Type;

export const CurrentHostBindingSchema = Schema.Struct({
  ...HostBindingSchema.fields,
  state: Schema.Literal('CURRENT'),
});
export type CurrentHostBinding = typeof CurrentHostBindingSchema.Type;

/** The lifecycles of an application that is neither ACTIVE nor SUSPENDED: it does not serve, and one is permanent. */
const ApplicationNotActiveLifecycleSchema = Schema.Literals(['DRAFT', 'NOT_EFFECTIVE', 'RETIRED']);

/**
 * What is known about one host. `BOUND` is the only answer that admits a request; an owner that could not answer is a
 * port failure, never one of these values. `NOT_CURRENT` is a host that was bound and is not now: its binding was
 * released, the application it belongs to is suspended, or that application is not active in another way and the exact
 * `lifecycle` says how (`RETIRED` is permanent, `DRAFT` and `NOT_EFFECTIVE` are not). None admits a request, and none
 * frees the host's addresses.
 *
 * The public answer is the same for every reason, and the reasons stay apart for the server's diagnostic: a consumer maps
 * `BINDING_RELEASED` to a host that is not current, `APPLICATION_SUSPENDED` to a suspended application and
 * `APPLICATION_NOT_ACTIVE` to an application that is not serving, never one to another.
 */
export const HostResolutionSchema = Schema.Union([
  Schema.Struct({ binding: CurrentHostBindingSchema, outcome: Schema.Literal('BOUND') }),
  Schema.Struct({ outcome: Schema.Literals(['UNKNOWN_HOST', 'CONFLICT']) }),
  Schema.Struct({
    outcome: Schema.Literal('NOT_CURRENT'),
    reason: Schema.Literals(['BINDING_RELEASED', 'APPLICATION_SUSPENDED']),
  }),
  Schema.Struct({
    lifecycle: ApplicationNotActiveLifecycleSchema,
    outcome: Schema.Literal('NOT_CURRENT'),
    reason: Schema.Literal('APPLICATION_NOT_ACTIVE'),
  }),
]);
export type HostResolution = typeof HostResolutionSchema.Type;
