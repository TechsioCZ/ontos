import { Match } from 'effect';

import { withOptional } from '../optional-key.ts';
import type { OwnerFactsError } from './owner-answer.ts';
import { resolutionOfRefusal } from './url-refusal.ts';
import type { UrlRefusal } from './url-refusal.ts';
import type { StorefrontResolution } from './url-resolution.ts';

/** What a page is made of, as far as an owner that cannot answer decides whether it can be served at all. */
export const PAGE_COMPONENTS = [
  'ADDRESS',
  'AVAILABILITY',
  'CATEGORY_FACTS',
  'CONTENT_BLOCK',
  'CONTENT_FACTS',
  'DISCLOSURE',
  'HOST_BINDING',
  'MARKET',
  'MEDIA',
  'PRICE',
  'PRIVACY_NOTICE',
  'PRODUCT_FACTS',
] as const;
export type PageComponent = (typeof PAGE_COMPONENTS)[number];

/**
 * What a page without a component is: no page at all (`MANDATORY`, answered 503 and never served in part, never as a
 * 404 or an older copy), or the page with that one part left out and said to be left out (`OPTIONAL`). A component that
 * decides what the page is or whether the visitor may see it is mandatory; one that only adds to a page the visitor may
 * see is optional. Nothing here is a disclosure policy: it says what may be missing, never what may be shown.
 */
export const componentPolicy = {
  ADDRESS: 'MANDATORY',
  AVAILABILITY: 'OPTIONAL',
  CATEGORY_FACTS: 'MANDATORY',
  CONTENT_BLOCK: 'OPTIONAL',
  CONTENT_FACTS: 'MANDATORY',
  DISCLOSURE: 'MANDATORY',
  HOST_BINDING: 'MANDATORY',
  MARKET: 'MANDATORY',
  MEDIA: 'OPTIONAL',
  PRICE: 'OPTIONAL',
  PRIVACY_NOTICE: 'MANDATORY',
  PRODUCT_FACTS: 'MANDATORY',
} as const satisfies Record<PageComponent, 'MANDATORY' | 'OPTIONAL'>;

const refusalOf = (error: OwnerFactsError): UrlRefusal => {
  const { correlationId, ownerCode } = error;
  const evidence = withOptional(withOptional({}, 'correlationId', correlationId), 'ownerCode', ownerCode);
  return Match.value(error).pipe(
    Match.tagsExhaustive({
      OwnerCapabilityMissingError: (): UrlRefusal => ({ evidence, reason: 'OWNER_CAPABILITY_MISSING' }),
      OwnerConfigurationError: (): UrlRefusal => ({ evidence, reason: 'OWNER_CONFIGURATION' }),
      OwnerIndeterminateError: (): UrlRefusal => ({ evidence, reason: 'OWNER_INDETERMINATE' }),
      OwnerRateLimitedError: ({ retryAfterSeconds }): UrlRefusal =>
        withOptional({ evidence, reason: 'OWNER_RATE_LIMITED' }, 'retryAfterSeconds', retryAfterSeconds),
      OwnerResponseMismatchError: (): UrlRefusal => ({ evidence, reason: 'OWNER_RESPONSE_MISMATCH' }),
      OwnerUnavailableError: (): UrlRefusal => ({ evidence, reason: 'OWNER_UNAVAILABLE' }),
    }),
  );
};

/**
 * What a read of a page that failed in an owner is answered with, by the same tables as the resolution of the URL: a
 * mandatory component's failure is one of the 503s and 429 and never absence or retirement, with the owner's reason and
 * evidence kept apart for the operator. A failed optional component is not an answer at all (`componentPolicy`).
 */
export const resolutionOfOwnerFailure = (error: OwnerFactsError): StorefrontResolution => {
  const refusal = refusalOf(error);
  return resolutionOfRefusal(refusal);
};
