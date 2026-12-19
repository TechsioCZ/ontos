import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Cause, Effect, Exit, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { loadModule, parseSync } from 'libpg-query';

import { accessDecisionUnavailable } from '../../src/access/decision/errors.ts';
import type { AccessDecisionUnavailable } from '../../src/access/decision/errors.ts';
import {
  hasUnrecordedSearchAliases,
  isPendingFieldGroup,
} from '../../src/access/enforcement/released-field-group-paths.ts';
import type { ReleasedFieldEntry } from '../../src/access/enforcement/released-field-group-paths.ts';
import { governedFromReleases } from '../../src/access/enforcement/released-field-paths.ts';
import type { ReleasedEntryRow } from '../../src/access/enforcement/released-field-paths.ts';
import { otherReadGates, releasedGatesOf } from '../../src/access/enforcement/released-search-paths.ts';
import type {
  ReleasedSearchUnit,
  ReleasedSearchUnitGates,
  ReleaseStatementRow,
} from '../../src/access/enforcement/released-search-paths.ts';
import { CapabilityKeySchema } from '../../src/access/ids.ts';
import { AccessFieldGroupSchema } from '../../src/authorization/access-declaration.ts';
import type { AccessFieldGroup } from '../../src/authorization/access-declaration.ts';

/*
 * The page read of the release history (#1599) attributes every row to the question it NAMES: the parent
 * key `governed` reads, or the seed key `otherReadGates` walks from. These cases script the database, so
 * they prove what no live database can be made to do on purpose: rows in any order, rows numbered by a
 * unit's position from 0 or from 1, and rows that cannot be matched to the questions one to one.
 */

const dialect = new PgDialect();

const ALPHA = 'orders.core.order.alpha';
const BETA = 'orders.core.order.beta';
/** Another resource of the same module: its other reads are a question of their own. */
const GAMMA = 'orders.core.invoice.gamma';

const OLD = '00000000-0000-4000-8000-0000000000aa';
const NEW = '00000000-0000-4000-8000-0000000000bb';

const declared = (key: string, fields: readonly string[]): AccessFieldGroup =>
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

/** A field group a release stored without its paths, and without the alias record. */
const pathless = (key: string, parentKey: string): ReleasedFieldEntry => ({
  key: CapabilityKeySchema.make(key),
  kind: 'field_read',
  modes: ['run'],
  parentKey: CapabilityKeySchema.make(parentKey),
  placement: { group: 'orders', level: 'basic' },
  risk: 'sensitive',
});

/** A field group published before releases recorded aliases. */
const unrecorded = (key: string, parentKey: string, fields: readonly [string, ...string[]]): ReleasedFieldEntry => ({
  ...pathless(key, parentKey),
  fields,
});

/** A field group as a current release stores it. */
const entry = (key: string, parentKey: string, fields: readonly [string, ...string[]]): ReleasedFieldEntry => ({
  ...unrecorded(key, parentKey, fields),
  searchAliasesRecorded: true,
});

const unitOf = (parentKey: string, resourceType: string, groups: readonly AccessFieldGroup[]): ReleasedSearchUnit => ({
  groups,
  unit: { moduleId: 'orders.core', parentKey, resourceType },
});

const ALPHA_UNIT = unitOf(ALPHA, 'orders.core.order', [declared(`${ALPHA}.name`, ['name'])]);
const BETA_UNIT = unitOf(BETA, 'orders.core.order', [declared(`${BETA}.code`, ['code', 'label'])]);
/** No release names it or anything of its resource. */
const GAMMA_UNIT = unitOf(GAMMA, 'orders.core.invoice', [declared(`${GAMMA}.total`, ['total'])]);
/**
 * The other-read question of a resource, as the statement reads it back: the JSON array of its seed
 * prefixes. ALPHA and BETA share their resource, so they ask one question.
 */
const ORDER_SEED = '["orders.core.order."]';
const INVOICE_SEED = '["orders.core.invoice."]';
const seedOf = new Map([
  [ALPHA, ORDER_SEED],
  [BETA, ORDER_SEED],
  [GAMMA, INVOICE_SEED],
]);

const ALPHA_NAME_NEW = entry(`${ALPHA}.name`, ALPHA, ['name']);
const ALPHA_NAME_OLD = unrecorded(`${ALPHA}.name`, ALPHA, ['name', 'secret']);
const BETA_CODE_OLD = entry(`${BETA}.code`, BETA, ['code']);

const row = (
  askedKey: string,
  release: string,
  scope: readonly string[],
  released: ReleasedFieldEntry | null,
): ReleaseStatementRow => ({
  asked_key: askedKey,
  entry: released,
  release_id: release,
  release_position: release === NEW ? 2 : 1,
  scope,
});

/** The rows a correct page statement returns for each question, in the order a database might return them. */
const OWN_ROWS: readonly ReleaseStatementRow[] = [
  row(ALPHA, NEW, [ALPHA], ALPHA_NAME_NEW),
  row(ALPHA, OLD, [ALPHA], ALPHA_NAME_OLD),
  row(BETA, NEW, [BETA], null),
  row(BETA, OLD, [BETA], BETA_CODE_OLD),
  row(GAMMA, NEW, [GAMMA], null),
  row(GAMMA, OLD, [GAMMA], null),
];
const ORDER_PREFIXES = ['orders.core.order.'];
const OTHER_ROWS: readonly ReleaseStatementRow[] = [
  row(ORDER_SEED, NEW, ORDER_PREFIXES, ALPHA_NAME_NEW),
  row(ORDER_SEED, OLD, ORDER_PREFIXES, ALPHA_NAME_OLD),
  row(ORDER_SEED, OLD, ORDER_PREFIXES, BETA_CODE_OLD),
  row(INVOICE_SEED, NEW, ['orders.core.invoice.'], null),
  row(INVOICE_SEED, OLD, ['orders.core.invoice.'], null),
];

/** What each unit's own two per-unit reads decide from its own rows, newest release first. */
const ownRowsOf = new Map<string, readonly ReleasedEntryRow[]>([
  [
    ALPHA,
    [
      { entry: ALPHA_NAME_NEW, snapshot: NEW },
      { entry: ALPHA_NAME_OLD, snapshot: OLD },
    ],
  ],
  [
    BETA,
    [
      { entry: null, snapshot: NEW },
      { entry: BETA_CODE_OLD, snapshot: OLD },
    ],
  ],
  [
    GAMMA,
    [
      { entry: null, snapshot: NEW },
      { entry: null, snapshot: OLD },
    ],
  ],
]);
const otherReleasesOf = new Map<string, readonly (readonly ReleasedFieldEntry[])[]>([
  [INVOICE_SEED, [[], []]],
  [ORDER_SEED, [[ALPHA_NAME_NEW], [ALPHA_NAME_OLD, BETA_CODE_OLD]]],
]);

/** A group's own keys with its markers made explicit as booleans, so equality compares them. */
const visible = (groups: readonly AccessFieldGroup[]) =>
  groups.map((governed) => ({
    ...Object.fromEntries(Object.entries(governed)),
    pending: isPendingFieldGroup(governed),
    unrecorded: hasUnrecordedSearchAliases(governed),
  }));

/** Which refusal a failed read is: the unknown-paths one that withholds a unit, or an unavailable read. */
const refusedAs = (cause: Cause.Cause<AccessDecisionUnavailable>) =>
  cause.pipe(
    Cause.findErrorOption,
    Option.match({
      onNone: () => 'defect',
      onSome: (error) => (error.unknownFieldMapping === true ? 'unknown-field-mapping' : 'unavailable'),
    }),
  );

const decided = (exit: Exit.Exit<ReleasedSearchUnitGates, AccessDecisionUnavailable>) =>
  Exit.isSuccess(exit)
    ? { governed: visible(exit.value.governed), otherReads: exit.value.otherReads }
    : { refused: refusedAs(exit.cause) };

/** The reference: the pure decisions of `governed` and `otherReadGates` over the unit's own rows. */
const referenceOf = ({ groups, unit }: ReleasedSearchUnit) => {
  const governed = governedFromReleases(unit.parentKey, groups, ownRowsOf.get(unit.parentKey) ?? []);
  return governed.kind === 'unknown'
    ? { refused: 'unknown-field-mapping' }
    : {
        governed: visible(governed.groups),
        otherReads: otherReadGates(unit, otherReleasesOf.get(seedOf.get(unit.parentKey) ?? '') ?? []),
      };
};

/** A scripted database: each statement in turn answers the next scripted rows, and every statement is kept. */
const scripted = (...answers: readonly (readonly ReleaseStatementRow[])[]) => {
  const statements: SQL[] = [];
  const statement = (sent: SQL) =>
    Effect.suspend(() => {
      const rows = answers[statements.length];
      statements.push(sent);
      return rows === undefined
        ? Effect.fail(accessDecisionUnavailable('no statement scripted'))
        : Effect.succeed(rows);
    });
  return { statement, statements };
};

const answersOf = (
  rows: { readonly other: readonly ReleaseStatementRow[]; readonly own: readonly ReleaseStatementRow[] },
  page: readonly ReleasedSearchUnit[],
) =>
  Effect.gen(function* pageAnswers() {
    const database = scripted(rows.own, rows.other);
    const gatesOf = yield* releasedGatesOf(database.statement, page);
    const answers = yield* Effect.forEach(page, (unit) => gatesOf(unit).pipe(Effect.exit, Effect.map(decided)), {
      concurrency: 1,
    });
    return { answers, statements: database.statements };
  });

const refusal = (rows: {
  readonly other: readonly ReleaseStatementRow[];
  readonly own: readonly ReleaseStatementRow[];
}) =>
  Effect.gen(function* pageRefusal() {
    const database = scripted(rows.own, rows.other);
    const exit = yield* Effect.exit(releasedGatesOf(database.statement, [GAMMA_UNIT, ALPHA_UNIT, BETA_UNIT]));
    return Exit.isSuccess(exit) ? 'answered' : { refused: refusedAs(exit.cause) };
  });

/** Deterministic reorderings of a row list: as returned, reversed, interleaved and rotated. */
const orders = <Row>(rows: readonly Row[]): readonly (readonly Row[])[] => [
  rows,
  rows.toReversed(),
  [...rows.filter((_row, index) => index % 2 === 1), ...rows.filter((_row, index) => index % 2 === 0)],
  [...rows.slice(3), ...rows.slice(0, 3)],
];

/** Each row also carrying a unit's position, numbered from the given base, as a mis-keyed read would. */
const numbered = (rows: readonly ReleaseStatementRow[], base: 0 | 1) =>
  rows.map((one, index): ReleaseStatementRow & { readonly unit_index: number } => ({
    ...one,
    unit_index: base + (index % 3),
  }));

const PAGE = [GAMMA_UNIT, ALPHA_UNIT, BETA_UNIT] as const;

it.effect('every unit gets the decision of its own rows, whatever the order and numbering of the rows', () =>
  Effect.gen(function* attributionByQuestion() {
    const expected = PAGE.map(referenceOf);
    // The decisions differ per unit, so any row given to the wrong unit changes an answer.
    expect(new Set(expected.map((answer) => JSON.stringify(answer))).size).toBe(PAGE.length);
    for (const own of orders(OWN_ROWS)) {
      for (const other of orders(OTHER_ROWS)) {
        for (const base of [0, 1] as const) {
          const { answers, statements } = yield* answersOf(
            { other: numbered(other, base), own: numbered(own, base) },
            PAGE,
          );
          expect(answers).toEqual(expected);
          expect(statements).toHaveLength(2);
        }
      }
    }
    // The same rows answer a page asked in another order the same, unit by unit.
    const reordered = [BETA_UNIT, GAMMA_UNIT, ALPHA_UNIT];
    expect((yield* answersOf({ other: OTHER_ROWS, own: OWN_ROWS }, reordered)).answers).toEqual(
      reordered.map(referenceOf),
    );
    // A unit with no history in a world with releases: every declared path waits for one, never open.
    expect(expected[0]).toEqual({
      governed: [{ ...GAMMA_UNIT.groups[0], pending: true, unrecorded: false }],
      otherReads: { everyField: false, paths: [] },
    });
  }),
);

it.effect('rows keyed by a unit position instead of the question they answer are refused', () =>
  Effect.gen(function* positionKeyed() {
    const position = new Map<unknown, number>(PAGE.map(({ unit }, index) => [unit.parentKey, index]));
    for (const base of [0, 1] as const) {
      for (const asText of [false, true]) {
        const keyed = OWN_ROWS.map((one) => {
          const index = base + (position.get(one.asked_key) ?? 0);
          return { ...one, asked_key: asText ? String(index) : index };
        });
        expect(yield* refusal({ other: OTHER_ROWS, own: keyed })).toEqual({ refused: 'unavailable' });
      }
    }
  }),
);

const without = (rows: readonly ReleaseStatementRow[], index: number) => rows.filter((_row, at) => at !== index);
const replaced = (rows: readonly ReleaseStatementRow[], index: number, next: ReleaseStatementRow) =>
  rows.map((one, at) => (at === index ? next : one));

it.effect('rows that cannot be matched one to one with the questions refuse the whole read', () =>
  Effect.gen(function* unmatchedRows() {
    const broken: readonly (readonly [string, readonly ReleaseStatementRow[], readonly ReleaseStatementRow[]])[] = [
      // GAMMA has releases and no row: it would default to no history and be searched open.
      ['a question without its rows', OWN_ROWS.filter(({ asked_key }) => asked_key !== GAMMA), OTHER_ROWS],
      ['a question missing one release', without(OWN_ROWS, 3), OTHER_ROWS],
      [
        'a row of a question nobody asked',
        [...OWN_ROWS, row('orders.core.order.delta', NEW, ['orders.core.order.delta'], null)],
        OTHER_ROWS,
      ],
      // ALPHA's entry returned for BETA: outside the lineage BETA's walk reached.
      ['an entry of another unit', replaced(OWN_ROWS, 2, row(BETA, NEW, [BETA], ALPHA_NAME_NEW)), OTHER_ROWS],
      ['a scope without its own question', replaced(OWN_ROWS, 0, row(ALPHA, NEW, [BETA], ALPHA_NAME_NEW)), OTHER_ROWS],
      ['an entry returned twice', [...OWN_ROWS, OWN_ROWS[0] ?? row(ALPHA, NEW, [ALPHA], null)], OTHER_ROWS],
      ['an empty release beside an entry', [...OWN_ROWS, row(ALPHA, NEW, [ALPHA], null)], OTHER_ROWS],
      [
        'a release at two positions',
        replaced(OWN_ROWS, 1, { ...row(ALPHA, OLD, [ALPHA], ALPHA_NAME_OLD), release_position: 3 }),
        OTHER_ROWS,
      ],
      [
        'a malformed position',
        replaced(OWN_ROWS, 1, { ...row(ALPHA, OLD, [ALPHA], ALPHA_NAME_OLD), release_position: '1' }),
        OTHER_ROWS,
      ],
      [
        'a malformed scope',
        replaced(OWN_ROWS, 1, { ...row(ALPHA, OLD, [ALPHA], ALPHA_NAME_OLD), scope: ALPHA }),
        OTHER_ROWS,
      ],
      [
        'an other read outside its prefixes',
        OWN_ROWS,
        replaced(OTHER_ROWS, 3, row(INVOICE_SEED, NEW, ['orders.core.invoice.'], ALPHA_NAME_NEW)),
      ],
      ['a walk that lost its seed', OWN_ROWS, replaced(OTHER_ROWS, 3, row(INVOICE_SEED, NEW, ['orders.core.'], null))],
      [
        'an other-read question without its rows',
        OWN_ROWS,
        OTHER_ROWS.filter(({ asked_key }) => asked_key !== INVOICE_SEED),
      ],
    ];
    const outcomes = [];
    for (const [name, own, other] of broken) {
      outcomes.push([name, yield* refusal({ other, own })]);
    }
    expect(outcomes).toEqual(broken.map(([name]) => [name, { refused: 'unavailable' }]));
  }),
);

it.effect('the other reads are asked only of units whose own history can be interpreted, by question', () =>
  Effect.gen(function* questionsAsked() {
    yield* Effect.promise(() => loadModule());
    const { statements } = yield* answersOf({ other: OTHER_ROWS, own: OWN_ROWS }, [ALPHA_UNIT, BETA_UNIT, GAMMA_UNIT]);
    const [own, other] = statements.map((statement) => dialect.sqlToQuery(statement));
    // One question per distinct key: ALPHA and BETA share one other-read question.
    expect(own?.params).toEqual([ALPHA, BETA, GAMMA]);
    expect(other?.params).toEqual([ORDER_SEED, INVOICE_SEED]);
    for (const query of [own, other]) {
      const wrapped = `select asked_key, entry, release_id, release_position, scope from (${query?.sql ?? ''}) as release_rows`;
      expect(Result.isSuccess(Result.try(() => parseSync(wrapped)))).toBe(true);
    }

    // A legacy publication without paths refuses its own unit; its other reads are never asked.
    const legacy = pathless(`${GAMMA}.total`, GAMMA);
    const unknownOwn = OWN_ROWS.map((one) =>
      one.asked_key === GAMMA && one.release_id === OLD ? { ...one, entry: legacy } : one,
    );
    const mixed = yield* answersOf(
      {
        other: OTHER_ROWS.filter(({ asked_key }) => asked_key !== INVOICE_SEED),
        own: unknownOwn.filter(({ asked_key }) => asked_key !== BETA),
      },
      [GAMMA_UNIT, ALPHA_UNIT],
    );
    expect(mixed.answers).toEqual([{ refused: 'unknown-field-mapping' }, referenceOf(ALPHA_UNIT)]);
    expect(mixed.statements.map((statement) => dialect.sqlToQuery(statement).params)).toEqual([
      [GAMMA, ALPHA],
      [ORDER_SEED],
    ]);
    const alone = yield* answersOf({ other: [], own: unknownOwn.filter(({ asked_key }) => asked_key === GAMMA) }, [
      GAMMA_UNIT,
    ]);
    expect(alone.answers).toEqual([{ refused: 'unknown-field-mapping' }]);
    expect(alone.statements).toHaveLength(1);
  }),
);

it.effect('a page without units sends no statement and answers no unit', () =>
  Effect.gen(function* emptyPage() {
    const database = scripted();
    const gatesOf = yield* releasedGatesOf(database.statement, []);
    expect(database.statements).toEqual([]);
    expect(decided(yield* Effect.exit(gatesOf(ALPHA_UNIT)))).toEqual({ refused: 'unavailable' });
  }),
);
