import { randomUUID } from 'node:crypto';

import { Effect, Redacted } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { makeStorefrontProblem } from '../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { verifyDiscoveryContentDetails } from '../integration/support/commerce-search-discovery-content-detail.mts';

const ids = () => ({ contentId: randomUUID(), revisionId: randomUUID(), variantId: randomUUID() });
const page = { ...ids(), useKey: 'discovery-mug-guide' };
const article = { ...ids(), useKey: 'discovery-mug-news' };
const hidden = ids();
const language = 'cs-CZ';
const hits = [
  { contentId: article.contentId, language, name: 'Horní hrnek novinky', useKey: article.useKey },
  { contentId: page.contentId, language, name: 'Horní hrnek průvodce', useKey: page.useKey },
];
const token = 'offline-content-bearer';
const input = {
  bearer: Redacted.make(token),
  content: { article, draftRevisionId: randomUUID(), hidden, page },
  d24BaseUrl: 'https://edge.invalid/api',
  hits,
};
const published = (kind: 'ARTICLE' | 'PAGE', title: string) => ({
  ...(kind === 'PAGE' ? page : article),
  blocks: [{ blockId: 'body', spans: [{ text: title, type: 'text' }], subjects: [], type: 'paragraph' }],
  changePosition: 5,
  dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
  kind,
  language,
  mediaPublicUse: 'ANSWERED',
  title,
});
const journey = (
  stage = -1,
  patch: Readonly<Record<string, string | readonly never[]>> | 'omitMedia' = {},
  header?: [string, string],
  selected = hits,
) => {
  const correlations = new Set<string>();
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const index = correlations.size;
      const seed = [page, article, { ...hidden, useKey: page.useKey }][index];
      const id = request.headers['x-correlation-id'];
      if (seed === undefined || id === undefined) {
        return yield* Effect.die('unexpected request');
      }
      expect(request.method).toBe('GET');
      expect(url.href).toBe(
        `${input.d24BaseUrl}/storefront/v1/contents/${seed.useKey}?language=cs-CZ&contentId=${seed.contentId}`,
      );
      expect(request.headers['authorization']).toBe(`Bearer ${token}`);
      expect(request.headers['ontos-channel']).toBe('B2C');
      expect(request.headers['cookie']).toBeUndefined();
      expect(request.headers['ontos-customer-session']).toBeUndefined();
      correlations.add(id);
      const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': id });
      if (index === 2) {
        headers.set('content-type', 'application/problem+json; charset=utf-8');
      }
      if (stage === index && header !== undefined) {
        headers.set(...header);
      }
      const visible = [published('PAGE', 'Horní hrnek průvodce'), published('ARTICLE', 'Horní hrnek novinky')];
      const body = index === 2 ? yield* makeStorefrontProblem({ code: 'CONTENT_NOT_FOUND' }, id) : visible[index];
      const patched =
        patch === 'omitMedia'
          ? Object.fromEntries(Object.entries(body ?? {}).filter(([key]) => key !== 'mediaPublicUse'))
          : { ...body, ...patch };
      return HttpClientResponse.fromWeb(
        request,
        Response.json(stage === index ? patched : body, { headers, status: index === 2 ? 404 : 200 }),
      );
    }),
  );
  return {
    correlations,
    run: verifyDiscoveryContentDetails({ ...input, hits: selected }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    ),
  };
};

const privateValues = [
  'ARCHIVEX92741',
  'Redakčníkartotéka',
  'Rozpracovaná zirkonelka',
  'zirkonelka',
  input.content.draftRevisionId,
];

describe('D24 Guest Content detail', () => {
  it.effect('matches unordered hits and checks the hidden Page against a selected use', () =>
    Effect.gen(function* verify() {
      const { correlations, run } = journey();
      yield* run;
      expect(correlations.size).toBe(3);
    }),
  );
  it.effect('requires answered media and rejects withheld or internal fields on both texts', () =>
    Effect.gen(function* reject() {
      for (const stage of [0, 1]) {
        for (const patch of [
          'omitMedia' as const,
          { mediaPublicUse: 'UNAVAILABLE' },
          { destinations: [] },
          { titleSubjects: [] },
          { extra: 'unexpected' },
        ]) {
          yield* Effect.flip(journey(stage, patch).run);
        }
      }
    }),
  );
  it.effect('rejects substituted hits, stale publications and noncanonical refusals', () =>
    Effect.gen(function* reject() {
      yield* Effect.flip(
        journey(
          -1,
          {},
          undefined,
          hits.map((hit) => ({ ...hit, useKey: article.useKey })),
        ).run,
      );
      for (const patch of [
        { kind: 'PAGE' },
        { variantId: page.variantId },
        { revisionId: randomUUID() },
        { title: 'other' },
        { blocks: [] },
      ]) {
        yield* Effect.flip(journey(1, patch).run);
      }
      for (const patch of [
        { code: 'CONTENT_LANGUAGE_MISSING' },
        { correlationId: randomUUID() },
        { detail: 'other' },
        { extra: token },
      ]) {
        yield* Effect.flip(journey(2, patch).run);
      }
    }),
  );
  it.effect('rejects unsafe exchanges without exposing credentials or hidden identities', () =>
    Effect.gen(function* rejectHeaders() {
      for (const stage of [0, 1, 2]) {
        for (const value of privateValues) {
          yield* Effect.flip(journey(stage, { title: value }).run);
          if (value !== 'Redakčníkartotéka') {
            yield* Effect.flip(journey(stage, {}, ['x-debug', value]).run);
          }
        }
        for (const header of Object.entries({
          'cache-control': 'public',
          'set-cookie': 'session=opaque',
          'x-correlation-id': randomUUID(),
          'x-hidden': hidden.revisionId,
          'x-private': token,
        })) {
          const error = yield* Effect.flip(journey(stage, {}, header).run);
          expect(error.message).not.toContain(header[1]);
        }
      }
    }),
  );
});
