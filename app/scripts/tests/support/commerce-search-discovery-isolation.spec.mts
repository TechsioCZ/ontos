import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';

import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import type { DiscoveryConfigurationProof } from '../../integration/support/commerce-search-discovery-configuration.mts';
import {
  startDiscoveryCursor,
  verifyDiscoveryLocaleChange,
  verifyDiscoveryRevocation,
} from '../../integration/support/commerce-search-discovery-cursor.mts';
import { runDiscoveryPrivateFacts } from '../../integration/support/commerce-search-discovery-private-facts.mts';
import { runDiscoveryStaffRefusal } from '../../integration/support/commerce-search-discovery-staff-refusal.mts';
import { detailJourney } from './commerce-search-discovery-detail.spec.mts';
import { groupFixture, limitHits } from './commerce-search-discovery-groups.spec.mts';
import { exactSku } from './commerce-search-discovery-retail.spec.mts';

const ready = { items: [], state: 'ready' };
const results = { categories: ready, content: ready, products: { items: [], total: 0 }, state: 'results' };
const groups = ['PRODUCTS', 'CATEGORIES', 'CONTENT'].map((group) => ({ group, items: [] }));
const suggestions = { groups, state: 'suggestions' };
const page = (offset: number, suffix: string) => ({
  items: limitHits.products.slice(offset, offset + 2),
  nextCursor: `v1.fixture.0123456789abcdef.Abcd-ef_g${suffix}`,
  sort: 'RELEVANCE',
  state: 'results',
  total: 6,
});

const replies = (answer: (url: URL) => object | 'REQUEST_INVALID' | 'SEARCH_RESTART_REQUIRED') =>
  Effect.provideService(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.gen(function* respond() {
        const id = randomUUID();
        const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': id });
        const body = answer(url);
        if (body === 'REQUEST_INVALID' || body === 'SEARCH_RESTART_REQUIRED') {
          headers.set('content-type', 'application/problem+json');
          const problem = yield* makeStorefrontProblem({ code: body }, id);
          return HttpClientResponse.fromWeb(
            request,
            Response.json(problem, { headers, status: body === 'REQUEST_INVALID' ? 400 : 409 }),
          );
        }
        return HttpClientResponse.fromWeb(request, Response.json(body, { headers }));
      }),
    ),
  );

export const isolationObservations = Effect.fnUntraced(function* isolationObservations(
  projectionRevision: string,
  configurationProof: DiscoveryConfigurationProof,
) {
  const input = { ...groupFixture, projectionRevision };
  const privateFactsProof = yield* runDiscoveryPrivateFacts({
    ...input,
    draftRevisionId: input.content.draftRevisionId,
  }).pipe(replies((url) => (url.pathname.endsWith('/search-suggestions') ? suggestions : results)));
  const staffRefusalProof = yield* runDiscoveryStaffRefusal({ ...input, staffPrincipalId: randomUUID() }).pipe(
    replies(() => 'REQUEST_INVALID'),
  );
  const restart = 'SEARCH_RESTART_REQUIRED';
  const denied = { items: [], sort: 'RELEVANCE', state: 'results' };
  const pages = [
    page(0, 'h'),
    page(2, '1'),
    restart,
    restart,
    restart,
    page(0, '5'),
    page(2, '6'),
    restart,
    { ...denied, total: 0 },
    { ...denied, items: [{ ...exactSku, name: 'Highland mug - visible' }], total: 1 },
    restart,
    denied,
    denied,
  ] as const;
  let index = 0;
  const cursorClient = replies(() => {
    const response = pages[index];
    index += 1;
    if (response === undefined) {
      throw new Error('Unexpected cursor request');
    }
    return response;
  });
  const { afterActivation } = yield* startDiscoveryCursor(input).pipe(cursorClient);
  const cursorProof = yield* afterActivation(configurationProof).pipe(cursorClient);
  const englishProjectionRevision = `${randomUUID()}:2:4:0`;
  const localeProof = yield* verifyDiscoveryLocaleChange(cursorProof, englishProjectionRevision).pipe(cursorClient);
  const detailProof = yield* detailJourney(projectionRevision).run;
  const revocationProof = yield* verifyDiscoveryRevocation(cursorProof, detailProof).pipe(cursorClient);
  return {
    cursorProof,
    detailProof,
    englishProjectionRevision,
    localeProof,
    privateFactsProof,
    revocationProof,
    staffRefusalProof,
  };
});
