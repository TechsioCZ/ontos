import { randomUUID } from 'node:crypto';

import { Effect, Match, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';

import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { verifyDiscoveryPublication } from '../../integration/support/commerce-search-discovery-publication.mts';
import { offlineLink } from './commerce-search-discovery-retail.spec.mts';
import type { Reply } from './commerce-search-discovery-retail.spec.mts';

type Binding = Pick<
  Parameters<typeof verifyDiscoveryPublication>[0],
  'catalog' | 'groupsProof' | 'projectionRevision' | 'englishProjectionRevision'
>;
export const token = 'offline-publication-bearer';
export const draftRevisionId = randomUUID();
const d24BaseUrl = 'https://storefront.invalid/edge';
const language = 'cs-CZ';
const title = 'Glazurování';
export const draftTitle = 'Malachitováglazura';
const seed = {
  contentId: randomUUID(),
  revisionId: randomUUID(),
  useKey: 'discovery-glaze-notes' as const,
  variantId: randomUUID(),
};
export const hit = { contentId: seed.contentId, language, link: offlineLink, name: title, useKey: seed.useKey };
export const detail = {
  ...seed,
  blocks: [{ blockId: 'body', spans: [{ text: title, type: 'text' }], subjects: [], type: 'paragraph' }],
  changePosition: 9,
  dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
  kind: 'PAGE',
  language,
  mediaPublicUse: 'ANSWERED',
  title,
};
export const full = (items: readonly Schema.JsonObject[]) => ({
  categories: { items: [], state: 'ready' },
  content: { items, state: 'ready' },
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: { items: [], total: 0 },
  state: 'results',
});
export const suggest = (items: readonly Schema.JsonObject[]) => ({
  groups: [
    { group: 'PRODUCTS', items: [] },
    { group: 'CATEGORIES', items: [] },
    { group: 'CONTENT', items },
  ],
  state: 'suggestions',
});
const pair = (stage: string, query: string, locale: string, items: readonly Schema.JsonObject[]) =>
  [
    { body: full(items), locale, path: 'searches', query, stage: `${stage}:full` },
    { body: suggest(items), locale, path: 'search-suggestions', query, stage: `${stage}:suggest` },
  ] as const;
const steps = [
  ...pair('before', title, language, []),
  'select',
  ...pair('current', title, language, [hit]),
  'published',
  ...pair('english', title, 'en-US', []),
  ...pair('draft', draftTitle, language, []),
  'withdraw',
  ...pair('after', title, language, []),
  'missing',
] as const;
export const publicationJourney = <E = never,>(
  binding: Binding,
  change: (stage: string, reply: Reply, id: string) => Reply | 'offline' = (_, reply) => reply,
  fail?: 'select' | 'withdraw',
  settle: Effect.Effect<string, E> = Effect.succeed(binding.projectionRevision),
) => {
  const events: string[] = [];
  // The stage each runner settlement came before: the journey asks Search only after the units took the change.
  const settledBefore: (string | undefined)[] = [];
  const observed = Effect.suspend(() => {
    const next = steps[events.length];
    settledBefore.push(Schema.is(Schema.String)(next) ? next : next?.stage);
    return settle;
  });
  const transition = (stage: 'select' | 'withdraw') =>
    Effect.suspend(() => {
      expect(steps[events.length]).toBe(stage);
      events.push(stage);
      return fail === stage ? Effect.fail(new Error(token)) : Effect.void;
    });
  const client = HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const step = steps[events.length];
      if (step === undefined || step === 'select' || step === 'withdraw') {
        return yield* Effect.die('unexpected publication request');
      }
      const { headers } = request;
      expect(headers['authorization']).toBe(`Bearer ${token}`);
      expect(headers['ontos-channel']).toBe('B2C');
      expect(headers['cookie']).toBeUndefined();
      expect(headers['ontos-customer-session']).toBeUndefined();
      const id = headers['x-correlation-id'] ?? '';
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(id)).toBe(true);
      const isDetail = step === 'missing' || step === 'published';
      const received = new Headers({
        'cache-control': 'no-store',
        'x-correlation-id': isDetail ? id : randomUUID(),
      });
      const base = `${d24BaseUrl}/storefront/v1`;
      let reply: Reply;
      if (isDetail) {
        expect(request.method).toBe('GET');
        expect(url.href).toBe(`${base}/contents/${seed.useKey}?language=${language}&contentId=${seed.contentId}`);
        if (step === 'missing') {
          received.set('content-type', 'application/problem+json; charset=utf-8');
          reply = {
            body: yield* makeStorefrontProblem({ code: 'CONTENT_NOT_FOUND' }, id),
            headers: received,
            status: 404,
          };
        } else {
          reply = { body: detail, headers: received, status: 200 };
        }
      } else {
        expect(request.method).toBe('POST');
        expect(url.href).toBe(`${base}/${step.path}`);
        const text = Match.value(request.body).pipe(
          Match.tag('Uint8Array', (encoded) => new TextDecoder().decode(encoded.body)),
          Match.orElse(() => ''),
        );
        expect(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject))(text)).toStrictEqual({
          locale: step.locale,
          query: step.query,
        });
        reply = { body: step.body, headers: received, status: 200 };
      }
      const stage = isDetail ? step : step.stage;
      events.push(stage);
      const result = change(stage, reply, id);
      if (result === 'offline') {
        return yield* Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ cause: new Error(token), request }),
          }),
        );
      }
      return HttpClientResponse.fromWeb(request, Response.json(result.body, result));
    }).pipe(
      Effect.mapError((cause) =>
        HttpClientError.isHttpClientError(cause)
          ? cause
          : new HttpClientError.HttpClientError({ reason: new HttpClientError.EncodeError({ cause, request }) }),
      ),
    ),
  );
  const publication = {
    ...seed,
    select: transition('select').pipe(Effect.as({ draftRevisionId, withdraw: transition('withdraw') })),
  };
  const run = verifyDiscoveryPublication({
    ...binding,
    bearer: Redacted.make(token),
    d24BaseUrl,
    publication,
    settle: observed,
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.tap(() =>
      Effect.sync(() => {
        expect(events).toHaveLength(steps.length);
      }),
    ),
  );
  return { events, run, settledBefore };
};
export const runPublication = (binding: Binding) => publicationJourney(binding).run;
