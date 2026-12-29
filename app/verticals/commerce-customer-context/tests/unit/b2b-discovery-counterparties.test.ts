import { createHash } from 'node:crypto';
import { B2bDiscoveryCounterpartiesRequestSchema } from '@app/commerce-customer-context-contracts/b2b-discovery-counterparties';
import type {
  B2bDiscoveryCounterpartiesRequest,
  B2bDiscoveryCounterpartiesResponse,
} from '@app/commerce-customer-context-contracts/b2b-discovery-counterparties';
import { B2bDiscoveryEnrolmentGenerationSchema } from '@app/commerce-customer-context-contracts/b2b-discovery-basis';
import type { OperationalScope } from '@app/core-runtime';
import { ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  b2bDiscoveryCounterpartiesRead,
  runB2bDiscoveryCounterparties,
} from '../../src/api/b2b-discovery-counterparties.read.ts';
import type { B2bDiscoveryCounterpartiesRunContext } from '../../src/api/b2b-discovery-counterparties.read.ts';
import type { B2bDiscoveryEnrolmentServices } from '../../src/persistence/b2b-discovery-enrolment-persistence.ts';

const search = 'commerce.search.discovery-projection';
const assortment = 'commerce.assortment.discovery-build-facts';
const jobKey = 'commerce.search.run-search-projection-work';
const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const seller = '44444444-4444-4444-8444-444444444444';
const runReference = '55555555-5555-4555-8555-555555555555';
const storefrontAppId = 'b2b-shop';
const scope: OperationalScope = {
  authContextRef: `job:${jobKey}:run:${runReference}`,
  authMethod: 'system',
  correlationId: 'test-b2b-discovery-counterparties',
  legalEntityId: seller,
  principalId,
  tenantId,
};

const verified = (overrides: { readonly declarationKey?: string; readonly sourceAppId?: string } = {}) =>
  trustVerifiedGatewayPrincipalContext(
    scope,
    'c'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: '33333333-3333-4333-8333-333333333333',
      bindingIncarnation: seller,
      declarationKey: overrides.declarationKey ?? 'commerce.customer-context.b2b-discovery-counterparties.read',
      entrypointKey: 'commerce.customer-context.api.b2b-discovery-counterparties',
      jobKey,
      legalEntityId: seller,
      legalEntityScope: 'required',
      originalOwnerBindingIncarnation: '66666666-6666-4666-8666-666666666666',
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: '77777777-7777-4777-8777-777777777777',
      originalWorkloadKey: search,
      runReference,
      schemaVersion: '1',
      sourceAppId: overrides.sourceAppId ?? 'commerce-search',
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workerKey: jobKey,
      workloadKey: overrides.sourceAppId === 'assortment' ? assortment : search,
    }),
  );

const counterparty = (index: number) => ({
  counterpartyId: `c0000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
  profileId: `d0000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
});
type Enrolled = ReturnType<typeof counterparty>;

const transactionFacts = { operationAt: DateTime.makeUnsafe('2099-01-01T00:00:00.000Z'), sequence: 1 };
/** One owner transaction over the given services, as Core runs the read's body. */
const transactionOver =
  (services: B2bDiscoveryEnrolmentServices): B2bDiscoveryCounterpartiesRunContext['transaction'] =>
  (body) =>
    body(services, transactionFacts);

/**
 * The owner store as the routine states it: one snapshot gives the generation of the whole set and the page strictly
 * after `after` in bytewise order. Tests move the set between calls, as concurrent grants and revocations would.
 */
const store = (initial: readonly Enrolled[]) => {
  let enrolled = [...initial];
  const reads: (readonly [string, string | undefined, number])[] = [];
  const generationOf = (rows: readonly Enrolled[]) =>
    `v1:${createHash('sha256')
      .update(JSON.stringify(rows.map(({ counterpartyId, profileId }) => [counterpartyId, profileId])))
      .digest('hex')}`;
  const services: B2bDiscoveryEnrolmentServices = {
    readEnrolmentPage: (storefront, after, take) =>
      Effect.gen(function* readEnrolmentPage() {
        reads.push([storefront, after, take]);
        const ordered = enrolled.toSorted((left, right) => (left.counterpartyId < right.counterpartyId ? -1 : 1));
        return {
          counterparties: ordered
            .filter(({ counterpartyId }) => after === undefined || counterpartyId > after)
            .slice(0, take),
          generation: yield* Schema.decodeUnknownEffect(B2bDiscoveryEnrolmentGenerationSchema)(
            generationOf(ordered),
          ).pipe(Effect.orDie),
        };
      }),
  };
  return {
    reads,
    run: (input: B2bDiscoveryCounterpartiesRequest, caller: OperationalScope = verified()) =>
      runB2bDiscoveryCounterparties(input, {
        scope: caller,
        transaction: transactionOver(services),
      }).pipe(Effect.map(({ result }) => result)),
    set: (next: readonly Enrolled[]) => {
      enrolled = [...next];
    },
  };
};

type Answer = B2bDiscoveryCounterpartiesResponse;
const enrolledPage = (answer: Answer) =>
  answer.outcome === 'ENROLLED_COUNTERPARTIES'
    ? Effect.succeed(answer)
    : Effect.die(`Expected a page, got ${answer.outcome}`);
const changedGeneration = (answer: Answer) =>
  answer.outcome === 'GENERATION_CHANGED'
    ? Effect.succeed(answer.generation)
    : Effect.die(`Expected a moved generation, got ${answer.outcome}`);
const nextOf = (answer: Answer) =>
  enrolledPage(answer).pipe(
    Effect.flatMap(({ next }) => (next === undefined ? Effect.die('Expected a next page') : Effect.succeed(next))),
  );

/** Walks every page of one generation and returns what a builder would have collected. */
const walk = (owner: ReturnType<typeof store>, limit: number) =>
  Effect.gen(function* walkPages() {
    const collected: Enrolled[] = [];
    let answer = yield* enrolledPage(yield* owner.run({ limit, storefrontAppId }));
    collected.push(...answer.counterparties);
    while (answer.next !== undefined) {
      answer = yield* enrolledPage(yield* owner.run({ after: answer.next, limit, storefrontAppId }));
      collected.push(...answer.counterparties);
    }
    return { collected, generation: answer.generation };
  });

it.effect('pages through every enrolled Counterparty exactly once, in order, within one generation', () =>
  Effect.gen(function* completePaging() {
    const all = [3, 1, 5, 2, 4].map(counterparty);
    const owner = store(all);
    const first = yield* enrolledPage(yield* owner.run({ limit: 2, storefrontAppId }));
    expect(first.counterparties).toEqual([counterparty(1), counterparty(2)]);
    expect(first.next).toEqual({ counterpartyId: counterparty(2).counterpartyId, generation: first.generation });
    const { collected, generation } = yield* walk(owner, 2);
    expect(collected).toEqual([1, 2, 3, 4, 5].map(counterparty));
    expect(generation).toBe(first.generation);
    // One extra row decides whether another page follows: an exact last page names no next position.
    const exact = yield* enrolledPage(yield* owner.run({ limit: 5, storefrontAppId }));
    expect(exact.counterparties).toHaveLength(5);
    expect(exact.next).toBeUndefined();
    expect(owner.reads.at(-1)).toEqual([storefrontAppId, undefined, 6]);
    const empty = store([]);
    const none = yield* enrolledPage(yield* empty.run({ limit: 10, storefrontAppId }));
    expect(none.counterparties).toEqual([]);
    expect(none.next).toBeUndefined();
  }),
);

it.effect('moves the generation on enrolment and revocation and makes a stale position restart', () =>
  Effect.gen(function* generationMoves() {
    const owner = store([1, 2, 3].map(counterparty));
    const before = yield* enrolledPage(yield* owner.run({ limit: 2, storefrontAppId }));
    // A company is enrolled while the builder is between pages.
    owner.set([1, 2, 3, 4].map(counterparty));
    const enrolledGeneration = yield* changedGeneration(
      yield* owner.run({ after: yield* nextOf(before), limit: 2, storefrontAppId }),
    );
    expect(enrolledGeneration).not.toBe(before.generation);
    expect(yield* walk(owner, 2)).toEqual({
      collected: [1, 2, 3, 4].map(counterparty),
      generation: enrolledGeneration,
    });
    // A grant is revoked: the company leaves the set and the generation moves again.
    const position = yield* nextOf(yield* owner.run({ limit: 1, storefrontAppId }));
    owner.set([1, 3, 4].map(counterparty));
    const revoked = yield* owner.run({ after: position, limit: 1, storefrontAppId });
    expect(revoked.outcome).toBe('GENERATION_CHANGED');
    const after = yield* walk(owner, 1);
    expect(after.collected).toEqual([1, 3, 4].map(counterparty));
    expect(after.generation).not.toBe(enrolledGeneration);
    expect(after.generation).not.toBe(before.generation);
    // The generation is the set itself: the same set read again carries the same generation.
    owner.set([1, 2, 3].map(counterparty));
    expect((yield* enrolledPage(yield* owner.run({ limit: 3, storefrontAppId }))).generation).toBe(before.generation);
  }),
);

it.effect('answers unavailable, never an empty or shortened list, when the enrolment cannot be stated', () =>
  Effect.gen(function* unavailable() {
    const failing: B2bDiscoveryEnrolmentServices = {
      readEnrolmentPage: () =>
        Effect.fail(new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'database' })),
    };
    const unordered: B2bDiscoveryEnrolmentServices = {
      readEnrolmentPage: () =>
        Effect.succeed({
          counterparties: [counterparty(2), counterparty(1)],
          generation: Schema.decodeUnknownSync(B2bDiscoveryEnrolmentGenerationSchema)(`v1:${'a'.repeat(64)}`),
        }),
    };
    for (const services of [failing, unordered]) {
      const { result } = yield* runB2bDiscoveryCounterparties(
        { limit: 10, storefrontAppId },
        {
          scope: verified(),
          transaction: transactionOver(services),
        },
      );
      expect(result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
    }
  }),
);

it.effect('names every admissible company as the owner stores it, so one spelling never hides the others', () =>
  Effect.gen(function* admissibleSpelling() {
    // A B2B admission accepts an upper-case Counterparty id and compares it exactly with the stored one.
    const shouted = { ...counterparty(7), counterpartyId: counterparty(7).counterpartyId.toUpperCase() };
    const all = [counterparty(1), shouted, counterparty(2)];
    const owner = store(all);
    const first = yield* enrolledPage(yield* owner.run({ limit: 2, storefrontAppId }));
    // Bytewise order puts 'C' before 'c'.
    expect(first.counterparties).toEqual([shouted, counterparty(1)]);
    expect(first.next).toEqual({ counterpartyId: counterparty(1).counterpartyId, generation: first.generation });
    const { collected } = yield* walk(owner, 2);
    expect(collected).toEqual([shouted, counterparty(1), counterparty(2)]);
    const resumed = yield* enrolledPage(
      yield* owner.run({
        after: { counterpartyId: shouted.counterpartyId, generation: first.generation },
        limit: 5,
        storefrontAppId,
      }),
    );
    expect(resumed.counterparties).toEqual([counterparty(1), counterparty(2)]);
  }),
);

it.effect('refuses every caller but a seller-scoped discovery build worker admitted for this read', () =>
  Effect.gen(function* callers() {
    const owner = store([counterparty(1)]);
    expect(b2bDiscoveryCounterpartiesRead.descriptor.accessWorkload?.workloads).toEqual([search, assortment]);
    const fromAssortment = yield* owner.run({ limit: 1, storefrontAppId }, verified({ sourceAppId: 'assortment' }));
    expect((yield* enrolledPage(fromAssortment)).counterparties).toEqual([counterparty(1)]);
    for (const caller of [
      scope,
      { ...scope, authMethod: 'session' as const },
      verified({ declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read' }),
      verified({ sourceAppId: 'commerce-cart' }),
    ]) {
      const failure = yield* Effect.flip(owner.run({ limit: 1, storefrontAppId }, caller));
      expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
    }
    expect(owner.reads).toHaveLength(1);
  }),
);

it('takes no Tenant, seller or caller-chosen identity on the wire and bounds the page', () => {
  const decode = Schema.decodeUnknownOption(B2bDiscoveryCounterpartiesRequestSchema, { onExcessProperty: 'error' });
  const request = { limit: 50, storefrontAppId };
  const position = { counterpartyId: counterparty(1).counterpartyId, generation: `v1:${'b'.repeat(64)}` };
  expect(Option.getOrUndefined(decode(request))).toEqual(request);
  expect(Option.isSome(decode({ ...request, after: position }))).toBe(true);
  // A position names a Counterparty exactly as a B2B admission accepts it, in either case.
  const upper = { ...position, counterpartyId: position.counterpartyId.toUpperCase() };
  expect(Option.isSome(decode({ ...request, after: upper }))).toBe(true);
  for (const invalid of [
    { ...request, tenantId },
    { ...request, sellingLegalEntityId: seller },
    { ...request, limit: 0 },
    { ...request, limit: 201 },
    { ...request, after: { ...position, counterpartyId: 'company-1' } },
    { ...request, after: { ...position, generation: 'v1:short' } },
    { ...request, storefrontAppId: 'B2B Shop' },
  ]) {
    expect(Option.isNone(decode(invalid))).toBe(true);
  }
});
