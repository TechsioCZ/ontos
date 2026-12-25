import type { CallOutcome } from '@app/core-runtime/sdk';
import { Clock, Effect, Fiber, Option } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { answerSet } from '../support/availability-set-world.ts';
import type { OwnerCall, SetWorld, VariantFacts } from '../support/availability-set-world.ts';

/*
 * How often the set read asks its owners, and that asking them together changes no answer. The measured listing held
 * six Variants, two of them bound to no Stock Item, and made 58 owner calls (#1767).
 */
const unbound = new Set([3, 4]);
const listing = [1, 2, 3, 4, 5, 6];
const stocked: SetWorld = {
  factsOf: (variant) => ({ onHand: unbound.has(variant) ? undefined : String(variant) }),
};
const total = (calls: Readonly<Record<string, number>>) => Object.values(calls).reduce((sum, count) => sum + count, 0);
const said = ({ response }: Effect.Success<ReturnType<typeof answerSet>>) =>
  response.items.map(({ available, state }) => [state, available?.amount]);
const unavailable: CallOutcome<never> = { _tag: 'Unavailable', reason: 'controlled outage', retryable: true };

/** The owners' measured times, for a virtual clock. */
const owned = {
  assortment: 800,
  backendConfiguration: 25,
  binding: 25,
  positionSet: 25,
  purchasingContext: 30,
  selectionMeaning: 50,
  sharing: 35,
  stockEvidence: 40,
} satisfies Record<OwnerCall, number>;

describe('Availability set owner calls', () => {
  it.effect('answers the measured listing with 23 owner calls instead of 58, each Variant with its own stock', () =>
    Effect.gen(function* measuredListing() {
      const answered = yield* answerSet(listing, stocked);
      expect(answered.calls).toEqual({
        assortment: 1,
        backendConfiguration: 2,
        binding: 2,
        positionSet: 2,
        purchasingContext: 2,
        selectionMeaning: 10,
        sharing: 2,
        stockEvidence: 2,
      });
      expect(total(answered.calls)).toBe(23);
      expect(said(answered)).toEqual([
        ['IN_STOCK', '1'],
        ['IN_STOCK', '2'],
        ['UNKNOWN', undefined],
        ['UNKNOWN', undefined],
        ['IN_STOCK', '5'],
        ['IN_STOCK', '6'],
      ]);
      // Asked on its own, every Variant is answered the same.
      for (const [index, variant] of listing.entries()) {
        const alone = yield* answerSet([variant], stocked);
        expect(alone.response.items).toEqual([answered.response.items[index]]);
      }
    }),
  );

  it.effect('takes one Assortment decision and a few short owner reads, however many Variants wait', () =>
    Effect.gen(function* criticalPath() {
      const running = yield* Effect.forkChild(
        answerSet(listing, { ...stocked, beforeAnswer: ({ call }) => Effect.sleep(owned[call]) }).pipe(
          Effect.andThen(Clock.currentTimeMillis),
        ),
      );
      yield* TestClock.adjust('10 seconds');
      // Context; Catalog takes six Variants in two turns; binding, set and evidence; Assortment; the same three again.
      expect(yield* Fiber.join(running)).toBe(30 + 2 * 50 + (25 + 25 + 40) + 800 + (25 + 25 + 40));
    }),
  );

  it.effect('proves the first twelve Variants of a full set within the 64 calls Core allows one Read', () =>
    Effect.gen(function* callBudget() {
      let sent = 0;
      const answered = yield* answerSet(
        Array.from({ length: 30 }, (_, index) => index + 1),
        {
          factsOf: (variant) => ({ onHand: String(variant) }),
          refuse: () => {
            sent += 1;
            return sent > 64 ? Option.some(unavailable) : Option.none();
          },
        },
      );
      expect(said(answered)).toEqual([
        ...Array.from({ length: 12 }, (_, index) => ['IN_STOCK', String(index + 1)]),
        ...Array.from({ length: 18 }, () => ['UNKNOWN', undefined]),
      ]);
    }),
  );

  it.effect('verifies against owner reads that began after every Variant was attested', () =>
    Effect.gen(function* freshVerification() {
      const attested = new Set<number>();
      const premature: string[] = [];
      yield* answerSet(listing, {
        ...stocked,
        beforeAnswer: ({ call, count, variants }) =>
          Effect.gen(function* observe() {
            if (call === 'assortment') {
              yield* Effect.yieldNow;
              for (const variant of variants) {
                attested.add(variant);
              }
            } else if (count === 2 && ['backendConfiguration', 'binding', 'positionSet'].includes(call)) {
              premature.push(...(attested.size === 4 ? [] : [call]));
            }
          }),
      });
      expect(attested.size).toBe(4);
      expect(premature).toEqual([]);
    }),
  );

  it.effect('reads a Variant again whose stock changed before its verification, and no other', () =>
    Effect.gen(function* recounted() {
      let evidenceReads = 0;
      const answered = yield* answerSet([1, 2], {
        beforeAnswer: ({ call }) =>
          Effect.sync(() => {
            evidenceReads += call === 'stockEvidence' ? 1 : 0;
          }),
        // The first read finds nine of Variant 2; every later one finds seven.
        factsOf: (variant) => {
          const amount = evidenceReads < 2 ? '9' : '7';
          return { onHand: variant === 2 ? amount : '1' };
        },
      });
      expect(said(answered)).toEqual([
        ['IN_STOCK', '1'],
        ['IN_STOCK', '7'],
      ]);
      expect(answered.calls).toMatchObject({ assortment: 2, backendConfiguration: 4, stockEvidence: 4 });
    }),
  );

  it.effect('leaves UNKNOWN only the Variant whose own read fails', () =>
    Effect.gen(function* isolatedFailure() {
      for (const failing of ['binding', 'positionSet', 'stockEvidence'] as const) {
        // Inventory answers no read that covers Variant 2; each Variant is then asked about on its own.
        const answered = yield* answerSet([1, 2, 5], {
          ...stocked,
          refuse: ({ call, variants }) =>
            call === failing && variants.includes(2) ? Option.some(unavailable) : Option.none(),
        });
        expect(said(answered), failing).toEqual([
          ['IN_STOCK', '1'],
          ['UNKNOWN', undefined],
          ['IN_STOCK', '5'],
        ]);
      }
    }),
  );

  it.effect('puts each Variant its own Assortment decision, and only the refused ones UNKNOWN', () =>
    Effect.gen(function* ownDecision() {
      const decisions = new Map<number, VariantFacts['purchase']>([
        [2, 'INELIGIBLE'],
        [5, 'UNAVAILABLE'],
        [6, 'INDETERMINATE'],
      ]);
      const world: SetWorld = {
        factsOf: (variant) => ({ onHand: '3', purchase: decisions.get(variant) ?? 'ELIGIBLE' }),
      };
      const answered = yield* answerSet([1, 2, 5, 6, 7], world);
      expect(said(answered)).toEqual([
        ['IN_STOCK', '3'],
        ['UNKNOWN', undefined],
        ['UNKNOWN', undefined],
        ['UNKNOWN', undefined],
        ['IN_STOCK', '3'],
      ]);
      for (const [index, variant] of [1, 2, 5, 6, 7].entries()) {
        const alone = yield* answerSet([variant], world);
        expect(alone.response.items).toEqual([answered.response.items[index]]);
      }
    }),
  );

  it.effect('asks Assortment about each Variant alone when it answers no set', () =>
    Effect.gen(function* refusedSet() {
      const asked: (readonly number[])[] = [];
      const answered = yield* answerSet([1, 2, 5], {
        ...stocked,
        refuse: ({ call, variants }) => {
          if (call !== 'assortment') {
            return Option.none();
          }
          asked.push(variants);
          return variants.includes(2) ? Option.some(unavailable) : Option.none();
        },
      });
      expect(said(answered)).toEqual([
        ['IN_STOCK', '1'],
        ['UNKNOWN', undefined],
        ['IN_STOCK', '5'],
      ]);
      expect(asked.slice(0, 4)).toEqual([[1, 2, 5], [1], [2], [5]]);
    }),
  );

  it.effect('answers UNKNOWN for all when an owner is down', () =>
    Effect.gen(function* outage() {
      for (const down of ['backendConfiguration', 'binding', 'selectionMeaning', 'assortment'] as const) {
        const answered = yield* answerSet([1, 2], {
          ...stocked,
          refuse: ({ call }) => (call === down ? Option.some(unavailable) : Option.none()),
        });
        expect(said(answered), down).toEqual([
          ['UNKNOWN', undefined],
          ['UNKNOWN', undefined],
        ]);
      }
    }),
  );
});
