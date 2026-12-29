import { randomUUID } from 'node:crypto';

import { Effect, Match, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import type { HttpClientRequest } from 'effect/http';

import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import { allAxisGroups } from '../../integration/support/commerce-search-discovery-axis.mts';
import type { DiscoveryAxis } from '../../integration/support/commerce-search-discovery-expected.mts';

import { groupClient, groupFixture, limitHits } from './commerce-search-discovery-groups.spec.mts';

import { boundsReplies } from './commerce-search-discovery-policy-bounds.spec.mts';
import { discoveryOfferedSorts } from '../../integration/support/commerce-search-discovery-expected.mts';

const isLeak = Schema.is(Schema.Literals(['productId', 'variantId', 'title']));
const limitReply = (suggest: boolean, fault: string) => {
  const { 2: full, 3: suggestions } = boundsReplies('default');
  const { items } = full.products;
  if (suggest) {
    if (fault === 'top-five') {
      return { ...suggestions, groups: [{ group: 'PRODUCTS', items: items.slice(1) }, ...suggestions.groups.slice(1)] };
    }
    if (fault === 'optional') {
      return { ...suggestions, groups: suggestions.groups.slice(0, 2) };
    }
    return suggestions;
  }
  if (fault === 'rank') {
    return { ...full, products: { items: items.toReversed(), total: 6 } };
  }
  if (fault === 'limit-total') {
    return { ...full, products: { items } };
  }
  return full;
};
export const hiddenPairToken = (n: number) => `v1.fixture.0123456789abcdef.order${n}`;
export const hiddenPairClient = (
  axis: DiscoveryAxis,
  input = groupFixture,
  {
    calls = [],
    changed = () => false,
    fault = '',
    hidden,
    requests = [],
  }: {
    calls?: string[];
    changed?: () => boolean;
    fault?: string;
    hidden?: { productId: string; title: string; variantId: string };
    requests?: unknown[];
  } = {},
): HttpClient.HttpClient => {
  const hits = [0, 2, 5, 1, 3, 4].map((index) => ({
    ...limitHits.products[index],
    productId: input.limitProductIds[index],
  }));
  const groups = groupClient(false);
  const grouped = Effect.fnUntraced(function* grouped(
    request: HttpClientRequest.HttpClientRequest,
    url: URL,
    question: Schema.JsonObject,
    headers: Headers,
  ) {
    const response = yield* groups.execute(request);
    if (changed() && url.pathname.endsWith(`/${fault}`)) {
      return HttpClientResponse.fromWeb(request, Response.json({ state: 'disabled' }, { headers }));
    }
    const suggest = url.pathname.endsWith('/search-suggestions');
    if (question['query'] === 'Kameninová sada') {
      return HttpClientResponse.fromWeb(request, Response.json(limitReply(suggest, fault), { headers }));
    }
    if (
      suggest ||
      (fault === 'title-total' && question['query'] === 'Horní hrnek') ||
      (fault === 'category-total' && question['query'] === 'Porcelánové')
    ) {
      return response;
    }
    const answer = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        categories: Schema.JsonObject,
        content: Schema.JsonObject,
        groupOrder: Schema.Array(Schema.String),
        products: Schema.Struct({ items: Schema.Array(Schema.JsonObject) }),
        state: Schema.String,
      }),
    )(yield* response.json);
    return HttpClientResponse.fromWeb(
      request,
      Response.json({ ...answer, products: { ...answer.products, total: answer.products.items.length } }, { headers }),
    );
  });
  const applyHeaderFault = (active: string, headers: Headers) => {
    if (active === 'header') {
      headers.set('x-debug', 'unexpected');
    }
    if (hidden !== undefined && isLeak(active)) {
      headers.set('vary', hidden[active]);
    }
    if (hidden !== undefined && active === 'uppercase') {
      headers.set('vary', hidden.productId.toUpperCase());
    }
  };
  const listingReply = (step: number, active: string, headers: Headers) => {
    const offset = step === 3 ? 4 : step;
    const items = hits.slice(offset, offset + 2);
    applyHeaderFault(active, headers);
    const buckets = active === 'facet-order' ? allAxisGroups(axis).toReversed() : allAxisGroups(axis);
    const ordered =
      (active === 'order' && step === 2) ||
      (active === 'fresh-end' && requests.length === 10) ||
      (active === 'old-end' && requests.length === 11)
        ? items.toReversed()
        : items;
    const answer = {
      facets: { items: active === 'facets' ? [] : buckets, state: 'ready' },
      items: active === 'empty' || fault === 'both-empty' ? [] : ordered,
      sort: 'TITLE_ASC',
      sorts: discoveryOfferedSorts,
      state: 'results',
      total: active === 'total' ? 5 : 6,
    };
    const page =
      step === 3 ? answer : { ...answer, nextCursor: hiddenPairToken(active === 'reused' ? 1 : requests.length) };
    return active === 'extra' ? { ...page, extra: true } : page;
  };
  return HttpClient.make((request, url) =>
    Effect.gen(function* respond() {
      const id = randomUUID();
      const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': id });
      calls.push(url.pathname);
      const active = changed() ? fault : '';
      const question = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject))(
        Match.value(request.body).pipe(
          Match.tag('Uint8Array', (encoded) => new TextDecoder().decode(encoded.body)),
          Match.orElse(() => ''),
        ),
      );
      if (!url.pathname.endsWith('/product-searches')) {
        return yield* grouped(request, url, question, headers);
      }
      requests.push(question);
      const step = requests.length > 8 ? Math.min(requests.length - 7, 3) : (requests.length - 1) % 4;
      if (step === 1) {
        headers.set('content-type', 'application/problem+json');
        const problem = yield* makeStorefrontProblem({ code: 'SEARCH_RESTART_REQUIRED' }, id);
        return HttpClientResponse.fromWeb(
          request,
          Response.json(active === 'refusal' ? { ...problem, detail: 'wrong' } : problem, {
            headers,
            status: 409,
          }),
        );
      }
      return HttpClientResponse.fromWeb(request, Response.json(listingReply(step, active, headers), { headers }));
    }).pipe(
      Effect.mapError((cause) =>
        HttpClientError.isHttpClientError(cause)
          ? cause
          : new HttpClientError.HttpClientError({ reason: new HttpClientError.EncodeError({ cause, request }) }),
      ),
    ),
  );
};
