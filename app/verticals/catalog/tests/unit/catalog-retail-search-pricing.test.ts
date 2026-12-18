import {
  CatalogSearchPricingRequestSchema,
  CatalogSearchPricingResponseSchema,
} from '@app/catalog-selection-contracts/catalog-search-pricing';
import { CatalogSearchSelectionsResponseSchema } from '@app/catalog-selection-contracts/catalog-search-selections';
import { makeCatalogSearchPricingWire } from '@app/catalog-selection-contracts/testing/catalog-search-pricing';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { readCatalogRetailSearchPricingWith as read } from '../../src/persistence/catalog-retail-search-pricing.ts';

const wire = makeCatalogSearchPricingWire({
  amount: '2',
  assessedAt: DateTime.makeUnsafe(0),
  tenantId: '11111111-1111-4111-8111-000000000001',
  validUntil: DateTime.makeUnsafe(60_000),
});
const { bare, expectedBasis, group, ref, response } = wire;
const request = Schema.decodeUnknownSync(CatalogSearchPricingRequestSchema)(wire.request);
const selections = Schema.decodeUnknownSync(CatalogSearchSelectionsResponseSchema);
const pricing = Schema.decodeUnknownSync(CatalogSearchPricingResponseSchema);
const roster = { basis: expectedBasis, kind: 'verified', products: [group] };
const unavailable = { kind: 'unavailable' };
const unexpected = () => Effect.die('Unexpected owner dispatch');

it.effect('reads independent selections before requesting the exact amount and returns both owner answers', () =>
  Effect.gen(function* paired() {
    const calls: unknown[] = [];
    const result = yield* read(request, {
      pricing: (input, amount) =>
        Effect.sync(() => {
          calls.push({ ...input, amount });
          return pricing(response);
        }),
      selections: (input) =>
        Effect.sync(() => {
          calls.push(input);
          return selections(roster);
        }),
    });
    expect(calls).toEqual([{ expectedBasis, productRefs: request.productRefs }, request]);
    expect(result).toEqual({ kind: 'verified', pricing: response, selections: roster });
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect('withholds pricing for missing, stale or oversized authorization', () =>
  Effect.gen(function* beforePricing() {
    const choices = Array.from({ length: 31 }, (_, i) => {
      const variantRef = ref('variant', i + 20);
      return {
        ...bare.choice,
        quantityBasis: { ...bare.choice.quantityBasis, targetRef: variantRef },
        selection: { ...bare.choice.selection, variantRef },
      };
    });
    for (const value of [
      { kind: 'incomplete' },
      { kind: 'unavailable' },
      { ...roster, basis: { ...expectedBasis, sourceEpoch: '3' } },
    ]) {
      expect(
        yield* read(request, { pricing: unexpected, selections: () => Effect.succeed(selections(value)) }),
      ).toEqual(unavailable);
    }
    // A verified roster past one batch is answered as too many, without reading a price: no retry can price it.
    const oversized = selections({ ...roster, products: [{ ...group, selections: choices }] });
    expect(yield* read(request, { pricing: unexpected, selections: () => Effect.succeed(oversized) })).toEqual({
      kind: 'too_many',
    });
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect('rejects coherent omissions, wrong amounts, stale pricing and owner failures', () =>
  Effect.gen(function* contradictions() {
    for (const value of [
      { kind: 'incomplete' },
      { kind: 'unavailable' },
      { ...response, basis: { ...expectedBasis, sourceEpoch: '3' } },
      { ...response, handoffs: [bare.handoff], products: [{ ...group, selections: [bare.choice] }] },
    ]) {
      expect(
        yield* read(request, {
          pricing: () => Effect.succeed(pricing(value)),
          selections: () => Effect.succeed(selections(roster)),
        }),
      ).toEqual(unavailable);
    }
    expect(
      yield* read(
        { ...request, amount: '1' },
        { pricing: () => Effect.succeed(pricing(response)), selections: () => Effect.succeed(selections(roster)) },
      ),
    ).toEqual(unavailable);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it.effect('enforces exclusive cutoffs before each read and at release', () =>
  Effect.gen(function* cutoffs() {
    const subMillisecond = Schema.decodeUnknownSync(CatalogSearchPricingRequestSchema)({
      ...request,
      expectedBasis: { ...expectedBasis, nextBoundary: '1970-01-01T00:00:00.000500Z' },
    });
    expect(yield* read(subMillisecond, { pricing: unexpected, selections: unexpected })).toEqual(unavailable);
    const basis = { ...expectedBasis, nextBoundary: '1970-01-01T00:00:00.001000Z' };
    const bounded = Schema.decodeUnknownSync(CatalogSearchPricingRequestSchema)({ ...request, expectedBasis: basis });
    const choices = selections({ ...roster, basis });
    const priced = pricing({ ...response, basis });
    expect(
      yield* read(bounded, { pricing: () => Effect.succeed(priced), selections: () => Effect.succeed(choices) }),
    ).toEqual({ kind: 'verified', pricing: priced, selections: choices });
    expect(
      yield* read(bounded, {
        pricing: () => TestClock.setTime(1).pipe(Effect.as(priced)),
        selections: () => Effect.succeed(choices),
      }),
    ).toEqual(unavailable);
    expect(yield* read(bounded, { pricing: unexpected, selections: unexpected })).toEqual(unavailable);
    yield* TestClock.setTime(0);
    expect(
      yield* read(bounded, { pricing: unexpected, selections: () => TestClock.setTime(1).pipe(Effect.as(choices)) }),
    ).toEqual(unavailable);
    expect(
      yield* read(request, {
        pricing: () => TestClock.setTime(60_000).pipe(Effect.as(pricing(response))),
        selections: () => Effect.succeed(selections(roster)),
      }),
    ).toEqual(unavailable);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);
