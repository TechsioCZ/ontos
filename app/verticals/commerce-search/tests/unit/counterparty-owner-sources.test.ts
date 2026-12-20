import { SealCounterpartyDiscoveryCoverageRequestSchema } from '@app/assortment-contracts/seal-counterparty-discovery-coverage';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import type { GatewayDelegationRequest } from '@app/shared-contracts/gateway-context-server';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { makeCounterpartyDiscoverySources } from '../../src/projection/owner-sources/counterparty.ts';

const workerKey = 'commerce.search.run-search-projection-work';
const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const marketId = '30000000-0000-4000-8000-000000000001';
const correlation = 'company-projection-correlation';
const storefrontAppId = 'wholesale';
const context = attestOutboxWorkerHandlerContext({
  attemptNumber: 1,
  claimId: tenantId,
  compositionRevision: 'admitted-release',
  consumerModuleKey: 'commerce.search',
  correlationId: correlation,
  deliveryId: marketId,
  domainEventId: legalEntityId,
  legalEntityScope: 'required',
  messageId: '40000000-0000-4000-8000-000000000001',
  producerModuleKey: 'commerce.search',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'commerce.search.projection-work-requested.v1',
  workerKey,
} as const);

const generation = (letter: string) => `v1:${letter.repeat(64)}`;
const company = (n: number) => `50000000-0000-4000-8000-00000000000${n}`;
const profile = (n: number) => `60000000-0000-4000-8000-00000000000${n}`;
const enrolled = (n: number, counterpartyId = company(n)) => ({ counterpartyId, profileId: profile(n) });

interface Exchange {
  readonly request: { readonly body: unknown; readonly read: string };
  readonly response: unknown;
}

/** Answers each owner read from a script, in order, through the real clients and wire contracts. */
const harness = (script: Record<string, readonly unknown[]>) => {
  const delegation: GatewayDelegationRequest[] = [];
  const exchanges: Exchange[] = [];
  const sources = makeCounterpartyDiscoverySources({ context, legalEntityId }, (request) =>
    Effect.sync(() => {
      const attempt = delegation.push(request);
      return {
        apiBaseUrl: `https://${request.audience}.example.test/owner-api`,
        authorization: `Bearer delegated-${attempt}` as const,
        compositionRevision: 'resolved-release',
        expiresAt: 1_800_000_000,
      };
    }),
  );
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const read = new URL(request.url).pathname.replace('/owner-api/reads/', '');
    const response = script[read]?.[exchanges.filter((exchange) => exchange.request.read === read).length];
    exchanges.push({ request: { body: await request.json(), read }, response });
    return response === undefined ? new Response(null, { status: 503 }) : Response.json(response);
  };
  const run = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  return { delegation, exchanges, run, sources };
};

it.effect('reads every page of one enrolment generation, in order, under the enrolment requirement', () =>
  Effect.gen(function* pages() {
    const { delegation, exchanges, run, sources } = harness({
      'b2b-discovery-counterparties': [
        {
          counterparties: [enrolled(1), enrolled(2)],
          generation: generation('a'),
          next: { counterpartyId: company(2), generation: generation('a') },
          outcome: 'ENROLLED_COUNTERPARTIES',
        },
        { counterparties: [enrolled(3)], generation: generation('a'), outcome: 'ENROLLED_COUNTERPARTIES' },
      ],
    });
    expect(yield* run(sources.enrolledCounterparties({ storefrontAppId }))).toEqual({
      counterpartyIds: [company(1), company(2), company(3)],
      generation: generation('a'),
      outcome: 'ENROLLED',
    });
    expect(exchanges.map(({ request }) => request.body)).toEqual([
      { limit: 200, storefrontAppId },
      { after: { counterpartyId: company(2), generation: generation('a') }, limit: 200, storefrontAppId },
    ]);
    expect(
      delegation.map(({ subject }) => ('operationRequirementKey' in subject ? subject.operationRequirementKey : '')),
    ).toEqual([
      'commerce.search.requirement.b2b-discovery-counterparties',
      'commerce.search.requirement.b2b-discovery-counterparties',
    ]);
  }),
);

it.effect('restarts from the first page when the enrolment moves, and is unavailable while it keeps moving', () =>
  Effect.gen(function* moving() {
    const first = {
      counterparties: [enrolled(1)],
      generation: generation('a'),
      next: { counterpartyId: company(1), generation: generation('a') },
      outcome: 'ENROLLED_COUNTERPARTIES',
    };
    const changed = { generation: generation('b'), outcome: 'GENERATION_CHANGED' };
    const settled = { counterparties: [enrolled(4)], generation: generation('b'), outcome: 'ENROLLED_COUNTERPARTIES' };
    const restarted = harness({ 'b2b-discovery-counterparties': [first, changed, settled] });
    expect(yield* restarted.run(restarted.sources.enrolledCounterparties({ storefrontAppId }))).toEqual({
      counterpartyIds: [company(4)],
      generation: generation('b'),
      outcome: 'ENROLLED',
    });
    // A page of another generation than the first one is a moved set too, never a mixed list.
    const mixed = harness({
      'b2b-discovery-counterparties': [
        first,
        { counterparties: [enrolled(2)], generation: generation('b'), outcome: 'ENROLLED_COUNTERPARTIES' },
        settled,
      ],
    });
    expect(yield* mixed.run(mixed.sources.enrolledCounterparties({ storefrontAppId }))).toMatchObject({
      counterpartyIds: [company(4)],
    });
    const restless = harness({
      'b2b-discovery-counterparties': Array.from({ length: 8 }, (_, i) => (i % 2 === 0 ? first : changed)),
    });
    expect(yield* restless.run(restless.sources.enrolledCounterparties({ storefrontAppId }))).toEqual({
      outcome: 'UNAVAILABLE',
    });
  }),
);

it.effect('answers unavailable, never a shorter list, when Customer Context cannot state the enrolment', () =>
  Effect.gen(function* outage() {
    const unsure = harness({ 'b2b-discovery-counterparties': [{ outcome: 'UNAVAILABLE', retryable: true }] });
    expect(yield* unsure.run(unsure.sources.enrolledCounterparties({ storefrontAppId }))).toEqual({
      outcome: 'UNAVAILABLE',
    });
    const broken = harness({ 'b2b-discovery-counterparties': [] });
    const failure = yield* Effect.flip(broken.run(broken.sources.enrolledCounterparties({ storefrontAppId })));
    expect(Schema.is(CoreSearchProjectionUnavailable)(failure)).toBe(true);
  }),
);

it.effect('is unavailable when the owner fails after the first page, by its own answer or in transport', () =>
  Effect.gen(function* failsPartway() {
    const first = {
      counterparties: [enrolled(1)],
      generation: generation('a'),
      next: { counterpartyId: company(1), generation: generation('a') },
      outcome: 'ENROLLED_COUNTERPARTIES',
    };
    const unsure = harness({ 'b2b-discovery-counterparties': [first, { outcome: 'UNAVAILABLE', retryable: true }] });
    expect(yield* unsure.run(unsure.sources.enrolledCounterparties({ storefrontAppId }))).toEqual({
      outcome: 'UNAVAILABLE',
    });
    // No second answer is scripted: the owner fails in transport, and the read fails rather than answer page 1.
    const broken = harness({ 'b2b-discovery-counterparties': [first] });
    const failure = yield* Effect.flip(broken.run(broken.sources.enrolledCounterparties({ storefrontAppId })));
    expect(Schema.is(CoreSearchProjectionUnavailable)(failure)).toBe(true);
  }),
);

const pagedCompany = (index: number) => `50000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

it.effect('treats a list longer than 1000 pages as unreadable now, never as the pages read so far', () =>
  Effect.gen(function* capped() {
    const pages = Array.from({ length: 1001 }, (_, index) => ({
      counterparties: [{ counterpartyId: pagedCompany(index), profileId: profile(1) }],
      generation: generation('f'),
      next: { counterpartyId: pagedCompany(index), generation: generation('f') },
      outcome: 'ENROLLED_COUNTERPARTIES',
    }));
    const { exchanges, run, sources } = harness({ 'b2b-discovery-counterparties': pages });
    expect(yield* run(sources.enrolledCounterparties({ storefrontAppId }))).toEqual({ outcome: 'UNAVAILABLE' });
    expect(exchanges).toHaveLength(1000);
  }),
);

it.effect(
  'keys only a company stored under its canonical id, records the other as skipped, never hides the others',
  () =>
    Effect.gen(function* spelling() {
      const upper = 'A0000000-0000-4000-8000-00000000000A';
      const { run, sources } = harness({
        'b2b-discovery-counterparties': [
          {
            counterparties: [enrolled(1), enrolled(7, upper)],
            generation: generation('c'),
            outcome: 'ENROLLED_COUNTERPARTIES',
          },
        ],
      });
      expect(yield* run(sources.enrolledCounterparties({ storefrontAppId }))).toEqual({
        counterpartyIds: [company(1)],
        generation: generation('c'),
        outcome: 'ENROLLED',
        skipped: [{ counterpartyId: upper, reason: 'NON_CANONICAL_COUNTERPARTY_ID' }],
      });
    }),
);

it.effect(
  'maps the B2B slice basis for the planner and calls the company coverage build, each under its requirement',
  () =>
    Effect.gen(function* basisAndCoverage() {
      const basis = {
        basisKey: generation('d'),
        interval: {},
        revisions: {
          marketAssociationId: 'association-1',
          marketAssociationRevision: 1,
          marketDefinitionRevisionId: 'definition-1',
          registryOwnerRevision: 'registry-1',
        },
        storefrontApplicationId: '70000000-0000-4000-8000-000000000001',
        tuple: {
          channel: 'B2B',
          languageTag: 'cs-CZ',
          marketId,
          sellingLegalEntityId: legalEntityId,
          storefrontAppId,
          tenantId,
        },
      };
      const { delegation, exchanges, run, sources } = harness({
        'b2b-discovery-slice-basis': [
          { basis, outcome: 'ELIGIBLE_PROJECTION_BASIS' },
          { outcome: 'NOT_APPLICABLE' },
          { outcome: 'UNAVAILABLE', retryable: true },
        ],
        'seal-counterparty-discovery-coverage': [{ outcome: 'STALE', step: 'STATUS' }],
      });
      const request = { channel: 'B2B', languageTag: 'cs-CZ', marketId, storefrontAppId } as const;
      expect(yield* run(sources.sliceBasis(request))).toEqual({
        basis: { basisKey: basis.basisKey, storefrontApplicationId: basis.storefrontApplicationId, tuple: basis.tuple },
        outcome: 'ELIGIBLE_PROJECTION_BASIS',
      });
      expect(yield* run(sources.sliceBasis(request))).toEqual({ outcome: 'NOT_APPLICABLE' });
      expect(yield* run(sources.sliceBasis(request))).toEqual({ outcome: 'UNAVAILABLE' });
      const status = yield* Schema.decodeUnknownEffect(SealCounterpartyDiscoveryCoverageRequestSchema)({
        seal: { digest: `v1-${'e'.repeat(64)}`, setId: tenantId },
        slice: { ...request, counterpartyId: company(1) },
        step: 'STATUS',
      });
      expect(yield* run(sources.coverage(status))).toEqual({ outcome: 'STALE', step: 'STATUS' });
      expect(exchanges.map(({ request: { read } }) => read)).toEqual([
        'b2b-discovery-slice-basis',
        'b2b-discovery-slice-basis',
        'b2b-discovery-slice-basis',
        'seal-counterparty-discovery-coverage',
      ]);
      expect(
        delegation.map(({ audience, subject }) => [
          audience,
          'declarationKey' in subject ? subject.declarationKey : '',
        ]),
      ).toEqual([
        ['commerce-customer-context', 'commerce.customer-context.b2b-discovery-slice-basis.read'],
        ['commerce-customer-context', 'commerce.customer-context.b2b-discovery-slice-basis.read'],
        ['commerce-customer-context', 'commerce.customer-context.b2b-discovery-slice-basis.read'],
        ['assortment', 'commerce.assortment.seal-counterparty-discovery-coverage.read'],
      ]);
    }),
);
