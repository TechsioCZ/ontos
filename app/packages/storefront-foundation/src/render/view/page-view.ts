/**
 * The one verified representation of a public page (C2-F11). The body, the head, the structured data, Open Graph and the
 * state a browser hydrates are all read from a `PageView`, which is made once, from one address revision and one set of
 * owner answers, after every mandatory decision was taken. It holds only what a visitor may be told: no owner payload,
 * no reference to a Product the visitor may not see, no price a visitor may not know, no token. It is plain data, so
 * the server renders it and the browser hydrates the very same value.
 */
import { Schema } from 'effect';

/**
 * What can be said about the file of one placed asset. `DELIVERED` is its address under a current public-use grant of
 * Core Media; without one, or without a stated public base, it is `BLOCKED_UPSTREAM`: a reference, an alt text and a
 * caption are no address and no grant.
 */
export type MediaState = { readonly kind: 'BLOCKED_UPSTREAM' } | { readonly kind: 'DELIVERED'; readonly src: string };

/** A run of inline text; a link is present only where its target is a usable address, otherwise it is text. */
export type RenderSpan =
  | { readonly emphasis?: 'emphasis' | 'strong' | undefined; readonly kind: 'text'; readonly text: string }
  | { readonly external: boolean; readonly href: string; readonly kind: 'link'; readonly text: string };

export type RenderSpans = readonly RenderSpan[];

export interface RenderSource {
  readonly href?: string | undefined;
  readonly text: string;
}

export interface RenderAttribution {
  readonly author?: string | undefined;
  readonly authorExperience?: string | undefined;
  readonly factualUpdatedOn?: string | undefined;
  readonly method?: string | undefined;
  readonly reviewer?: string | undefined;
  readonly sources: readonly RenderSource[];
  readonly testedOn?: string | undefined;
}

export interface RenderTableColumn {
  readonly header?: string | undefined;
  readonly key: string;
  readonly unit?: string | undefined;
}

export interface RenderTableRow {
  readonly cells: Readonly<Record<string, RenderSpans>>;
  readonly id: string;
  readonly label?: string | undefined;
  readonly unit?: string | undefined;
}

/** The blocks a named block holds. */
export type RenderGeneralBlock =
  | { readonly id: string; readonly kind: 'heading'; readonly level: 2 | 3 | 4; readonly text: string }
  | { readonly id: string; readonly kind: 'paragraph'; readonly spans: RenderSpans }
  | { readonly id: string; readonly items: readonly RenderSpans[]; readonly kind: 'bulletList' }
  | { readonly id: string; readonly kind: 'procedure'; readonly steps: readonly RenderSpans[] }
  | {
      readonly caption?: RenderSpans | undefined;
      readonly columns: readonly RenderTableColumn[];
      readonly firstRowIsHeader?: true | undefined;
      readonly id: string;
      readonly kind: 'comparisonTable';
      readonly rows: readonly RenderTableRow[];
    }
  | {
      readonly answer: RenderSpans;
      readonly id: string;
      readonly kind: 'questionAnswer';
      readonly otherPhrasings: readonly string[];
      readonly question: string;
    }
  | {
      readonly conditions?: string | undefined;
      readonly findings: RenderSpans;
      readonly id: string;
      readonly kind: 'testResult';
      readonly method?: string | undefined;
      readonly source?: RenderSource | undefined;
      readonly testedOn?: string | undefined;
    }
  | {
      readonly alt?: string | undefined;
      readonly caption?: RenderSpans | undefined;
      readonly decorative: boolean;
      readonly id: string;
      readonly kind: 'mediaPlacement';
      /** An image without a delivered address is shown as the words written for it. */
      readonly media: MediaState;
      readonly summary?: RenderSpans | undefined;
      readonly transcript?: RenderSpans | undefined;
    };

export type RenderBlock =
  | RenderGeneralBlock
  | {
      readonly attribution?: RenderAttribution | undefined;
      readonly blocks: readonly RenderGeneralBlock[];
      readonly id: string;
      readonly kind: 'blockReference';
      readonly title: string;
    }
  | {
      readonly headline: string;
      readonly id: string;
      readonly kind: 'marketing';
      readonly sellingArgument?: RenderSpans | undefined;
      readonly topicalText?: RenderSpans | undefined;
    }
  | {
      readonly headline: string;
      readonly href?: string | undefined;
      readonly id: string;
      readonly kind: 'banner';
      readonly linkText?: string | undefined;
      readonly text?: RenderSpans | undefined;
    }
  | {
      readonly href?: string | undefined;
      readonly id: string;
      readonly kind: 'collectionItem';
      readonly label?: string | undefined;
      readonly text?: RenderSpans | undefined;
    };

export interface RenderAlternate {
  readonly href: string;
  readonly hreflang: string;
}

export const RenderRobotsSchema = Schema.Literals(['index,follow', 'noindex,nofollow']);
export type RenderRobots = typeof RenderRobotsSchema.Type;

export interface RenderOpenGraph {
  readonly description?: string | undefined;
  readonly locale: string;
  readonly siteName?: string | undefined;
  readonly title: string;
  readonly type: 'article' | 'website';
  readonly url?: string | undefined;
}

/** Structured data, only of a kind and with only the facts the page states. There is never an `Offer`. */
export type JsonLdValue =
  | boolean
  | number
  | string
  | readonly JsonLdValue[]
  | { readonly [key: string]: JsonLdValue | undefined };
export type RenderJsonLd = Readonly<Record<string, JsonLdValue | undefined>>;

export interface RenderHead {
  readonly alternates: readonly RenderAlternate[];
  readonly canonical?: string | undefined;
  readonly description?: string | undefined;
  readonly jsonLd: readonly RenderJsonLd[];
  readonly language: string;
  readonly openGraph?: RenderOpenGraph | undefined;
  readonly robots: RenderRobots;
  readonly title: string;
  /** Present only when the application designated a language-neutral address and it is a verified alternate. */
  readonly xDefault?: string | undefined;
}

export interface RenderBreadcrumb {
  readonly href?: string | undefined;
  readonly name: string;
}

/**
 * One item of an axis value, as Catalog disclosed it. A `controlled` value's `label` is in the page's language or
 * absent; a `measurement` is an exact amount in the Unit `unitId` Catalog publishes it in, with that Unit's `unitLabel`
 * in the page's language or none; a `special` value is a state Catalog recorded.
 */
export type RenderVariantAxisItem =
  | { readonly kind: 'controlled'; readonly label?: string | undefined; readonly valueId: string }
  | {
      readonly amount: string;
      readonly kind: 'measurement';
      readonly unitId: string;
      readonly unitLabel?: string | undefined;
    }
  | { readonly kind: 'special'; readonly state: 'NONE' | 'NOT_APPLICABLE' | 'UNKNOWN' };

/** One value of one axis; `key`, opaque, tells it apart from the axis's other values. */
export interface RenderVariantAxisValue {
  readonly items: readonly RenderVariantAxisItem[];
  readonly key: string;
}

/**
 * One Variant Axis on which the listed Variants differ, in Catalog's order: its `label` in the page's language where
 * there is one, and exactly the values the listed Variants carry on it, at least two, in Catalog's value order.
 */
export interface RenderVariantAxis {
  readonly id: string;
  readonly label?: string | undefined;
  readonly values: readonly RenderVariantAxisValue[];
}

export interface RenderVariant {
  /** The Variant's value on each of the Product's `variantAxes`, in their order; present exactly when they are. */
  readonly axisValues?: readonly { readonly axisId: string; readonly key: string }[] | undefined;
  readonly id: string;
  readonly label?: string | undefined;
  /** What the price and the availability of the Variant are asked with; none means they cannot be asked. */
  readonly unitId?: string | undefined;
  readonly unitLabel?: string | undefined;
}

/** The five outcomes of Pricing that carry no amount; none of them is a zero, an older price or another group's. */
export const RenderUnpricedOutcomeSchema = Schema.Literals([
  'CONFIGURATION_ERROR',
  'CONFLICT',
  'INDETERMINATE',
  'NO_PRICE',
  'STALE',
]);
export type RenderUnpricedOutcome = typeof RenderUnpricedOutcomeSchema.Type;

/**
 * Why a read has no answer at all. It is the read that failed, never an outcome of its owner: a read that was refused or
 * could not be made says nothing about the price or the stock, and is never shown as `NO_PRICE` or an unavailable stock.
 * `SESSION_REFUSED` is the signed-in visitor's session being refused by the API.
 */
export const RenderNotReadReasonSchema = Schema.Literals(['OUTAGE', 'RATE_LIMITED', 'REFUSED', 'SESSION_REFUSED']);
export type RenderNotReadReason = typeof RenderNotReadReasonSchema.Type;

/**
 * What a purchase read answered for one exact Variant, quantity and unit, and for no other: the facts are bound to the
 * selection they were read for, so an answer that arrives after the visitor chose another never replaces it. `PRICED`
 * is the total of the quantity asked, before Tax, as the owner wrote it; every other kind has no amount.
 */
export type RenderPriceFact =
  | { readonly amount: string; readonly currencyCode: string; readonly kind: 'PRICED' }
  | { readonly kind: RenderUnpricedOutcome }
  | { readonly kind: 'NOT_READ'; readonly reason: RenderNotReadReason };

/** `INDETERMINATE` is neither stock state: nobody could tell, and the page says that and no more. */
export const RenderStockKindSchema = Schema.Literals(['AVAILABLE', 'INDETERMINATE', 'UNAVAILABLE']);
export type RenderStockKind = typeof RenderStockKindSchema.Type;

export type RenderAvailabilityFact =
  | { readonly kind: RenderStockKind }
  | { readonly kind: 'NOT_READ'; readonly reason: RenderNotReadReason };

export interface RenderPurchaseFacts {
  readonly availability: RenderAvailabilityFact;
  readonly price: RenderPriceFact;
  readonly quantity: string;
  /** The audience and Market the facts were read for: an answer for any other scope than the page's is dropped. */
  readonly scope: string;
  readonly unitId: string;
  readonly variantId: string;
}

const RenderNotReadSchema = Schema.Struct({ kind: Schema.Literal('NOT_READ'), reason: RenderNotReadReasonSchema });

const RenderPriceFactSchema = Schema.Union([
  Schema.Struct({ amount: Schema.String, currencyCode: Schema.String, kind: Schema.Literal('PRICED') }),
  Schema.Struct({ kind: RenderUnpricedOutcomeSchema }),
  RenderNotReadSchema,
]);

export const RenderAvailabilityFactSchema = Schema.Union([
  Schema.Struct({ kind: RenderStockKindSchema }),
  RenderNotReadSchema,
]);

/** What a browser accepts as the purchase facts of the server: nothing but these fields, each of its own type. */
export const RenderPurchaseFactsSchema = Schema.Struct({
  availability: RenderAvailabilityFactSchema,
  price: RenderPriceFactSchema,
  quantity: Schema.String,
  scope: Schema.String,
  unitId: Schema.String.pipe(Schema.brand('RenderUnitId')),
  variantId: Schema.String.pipe(Schema.brand('RenderVariantId')),
});

export interface RenderProduct {
  readonly description?: string | undefined;
  readonly name: string;
  /** The Variant a valid deep link named, shown selected in the first HTML; never one the visitor did not name. */
  readonly preselectedVariantId?: string | undefined;
  /** The Product's own public id, which an addition to the Cart names with its Variant; it grants nothing. */
  readonly productId?: string | undefined;
  readonly purchase?: RenderPurchaseFacts | undefined;
  /** The scope every answer for this page is read for: the audience and the Market of the request that made it. */
  readonly purchaseScope: string;
  /**
   * The Variant Axes on which the listed Variants differ, for choosing one option at a time; absent when there is none.
   * The valid combinations are exactly those of `variants`.
   */
  readonly variantAxes?: readonly RenderVariantAxis[] | undefined;
  /** The query parameter of this deployment that names a Variant: a link or an ask for it is made with it. */
  readonly variantParameter: string;
  readonly variants: readonly RenderVariant[];
}

export interface RenderLegal {
  readonly context?: string | undefined;
  readonly purpose?: string | undefined;
}

export interface RenderContentSection {
  readonly attribution?: RenderAttribution | undefined;
  readonly blocks: readonly RenderBlock[];
  readonly legal?: RenderLegal | undefined;
  readonly title: string;
}

export const PageViewKindSchema = Schema.Literals(['CONTENT', 'HOMEPAGE', 'PRODUCT', 'PRODUCT_CATEGORY']);
export type PageViewKind = typeof PageViewKindSchema.Type;

export interface PageView {
  readonly breadcrumb: readonly RenderBreadcrumb[];
  /** The Content of the page: a Content page's own text, a Product's described Content, a homepage's configured uses. */
  readonly contents: readonly RenderContentSection[];
  readonly head: RenderHead;
  readonly heading: string;
  readonly kind: PageViewKind;
  readonly language: string;
  readonly product?: RenderProduct | undefined;
  /** The address revision every part of this view was made from. */
  readonly revision: number;
}
