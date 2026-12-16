import { MAXIMUM_ADDRESS_ALTERNATES } from '@app/commerce-storefront-api-contracts/host-bindings';
import type {
  AddressRevision,
  CanonicalPublicUrl,
  StorefrontLanguage,
  StorefrontRouteTarget,
} from '@app/storefront-url-contracts';
import { Context } from 'effect';
import type { Effect, Option } from 'effect';

import type { AddressStoreUnavailableError } from './address-store-unavailable-error.ts';

/**
 * A canonical URL and the head revision of the read it comes from. The URL of a page, the `Location` of a redirect to
 * it and its canonical `<link>` are one answer when they carry the same revision; a consumer that sees two revisions
 * for one response re-reads or fails, it does not mix them.
 */
export interface CanonicalLink {
  readonly revision: AddressRevision;
  readonly url: CanonicalPublicUrl;
}

/**
 * The current addresses of a target by language. Unless the lookup checks anonymous disclosure, the renderer
 * verifies each language first. Each URL is the canonical row's own host and path,
 * never one rebuilt from the profile's preferred host: after a preferred host change a canonical address stays on the
 * host it was stored with until it is moved.
 */
export interface AlternateCandidates {
  readonly candidates: readonly {
    readonly candidateUrl: CanonicalPublicUrl;
    readonly language: StorefrontLanguage;
    /** The Registry snapshot shared by the page and its alternate addresses. */
    readonly revision: AddressRevision;
  }[];
  /** Present only when the application configured a language-neutral default that has an address. */
  readonly xDefaultCandidate?: CanonicalPublicUrl;
}

export interface StorefrontLinksService {
  readonly alternates: (
    target: StorefrontRouteTarget,
    /** The returned set must include an independent proof of this page. */
    current?: CanonicalLink & { readonly language: StorefrontLanguage },
  ) => Effect.Effect<AlternateCandidates, AddressStoreUnavailableError>;
  /** None when the target has no current address in the language; no other language stands in. */
  readonly canonicalUrl: (
    target: StorefrontRouteTarget,
    language: StorefrontLanguage,
  ) => Effect.Effect<Option.Option<CanonicalLink>, AddressStoreUnavailableError>;
  /** The Registry REST lookup checks anonymous visibility against the target owner. */
  readonly checksAnonymousDisclosure?: boolean;
}

/** The public URLs of this application's own targets. */
export class StorefrontLinks extends Context.Service<StorefrontLinks, StorefrontLinksService>()(
  '@app/storefront-foundation/address/links/StorefrontLinks',
) {}

/** Two homepage uses leave room for four additional Content reads under the page budget. */
export const homepageAlternateLimit = (uses: number) => (uses > 1 ? Math.floor(4 / uses) : MAXIMUM_ADDRESS_ALTERNATES);
