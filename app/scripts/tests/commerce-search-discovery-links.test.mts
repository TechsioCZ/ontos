import { Effect, Redacted, Result } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { readFullSearch } from '../integration/support/commerce-search-discovery-links.mts';

const guest = { bearer: Redacted.make('guest'), d24BaseUrl: 'https://edge.invalid' };
const prior = 'https://east.invalid/prior';
const current = 'https://east.invalid/current';
const article = (contentId: string, url: string) => ({
  contentId,
  language: 'cs-CZ',
  link: { state: 'available', url },
  name: 'Keramika region',
  useKey: 'news',
});
const shared = article('shared', 'https://east.invalid/shared');
const temporary = { ...shared, link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } };

it.live('fails on a stale link beside a temporary one even if the next Search page is clean', () =>
  Effect.gen(function* firstAnswer() {
    for (const stale of [article('moved', prior), article('withdrawn', current), undefined]) {
      let requests = 0;
      const client = HttpClient.make((request) => {
        requests += 1;
        const first = stale === undefined ? [temporary] : [temporary, stale];
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              categories: { items: [], state: 'ready' },
              content: { items: requests === 1 ? first : [shared], state: 'ready' },
              groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
              products: { items: [] },
              state: 'results',
            }),
          ),
        );
      });
      const search = readFullSearch(guest, 'Keramika region', { urls: [prior], withdrawnId: 'withdrawn' }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      if (stale === undefined) {
        expect((yield* search).content).toEqual({ items: [shared], state: 'ready' });
        expect(requests).toBe(2);
      } else {
        const answer = yield* Effect.result(search);
        expect(requests).toBe(1);
        expect(Result.isFailure(answer) && answer.failure.message).toBe(
          'Discovery links: stale link or withdrawn article in Search',
        );
      }
    }
  }),
);
