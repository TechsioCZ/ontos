import { Effect, Option, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import {
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type {
  StorefrontSearchLink,
  StorefrontSearchProduct,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { exchange, httpStatusField } from './http.mts';
import type { Exchange } from './http.mts';
import type { GuestRead } from './outcomes.mts';
import { check, needOnDev, record } from './report.mts';
import type { ProofFields, ProofVerdict } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { typedPrefix } from './staff.mts';

/*
 * Result links on DEV (#1695, #1704 H1-05): every hit names the storefront address of the exact Product, Variant,
 * Category or article. The proof checks the address Search returned, then opens it as an anonymous visitor (no token,
 * no cookie, redirects reported and never followed) and requires the page to be that exact record: its heading is
 * the hit's name, a Product page offers a Variant only that Product has, and an exact-Variant link opens with that
 * Variant marked current. Category and article links are followed on the suggestion groups' run Categories and Content.
 * Where the deployed storefront serves no such page the check is BLOCKED, never PASS.
 */

const PHASE = 'storefront';

export const STOREFRONT_PAGES_NEED =
  'A deployed storefront (apps/storefront-reference) serving the Demo storefront application at the hosts Storefront ' +
  'Registry publishes, so a Search result link opens its page on DEV (D25, #1575).';
export const SEARCH_LINKS_NEED =
  'Search result links on DEV: Storefront Registry routing for the Demo storefront so hits carry an available link.';

export const LinkKindSchema = Schema.Literals(['category', 'content', 'product', 'variant']);
export type LinkKind = typeof LinkKindSchema.Type;
const FULL_SEARCH = 'full search';

/** One hit to follow: the record it names, the name it shows and the link Search returned for it. */
export interface LinkTarget {
  readonly id: string;
  readonly kind: LinkKind;
  readonly link: StorefrontSearchLink | null;
  readonly name: string;
  readonly packageMatch?: boolean;
  /** Where the hit was answered: full search or suggestions. */
  readonly source: string;
  /** A Product's own Variant (only that Product has it); for an exact choice, the Variant the link must select. */
  readonly variantId?: string;
}

interface Judgement {
  readonly fields: ProofFields;
  readonly verdict: ProofVerdict;
}

const judged = (verdict: ProofVerdict, fields: ProofFields): Judgement => ({ fields, verdict });

/** The text React writes for a heading: the five characters it escapes, nothing else. */
export const escapeHtml = (text: string) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;');

/** The address Search returned: an available, absolute https address that keeps (only) the exact choice it names. */
export const judgeAddress = (target: LinkTarget): Judgement & { readonly url?: URL } => {
  const { link } = target;
  if (link === null) {
    return judged('BLOCKED', { link: 'absent' });
  }
  if (link.state === 'unavailable') {
    return judged('BLOCKED', { link: 'unavailable', reason: link.reason });
  }
  const url = URL.parse(link.url);
  if (url === null || url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    return judged('FAIL', { link: 'not an absolute https address without credentials' });
  }
  const selections = new Set(url.searchParams.values());
  const fields = { host: url.host, navigationHint: link.navigationHint ?? 'none' };
  const selects = (id: string | undefined) => id !== undefined && selections.has(id);
  if (target.kind === 'variant') {
    const exact = selects(target.variantId);
    return exact ? { ...judged('PASS', fields), url } : judged('FAIL', { ...fields, link: 'drops the exact choice' });
  }
  if (target.packageMatch === true && link.navigationHint !== 'not_applied') {
    return judged('FAIL', { ...fields, link: 'package hint must be not_applied' });
  }
  if (target.kind === 'product' && (selections.size > 0 || url.hash !== '')) {
    return judged('FAIL', { ...fields, link: 'expected a bare Product address' });
  }
  return { ...judged('PASS', fields), url };
};

const anchorTags = (html: string) => html.match(/<a\b[^>]*>/giu) ?? [];
const namesVariant = (tag: string, variantId: string) =>
  tag.includes(`=${variantId}"`) || tag.includes(`=${variantId}&amp;`);
const isCurrent = (tag: string) => tag.includes('aria-current="true"');

/** The page the address opened: that exact record, judged from the first HTML the storefront serves. */
export const judgePage = (target: LinkTarget, answer: Exchange): Judgement => {
  if (answer.status === null) {
    return judged('BLOCKED', { page: 'no answer from the storefront host' });
  }
  if (answer.status === 503) {
    return judged('BLOCKED', { page: 'storefront unavailable' });
  }
  if (answer.status >= 300 && answer.status < 400) {
    return judged('FAIL', { page: 'redirect: the link is not the current address' });
  }
  if (answer.status !== 200) {
    return judged('FAIL', { page: 'no page' });
  }
  const html = answer.body;
  const heading = html.includes(`<h1>${escapeHtml(target.name)}</h1>`);
  const anchors = anchorTags(html);
  const variantId = target.variantId ?? '';
  const offersVariant = anchors.some((tag) => namesVariant(tag, variantId));
  const current = anchors.filter(isCurrent);
  const fields = { currentVariants: current.length, heading, offersVariant };
  if (target.kind === 'product') {
    return judged(heading && offersVariant && current.length === 0 ? 'PASS' : 'FAIL', fields);
  }
  if (target.kind === 'variant') {
    const selected = current.length === 1 && current.every((tag) => namesVariant(tag, variantId));
    return judged(heading && selected ? 'PASS' : 'FAIL', fields);
  }
  return judged(heading ? 'PASS' : 'FAIL', { heading });
};

/** Opens a storefront page as an anonymous visitor: no token, no cookie, a redirect reported, never followed. */
export const openPage = (url: URL) =>
  Effect.gen(function* open() {
    const http = yield* HttpClient.HttpClient;
    return yield* exchange(
      http,
      HttpClientRequest.get(url.href).pipe(HttpClientRequest.setHeader('accept', 'text/html')),
    );
  });

const KIND_LABEL = {
  category: 'Category',
  content: 'article',
  product: 'Product',
  variant: 'exact Variant',
} satisfies Readonly<Record<LinkKind, string>>;

const canonicalOf = (html: string) => {
  const tags = (html.match(/<link\b[^>]*>/giu) ?? []).filter((tag) => /\srel=["']canonical["']/iu.test(tag));
  return tags.length === 1 ? (/\shref=["'](?<href>[^"']+)["']/iu.exec(tags[0] ?? '')?.groups?.['href'] ?? null) : null;
};

/** Checks one hit's address, then opens it and checks the page; records one check either way. */
export const followLink = (target: LinkTarget) =>
  Effect.gen(function* follow() {
    const step = `${target.source} ${KIND_LABEL[target.kind]} link opens that exact ${KIND_LABEL[target.kind]}`;
    const expected = 'an available https address keeping the exact choice, opening the page of exactly this record';
    const address = judgeAddress(target);
    if (address.url === undefined) {
      if (address.verdict === 'BLOCKED') {
        yield* needOnDev(SEARCH_LINKS_NEED);
      }
      yield* record(check(PHASE, step, address.verdict, { expected, fields: { ...address.fields, id: target.id } }));
      return Option.none<string | null>();
    }
    const answer = yield* openPage(address.url);
    const page = judgePage(target, answer);
    if (page.verdict === 'BLOCKED') {
      yield* needOnDev(STOREFRONT_PAGES_NEED);
    }
    yield* record(
      check(PHASE, step, page.verdict, {
        expected,
        fields: { ...address.fields, ...page.fields, id: target.id },
        ...httpStatusField(answer.status),
      }),
    );
    return page.verdict === 'PASS' ? Option.some(canonicalOf(answer.body)) : Option.none<string | null>();
  });

const strict = { onExcessProperty: 'error' } as const;
const fullAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);
const suggestionsAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchSuggestionsSchema), strict);

/** The run Product as the proof seeded it: its ID, current name and word, and the one Variant only it has. */
export interface LinkedProduct {
  readonly marker: string;
  readonly productId: string;
  readonly productName: string;
  readonly variantId: string;
}

const productTargets = (source: string, items: readonly StorefrontSearchProduct[], product: LinkedProduct) =>
  items.flatMap((item): LinkTarget[] => {
    const exact = item.exactTarget;
    if (exact !== undefined) {
      return [
        {
          id: item.productId,
          kind: exact.kind === 'package' ? 'product' : 'variant',
          link: item.link ?? null,
          name: item.name,
          packageMatch: exact.kind === 'package',
          source,
          variantId: exact.variantId,
        },
      ];
    }
    return item.productId === product.productId
      ? [
          {
            id: item.productId,
            kind: 'product',
            link: item.link ?? null,
            name: item.name,
            source,
            variantId: product.variantId,
          },
        ]
      : [];
  });

const groupTargets = (full: Exchange): LinkTarget[] =>
  Option.match(full.status === 200 ? fullAnswer(full.body) : Option.none(), {
    onNone: (): LinkTarget[] => [],
    onSome: ({ categories, content }) => [
      ...(categories.state === 'ready' ? categories.items : []).map((item): LinkTarget => ({
        id: item.categoryId,
        kind: 'category',
        link: item.link ?? null,
        name: item.name,
        source: FULL_SEARCH,
      })),
      ...(content.state === 'ready' ? content.items : []).map((item): LinkTarget => ({
        id: item.contentId,
        kind: 'content',
        link: item.link ?? null,
        name: item.name,
        source: FULL_SEARCH,
      })),
    ],
  });
/** Every hit kind an answer carries: the run Product, exact choices, Categories and articles. */
export const linkTargets = (full: Exchange, suggestions: Exchange, product: LinkedProduct): readonly LinkTarget[] => {
  const fromFull = Option.match(full.status === 200 ? fullAnswer(full.body) : Option.none(), {
    onNone: (): LinkTarget[] => [],
    onSome: ({ products }) => [...productTargets(FULL_SEARCH, products.items, product), ...groupTargets(full)],
  });
  const fromSuggestions = Option.match(
    suggestions.status === 200 ? suggestionsAnswer(suggestions.body) : Option.none(),
    {
      onNone: (): LinkTarget[] => [],
      onSome: ({ groups }) =>
        groups.flatMap((group): LinkTarget[] =>
          group.group === 'PRODUCTS' ? productTargets('suggestions', group.items, product) : [],
        ),
    },
  );
  return [...fromFull, ...fromSuggestions];
};

const UNSEEN = {
  variant: 'a hit with an exact Variant (a code search: exact-codes.mts)',
} satisfies Readonly<Record<'variant', string>>;

/**
 * Follows the link of every hit the run Product's full search and suggestions answer, and of the exact-Variant hits
 * the code checks saw (`exact-codes.mts`), and reports each kind this run did not see as BLOCKED, so a run without
 * links or pages never reads as proven.
 */
export const runLinkChecks = (read: GuestRead, product: LinkedProduct, exactHits: readonly LinkTarget[] = []) =>
  Effect.gen(function* links() {
    const full = yield* read('full', { limit: 24, locale: STOREFRONT_LOCALE, query: product.marker });
    const suggestions = yield* read('suggestions', { locale: STOREFRONT_LOCALE, query: typedPrefix(product.marker) });
    const targets = [...linkTargets(full, suggestions, product), ...exactHits];
    if (!targets.some(({ kind }) => kind === 'product')) {
      yield* record(
        check(PHASE, 'run Product link', 'FAIL', {
          expected: 'the run Product among the full search and suggestion hits',
          fields: { hits: targets.length },
          ...httpStatusField(full.status),
        }),
      );
    }
    const pages: { canonical: string | null; target: LinkTarget }[] = [];
    for (const target of targets) {
      const canonical = yield* followLink(target);
      if (Option.isSome(canonical)) {
        pages.push({ canonical: canonical.value, target });
      }
    }
    for (const { canonical, target } of pages) {
      if (target.kind !== 'variant') {
        continue;
      }
      const bare = pages.filter(({ target: other }) => other.kind === 'product' && other.id === target.id);
      const same = canonical !== null && bare.every((page) => page.canonical === canonical);
      const verdict = same ? 'PASS' : 'FAIL';
      yield* record(
        check(PHASE, 'exact Variant shares the Product canonical', bare.length === 0 ? 'BLOCKED' : verdict, {
          expected: 'one identical canonical on the bare Product and exact Variant pages',
          fields: { id: target.id },
        }),
      );
    }
    for (const [kind, needed] of Object.entries(UNSEEN)) {
      if (!targets.some((target) => target.kind === kind)) {
        yield* record(check(PHASE, `${kind} link`, 'BLOCKED', { expected: `${needed} in this run` }));
      }
    }
  });

const GROUP_UNSEEN = {
  category: 'a ready Full Search Category group naming a run Category',
  content: 'a ready Full Search Content group naming a run article',
} as const;
/** Follows every Category and article hit of the suggestion groups' run word. */
export const runGroupLinkChecks = (full: Exchange) =>
  Effect.gen(function* groupLinks() {
    const targets = groupTargets(full);
    for (const target of targets) {
      yield* followLink(target);
    }
    for (const [kind, needed] of Object.entries(GROUP_UNSEEN)) {
      if (!targets.some((target) => target.kind === kind)) {
        yield* record(check(PHASE, `${kind} link`, 'BLOCKED', { expected: needed, ...httpStatusField(full.status) }));
      }
    }
  });
