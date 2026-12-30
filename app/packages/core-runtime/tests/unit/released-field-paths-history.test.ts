import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeReleasedFieldPaths } from '../../src/access/enforcement/released-field-paths.ts';
import { AccessFieldGroupSchema } from '../../src/authorization/access-declaration.ts';
import type { AccessFieldGroup } from '../../src/authorization/access-declaration.ts';
import { makeTestDatabase } from '../support/database.ts';

/*
 * Every governed read asks which release history the database holds; it walks that history once per declaration. The
 * script answers the one question with counts and the walk with the entries of the newest release.
 */

const PARENT = 'orders.core.order.detail';
const RELEASE = '00000000-0000-4000-8000-0000000000aa';

const group = (key: string, fields: readonly string[]): AccessFieldGroup =>
  Schema.decodeSync(AccessFieldGroupSchema)({
    fieldClass: 'personal',
    fields: [...fields],
    key,
    kind: 'field_read',
    modes: ['run'],
    placement: { group: 'orders', level: 'basic' },
    risk: 'sensitive',
    selectors: [],
  });

const DECLARED = [group('orders.core.order.contact', ['email'])];

/** A database whose release still names `fields` for the declared group, and what it was asked. */
const scriptedHistory = Effect.fnUntraced(function* scriptedHistory() {
  const state = { asked: 0, fields: ['email', 'phone'], paths: 0, releases: 1, walks: 0 };
  const executor = yield* makeTestDatabase((statement) =>
    Effect.sync(() => {
      if (statement.includes('count(*)')) {
        state.asked += 1;
        return state.releases === 0 ? [] : [{ newest: RELEASE, recordedPaths: state.paths, releases: state.releases }];
      }
      if (statement.includes('"access_catalog_entries"')) {
        state.walks += 1;
        return state.releases === 0
          ? []
          : [
              {
                entry: {
                  fieldClass: 'personal',
                  fields: state.fields,
                  key: 'orders.core.order.contact',
                  kind: 'field_read',
                  modes: ['run'],
                  parentKey: PARENT,
                  placement: { group: 'orders', level: 'basic' },
                  risk: 'sensitive',
                  searchAliasesRecorded: true,
                },
                snapshot: RELEASE,
              },
            ];
      }
      return [];
    }),
  );
  return { executor, state };
});

const pathsOf = (groups: readonly AccessFieldGroup[]) => groups.flatMap(({ fields }) => fields).toSorted();

it.effect('walks one release history once per declaration, and again as soon as the history grew', () =>
  Effect.gen(function* oneWalkPerHistory() {
    const { executor, state } = yield* scriptedHistory();
    const released = makeReleasedFieldPaths({ executor });
    const first = yield* released.governed(PARENT, DECLARED);
    expect(pathsOf(first)).toEqual(['email', 'phone']);
    expect(yield* released.governed(PARENT, DECLARED)).toEqual(first);
    expect(state).toMatchObject({ asked: 2, walks: 1 });

    // The same groups under another parent, and other groups under this one, are questions of their own.
    yield* released.governed('orders.core.order.list', DECLARED);
    expect(state.walks).toBe(2);
    yield* released.governed(PARENT, [group('orders.core.order.contact', ['email', 'phone'])]);
    expect(state.walks).toBe(3);

    // A publication: the very next read answers from it.
    Object.assign(state, { fields: ['email'], releases: 2 });
    expect(pathsOf(yield* released.governed(PARENT, DECLARED))).toEqual(['email']);
    expect(state.walks).toBe(4);

    // Paths recorded beside an old release change its history too.
    Object.assign(state, { fields: ['email', 'phone'], paths: 1 });
    expect(pathsOf(yield* released.governed(PARENT, DECLARED))).toEqual(['email', 'phone']);
    expect(state.walks).toBe(5);
  }),
);

it.effect('governs the declaration alone before the first release, and by that release once it is published', () =>
  Effect.gen(function* firstRelease() {
    const { executor, state } = yield* scriptedHistory();
    const released = makeReleasedFieldPaths({ executor });
    Object.assign(state, { releases: 0 });
    expect(yield* released.governed(PARENT, DECLARED)).toEqual(DECLARED);
    Object.assign(state, { releases: 1 });
    expect(pathsOf(yield* released.governed(PARENT, DECLARED))).toEqual(['email', 'phone']);
  }),
);

it.effect("answers a caller's transaction from that transaction alone, and keeps nothing of it", () =>
  Effect.gen(function* callersTransaction() {
    const { executor, state } = yield* scriptedHistory();
    const released = makeReleasedFieldPaths({ executor });
    const inside = executor.transaction((transaction) => released.governed(PARENT, DECLARED, transaction));
    yield* inside;
    yield* inside;
    expect(state).toMatchObject({ asked: 0, walks: 2 });
    yield* released.governed(PARENT, DECLARED);
    expect(state).toMatchObject({ asked: 1, walks: 3 });
  }),
);
