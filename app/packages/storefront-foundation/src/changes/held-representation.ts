import type { StorefrontContentScope } from '@app/commerce-storefront-api-contracts/contents';
import type { StorefrontContentSubject } from '@app/commerce-storefront-api-contracts/product-content';
import type { StorefrontRouteTarget } from '@app/storefront-url-contracts';

/** One use a held text links to, as its `dependencies.linkedTargets` state it. */
export interface HeldContentLink {
  readonly contentId: string;
  readonly subjectKey: string;
  readonly useKey: string;
}

/** What a held Content representation was made from: the facts a Content change names, as the page was read. */
export interface HeldContent {
  readonly contentId: string;
  /** `dependencies.blockVariantIds` and the Content links of the text, as Content ids. */
  readonly dependsOn: readonly string[];
  /** `dependencies.hostKeys` of the text: the linked hosts it was published with. */
  readonly hostKeys: readonly string[];
  /**
   * `dependencies.linkedTargets` of the text: the Content uses it links to, by Content, use key and the stored subject key
   * (`resourceType|resourceId`, empty for a use without a subject). A change to one of them makes the link stale.
   */
  readonly linkedTargets?: readonly HeldContentLink[];
  readonly revisionId?: string;
  /** The scope the use was selected in. Only the Tenant scope has a change feed today. */
  readonly scope: { readonly kind: StorefrontContentScope };
  /** The Product, Variant or Category the use is about. */
  readonly subject?: StorefrontContentSubject;
  /** The use the page selects it for. */
  readonly useKey: string;
  /** The Content Variant (the editorial variant, in one language) the text was selected as. */
  readonly variantId: string;
}

/**
 * A language of the same page that a representation's head names (`hreflang`), by the key of that representation. The
 * alternate need not be held: the head offers it because it was published, so a change to the publication or the address of
 * that language concerns this head whether or not the holder holds the alternate page. A holder that knows which Content the
 * alternate was offered for says so, and a Content change naming it then checks this head again. An alternate of a Content
 * page that is not held and states no `contentId` may be any Content's, so every publication checks its head again.
 */
export interface HeldAlternate {
  /** The Content the alternate page is made from, if the holder knows it. */
  readonly contentId?: string;
  readonly key: string;
  readonly language: string;
  /** The Content Variant the alternate page is made from, if the holder knows it. */
  readonly variantId?: string;
}

/**
 * One derived public representation the application (or a consumer) holds: a rendered page or head, a link in a
 * projection. `key` is the holder's own opaque key; this module compares it and never reads it.
 */
export interface HeldRepresentation {
  /** The other languages of the same page the head offers as alternates. */
  readonly alternates: readonly HeldAlternate[];
  readonly content?: HeldContent;
  readonly key: string;
  readonly language: string;
  /** The address target the page is of, shared by every language of the page. */
  readonly target: StorefrontRouteTarget;
}

/**
 * Everything one application holds, and whether its holder can prove it holds all of it. An index that is not `complete`
 * cannot say that a change concerns nothing it holds, so a change then invalidates every representation it could concern.
 */
export interface HeldIndex {
  readonly complete: boolean;
  readonly representations: readonly HeldRepresentation[];
}

/**
 * What a change makes suspect, and nothing more: it carries no grant, no revision to serve and no URL.
 * `stale` are representations whose own content must be read again; `headStale` are those that only name a stale page as an
 * alternate, so only their alternate links are checked again and their own content stays as it is (D2-F07, D2-F08).
 */
export interface Invalidation {
  readonly headStale: ReadonlySet<string>;
  readonly stale: ReadonlySet<string>;
  /** Held representations in a scope the change feed gives no completeness for; they are read again for every release. */
  readonly unverifiableScope: ReadonlySet<string>;
  /** Whether the answer is wider than the change named, because the held index or the feed could not prove otherwise. */
  readonly widened: boolean;
}
