import { DecideGuestDiscoveryNowRequestSchema } from '@app/assortment-contracts/decide-guest-discovery-now';
import type { GuestCoverageDecideNowResponse } from '@app/assortment-contracts/guest-discovery-coverage';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { decideLivePage } from '../../src/query/live-decision.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const product = (suffix: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: `dddddddd-dddd-4ddd-8ddd-${suffix.padStart(12, '0')}`,
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const question = Schema.decodeUnknownSync(DecideGuestDiscoveryNowRequestSchema)({
  channel: 'B2C',
  languageTag: 'cs',
  marketId: 'online-cz',
  productRefs: [product('1'), product('2')],
  seal: {
    catalogBasis: 'catalog-basis',
    classificationBasis: 'assignments:1;hierarchy:1',
    digest: `v1-${'a'.repeat(64)}`,
    policyEpoch: '12',
    setId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    sliceBasisKey: `v1:${'a'.repeat(64)}`,
    validFrom: '2026-12-11T00:00:00.000Z',
    validUntil: '2026-12-12T00:00:00.000Z',
  },
});
const scheduled = DateTime.makeUnsafe('2026-12-11T12:00:00.000Z');

const decidedWith = (answer: GuestCoverageDecideNowResponse, observedPolicyEpoch = '13') => {
  const asked: unknown[] = [];
  const { call } = makeExecutionStandIn(discoveryQueryCalls('commerce.search.api.storefront-search'), {
    answers: {
      decideNow: (input) =>
        Effect.sync(() => asked.push(input)).pipe(Effect.as({ _tag: 'Ok', value: answer } as const)),
    },
    operationAt: scheduled,
    services: () => ({}),
  });
  return decideLivePage(call, {
    guest: question,
    observedPolicyEpoch,
    productRefs: question.productRefs,
    seal: question.seal,
  }).pipe(Effect.map((decision) => ({ asked, decision })));
};

it.effect('asks Assortment once about the served page and keeps only the Products it admits now', () =>
  Effect.gen(function* check() {
    const eligible = question.productRefs[1]?.resourceId ?? '';
    const { asked, decision } = yield* decidedWith({
      eligibleProductIds: [eligible],
      policyEpoch: '13',
      status: 'DECIDED',
      validUntil: scheduled,
    });
    expect(asked).toStrictEqual([
      {
        channel: 'B2C',
        languageTag: 'cs',
        marketId: 'online-cz',
        productRefs: question.productRefs,
        seal: question.seal,
      },
    ]);
    expect(decision).toStrictEqual(
      Option.some({ eligibleProductIds: new Set([eligible]), policyEpoch: '13', validUntil: scheduled }),
    );
  }),
);

it.effect.each([
  [
    'a decision at another generation than the one observed',
    { eligibleProductIds: [], policyEpoch: '14', status: 'DECIDED' },
  ],
  ['a seal Assortment cannot vouch for', { status: 'UNVERIFIABLE' }],
] as const)('takes the full path after %s', ([, answer]) =>
  Effect.gen(function* check() {
    const { decision } = yield* decidedWith(answer);
    expect(Option.isNone(decision)).toBe(true);
  }),
);
