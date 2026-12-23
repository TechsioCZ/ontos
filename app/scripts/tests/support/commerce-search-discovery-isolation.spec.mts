import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';

import { makeStorefrontProblem } from '../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import type { DiscoveryConfigurationProof } from '../../integration/support/commerce-search-discovery-configuration.mts';
import {
  startDiscoveryCursor,
  startDiscoveryOrder,
  verifyDiscoveryLocaleChange,
  verifyDiscoveryOmissions,
  verifyDiscoveryRevocation,
} from '../../integration/support/commerce-search-discovery-cursor.mts';
import { runDiscoveryPrivateFacts } from '../../integration/support/commerce-search-discovery-private-facts.mts';
import { runDiscoveryStaffRefusal } from '../../integration/support/commerce-search-discovery-staff-refusal.mts';
import { axis } from './commerce-search-discovery-compatibility.spec.mts';
import { detailJourney } from './commerce-search-discovery-detail.spec.mts';
import { groupFixture, limitHits } from './commerce-search-discovery-groups.spec.mts';
import { exactSku } from './commerce-search-discovery-retail.spec.mts';
import { discoveryOfferedSorts } from '../../integration/support/commerce-search-discovery-expected.mts';

const ready = { items: [], state: 'ready' };
const results = {
  categories: ready,
  content: ready,
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: { items: [], total: 0 },
  state: 'results',
};
const groups = ['PRODUCTS', 'CATEGORIES', 'CONTENT'].map((group) => ({ group, items: [] }));
const suggestions = { groups, state: 'suggestions' };
const page = (offset: number, suffix: string) => ({
  items: limitHits.products.slice(offset, offset + 2),
  nextCursor: `v1.fixture.0123456789abcdef.Abcd-ef_g${suffix}`,
  sort: 'RELEVANCE',
  sorts: discoveryOfferedSorts,
  state: 'results',
  total: 6,
});

const orderedProducts = [0, 2, 5, 1, 3, 4].map((index) => limitHits.products[index]);
const orderPage = (offset: number) => ({
  items: orderedProducts.slice(offset, offset + 2),
  sort: 'TITLE_ASC',
  sorts: discoveryOfferedSorts,
  state: 'results',
});
const healthyOrder = {
  facets: {
    items: [
      {
        key: { attributeId: axis.attributeId, kind: 'attribute' },
        kind: 'values',
        values: [axis.redId, axis.blueId].map((valueId) => ({ count: 1, value: { kind: 'controlled', valueId } })),
      },
      {
        key: { attributeId: axis.sizeAttributeId, kind: 'attribute' },
        kind: 'values',
        values: [axis.smallId, axis.largeId].map((valueId) => ({ count: 1, value: { kind: 'controlled', valueId } })),
      },
      {
        key: { attributeId: axis.capacityAttributeId, kind: 'attribute' },
        kind: 'values',
        values: ['250', '350'].map((amount) => ({
          count: 1,
          value: { amount, kind: 'measurement', unitId: axis.unitId },
        })),
      },
      {
        key: { attributeId: axis.capacityAttributeId, kind: 'attribute' },
        kind: 'range',
        max: '350',
        min: '250',
        unitId: axis.unitId,
      },
    ],
    state: 'ready',
  },
  total: 6,
};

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
  const input = { ...groupFixture, axis, projectionRevision };
  const privateFactsProof = yield* runDiscoveryPrivateFacts({
    ...input,
    draftRevisionId: input.content.draftRevisionId,
  }).pipe(replies((url) => (url.pathname.endsWith('/search-suggestions') ? suggestions : results)));
  const staffRefusalProof = yield* runDiscoveryStaffRefusal({ ...input, staffPrincipalId: randomUUID() }).pipe(
    replies(() => 'REQUEST_INVALID'),
  );
  const restart = 'SEARCH_RESTART_REQUIRED';
  const denied = { items: [], sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results' };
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
    { ...orderPage(0), ...healthyOrder, nextCursor: 'v1.fixture.0123456789abcdef.Abcd-ef_g7' },
    { ...orderPage(2), ...healthyOrder, nextCursor: 'v1.fixture.0123456789abcdef.Abcd-ef_g8' },
    { ...orderPage(4), ...healthyOrder },
    restart,
    denied,
    denied,
    restart,
    { ...orderPage(0), facets: { state: 'unavailable' } },
    orderPage(0),
    // An omitted Product never uses up a slot: each omission stage is refilled from the following Products.
    orderPage(1),
    orderPage(2),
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
  const finishOrder = yield* startDiscoveryOrder(cursorProof).pipe(cursorClient);
  const detailProof = yield* detailJourney(projectionRevision).run;
  const revocationProof = yield* verifyDiscoveryRevocation(cursorProof, detailProof).pipe(cursorClient);
  const orderProof = yield* finishOrder(revocationProof).pipe(cursorClient);
  const epochs = [randomUUID(), randomUUID(), randomUUID()] as const;
  let stage = 0;
  const omissionProof = yield* verifyDiscoveryOmissions(orderProof, {
    conflictFirst: Effect.sync(() => {
      stage = 1;
    }),
    conflictSecond: Effect.sync(() => {
      stage = 2;
    }),
    observe: (omitted) =>
      omitted === stage ? Effect.succeed(epochs[omitted]) : Effect.fail(new Error('Unexpected omission stage')),
  }).pipe(cursorClient);
  if (index !== pages.length) {
    throw new Error('Unused cursor replies');
  }
  return {
    cursorProof,
    detailProof,
    englishProjectionRevision,
    localeProof,
    omissionProof,
    orderProof,
    privateFactsProof,
    revocationProof,
    staffRefusalProof,
  };
});
