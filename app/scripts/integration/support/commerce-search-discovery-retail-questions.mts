import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { StorefrontForbiddenProblemSchema } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { discoveryExpectedFacts, discoveryLimitCorpus } from './commerce-search-discovery-expected.mts';

/*
 * A signed-in Retail shopper's own range on Full Search and suggestions, through the real storefront edge, Customer
 * Context, Assortment and Commerce Search (#1627). The shopper's listing already proves that Assortment excludes one
 * corpus Product for this profile; the same profile must get exactly that range on the other two questions, a Guest
 * the public one, and after revocation a refusal on the very next question instead of a Guest answer.
 */

interface RetailQuestionClient {
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
  /** Normalized values no response header may carry: identities, the corpus, secrets and the session. */
  readonly privateHeaders: readonly string[];
  /** Once the shopper holds a continuation, whether a normalized body or header reflects it. */
  readonly reflectsCursor?: (normalized: string) => boolean;
}

interface RetailQuestionSelection {
  readonly marketId: string;
  readonly retail: { readonly principalId: string; readonly profileId: string };
  readonly session: Redacted.Redacted;
}

/** The corpus Product the shopper's Assortment excludes: the listing answers the shopper indexes 0, 2, 5, 3 and 4. */
const excludedIndex = 1;
const routes = { full: 'searches', suggestions: 'search-suggestions' } as const;
type Route = keyof typeof routes;
const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const normalize = (value: string) => value.normalize('NFC').toLowerCase();
const decodeFull = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), {
  onExcessProperty: 'error',
});
const decodeSuggestions = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchSuggestionsSchema), {
  onExcessProperty: 'error',
});
const decodeForbidden = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontForbiddenProblemSchema), {
  onExcessProperty: 'error',
});

// A raw HTTP failure can include both the request body and the session header, even in a client exception span.
const transportFailure = () => new Error('Discovery Retail questions: transport failure');

const ask = Effect.fnUntraced(function* ask(
  client: RetailQuestionClient,
  route: Route,
  selection?: RetailQuestionSelection,
) {
  const headers = {
    authorization: `Bearer ${Redacted.value(client.bearer)}`,
    'ontos-channel': 'B2C',
    'x-correlation-id': randomUUID(),
  };
  const question = { locale: facts.intent.languageTag, query: discoveryLimitCorpus.query };
  const payload =
    selection === undefined
      ? question
      : { ...question, retail: { marketId: selection.marketId, retailProfileId: selection.retail.profileId } };
  const response = yield* HttpBody.json(payload).pipe(
    Effect.flatMap((body) =>
      HttpClient.post(`${client.d24BaseUrl}/storefront/v1/${routes[route]}`, {
        body,
        headers:
          selection === undefined
            ? headers
            : { ...headers, 'ontos-customer-session': Redacted.value(selection.session) },
      }),
    ),
    Effect.withTracerEnabled(false),
    Effect.mapError(transportFailure),
  );
  const body = yield* response.text.pipe(Effect.mapError(transportFailure));
  const fields = Object.entries(response.headers).flat().map(normalize);
  const normalizedBody = normalize(body);
  const privateValues =
    selection === undefined
      ? []
      : [selection.retail.principalId, selection.retail.profileId, Redacted.value(selection.session)].map(normalize);
  if (
    response.headers['cache-control'] !== 'no-store' ||
    response.headers['set-cookie'] !== undefined ||
    (client.reflectsCursor !== undefined &&
      (client.reflectsCursor(normalizedBody) || fields.some(client.reflectsCursor))) ||
    client.privateHeaders.some((value) => fields.some((field) => field.includes(value))) ||
    privateValues.some((value) => normalizedBody.includes(value) || fields.some((field) => field.includes(value)))
  ) {
    return yield* Effect.fail(new Error(`D24 Retail ${route}: private data or caching in the response`));
  }
  return { body, contentType: response.headers['content-type']?.split(';')[0], status: response.status };
});

/** The Products a Full Search or suggestions answer names, in answer order. */
const answeredProductIds = (route: Route, body: string): Option.Option<readonly string[]> =>
  route === 'full'
    ? decodeFull(body).pipe(Option.map(({ products }) => products.items.map(({ productId }) => productId)))
    : decodeSuggestions(body).pipe(
        Option.map(({ groups }) =>
          groups.flatMap((group) => (group.group === 'PRODUCTS' ? group.items.map(({ productId }) => productId) : [])),
        ),
      );

const sorted = (ids: readonly string[]) => [...ids].toSorted();

/**
 * Before revocation: the shopper's Full Search names exactly its own range, a Guest's the public one, and the
 * shopper's suggestions only Products of its range. The excluded Product appears nowhere in the shopper's answers.
 */
export const verifyDiscoveryRetailQuestions = Effect.fn('Discovery.retailQuestions')(function* retailQuestions(
  client: RetailQuestionClient,
  selection: RetailQuestionSelection,
  limitProductIds: readonly string[],
) {
  const excluded = limitProductIds[excludedIndex];
  if (excluded === undefined || limitProductIds.length !== discoveryLimitCorpus.products.length) {
    return yield* Effect.fail(new Error('Discovery Retail questions: invalid corpus identities'));
  }
  const own = limitProductIds.filter((id) => id !== excluded);
  const ownIds = new Set(own);
  for (const route of ['full', 'suggestions'] as const) {
    const answer = yield* ask(client, route, selection);
    const ids = Option.getOrUndefined(answeredProductIds(route, answer.body));
    const exact = route === 'full' ? isDeepStrictEqual(sorted(ids ?? []), sorted(own)) : true;
    if (
      answer.status !== 200 ||
      answer.contentType !== 'application/json' ||
      ids === undefined ||
      ids.length === 0 ||
      !exact ||
      !ids.every((id) => ownIds.has(id)) ||
      answer.body.includes(excluded)
    ) {
      return yield* Effect.fail(new Error(`D24 Retail ${route}: expected exactly the shopper's own range`));
    }
  }
  // The excluded Product is public: a Guest's Full Search names the whole corpus, so the difference is the shopper's.
  const guest = yield* ask(client, 'full');
  const guestIds = Option.getOrUndefined(answeredProductIds('full', guest.body));
  if (guest.status !== 200 || !isDeepStrictEqual(sorted(guestIds ?? []), sorted(limitProductIds))) {
    return yield* Effect.fail(new Error('D24 Guest full: expected the public corpus'));
  }
  return yield* Effect.void;
});

/** After revocation the same, still valid session is refused on both questions, never answered as a Guest. */
export const verifyDiscoveryRetailQuestionsRevoked = Effect.fn('Discovery.retailQuestionsRevoked')(
  function* retailQuestionsRevoked(
    client: RetailQuestionClient,
    selection: RetailQuestionSelection,
    limitProductIds: readonly string[],
  ) {
    for (const route of ['full', 'suggestions'] as const) {
      const answer = yield* ask(client, route, selection);
      const problem = Option.getOrUndefined(decodeForbidden(answer.body));
      if (
        answer.status !== 403 ||
        answer.contentType !== 'application/problem+json' ||
        problem?.code !== 'PROFILE_ACCESS_DENIED' ||
        limitProductIds.some((id) => answer.body.includes(id))
      ) {
        return yield* Effect.fail(
          new Error(`D24 Retail ${route}: expected 403 PROFILE_ACCESS_DENIED after revocation`),
        );
      }
    }
    return yield* Effect.void;
  },
);
