import type { Schema } from 'effect';
import { Duration, Effect, Match, Redacted, Ref } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { liveSearchLocale, storefrontQuestions } from '../bench/search-foundation/live-manifest.mts';
import { decodeCapacityQuestion } from '../bench/search-foundation/manifest.mts';

const target = { origin: new URL('https://store.example.test'), timeout: Duration.seconds(5) };
const product = {
  link: { state: 'available', url: '/produkt/alfa' },
  matches: [],
  name: 'Alfa',
  productId: '4bf122d7-7ad3-423e-baf3-95debd414aa5',
};
const discover = (http: HttpClient.HttpClient, locale = liveSearchLocale) =>
  Effect.flatMap(Ref.make(Redacted.make('test-token')), (token) =>
    storefrontQuestions({ categories: 1, locale, products: 1, seed: 1599 }, target, http, token),
  );

it.effect('uses the provisioned DEV language for all three classes and never rewrites an explicit denied locale', () =>
  Effect.gen(function* language() {
    const client = HttpClient.make((request) => {
      const body = Match.value(request.body).pipe(
        Match.tag('Uint8Array', ({ body: bytes }) => new TextDecoder().decode(bytes)),
        Match.orElse(() => ''),
      );
      const response = body.includes('"locale":"cs"')
        ? Response.json(
            request.url.endsWith('/product-searches')
              ? { items: [product], sort: 'RELEVANCE', state: 'results' }
              : {
                  categories: { state: 'disabled' },
                  content: { state: 'disabled' },
                  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
                  products: { items: [product] },
                  state: 'results',
                },
          )
        : Response.json({ detail: 'private refusal' }, { status: 403 });
      return Effect.succeed(HttpClientResponse.fromWeb(request, response));
    });
    const { questions } = yield* discover(client);
    expect(questions.map(({ class: route }) => route)).toEqual([
      'storefront.listing',
      'storefront.full',
      'storefront.suggestions',
    ]);
    for (const question of questions) {
      const decoded = yield* decodeCapacityQuestion(question);
      expect('request' in decoded && 'locale' in decoded.request && decoded.request.locale).toBe('cs');
    }
    const denied = yield* Effect.flip(discover(client, 'cs-CZ'));
    expect(denied.message).toBe('discovery /commerce-storefront-api-api/storefront/v1/product-searches answered 403');
  }),
);

const answer = (value: Schema.Json) =>
  HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(value))));

it.effect('rejects undecodable or entirely empty discovery instead of silently omitting storefront coverage', () =>
  Effect.gen(function* failedDiscovery() {
    expect((yield* Effect.flip(discover(answer({})))).message).toContain('outside its schema');
    expect((yield* Effect.flip(discover(answer({ state: 'empty_query' })))).message).toContain(
      'at least one sampled Product',
    );
  }),
);
