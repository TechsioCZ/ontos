import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { decodeGuestSearchFenceRow } from '@app/catalog-selection-contracts/guest-search-fence';
import { Effect, Option, Schema } from 'effect';

import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import { StorefrontProductSearchResponseSchema } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontProductSearchResults } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import type { discoveryEnglish } from './commerce-search-discovery-expected.mts';

export const discoveryUnavailable = (correlationId: string) => ({
  _tag: 'StorefrontUnavailableProblem',
  code: 'SEARCH_UNAVAILABLE',
  correlationId,
  detail: storefrontProblemCatalogue.SEARCH_UNAVAILABLE.csCZ,
  messageKey: storefrontProblemCatalogue.SEARCH_UNAVAILABLE.messageKey,
  retryable: true,
  severity: 'error',
  status: 503,
  title: 'search unavailable',
  type: 'https://ontos.dev/problems/commerce-storefront/search-unavailable',
});

const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const validLane = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
// The serving lane ID and its seal, Core active and Core invalidation revisions. A delivery ID is not a projection.
export const servingRevision = Schema.is(
  Schema.String.check(
    Schema.makeFilter((value) => {
      const [lane, ...revisions] = value.split(':');
      return (
        validLane(lane) && revisions.length === 3 && revisions.every((revision) => /^(?:0|[1-9]\d*)$/u.test(revision))
      );
    }),
  ),
);

const decodeResponse = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResponseSchema), {
  onExcessProperty: 'error',
});

/** The fixture labels resolve exclusively to the four IDs returned by Catalog's Actions. */
interface DiscoveryCatalog {
  readonly hidden: string;
  readonly hiddenVariant: string;
  readonly permitted: string;
  readonly permittedVariant: string;
}

const completeListing = (answer: StorefrontProductSearchResults, count: number) =>
  answer.items.length === count &&
  answer.nextCursor === undefined &&
  answer.facets === undefined &&
  answer.sort === 'RELEVANCE' &&
  (answer.total === undefined || answer.total === count);

/** Reject partial pages and extra fields as well as a wrong hit. Never echo a hidden result or a cursor. */
export const verifyDiscoveryListing = Effect.fn('Discovery.verifyListing')(function* verifyListing(
  catalog: DiscoveryCatalog,
  question: 'exactSku' | 'packageGtin' | 'title',
  body: string,
) {
  const refused = (reason: string) => Effect.fail(new Error(`D24 Guest ${question}: ${reason}`));
  if (catalog.permitted === catalog.hidden || catalog.permittedVariant === catalog.hiddenVariant) {
    return yield* refused('indistinguishable owner identities');
  }
  const expected = facts[question];
  const answer = Option.getOrUndefined(decodeResponse(body));
  if (answer?.state !== 'results') {
    return yield* refused('invalid or missing results');
  }
  const [item] = answer.items;
  if (
    item === undefined ||
    !completeListing(answer, expected.visibleProducts.length) ||
    item.productId !== catalog[expected.visibleProducts[0]] ||
    item.name !== facts.intent.permittedTitle
  ) {
    return yield* refused('expected only the permitted Czech Product');
  }
  const codes = item.matches.filter((match) => match.kind === 'code');
  if (
    codes.length !== expected.codeMatches.length ||
    expected.codeMatches.some(
      (code, index) => codes[index]?.code !== code.code || codes[index]?.historical !== code.historical,
    )
  ) {
    return yield* refused('wrong or ambiguous code reason');
  }
  if ('exactTarget' in expected) {
    if (
      item.exactTarget?.kind !== expected.exactTarget.kind ||
      item.exactTarget.variantId !== catalog[expected.exactTarget.variantId]
    ) {
      return yield* refused('expected the exact Current Variant');
    }
  } else if (question === 'packageGtin') {
    if (item.exactTarget !== undefined || item.matches.length !== expected.codeMatches.length) {
      return yield* refused('expected only a Current packaging GTIN reason without preselection');
    }
  } else if (
    item.exactTarget !== undefined ||
    !item.matches.some((match) => match.kind === 'text' && match.field === 'PRODUCT_TITLE')
  ) {
    return yield* refused('expected a title match without preselection');
  }
  return yield* Effect.void;
});

/** Bind the post-seed observation to the runtime transaction's Tenant and the locale of the requested slice. */
export const discoveryCatalogObservation = (
  tenantId: string,
  value: Schema.Json,
  locale: typeof facts.intent.languageTag | typeof discoveryEnglish.languageTag,
) => {
  const row = Option.getOrUndefined(decodeGuestSearchFenceRow(value));
  if (row === undefined || Option.isNone(row.fence)) {
    return Effect.fail(new Error('Discovery fixture: Catalog Guest fence unavailable'));
  }
  const basis = {
    incarnation: row.incarnation,
    inventoryEpoch: row.inventoryEpoch,
    locale,
    schemaVersion: '1',
    sourceEpoch: row.sourceEpoch,
    tenantId,
  };
  return Schema.decodeUnknownEffect(CatalogSearchBasisSchema)(
    Option.isSome(row.nextBoundary) ? { ...basis, nextBoundary: row.nextBoundary.value } : basis,
  ).pipe(
    Effect.mapError(() => new Error('Discovery fixture: invalid Catalog Guest basis')),
    Effect.map((parsed) => ({ basis: parsed, row })),
  );
};

export const discoveryCatalogBasis = (...input: Parameters<typeof discoveryCatalogObservation>) =>
  discoveryCatalogObservation(...input).pipe(Effect.map(({ basis }) => basis));
