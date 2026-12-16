import '../d24/server-only.ts';
import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import type { StorefrontRequestContext, StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { Effect, Match, Option } from 'effect';
import type { Redacted } from 'effect';

import { StorefrontLinks } from '../address/links.ts';
import { DisclosureGate } from '../resolution/disclosure-gate.ts';
import { internalLinkTarget } from '../routing/internal-link.ts';
import type { ContentTarget } from '../routing/target-resolution.ts';
import { orSkipped } from './optional-read.ts';
import { isSafeHref } from './view/encoding.ts';

/** An external address is an absolute `https` one: a relative, scheme-relative or `http` address is never one the editor may write. */
const isHttpsAddress = (value: string): boolean =>
  isSafeHref(value) && URL.canParse(value) && new URL(value).protocol === 'https:';

type Block = StorefrontContent['blocks'][number];
type Span = Extract<Block, { readonly type: 'paragraph' }>['spans'][number];
type Of<Type extends Block['type']> = Extract<Block, { readonly type: Type }>;

/** A link as the published Content states it: typed references, never an address. */
export type PublishedLinkTarget = Extract<Span, { readonly type: 'link' }>['link']['target'];

/** The most distinct internal targets one page asks the disclosure gate about; a link beyond it is shown as text. */
export const MAXIMUM_CHECKED_LINKS = 16;

/** The addresses of the links of one page, by the key of their target. A target with no entry is shown as text. */
export type LinkIndex = ReadonlyMap<string, string>;

const refKey = (ref: { readonly resourceId: string; readonly resourceType: string; readonly tenantId: string }) =>
  `${ref.tenantId}|${ref.resourceType}|${ref.resourceId.toLowerCase()}`;

/**
 * The identity of a link's target: two links to the same thing share it and are asked about once. A Variant has no page
 * of its own and its link does not name its Product, so no address is made up for it, and an unusable link has none.
 */
export const linkKey = (target: PublishedLinkTarget): Option.Option<string> =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('type')({
      content: (link) =>
        link.usable ? Option.some(`content|${refKey(link.contentRef)}|${link.useKey}`) : Option.none(),
      external: (link) => (link.usable ? Option.some(`external|${link.url}`) : Option.none()),
      product: (link) => Option.some(`product|${refKey(link.productRef)}`),
      productCategory: (link) => Option.some(`category|${refKey(link.productCategoryRef)}`),
      variant: () => Option.none(),
    }),
  );

const spanLinks = (spans: readonly Span[] | undefined): PublishedLinkTarget[] =>
  (spans ?? []).flatMap((span) => (span.type === 'link' ? [span.link.target] : []));

const linksOfSource = (source: { readonly link?: { readonly target: PublishedLinkTarget } | undefined } | undefined) =>
  source?.link === undefined ? [] : [source.link.target];

const linksOfTable = (table: Of<'comparisonTable'>): PublishedLinkTarget[] => [
  ...spanLinks(table.caption),
  ...table.rows.flatMap((row) => Object.values(row.cells).flatMap(spanLinks)),
];

const generalLinks = (block: Block): PublishedLinkTarget[] =>
  Match.value(block).pipe(
    Match.discriminatorsExhaustive('type')({
      banner: (banner) => [...spanLinks(banner.text), ...linksOfSource(banner)],
      blockReference: (reference) =>
        reference.content.status === 'PUBLISHED' ? reference.content.blocks.flatMap(generalLinks) : [],
      bulletList: (list) => list.items.flatMap(spanLinks),
      collectionItem: (item) => [...spanLinks(item.text), item.target],
      comparisonTable: linksOfTable,
      heading: () => [],
      marketing: (marketing) => [...spanLinks(marketing.sellingArgument), ...spanLinks(marketing.topicalText)],
      mediaPlacement: (media) => [
        ...spanLinks(media.caption),
        ...spanLinks(media.summary),
        ...spanLinks(media.transcript),
      ],
      paragraph: (paragraph) => spanLinks(paragraph.spans),
      procedure: (procedure) => procedure.steps.flatMap(({ spans }) => spanLinks(spans)),
      questionAnswer: (question) => spanLinks(question.answer),
      testResult: (result) => [...spanLinks(result.findings), ...linksOfSource(result.source)],
    }),
  );

/** Every link target of a published text, in the order it is read. */
export const linkTargetsOf = (content: StorefrontContent): readonly PublishedLinkTarget[] => [
  ...content.blocks.flatMap(generalLinks),
  ...(content.attribution?.sources ?? []).flatMap(linksOfSource),
];

export interface LinkResolution {
  readonly application: StorefrontRequestContext['application'];
  /** The Content pages the application approved, the only ones a link to Content can lead to. */
  readonly contentRoutes?: readonly ContentTarget[] | undefined;
  readonly context: StorefrontRequestContext;
  readonly customerSession?: Redacted.Redacted | undefined;
}

const targetOf = (linked: ReturnType<typeof internalLinkTarget>): Option.Option<StorefrontRouteTarget> =>
  linked.outcome === 'TARGET' ? Option.some(linked.target) : Option.none();

const routeOf = (
  application: StorefrontRequestContext['application'],
  target: PublishedLinkTarget,
  contentRoutes: readonly ContentTarget[],
): Option.Option<StorefrontRouteTarget> =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('type')({
      content: (link) =>
        link.usable
          ? targetOf(
              internalLinkTarget(
                application,
                { contentRef: link.contentRef, kind: 'CONTENT' },
                { contentRoutes: contentRoutes.filter(({ pageUse }) => pageUse.useKey === link.useKey) },
              ),
            )
          : Option.none(),
      external: () => Option.none(),
      product: (link) => targetOf(internalLinkTarget(application, { kind: 'PRODUCT', productRef: link.productRef })),
      productCategory: (link) =>
        targetOf(internalLinkTarget(application, { categoryRef: link.productCategoryRef, kind: 'PRODUCT_CATEGORY' })),
      variant: () => Option.none(),
    }),
  );

/**
 * The addresses of the links of a published text. An internal link leads to the canonical address of the target the
 * application itself owns for the page's language, and only to one the disclosure gate shows to this visitor, so a
 * link never names the address of a Product or page the visitor may not know (C2-F17). An external link is an `https`
 * address the Content owner judged usable at this read. A target that has no address, is not disclosed, cannot be asked
 * about or is beyond the bound has no entry, and its link is text: nothing is guessed from a name or a Category.
 */
export const resolveContentLinks = Effect.fn('StorefrontRender.resolveContentLinks')(function* resolveLinks(
  content: StorefrontContent,
  { application, contentRoutes = [], context, customerSession }: LinkResolution,
) {
  const links = yield* StorefrontLinks;
  const gate = yield* DisclosureGate;
  const index = new Map<string, string>();
  const internal = new Map<string, StorefrontRouteTarget>();
  const wanted = new Map(
    linkTargetsOf(content).flatMap((target) =>
      Option.match(linkKey(target), { onNone: () => [], onSome: (key) => [[key, target] as const] }),
    ),
  );
  for (const [key, target] of wanted) {
    if (target.type === 'external') {
      if (target.usable && isHttpsAddress(target.url)) {
        index.set(key, target.url);
      }
    } else if (internal.size < MAXIMUM_CHECKED_LINKS) {
      Option.map(routeOf(application, target, contentRoutes), (route) => internal.set(key, route));
    }
  }
  yield* Effect.forEach(
    internal,
    ([key, route]) =>
      Effect.gen(function* checkLink() {
        if (links.checksAnonymousDisclosure !== true || customerSession !== undefined) {
          const owner = customerSession === undefined ? { context } : { context, customerSession };
          const verdict = yield* gate.check({ ...owner, target: route });
          if (verdict.outcome !== 'DISCLOSED') {
            return;
          }
        }
        if (route.kind === 'PRODUCT' && content.destinations !== undefined) {
          const destination = content.destinations.find((item) => item.productId === route.productRef.resourceId);
          if (destination !== undefined && isHttpsAddress(destination.url)) {
            index.set(key, destination.url);
          }
          return;
        }
        const url = yield* links.canonicalUrl(route, context.language);
        if (Option.isSome(url) && isSafeHref(url.value.url)) {
          index.set(key, url.value.url);
        }
      }).pipe(orSkipped),
    { concurrency: 4, discard: true },
  );
  return index;
});
