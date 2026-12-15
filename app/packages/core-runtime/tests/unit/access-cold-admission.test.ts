import { Effect, Ref } from 'effect';
import { expect, it } from 'effect-rstest';

import { checkAsOf } from '../../src/access/decision/engine.ts';
import type { AccessCheckItem, DecisionCheckPort } from '../../src/access/decision/engine.ts';
import { toCheckBulkRequest } from '../../src/access/decision/spicedb-check-port.ts';
import { atLeastAsFreshAs } from '../../src/permissions/client.ts';
import { openSharedCheckSnapshot } from '../../src/access/enforcement/shared-check-snapshot.ts';

/*
 * Cold admission after an access write (staff fast path slice 7): the engine is asked at least as fresh
 * as the tenant's last committed projection write instead of fully consistent.
 */
const ITEM: AccessCheckItem = {
  permission: 'select',
  resource: { id: 'le_1', type: 'access_legal_entity' },
  subject: { id: 'p_1', type: 'principal' },
};

const recordingCheck = Effect.gen(function* recordingCheckEffect() {
  const asked = yield* Ref.make<readonly (string | undefined)[]>([]);
  const check: DecisionCheckPort = {
    checkBulk: (items, atLeastAsFresh) =>
      Ref.update(asked, (seen) => [...seen, atLeastAsFresh]).pipe(
        Effect.as(items.map(() => ({ permissionship: 'has' as const }))),
      ),
  };
  return { asked, check };
});

it('asks the engine at least as fresh as the projection token, and fully consistent without one', () => {
  const fresh = toCheckBulkRequest([ITEM], atLeastAsFreshAs('GhUKEzE3MzM5'));
  expect(fresh.consistency?.requirement).toEqual({
    atLeastAsFresh: { token: 'GhUKEzE3MzM5' },
    oneofKind: 'atLeastAsFresh',
  });
  expect(toCheckBulkRequest([ITEM]).consistency?.requirement).toEqual({
    fullyConsistent: true,
    oneofKind: 'fullyConsistent',
  });
});

it.effect("passes the token the decision's own read saw to every engine call, and none without one", () =>
  Effect.gen(function* tokenFlows() {
    const { asked, check } = yield* recordingCheck;
    yield* checkAsOf(check, 'token-after-revocation').checkBulk([ITEM]);
    yield* checkAsOf(check).checkBulk([ITEM]);
    expect(yield* Ref.get(asked)).toEqual(['token-after-revocation', undefined]);
  }),
);

it.effect('shares one engine call only under one token; two tokens ask fully consistent', () =>
  Effect.gen(function* sharedTokens() {
    const { asked, check } = yield* recordingCheck;
    const ask = (tokens: readonly [string, string]) =>
      Effect.gen(function* askShared() {
        const snapshot = yield* openSharedCheckSnapshot(check, 2);
        yield* Effect.all(
          tokens.map((token, participant) =>
            snapshot
              .portOf(participant)
              .checkBulk([ITEM], token)
              .pipe(Effect.ensuring(snapshot.finish(participant))),
          ),
          { concurrency: 2 },
        );
      });
    yield* ask(['t1', 't1']);
    yield* ask(['t1', 't2']);
    expect(yield* Ref.get(asked)).toEqual(['t1', undefined]);
  }),
);
