import '../d24/server-only.ts';
import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import type { ContentScope } from '@app/content-contracts/scope';
import type { StorefrontPublicOutcome, StorefrontRequestContext } from '@app/storefront-url-contracts';
import { Effect, Match, Option } from 'effect';
import type { Redacted } from 'effect';

import { StorefrontLinks } from '../address/links.ts';
import type { StorefrontDeploymentProfile } from '../host/profile.ts';
import { ContentFacts } from '../resolution/content-facts.ts';
import type { ContentFactsAnswer } from '../resolution/content-facts.ts';
import { sameIdentity } from '../routing/same-identity.ts';
import { scopeKey } from '../routing/target-key.ts';
import type {
  ContentTarget,
  SafeProduct,
  SafeTargetResolution,
  TruthfulProduct,
} from '../routing/target-resolution.ts';
import { verifyAlternates } from './alternates.ts';
import { CategoryPageRenderer } from './category-page-renderer.ts';
import { resolveContentLinks } from './content-links.ts';
import { contentSectionOf } from './content-section.ts';
import { MediaDelivery } from './media-delivery.ts';
import { orLeftOut } from './optional-read.ts';
import { purchaseScopeOf, readPurchaseFacts } from './purchase-facts.ts';
import type { SeoField } from './seo.ts';
import { articleJsonLd, breadcrumbJsonLd, headOf, productJsonLd, publisherNameOf, seoTextOf } from './seo.ts';
import type {
  PageView,
  RenderBreadcrumb,
  RenderContentSection,
  RenderJsonLd,
  RenderProduct,
  RenderVariant,
  RenderVariantAxis,
} from './view/page-view.ts';
import { INITIAL_QUANTITY } from './view/interaction.ts';

type OkOutcome = Extract<StorefrontPublicOutcome, { readonly outcome: 'OK' }>;

/** Words of the application's own interface that a page needs and that no owner publishes. */
export interface PagePresentation {
  /**
   * The name of the first step of a path to a page, in the page's language. A language the application has no word for
   * has none, and its pages state no path at all: a step named in another language is a wrong fact in the page's data.
   */
  readonly homeLabel?: string | undefined;
  /** The heading of a homepage that has no Content of its own to name it. */
  readonly homeTitle: string;
}

export interface PageBuild {
  readonly contentRoutes?: readonly ContentTarget[] | undefined;
  readonly context: StorefrontRequestContext;
  readonly customerSession?: Redacted.Redacted | undefined;
  /** What the homepage's configured uses answered, already read and disclosed by the gate's reads. */
  readonly homepageContents?: readonly StorefrontContent[] | undefined;
  /** The resolver's answer: the page, its address revision and canonical, any exact Variant. */
  readonly outcome: OkOutcome;
  readonly presentation: PagePresentation;
  readonly profile: StorefrontDeploymentProfile;
  /** How many units of a preselected Variant the price and availability are read for, an exact decimal; one by default. */
  readonly quantity?: string | undefined;
  /** The Retail profile of the signed-in visitor, when their session names one: their price is read from it alone. */
  readonly retailProfileId?: string | undefined;
  /** The facts of the very evaluation that disclosed the target: nothing here is read a second time. */
  readonly safe: SafeTargetResolution;
}

type SafeContent = Extract<SafeTargetResolution, { readonly family: 'CONTENT' }>;

/** What every owner read is made for: the request, and the visitor's session only when there is one. */
const ownerOf = ({ context, customerSession }: PageBuild) =>
  customerSession === undefined ? { context } : { context, customerSession };

/** The purchase of a Variant is read with the Retail profile of a signed-in visitor, if they have one. */
const purchaseOwnerOf = (input: PageBuild) =>
  input.retailProfileId === undefined ? ownerOf(input) : { ...ownerOf(input), retailProfileId: input.retailProfileId };

/** The address of the homepage in this language, for the first step of a path; none when it has none. */
const homeUrlOf = Effect.fn('StorefrontRender.homeUrlOf')(function* homeUrl(language: string) {
  const links = yield* StorefrontLinks;
  return yield* links.canonicalUrl({ kind: 'HOMEPAGE' }, language).pipe(
    Effect.map(Option.map(({ url }) => String(url))),
    Effect.orElseSucceed(() => Option.none<string>()),
  );
});

/** The most assets of one page whose delivery is asked about: as many as one Core Media public-use question names. */
const MAXIMUM_PAGE_MEDIA = 100;

/** The Media state of every asset a text places, asked once each and bounded. */
const mediaOf = Effect.fn('StorefrontRender.mediaOf')(function* mediaIndexOf(contents: readonly StorefrontContent[]) {
  const media = yield* MediaDelivery;
  const publicIds = new Map<string, string | undefined>();
  const collect = (blocks: StorefrontContent['blocks']): void => {
    for (const block of blocks) {
      if (block.type === 'mediaPlacement') {
        const assetId = block.assetRef.resourceId.toLowerCase();
        publicIds.set(assetId, block.publicId ?? publicIds.get(assetId));
      } else if (block.type === 'blockReference' && block.content.status === 'PUBLISHED') {
        collect(block.content.blocks);
      }
    }
  };
  for (const content of contents) {
    collect(content.blocks);
  }
  const states = yield* Effect.forEach(
    [...publicIds].slice(0, MAXIMUM_PAGE_MEDIA),
    ([assetId, publicId]) => Effect.map(media.stateOf({ assetId, publicId }), (state) => [assetId, state] as const),
    { concurrency: 4 },
  );
  return new Map(states);
});

interface Section {
  readonly content: StorefrontContent;
  readonly section: RenderContentSection;
}

/** The sections of some published texts with their links resolved and their media asked about. */
const sectionsOf = Effect.fn('StorefrontRender.sectionsOf')(function* sections(
  contents: readonly StorefrontContent[],
  input: PageBuild,
) {
  const media = yield* mediaOf(contents);
  const { contentRoutes, context, customerSession } = input;
  return yield* Effect.forEach(
    contents,
    (content) =>
      Effect.map(
        resolveContentLinks(content, {
          application: context.application,
          contentRoutes,
          context,
          customerSession,
        }),
        (index): Section => ({ content, section: contentSectionOf(content, index, media) }),
      ),
    { concurrency: 2 },
  );
});

type ContentAnswer = Extract<ContentFactsAnswer, { readonly outcome: 'DISCLOSED' }>;

/** Whether a disclosed text is the use, language, subject and scope asked for: nothing else is shown on the page. */
const isProductText = (
  answer: ContentAnswer,
  context: StorefrontRequestContext,
  safe: SafeProduct,
  asked: { readonly scope: ContentScope; readonly useKey: string },
): boolean => {
  const { facts, servedScope } = answer;
  const { subject } = facts;
  return (
    scopeKey(servedScope) === scopeKey(asked.scope) &&
    facts.useKey === asked.useKey &&
    facts.language === context.language &&
    subject !== undefined &&
    'productId' in subject &&
    sameIdentity(subject.productId, safe.target.productRef.resourceId)
  );
};

/**
 * The Content a Product page shows beside the Product's own facts: the uses the deployment names, each read in its own
 * scope with the Product as the subject. It is optional. A use that is not selected, not published, not disclosed, not
 * the use, language, subject and scope asked for, or that cannot be read is left out, and the page stays as it is.
 */
const productContents = Effect.fn('StorefrontRender.productContents')(function* contentsOfProduct(
  input: PageBuild,
  safe: SafeProduct,
) {
  const contents = yield* ContentFacts;
  const { context, profile } = input;
  const found = yield* Effect.forEach(
    profile.contentUses.product,
    ({ scope, useKey }) =>
      contents
        .read({
          ...ownerOf(input),
          pageUse: { subject: safe.target.productRef, useKey },
          scope,
        })
        .pipe(
          Effect.map((answer) =>
            answer.outcome === 'DISCLOSED' && isProductText(answer, context, safe, { scope, useKey })
              ? Option.some(answer.facts)
              : Option.none<StorefrontContent>(),
          ),
          (read) => orLeftOut(read, Option.none<StorefrontContent>()),
        ),
    { concurrency: 1 },
  );
  return found.flatMap(Option.toArray);
});

const variantsOf = (product: TruthfulProduct): readonly RenderVariant[] =>
  product.variants.map(({ axisValues, name, unitId, unitLabel, variantId }) => ({
    axisValues,
    id: variantId.toLowerCase(),
    label: name,
    unitId,
    unitLabel,
  }));

/** The Product's axes exactly as the API stated them for the Variants it listed. */
const variantAxesOf = (product: TruthfulProduct): readonly RenderVariantAxis[] | undefined =>
  product.variantAxes?.map(({ axisId, label, values }) => ({ id: axisId, label, values }));

const productOf = Effect.fn('StorefrontRender.productOf')(function* productSection(
  input: PageBuild,
  safe: SafeProduct,
) {
  const { outcome } = input;
  const variants = variantsOf(safe.product);
  const { selection } = outcome;
  // A preselection is exactly the Variant a valid link named, and it is one the Product lists: nothing else is chosen.
  const preselected =
    selection === undefined
      ? undefined
      : variants.find(({ id }) => id === selection.variantRef.resourceId.toLowerCase());
  const purchase =
    preselected?.unitId === undefined || selection === undefined
      ? Option.none()
      : yield* readPurchaseFacts({
          ...purchaseOwnerOf(input),
          productRef: safe.target.productRef,
          quantity: input.quantity ?? INITIAL_QUANTITY,
          unitId: preselected.unitId,
          variantRef: selection.variantRef,
        });
  return {
    description: safe.product.description,
    name: safe.product.name,
    preselectedVariantId: preselected?.id,
    productId: safe.target.productRef.resourceId.toLowerCase(),
    purchase: Option.getOrUndefined(purchase),
    purchaseScope: yield* purchaseScopeOf(purchaseOwnerOf(input)),
    variantAxes: variantAxesOf(safe.product),
    variantParameter: input.profile.queryClasses.variantParameter,
    variants,
  } satisfies RenderProduct;
});

interface Facets {
  readonly breadcrumb: readonly RenderBreadcrumb[];
  /** The page's own texts: the head takes its SEO fields from them. */
  readonly contents: readonly Section[];
  readonly heading: string;
  readonly jsonLd: readonly RenderJsonLd[];
  readonly ogType: 'article' | 'website';
  readonly product: Option.Option<RenderProduct>;
  readonly title: string;
}

const firstText = (contents: readonly Section[], field: SeoField): string | undefined =>
  contents.map(({ content }) => seoTextOf(content, field)).find((text) => text !== undefined);

const pathOf = (home: Option.Option<string>, input: PageBuild, heading: string): readonly RenderBreadcrumb[] => {
  const { homeLabel } = input.presentation;
  return homeLabel === undefined
    ? []
    : Option.match(home, {
        onNone: () => [],
        onSome: (href) => [
          { href, name: homeLabel },
          { href: input.outcome.canonical, name: heading },
        ],
      });
};

const withCrumbs = (breadcrumb: readonly RenderBreadcrumb[], jsonLd: readonly RenderJsonLd[]): RenderJsonLd[] => [
  ...jsonLd,
  ...Option.toArray(Option.fromUndefinedOr(breadcrumbJsonLd(breadcrumb))),
];

const homeOf = (input: PageBuild) =>
  input.outcome.target.kind === 'HOMEPAGE' ? Effect.succeed(Option.none<string>()) : homeUrlOf(input.outcome.language);

const contentFacets = Effect.fn('StorefrontRender.contentFacets')(function* ofContent(
  input: PageBuild,
  safe: SafeContent,
) {
  const [contents, home] = yield* Effect.all([sectionsOf([safe.content], input), homeOf(input)], { concurrency: 2 });
  const heading = safe.content.title;
  const breadcrumb = pathOf(home, input, heading);
  const article =
    safe.content.kind === 'ARTICLE'
      ? [
          articleJsonLd({
            author: safe.content.attribution?.author,
            description: seoTextOf(safe.content, 'description'),
            headline: heading,
            language: input.outcome.language,
            publisher: publisherNameOf(safe.content),
            url: input.outcome.canonical,
          }),
        ]
      : [];
  return {
    breadcrumb,
    contents,
    heading,
    jsonLd: withCrumbs(breadcrumb, article),
    ogType: safe.content.kind === 'ARTICLE' ? 'article' : 'website',
    product: Option.none(),
    title: seoTextOf(safe.content, 'title') ?? heading,
  } satisfies Facets;
});

const productFacets = Effect.fn('StorefrontRender.productFacets')(function* ofProduct(
  input: PageBuild,
  safe: SafeProduct,
) {
  const [product, texts, home] = yield* Effect.all(
    [productOf(input, safe), productContents(input, safe), homeOf(input)],
    {
      concurrency: 3,
    },
  );
  const contents = yield* sectionsOf(texts, input);
  const breadcrumb = pathOf(home, input, product.name);
  return {
    breadcrumb,
    contents,
    heading: product.name,
    // A Product is described by what its owners state: never an Offer, which would need a price and an availability
    // that are a total before Tax and informational only (#896, #874).
    jsonLd: withCrumbs(breadcrumb, [
      productJsonLd({ description: product.description, name: product.name, url: input.outcome.canonical }),
    ]),
    ogType: 'website',
    product: Option.some(product),
    title: firstText(contents, 'title') ?? product.name,
  } satisfies Facets;
});

const homepageFacets = Effect.fn('StorefrontRender.homepageFacets')(function* ofHomepage(input: PageBuild) {
  const contents = yield* sectionsOf(input.homepageContents ?? [], input);
  return {
    breadcrumb: [],
    contents,
    heading: contents[0]?.section.title ?? input.presentation.homeTitle,
    jsonLd: [],
    ogType: 'website',
    product: Option.none(),
    title: firstText(contents, 'title') ?? contents[0]?.section.title ?? input.presentation.homeTitle,
  } satisfies Facets;
});

const categoryFacets = Effect.fn('StorefrontRender.categoryFacets')(function* ofCategory(
  safe: Extract<SafeTargetResolution, { readonly family: 'PRODUCT_CATEGORY' }>,
) {
  const renderer = yield* CategoryPageRenderer;
  const page = yield* renderer.render(safe.category);
  return {
    breadcrumb: page.breadcrumb,
    contents: [],
    heading: page.heading,
    jsonLd: [],
    ogType: 'website',
    product: Option.none(),
    title: page.heading,
  } satisfies Facets;
});

const facetsOf = (input: PageBuild) =>
  Match.value(input.safe).pipe(
    Match.discriminatorsExhaustive('family')({
      CONTENT: (safe) => contentFacets(input, safe),
      HOMEPAGE: () => homepageFacets(input),
      PRODUCT: (safe) => productFacets(input, safe),
      PRODUCT_CATEGORY: categoryFacets,
    }),
  );

/**
 * The one verified representation of a page, made after the resolver decided it is a page. Its head, body, structured
 * data and hydrated state are read from the value this returns, which holds one address revision: the page's own canonical
 * address was asked for again and had to be the same address at the same revision, or the request is an outage the next
 * request decides again. Every alternate language was verified with the owners, and every link was resolved through the
 * address authority and the disclosure gate, so nothing in it is a name turned into an address or a fact turned into an
 * offer.
 */
export const buildPageView = Effect.fn('StorefrontRender.buildPageView')(function* build(input: PageBuild) {
  const { context, customerSession, outcome, profile } = input;
  const [parts, verified] = yield* Effect.all(
    [
      facetsOf(input),
      verifyAlternates({
        canonical: outcome.canonical,
        context,
        customerSession,
        profile,
        revision: outcome.revision,
        target: outcome.target,
      }),
    ],
    { concurrency: 2 },
  );
  const head = headOf({
    alternates: verified.alternates,
    canonical: outcome.canonical,
    description: firstText(parts.contents, 'description'),
    jsonLd: parts.jsonLd,
    language: outcome.language,
    ogType: parts.ogType,
    shareDescription: firstText(parts.contents, 'shareDescription'),
    shareTitle: firstText(parts.contents, 'shareTitle'),
    siteName: parts.contents.map(({ content }) => publisherNameOf(content)).find((name) => name !== undefined),
    title: parts.title,
    xDefault: verified.xDefault,
  });
  return {
    breadcrumb: parts.breadcrumb,
    contents: parts.contents.map(({ section }) => section),
    head:
      profile.indexable === false
        ? {
            alternates: [],
            description: head.description,
            jsonLd: [],
            language: head.language,
            robots: 'noindex,nofollow',
            title: head.title,
          }
        : head,
    heading: parts.heading,
    kind: outcome.target.kind,
    language: outcome.language,
    product: Option.getOrUndefined(parts.product),
    revision: outcome.revision,
  } satisfies PageView;
});
