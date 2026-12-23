import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ProjectionStatusSchema } from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import { isSettled, knownRuns, readSettle } from './projection.mts';

/*
 * Whether the storefront serves again is read from Search's projection status, never from elapsed time: a slice
 * serves again only when it is ACTIVE and READY, no run is open, and a run the status did not name before the request
 * ACTIVATED the very lane it serves. The tuple scope ignores other storefronts; the seller scope (RECOVER) does not.
 */

const lane = (ordinal: number) => `6e0a1c55-0000-4000-8000-${String(ordinal).padStart(12, '0')}`;
const run = (ordinal: number) => `6e0a1c55-1111-4000-8000-${String(ordinal).padStart(12, '0')}`;
const tuple = {
  languageTag: 'cs',
  marketId: '5a8e0f31-03c1-4f0e-bd0b-0f3f4d7f2c10',
  storefrontAppId: 'ontos-demo-search',
};
const STARTED = '2026-12-18T10:00:00.000Z';

interface SliceSpec {
  readonly freshness?: 'READY' | 'STALE';
  readonly runs: readonly (readonly [number, 'ABANDONED' | 'ACTIVATED' | 'RUNNING', number])[];
  readonly serving?: number;
  readonly storefrontAppId?: string;
}

const statusOf = (...slices: readonly SliceSpec[]) =>
  Schema.decodeUnknownSync(ProjectionStatusSchema)({
    groupUnits: [],
    reconciliationIntervalMs: 300_000,
    slices: slices.map((slice, index) => {
      const shown = {
        ...tuple,
        freshness: slice.freshness ?? 'READY',
        lanes: [],
        runs: slice.runs.map(([ordinal, status, laneOrdinal]) => ({
          laneId: lane(laneOrdinal),
          runId: run(ordinal),
          startedAt: STARTED,
          status,
        })),
        sliceId: lane(100 + index),
        state: 'ACTIVE',
        storefrontAppId: slice.storefrontAppId ?? tuple.storefrontAppId,
      };
      return slice.serving === undefined ? shown : { ...shown, servingLaneId: lane(slice.serving) };
    }),
  });

const before = knownRuns(statusOf({ runs: [[1, 'ACTIVATED', 1]], serving: 1 }));
const scope = { kind: 'tuple', tuple } as const;

it('serves again only from a new run that activated the serving lane, with nothing open and the slice READY', () => {
  expect(isSettled(readSettle(statusOf({ runs: [[1, 'ACTIVATED', 1]], serving: 1 }), scope, before))).toBe(false);
  expect(
    isSettled(
      readSettle(
        statusOf({
          runs: [
            [1, 'ACTIVATED', 1],
            [2, 'ACTIVATED', 1],
          ],
          serving: 1,
        }),
        scope,
        before,
      ),
    ),
  ).toBe(true);
  const open = readSettle(
    statusOf({
      runs: [
        [1, 'ACTIVATED', 1],
        [2, 'RUNNING', 1],
      ],
      serving: 1,
    }),
    scope,
    before,
  );
  expect(open).toEqual({ abandoned: 0, running: true, runningOwners: [], served: 0, slices: 1 });
  const otherLane = statusOf({
    runs: [
      [1, 'ACTIVATED', 1],
      [2, 'ACTIVATED', 2],
    ],
    serving: 1,
  });
  expect(isSettled(readSettle(otherLane, scope, before))).toBe(false);
  const stale = statusOf({
    freshness: 'STALE',
    runs: [
      [1, 'ACTIVATED', 1],
      [2, 'ACTIVATED', 1],
    ],
    serving: 1,
  });
  expect(isSettled(readSettle(stale, scope, before))).toBe(false);
  const lost = statusOf({
    runs: [
      [1, 'ACTIVATED', 1],
      [2, 'ABANDONED', 1],
    ],
  });
  expect(readSettle(lost, scope, before)).toEqual({
    abandoned: 1,
    running: false,
    runningOwners: [],
    served: 0,
    slices: 1,
  });
});

it('waits for the tuple slices only, but for every slice of the seller after a RECOVER', () => {
  const status = statusOf(
    {
      runs: [
        [1, 'ACTIVATED', 1],
        [2, 'ACTIVATED', 1],
      ],
      serving: 1,
    },
    { runs: [[3, 'RUNNING', 3]], storefrontAppId: 'another-storefront' },
  );
  expect(isSettled(readSettle(status, scope, before))).toBe(true);
  expect(isSettled(readSettle(status, { kind: 'seller' }, before))).toBe(false);
  expect(isSettled(readSettle(statusOf(), { kind: 'seller' }, before))).toBe(false);
});
