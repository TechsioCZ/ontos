import {
  CallForbiddenSchema,
  CallNotFoundSchema,
  CallRejectedSchema,
  CallUnavailableSchema,
  callOkSchema,
} from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { coreOperations } from '@app/core-runtime/sdk/core';
import { Effect, Predicate } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { coreMediaStates } from '../../src/integrations/core-media-owner.ts';

/*
 * Content's binding to Core Media's current-asset read: what it asks for the placed assets and what each of Core's
 * answers means for a placement. Core's own answers are proven by Core and by the composed acceptance; here every
 * answer Core can give, and every wrong one, is a controlled one.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const assetA = '33333333-3333-4333-8333-33333333333a';
const assetB = '33333333-3333-4333-8333-33333333333b';
const assetC = '33333333-3333-4333-8333-33333333333c';

const refOf = (resourceId: string, tenant = tenantId) =>
  ({ moduleId: 'core.media', resourceId, resourceType: 'core.media.asset', tenantId: tenant }) as const;

type CoreAnswer = typeof coreOperations.assetCurrent.response.Type;
type CoreRequest = typeof coreOperations.assetCurrent.request.Type;

const answered = (entries: CoreAnswer['entries']): CallOutcome<CoreAnswer> =>
  callOkSchema(coreOperations.assetCurrent.response).make({ value: { entries } });

const entryOf = (resourceId: string, kind: 'ABSENT' | 'AVAILABLE' | 'CURRENT_UNVERIFIED' | 'UNAVAILABLE') =>
  kind === 'AVAILABLE'
    ? { current: { resourceRef: refOf(resourceId), revision: 1 as const }, kind, resourceRef: refOf(resourceId) }
    : { kind, resourceRef: refOf(resourceId) };

/** The adapter over a scripted Core answer, with what Core was asked. */
const asking = (outcome: (request: CoreRequest) => CallOutcome<CoreAnswer>) => {
  const asked: CoreRequest[] = [];
  return {
    asked,
    states: (refs: Parameters<typeof coreMediaStates>[1]) =>
      coreMediaStates(
        {
          call: (request) =>
            Effect.sync(() => {
              asked.push(request);
              return outcome(request);
            }),
        },
        refs,
        tenantId,
      ),
  };
};

const never = () => answered([]);

describe('Content media owner binding', () => {
  it.effect("states each of Core's answers as its own placement state, in the order of the placements", () =>
    Effect.gen(function* states() {
      const owner = asking(() =>
        answered([entryOf(assetA, 'AVAILABLE'), entryOf(assetB, 'CURRENT_UNVERIFIED'), entryOf(assetC, 'ABSENT')]),
      );
      expect(yield* owner.states([refOf(assetA), refOf(assetB), refOf(assetC)])).toEqual([
        'AVAILABLE',
        'UNVERIFIED',
        'ABSENT',
      ]);
      expect(yield* asking(() => answered([entryOf(assetA, 'UNAVAILABLE')])).states([refOf(assetA)])).toEqual([
        'UNAVAILABLE',
      ]);
      expect(owner.asked).toEqual([{ mediaAssetRefs: [refOf(assetA), refOf(assetB), refOf(assetC)] }]);
    }),
  );

  it.effect('asks once for an asset placed twice, and states both placements by that one answer', () =>
    Effect.gen(function* twice() {
      const owner = asking(() => answered([entryOf(assetA, 'AVAILABLE'), entryOf(assetB, 'ABSENT')]));
      expect(yield* owner.states([refOf(assetA), refOf(assetB), refOf(assetA)])).toEqual([
        'AVAILABLE',
        'ABSENT',
        'AVAILABLE',
      ]);
      expect(owner.asked).toEqual([{ mediaAssetRefs: [refOf(assetA), refOf(assetB)] }]);
    }),
  );

  it.effect('asks nothing when there is no asset to ask about', () =>
    Effect.gen(function* nothingPlaced() {
      const owner = asking(never);
      expect(yield* owner.states([])).toEqual([]);
      expect(owner.asked).toEqual([]);
    }),
  );

  it.effect("never sends another Tenant's reference to Core and calls it invalid", () =>
    Effect.gen(function* foreign() {
      const other = refOf(assetB, '99999999-9999-4999-8999-999999999999');
      const owner = asking(() => answered([entryOf(assetA, 'AVAILABLE')]));
      expect(yield* owner.states([other, refOf(assetA)])).toEqual(['INVALID_REFERENCE', 'AVAILABLE']);
      expect(owner.asked).toEqual([{ mediaAssetRefs: [refOf(assetA)] }]);
      const only = asking(never);
      expect(yield* only.states([other])).toEqual(['INVALID_REFERENCE']);
      expect(only.asked).toEqual([]);
    }),
  );

  it.effect('never lets an answer about another asset stand for the one asked, not even a swapped one', () =>
    Effect.gen(function* mismatch() {
      const another = asking(() => answered([entryOf(assetA, 'AVAILABLE'), entryOf(assetC, 'AVAILABLE')]));
      expect(yield* another.states([refOf(assetA), refOf(assetB)])).toEqual(['AVAILABLE', 'INVALID_REFERENCE']);
      const swapped = asking(() => answered([entryOf(assetB, 'AVAILABLE'), entryOf(assetA, 'AVAILABLE')]));
      expect(yield* swapped.states([refOf(assetA), refOf(assetB)])).toEqual(['INVALID_REFERENCE', 'INVALID_REFERENCE']);
    }),
  );

  it.effect('says forbidden for every asset when the requester may not ask Core, never absent or available', () =>
    Effect.gen(function* forbidden() {
      const owner = asking(() => CallForbiddenSchema.make({ reason: 'denied' }));
      expect(yield* owner.states([refOf(assetA), refOf(assetB)])).toEqual(['FORBIDDEN', 'FORBIDDEN']);
    }),
  );

  it.effect('fails when Core gives no answer it can be held to, and states nothing about any asset', () =>
    Effect.gen(function* failures() {
      for (const outcome of [
        CallNotFoundSchema.make({ reason: 'absent' }),
        CallRejectedSchema.make({ code: 'conflict', reason: 'rejected' }),
        CallUnavailableSchema.make({ reason: 'down', retryable: true }),
        // A missing per-reference answer, and one nobody asked for.
        answered([entryOf(assetA, 'AVAILABLE')]),
        answered([entryOf(assetA, 'AVAILABLE'), entryOf(assetB, 'AVAILABLE'), entryOf(assetC, 'AVAILABLE')]),
      ]) {
        const failure = yield* Effect.flip(asking(() => outcome).states([refOf(assetA), refOf(assetB)]));
        expect(Predicate.isTagged(failure, 'CoreMediaCurrentUnavailable')).toBe(true);
      }
    }),
  );
});
