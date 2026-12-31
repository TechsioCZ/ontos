import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { FAIR_TURN_MS, forEachInTurns } from '../../src/runtime/fair-turn.ts';
import { besideNeighbour } from '../support/neighbour-turns.ts';

const items = Array.from({ length: 1000 }, (_, index) => index);

it.live('never holds the event loop longer than one turn, and keeps the order of its results', () =>
  Effect.gen(function* longLoop() {
    const { longestHold, turns, value } = yield* besideNeighbour(1, () =>
      forEachInTurns(items, (item) => Effect.succeed(item * 2)),
    );
    expect(value).toEqual(items.map((item) => item * 2));
    // The turn is over once its time has passed; the item that found that out is the last one.
    expect(longestHold).toBeLessThanOrEqual(FAIR_TURN_MS + 1);
    expect(turns).toBeLessThanOrEqual(items.length / FAIR_TURN_MS);
  }),
);

it.live('takes no turn per item: items that take no time give none', () =>
  Effect.gen(function* quickLoop() {
    const { turns } = yield* besideNeighbour(0, () => forEachInTurns(items, (item) => Effect.succeed(item)));
    expect(turns).toBeLessThanOrEqual(1);
  }),
);
