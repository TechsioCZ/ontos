import { ContentLanguageSchema } from '@app/content-contracts/language';
import { Schema } from 'effect';

import { AddressRevisionSchema } from './assignment.ts';
import { StorefrontMarketChoicesSchema } from './context.ts';
import { StorefrontApplicationIdentitySchema } from './identity.ts';
import { CanonicalPublicUrlSchema, PublicUrlSchema } from './path.ts';
import type { PublicUrl } from './path.ts';
import { DeepLinkSelectionSchema, NavigationHintResultSchema } from './selection.ts';
import { isTargetOf, StorefrontRouteTargetSchema } from './target.ts';

const retryAfterSeconds = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)));

/**
 * Whether a redirect location is on an origin the application approved: the same scheme, host and port as one of them.
 * A schema cannot know the approved origins, so a `Location` decodes on any public URL; whoever projects a redirect
 * checks it with this against the application's approved hosts before it is sent.
 */
export const isRedirectToApprovedOrigin = (location: PublicUrl, approvedOrigins: Iterable<string>): boolean =>
  URL.canParse(location) && new Set(approvedOrigins).has(new URL(location).origin);

/**
 * The one answer to a public URL, decided after the host, address, owner and disclosure gates. Each member means one
 * thing; none stands in for another. `reason` is for the server only: a response, its headers and its timing must not
 * tell a hidden target from one that does not exist.
 */
export const StorefrontPublicOutcomeSchema = Schema.Union([
  Schema.Struct({
    application: StorefrontApplicationIdentitySchema,
    canonical: CanonicalPublicUrlSchema,
    language: ContentLanguageSchema,
    navigationHint: Schema.optionalKey(NavigationHintResultSchema),
    outcome: Schema.Literal('OK'),
    revision: AddressRevisionSchema,
    selection: Schema.optionalKey(DeepLinkSelectionSchema),
    target: StorefrontRouteTargetSchema,
  }).check(
    Schema.makeFilter(({ application, selection, target }) => {
      const owned =
        isTargetOf(application, target) &&
        (selection === undefined ||
          (target.kind === 'PRODUCT' && selection.variantRef.tenantId === application.tenantId));
      return owned ? undefined : 'The target or selection does not belong to the application';
    }),
  ),
  /**
   * A redirect decodes on any public URL without user info, `https` or `http` on loopback only, because the schema does
   * not know which origins the application approved: the projection checks `isRedirectToApprovedOrigin` first.
   */
  Schema.Struct({
    location: PublicUrlSchema,
    outcome: Schema.Literal('PERMANENT_REDIRECT'),
    status: Schema.Literals([301, 308]),
  }),
  Schema.Struct({
    location: PublicUrlSchema,
    outcome: Schema.Literal('TEMPORARY_REDIRECT'),
    status: Schema.Literals([302, 307]),
  }),
  Schema.Struct({
    outcome: Schema.Literal('NOT_FOUND'),
    reason: Schema.Literals(['UNKNOWN', 'MASKED', 'UNPUBLISHED', 'LANGUAGE_MISSING']),
  }),
  /** The Product is disclosed but the exact Variant asked for is not valid for it. */
  Schema.Struct({
    canonicalProduct: Schema.optionalKey(CanonicalPublicUrlSchema),
    outcome: Schema.Literal('NOT_FOUND'),
    reason: Schema.Literal('VARIANT_INVALID'),
  }),
  Schema.Struct({ outcome: Schema.Literals(['FORBIDDEN', 'GONE']) }),
  /** The Markets the owner permits this visitor to choose among; choosing one asks for the page again. */
  Schema.Struct({
    choices: StorefrontMarketChoicesSchema,
    outcome: Schema.Literal('SELECTION_REQUIRED'),
  }),
  Schema.Struct({
    outcome: Schema.Literal('UNAVAILABLE'),
    reason: Schema.Literals(['OWNER_UNAVAILABLE', 'INDETERMINATE', 'CONFIGURATION', 'CAPABILITY_MISSING']),
    retryAfterSeconds,
  }),
  Schema.Struct({ outcome: Schema.Literal('RATE_LIMITED'), retryAfterSeconds }),
]);
export type StorefrontPublicOutcome = typeof StorefrontPublicOutcomeSchema.Type;
