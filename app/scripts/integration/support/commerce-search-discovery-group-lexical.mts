import { randomUUID } from 'node:crypto';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { discoveryLimitCorpus } from './commerce-search-discovery-expected.mts';

/*
 * H3-LEXICAL (#1639) group cases composed over the D24 stack. Categories and Content are matched by Core over the
 * group units the slice points at.
 *
 * Synonym and Czech word-form group cases are not composed here: no Lexicon rule is active while groups are on in
 * this journey, and no seeded group title holds a seed-dictionary lemma. CS/tests/unit/query-group-index.test.ts
 * proves them over real Core matching.
 */

interface GroupLexicalInput {
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
}

const searchesRoute = 'searches';
const suggestionsRoute = 'search-suggestions';
const RouteSchema = Schema.Literals([searchesRoute, suggestionsRoute]);
type Route = typeof RouteSchema.Type;
type FullAnswer = typeof StorefrontSearchResultsSchema.Type;
type SuggestionsAnswer = typeof StorefrontSearchSuggestionsSchema.Type;
const locale = 'cs-CZ';
const directQuery = 'kameninová sada';
const typoQuery = 'kamenimová sada';
const controlQuery = 'kxmxnimxvá sada';
const strict = { onExcessProperty: 'error' } as const;
const full = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);
const suggestions = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchSuggestionsSchema), strict);
const categoryNames = new Set<string>(discoveryLimitCorpus.categories);
const contentTitles = new Set<string>(discoveryLimitCorpus.content.map(({ title }) => title));

const failureOf = (caseName: string, route: Route, reason: string) =>
  new Error(`H3-LEXICAL group ${caseName} /storefront/v1/${route}: ${reason}`);

const sameNames = (expected: ReadonlySet<string>, items: readonly { readonly name: string }[]) =>
  items.length === expected.size &&
  new Set(items.map(({ name }) => name)).size === expected.size &&
  items.every(({ name }) => expected.has(name));

const readyGroupsMatch = (answer: FullAnswer, categories: ReadonlySet<string>, content: ReadonlySet<string>) =>
  answer.categories.state === 'ready' &&
  answer.content.state === 'ready' &&
  sameNames(categories, answer.categories.items) &&
  sameNames(content, answer.content.items);

const readyGroupsEmpty = (answer: FullAnswer) =>
  answer.categories.state === 'ready' &&
  answer.content.state === 'ready' &&
  answer.categories.items.length === 0 &&
  answer.content.items.length === 0;

const suggestionsMatch = (answer: SuggestionsAnswer, categories: ReadonlySet<string>, content: ReadonlySet<string>) => {
  const categoryGroup = answer.groups.find(({ group }) => group === 'CATEGORIES');
  const contentGroup = answer.groups.find(({ group }) => group === 'CONTENT');
  const categoryItems = categoryGroup?.group === 'CATEGORIES' ? categoryGroup.items : undefined;
  const contentItems = contentGroup?.group === 'CONTENT' ? contentGroup.items : undefined;
  return (
    categoryItems !== undefined &&
    contentItems !== undefined &&
    categoryItems.length === 2 &&
    contentItems.length === 2 &&
    categoryItems.every(({ name }) => categories.has(name)) &&
    contentItems.every(({ name }) => content.has(name))
  );
};

const ask = <Answer,>(
  input: GroupLexicalInput,
  caseName: string,
  route: Route,
  query: string,
  decode: (body: string) => Option.Option<Answer>,
) =>
  Effect.gen(function* request() {
    const response = yield* HttpBody.json({ locale, query }).pipe(
      Effect.flatMap((body) =>
        HttpClient.post(`${input.d24BaseUrl}/storefront/v1/${route}`, {
          body,
          headers: {
            authorization: `Bearer ${Redacted.value(input.bearer)}`,
            'ontos-channel': 'B2C',
            'x-correlation-id': randomUUID(),
          },
        }),
      ),
      Effect.withTracerEnabled(false),
      Effect.mapError(() => failureOf(caseName, route, 'transport failure')),
    );
    const body = yield* response.text.pipe(Effect.mapError(() => failureOf(caseName, route, 'transport failure')));
    const answer = response.status === 200 ? Option.getOrUndefined(decode(body)) : undefined;
    if (answer === undefined) {
      return yield* Effect.fail(
        failureOf(caseName, route, response.status === 200 ? 'invalid contract' : `HTTP ${response.status}`),
      );
    }
    return answer;
  });

export const observeDiscoveryGroupLexical = Effect.fn('Discovery.observeGroupLexical')(function* observeGroupLexical(
  input: GroupLexicalInput,
) {
  const direct = yield* ask(input, 'direct', searchesRoute, directQuery, full);
  if (!readyGroupsMatch(direct, categoryNames, contentTitles)) {
    return yield* Effect.fail(failureOf('direct', searchesRoute, 'unexpected group membership'));
  }
  const typo = yield* ask(input, 'one-edit typo', searchesRoute, typoQuery, full);
  if (!readyGroupsMatch(typo, categoryNames, contentTitles)) {
    return yield* Effect.fail(failureOf('one-edit typo', searchesRoute, 'unexpected group membership'));
  }
  const control = yield* ask(input, 'three-edit control', searchesRoute, controlQuery, full);
  if (!readyGroupsEmpty(control)) {
    return yield* Effect.fail(failureOf('three-edit control', searchesRoute, 'expected empty ready groups'));
  }
  const suggested = yield* ask(input, 'one-edit suggestions', suggestionsRoute, typoQuery, suggestions);
  if (!suggestionsMatch(suggested, categoryNames, contentTitles)) {
    return yield* Effect.fail(failureOf('one-edit suggestions', suggestionsRoute, 'unexpected group items'));
  }
  return yield* Effect.void;
});
