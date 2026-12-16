import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';

import type {
  RenderAlternate,
  RenderBreadcrumb,
  RenderHead,
  RenderJsonLd,
  RenderOpenGraph,
  RenderRobots,
} from './view/page-view.ts';

export type SeoField = NonNullable<StorefrontContent['seo']>['entries'][number]['field'];

/**
 * The text the Tenant published for one SEO field of a text, or none. Several entries of one field have no stated
 * preference (D23-G40), so none of them is preferred here either: the field has a text when every entry that is about
 * no Product states the same one, and has none when they differ or when each is about a Product. The choice is the same
 * for every request and never depends on the order the owner listed them in, and a text that is not chosen is never
 * replaced by a guess: the public title answers instead (C2-F05).
 */
export const seoTextOf = (content: StorefrontContent | undefined, field: SeoField): string | undefined => {
  const texts = new Set(
    (content?.seo?.entries ?? []).flatMap((entry) =>
      entry.field === field && entry.subjects.length === 0 ? [entry.text] : [],
    ),
  );
  const [only] = texts;
  return texts.size === 1 ? only : undefined;
};

/** The publisher the Tenant named in the SEO of a text, if it did. */
export const publisherNameOf = (content: StorefrontContent | undefined): string | undefined =>
  content?.seo?.publisher?.name;

/** `og:locale` spells a language `ll_TT`. */
export const openGraphLocale = (language: string): string => language.replaceAll('-', '_');

export interface HeadInput {
  /** Every verified language of the target, this one included, and none that was not verified. */
  readonly alternates: readonly RenderAlternate[];
  readonly canonical: string;
  readonly description: string | undefined;
  readonly jsonLd: readonly RenderJsonLd[];
  readonly language: string;
  readonly ogType: RenderOpenGraph['type'];
  readonly shareDescription: string | undefined;
  readonly shareTitle: string | undefined;
  readonly siteName: string | undefined;
  readonly title: string;
  readonly xDefault: string | undefined;
}

const INDEXABLE: RenderRobots = 'index,follow';

/**
 * The head of a successful page. Every address in it is a canonical address of this application: the page's own, and the
 * alternates that were verified language by language. `hreflang` is emitted only when there is another verified language
 * to point to, always with the page itself among them, and `x-default` only when the application designated a
 * language-neutral address that is among them. There is no image: no Media owner states a public address of one.
 */
export const headOf = (input: HeadInput): RenderHead => {
  const reciprocal = input.alternates.length > 1;
  const alternates = reciprocal ? input.alternates : [];
  const shareDescription = input.shareDescription ?? input.description;
  const xDefault =
    reciprocal && input.xDefault !== undefined && alternates.some(({ href }) => href === input.xDefault)
      ? input.xDefault
      : undefined;
  return {
    alternates,
    canonical: input.canonical,
    description: input.description,
    jsonLd: input.jsonLd,
    language: input.language,
    openGraph: {
      description: shareDescription,
      locale: openGraphLocale(input.language),
      siteName: input.siteName,
      title: input.shareTitle ?? input.title,
      type: input.ogType,
      url: input.canonical,
    },
    robots: INDEXABLE,
    title: input.title,
    xDefault,
  };
};

const SCHEMA = 'https://schema.org';

export const productJsonLd = (product: {
  readonly description: string | undefined;
  readonly name: string;
  readonly url: string;
}): RenderJsonLd => ({
  '@context': SCHEMA,
  '@type': 'Product',
  description: product.description,
  name: product.name,
  url: product.url,
});

export const articleJsonLd = (article: {
  readonly author: string | undefined;
  readonly description: string | undefined;
  readonly headline: string;
  readonly language: string;
  readonly publisher: string | undefined;
  readonly url: string;
}): RenderJsonLd => ({
  '@context': SCHEMA,
  '@type': 'Article',
  author: article.author === undefined ? undefined : { '@type': 'Person', name: article.author },
  description: article.description,
  headline: article.headline,
  inLanguage: article.language,
  mainEntityOfPage: article.url,
  publisher: article.publisher === undefined ? undefined : { '@type': 'Organization', name: article.publisher },
});

/** The path of a visitor through this storefront as it is really navigable: only when every step has an address. */
export const breadcrumbJsonLd = (steps: readonly RenderBreadcrumb[]): RenderJsonLd | undefined =>
  steps.length >= 2 && steps.every(({ href }) => href !== undefined)
    ? {
        '@context': SCHEMA,
        '@type': 'BreadcrumbList',
        itemListElement: steps.map(({ href, name }, position) => ({
          '@type': 'ListItem',
          item: href,
          name,
          position: position + 1,
        })),
      }
    : undefined;
