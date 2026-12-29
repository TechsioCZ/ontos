import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  DiscoveryCoverRequest,
  DiscoveryImpactedRequest,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import { readDiscoveryImpacted, verifyDiscoveryCover } from '../../src/persistence/discovery-cover.ts';

const uuid = (prefix: string, suffix: number) => `${prefix}-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const tenantId = uuid('a1111111', 1);
const foreignTenantId = uuid('b1111111', 1);
const incarnation = uuid('c1111111', 1);
const otherIncarnation = uuid('d1111111', 1);
const product = (suffix: number) => uuid('e1111111', suffix);
const boundary = '2027-01-01T00:00:00.123456Z';
const readInstant = '2026-12-04T10:11:12.345678Z';
const role = 'ontos_runtime';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:discovery-cover-test:run:1',
    authMethod: 'system',
    principalId: uuid('f1111111', 1),
    tenantId,
  }),
  correlationId: 'discovery-cover-test',
};
const decodeBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema);
const basis = decodeBasis({
  incarnation,
  inventoryEpoch: '7',
  locale: 'cs',
  nextBoundary: boundary,
  schemaVersion: '1',
  sourceEpoch: '41',
  tenantId,
});
const ownerRow = { incarnation, inventoryEpoch: '7', nextBoundary: boundary, sourceEpoch: '41' };
type OwnerRow = { readonly [Key in keyof typeof ownerRow]: (typeof ownerRow)[Key] | null };

interface LedgerRow {
  readonly epoch: number;
  readonly kind: 'PRODUCT' | 'SHARED_FAMILY';
  readonly productId?: string;
  readonly sharedId?: string;
  readonly sharedKind?: 'ATTRIBUTE' | 'BRAND' | 'CATEGORY' | 'CLASSIFICATION';
  readonly tenant?: string;
}
/** The Category hierarchy and assignments of the scoped Tenant, as the subtree walk reads them. */
interface Hierarchy {
  readonly assignments: readonly { readonly categoryId: string; readonly productId: string }[];
  readonly parents: Readonly<Record<string, string | null>>;
}
interface Script {
  readonly fail?: boolean;
  readonly hierarchy?: Hierarchy;
  readonly inventory?: readonly string[];
  readonly ledger?: readonly LedgerRow[];
  readonly owner?: OwnerRow;
}
interface Statement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

const normalized = (text: string) => text.replaceAll(/\s+/gu, ' ');
const scopedRows = (sql: string) => {
  if (sql.includes("set_config('ontos.tenant_id'")) {
    return [{ legal_entity_id: '', role, tenant_id: tenantId }];
  }
  return sql.includes('current_user') ? [{ role }] : [];
};
const positional = (values: readonly unknown[]) => Object.fromEntries(values.map((value, index) => [index, value]));
/** The bound value of one named `$n` placeholder of a rendered statement, decoded to its fixture type. */
const bound =
  <A>(schema: Schema.Decoder<A>) =>
  (params: readonly unknown[], match: RegExpExecArray | null, group: string): A | undefined => {
    const position = match?.groups?.[group];
    return position === undefined ? undefined : Schema.decodeUnknownSync(schema)(params[Number(position) - 1]);
  };
const boundText = bound(Schema.String);
const boundTexts = bound(Schema.Array(Schema.String));
const boundCount = bound(Schema.Number);

const existsBehind =
  /exists\( select 1 from "catalog"\."products" p where p\.tenant_id = \$(?<tenant>\d+)::uuid(?: and p\.product_id > \$(?<edge>\d+)::uuid)? \)/u;
const listingRange =
  /array\( select p\.product_id from "catalog"\."products" p where p\.tenant_id = \$(?<tenant>\d+)::uuid(?: and p\.product_id > \$(?<after>\d+)::uuid)? and p\.product_id <= \$(?<through>\d+)::uuid order by p\.product_id limit \$(?<limit>\d+) \) = \$(?<ids>\d+)::uuid\[\]/u;
/** The PRODUCT impacts of the range, read behind the subtree assignments, and the bound on the distinct ids kept. */
const impactRange =
  /union all select i\.product_id from "catalog"\."search_source_impacts" i where i\.tenant_id = \$(?<tenant>\d+)::uuid and i\.epoch > \$(?<low>\d+)::bigint and i\.epoch <= \$(?<high>\d+)::bigint and i\.impact_kind = 'PRODUCT'\) union select r\.product_id from reached r where false \) select r\.product_id from reached r limit \$(?<limit>\d+) \) bounded order by bounded\.product_id \)::text\[\]/u;
/** The Category-keyed shared impacts of the range, the subtree walk below them and its assignments. */
const keyedRange =
  /array\( select bounded\.product_id from \( with recursive subtree\(category_id\) as \( select i\.shared_id from "catalog"\."search_source_impacts" i where i\.tenant_id = \$(?<tenant>\d+)::uuid and i\.epoch > \$(?<low>\d+)::bigint and i\.epoch <= \$(?<high>\d+)::bigint and i\.impact_kind = 'SHARED_FAMILY' and i\.shared_kind = 'CATEGORY' union select c\.category_id from "catalog"\."product_categories" c join subtree s on c\.tenant_id = \$(?<categories>\d+)::uuid and c\.parent_category_id = s\.category_id \), reached\(product_id\) as \( \(select a\.product_id from "catalog"\."product_category_assignments" a where a\.tenant_id = \$(?<assignments>\d+)::uuid and a\.category_id in \(select s\.category_id from subtree s\) union all select i\.product_id /u;
const sharedRange =
  /, exists\( select 1 from "catalog"\."search_source_impacts" i where i\.tenant_id = \$(?<tenant>\d+)::uuid and i\.epoch > \$(?<low>\d+)::bigint and i\.epoch <= \$(?<high>\d+)::bigint and i\.impact_kind = 'SHARED_FAMILY' and i\.shared_kind is distinct from 'CATEGORY' \) from /u;
const crossedBoundary =
  /, \$(?<boundary>\d+)::text collate "C" <= to_char\(read_instant\.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS\.US"Z"'\), array\(/u;

/** Evaluates the two COVER predicates of the rendered statement over an in-memory inventory. */
const coverVerdict = (sql: string, params: readonly unknown[], inventory: readonly string[]) => {
  const sorted = inventory.toSorted();
  const behind = existsBehind.exec(sql);
  const listing = listingRange.exec(sql);
  expect(behind).not.toBeNull();
  expect(boundText(params, behind, 'tenant')).toBe(tenantId);
  const edge = boundText(params, behind, 'edge') ?? '';
  const after = boundText(params, listing, 'after') ?? '';
  const through = boundText(params, listing, 'through') ?? '';
  const limit = boundCount(params, listing, 'limit') ?? 0;
  const listed = sorted.filter((id) => id > after && id <= through).slice(0, limit);
  const requested = boundTexts(params, listing, 'ids') ?? [];
  return [
    sorted.some((id) => id > edge),
    requested.length === listed.length && listed.every((id, index) => id === requested[index]),
  ];
};

/** The Products assigned to `roots` or to a Category below one, in the scoped Tenant only. */
const subtreeProducts = (hierarchy: Hierarchy, roots: readonly string[]): readonly string[] => {
  const reached = new Set(roots);
  const grow = (): void => {
    const next = Object.entries(hierarchy.parents).filter(
      ([id, parent]) => parent !== null && reached.has(parent) && !reached.has(id),
    );
    for (const [id] of next) {
      reached.add(id);
    }
    if (next.length > 0) {
      grow();
    }
  };
  grow();
  return hierarchy.assignments.flatMap(({ categoryId, productId }) => (reached.has(categoryId) ? [productId] : []));
};

const noHierarchy: Hierarchy = { assignments: [], parents: {} };

/** Evaluates the three IMPACTED columns of the rendered statement over an in-memory ledger and hierarchy. */
const impactedColumns = (
  sql: string,
  params: readonly unknown[],
  ledger: readonly LedgerRow[],
  hierarchy: Hierarchy = noHierarchy,
) => {
  const range = impactRange.exec(sql);
  const keyed = keyedRange.exec(sql);
  const shared = sharedRange.exec(sql);
  expect(range).not.toBeNull();
  expect(keyed).not.toBeNull();
  expect(shared).not.toBeNull();
  expect([boundText(params, keyed, 'categories'), boundText(params, keyed, 'assignments')]).toEqual([
    tenantId,
    tenantId,
  ]);
  const inside = (predicate: RegExpExecArray | null) => {
    const tenant = boundText(params, predicate, 'tenant');
    const low = Number(boundText(params, predicate, 'low'));
    const high = Number(boundText(params, predicate, 'high'));
    return ledger.filter((row) => (row.tenant ?? tenantId) === tenant && row.epoch > low && row.epoch <= high);
  };
  const crossed = crossedBoundary.exec(sql);
  if (!sql.includes(', false, array(')) {
    expect(crossed).not.toBeNull();
  }
  const previousEdge = boundText(params, crossed, 'boundary');
  const roots = inside(keyed).flatMap(({ kind, sharedId, sharedKind }) =>
    kind === 'SHARED_FAMILY' && sharedKind === 'CATEGORY' && sharedId !== undefined ? [sharedId] : [],
  );
  // Like the statement: the first distinct ids in scan order (subtree assignments, then PRODUCT impacts) up to the
  // bound, and only those sorted. Past the limit which ids are kept is arbitrary; only their count is read.
  const productIds = [
    ...new Set([
      ...subtreeProducts(hierarchy, roots),
      ...inside(range).flatMap(({ kind, productId }) =>
        kind === 'PRODUCT' && productId !== undefined ? [productId] : [],
      ),
    ]),
  ]
    .slice(0, boundCount(params, range, 'limit'))
    .toSorted();
  return [
    previousEdge !== undefined && previousEdge <= readInstant,
    productIds,
    inside(shared).some(({ kind, sharedKind }) => kind === 'SHARED_FAMILY' && sharedKind !== 'CATEGORY'),
  ];
};

const fixture = (script: Script = {}) => {
  const owned: Statement[] = [];
  const execute = (sql: string, params: readonly unknown[]) => {
    if (!sql.includes('"catalog"')) {
      return Effect.succeed(scopedRows(sql));
    }
    owned.push({ params, sql });
    if (script.fail === true) {
      return Effect.fail(new SqlError({ reason: new UnknownError({ cause: 'Injected persistence fault' }) }));
    }
    const owner = script.owner ?? ownerRow;
    const statement = normalized(sql);
    expect(statement).toMatch(
      /^select basis\.incarnation::text, coalesce\("catalog"\."product_inventory_epochs"\."epoch", 0\)::text, to_char\("catalog"\."search_source_next_boundary"\(\$1::uuid, read_instant\.at\) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS\.US"Z"'\), basis\.epoch::text,/u,
    );
    const join =
      /from "catalog"\."search_source_basis"\(\) as basis cross join \(select clock_timestamp\(\) as at\) as read_instant left join "catalog"\."product_inventory_epochs" on "catalog"\."product_inventory_epochs"\."tenant_id" = \$(?<tenant>\d+)$/u.exec(
        statement,
      );
    expect(boundText(params, join, 'tenant')).toBe(tenantId);
    expect(statement.match(/clock_timestamp\(\)/gu)).toHaveLength(1);
    const verdict = statement.includes('search_source_impacts')
      ? impactedColumns(statement, params, script.ledger ?? [], script.hierarchy)
      : coverVerdict(statement, params, script.inventory ?? []);
    return Effect.succeed([
      positional([owner.incarnation, owner.inventoryEpoch, owner.nextBoundary, owner.sourceEpoch, ...verdict]),
    ]);
  };
  return {
    layer: scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(Layer.provideMerge(Reactivity.layer)),
    owned,
  };
};

const scoped = <A>(
  script: ReturnType<typeof fixture>,
  run: (executor: ScopedTransactionExecutor) => Effect.Effect<A>,
) =>
  Effect.gen(function* transact() {
    const databaseContext = yield* Layer.build(script.layer);
    const db = yield* makeWithDefaults().pipe(Effect.provideContext(databaseContext));
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(Effect.flatMap(run)),
    );
  }).pipe(Effect.scoped);

const ref = (resourceId: string) =>
  ({ moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product', tenantId }) as const;
const inventory = [product(1), product(2), product(3), product(4), product(5)];

const cover = (request: Omit<DiscoveryCoverRequest, '_tag' | 'basis'>, script: ReturnType<typeof fixture>) =>
  scoped(script, (executor) => verifyDiscoveryCover(executor, { _tag: 'COVER', basis, ...request }));
const page = (after: number | undefined, ids: readonly number[], terminal: boolean) => {
  const through = ids.at(-1);
  const end = through === undefined ? {} : { throughProductId: product(through) };
  return {
    interval:
      after === undefined
        ? ({ _tag: 'ROOT', ...end } as const)
        : ({ _tag: 'AFTER', afterProductId: product(after), ...end } as const),
    productRefs: ids.map((id) => ref(product(id))),
    terminal,
  };
};

const covered = { _tag: 'COVERED' };
const notCovered = { _tag: 'NOT_COVERED' };
const stale = { _tag: 'STALE' };
const rebuild = { _tag: 'REBUILD' };
const unavailable = { _tag: 'UNAVAILABLE' };

/** The select list of the outer statement with every parenthesized subexpression removed. */
const outerColumns = (sql: string): string => {
  const list =
    normalized(sql)
      .replace(/^select /u, '')
      .split(' from "catalog"."search_source_basis"()')[0] ?? '';
  const flatten = (value: string): string => {
    const next = value.replaceAll(/\([^()]*\)/gu, '');
    return next === value ? value : flatten(next);
  };
  return flatten(list);
};

describe('Catalog discovery COVER', () => {
  it.effect('verifies an exact page in one statement whose result names no Product', () =>
    Effect.gen(function* exact() {
      const script = fixture({ inventory });
      const answer = yield* cover(page(1, [2, 3], false), script);
      expect([answer, Object.keys(answer)]).toEqual([covered, ['_tag']]);
      expect(script.owned).toHaveLength(1);
      const columns = outerColumns(script.owned[0]?.sql ?? '');
      expect(columns).not.toContain('product_id');
      expect(columns.split(',')).toHaveLength(6);
    }),
  );

  it.effect('rejects an omitted, an invented and a reordered identity', () =>
    Effect.gen(function* mismatched() {
      const omitted = yield* cover(page(1, [2, 4], false), fixture({ inventory }));
      const gap = [1, 2, 4, 5].map(product);
      const valid = yield* cover(page(1, [2, 4], false), fixture({ inventory: gap }));
      const invented = yield* cover(page(1, [2, 3, 4], false), fixture({ inventory: gap }));
      const ordered = page(1, [2, 3], false);
      const reordered = yield* cover(
        { ...ordered, productRefs: ordered.productRefs.toReversed() },
        fixture({ inventory }),
      );
      expect([omitted, valid, invented, reordered]).toEqual([notCovered, covered, notCovered, notCovered]);
    }),
  );

  it.effect('rejects a wrong terminal flag in either direction', () =>
    Effect.gen(function* terminalFlag() {
      const claimsEnd = yield* cover(page(1, [2, 3], true), fixture({ inventory }));
      const claimsMore = yield* cover(page(3, [4, 5], false), fixture({ inventory }));
      const trueEnd = yield* cover(page(3, [4, 5], true), fixture({ inventory }));
      expect([claimsEnd, claimsMore, trueEnd]).toEqual([notCovered, notCovered, covered]);
    }),
  );

  it.effect('covers a true empty terminal ROOT and suffix, and nothing else empty', () =>
    Effect.gen(function* empty() {
      const emptyScript = fixture({ inventory: [] });
      const root = yield* cover(page(undefined, [], true), emptyScript);
      expect([root]).toEqual([covered]);
      expect(normalized(emptyScript.owned[0]?.sql ?? '')).not.toContain('array(');
      const suffix = yield* cover(page(5, [], true), fixture({ inventory }));
      expect([suffix]).toEqual([covered]);
      const hiddenRoot = yield* cover(page(undefined, [], true), fixture({ inventory }));
      const hiddenSuffix = yield* cover(page(4, [], true), fixture({ inventory }));
      expect([hiddenRoot, hiddenSuffix]).toEqual([notCovered, notCovered]);
    }),
  );

  it.effect('is STALE when the basis is not current or belongs to another Tenant', () =>
    Effect.gen(function* notCurrent() {
      const movedScript = fixture({ inventory, owner: { ...ownerRow, sourceEpoch: '42' } });
      const moved = yield* cover(page(1, [2, 3], false), movedScript);
      expect(movedScript.owned).toHaveLength(1);
      const unbounded = yield* cover(
        page(1, [2, 3], false),
        fixture({ inventory, owner: { ...ownerRow, nextBoundary: null } }),
      );
      const foreignScript = fixture({ inventory });
      const foreign = yield* scoped(foreignScript, (executor) =>
        verifyDiscoveryCover(executor, {
          _tag: 'COVER',
          ...page(1, [2, 3], false),
          basis: { ...basis, tenantId: foreignTenantId },
        }),
      );
      expect([moved, unbounded, foreign]).toEqual([stale, stale, stale]);
      expect(foreignScript.owned).toEqual([]);
    }),
  );

  it.effect('is UNAVAILABLE for an invalid owner basis or a failed statement', () =>
    Effect.gen(function* failing() {
      const invalid = fixture({ inventory, owner: { ...ownerRow, incarnation: 'invalid' } });
      const answer = yield* cover(page(1, [2, 3], false), invalid);
      const failed = yield* cover(page(1, [2, 3], false), fixture({ fail: true, inventory }));
      expect([answer, failed]).toEqual([unavailable, unavailable]);
      expect(invalid.owned).toHaveLength(1);
    }),
  );
});

const previousBasis = decodeBasis({ ...basis, sourceEpoch: '38' });
const impacted = (request: Partial<Omit<DiscoveryImpactedRequest, '_tag'>>, script: ReturnType<typeof fixture>) =>
  scoped(script, (executor) => readDiscoveryImpacted(executor, { _tag: 'IMPACTED', basis, previousBasis, ...request }));
const changed = (epoch: number, ...ids: readonly number[]): LedgerRow[] =>
  ids.map((id) => ({ epoch, kind: 'PRODUCT', productId: product(id) }));
const sharedAt = (epoch: number, tenant = tenantId): LedgerRow => ({
  epoch,
  kind: 'SHARED_FAMILY',
  sharedKind: 'CLASSIFICATION',
  tenant,
});
const category = (suffix: number) => uuid('c2222222', suffix);
const categoryAt = (epoch: number, suffix: number, tenant = tenantId): LedgerRow => ({
  epoch,
  kind: 'SHARED_FAMILY',
  sharedId: category(suffix),
  sharedKind: 'CATEGORY',
  tenant,
});
/** Category 1 is a root with child 2 and grandchild 4; Category 3 is a separate root. */
const hierarchyOf = (assigned: readonly (readonly [product: number, category: number])[]): Hierarchy => ({
  assignments: assigned.map(([productSuffix, categorySuffix]) => ({
    categoryId: category(categorySuffix),
    productId: product(productSuffix),
  })),
  parents: { [category(1)]: null, [category(2)]: category(1), [category(3)]: null, [category(4)]: category(2) },
});

describe('Catalog discovery IMPACTED', () => {
  it.effect('returns the distinct changed Products of the epoch range in ascending order', () =>
    Effect.gen(function* distinct() {
      const ledger = [
        ...changed(38, 1),
        ...changed(39, 5, 3),
        ...changed(40, 3, 2),
        ...changed(41, 5),
        ...changed(42, 4),
        sharedAt(38),
      ];
      const script = fixture({ ledger });
      const answer = yield* impacted({}, script);
      expect([answer]).toEqual([{ _tag: 'IMPACTED', productRefs: [2, 3, 5].map((id) => ref(product(id))) }]);
      expect(script.owned).toHaveLength(1);
      const sql = normalized(script.owned[0]?.sql ?? '');
      expect(sql).toContain('select i.product_id from "catalog"."search_source_impacts" i');
      expect(script.owned[0]?.params).toEqual(expect.arrayContaining(['38', '41', 1001]));
      expect([yield* impacted({}, fixture({ ledger: [] }))]).toEqual([{ _tag: 'IMPACTED', productRefs: [] }]);
    }),
  );

  it.effect('asks for a rebuild when the range cannot be patched', () =>
    Effect.gen(function* rebuilds() {
      const ledger = changed(40, 2);
      const answers = yield* Effect.all(
        [
          impacted({}, fixture({ ledger: [...ledger, sharedAt(41)] })),
          impacted({ previousBasis: { ...previousBasis, tenantId: foreignTenantId } }, fixture({ ledger })),
          impacted({ previousBasis: { ...previousBasis, incarnation: otherIncarnation } }, fixture({ ledger })),
          impacted({ previousBasis: decodeBasis({ ...basis, sourceEpoch: '42' }) }, fixture({ ledger })),
          impacted({ previousBasis: decodeBasis({ ...previousBasis, inventoryEpoch: '8' }) }, fixture({ ledger })),
          impacted({ previousBasis: { ...previousBasis, locale: 'en' } }, fixture({ ledger })),
          impacted({}, fixture({ ledger: changed(40, ...Array.from({ length: 1001 }, (_, index) => index + 1)) })),
        ],
        { concurrency: 1 },
      );
      expect(answers).toEqual(Array.from({ length: 7 }, () => rebuild));
    }),
  );

  it.effect('patches up to the limit and ignores shared impacts outside the tenant and epoch range', () =>
    Effect.gen(function* patchable() {
      const thousand = Array.from({ length: 1000 }, (_, index) => index + 1);
      const full = yield* impacted({}, fixture({ ledger: changed(40, ...thousand) }));
      expect([full]).toEqual([{ _tag: 'IMPACTED', productRefs: thousand.map((id) => ref(product(id))) }]);
      const beside = yield* impacted(
        {},
        fixture({ ledger: [...changed(40, 2), sharedAt(38), sharedAt(42), sharedAt(40, foreignTenantId)] }),
      );
      expect([beside]).toEqual([{ _tag: 'IMPACTED', productRefs: [ref(product(2))] }]);
    }),
  );

  it.effect('names every Product assigned in the subtree of a Category-keyed shared impact of the range', () =>
    Effect.gen(function* keyedSubtree() {
      const hierarchy = hierarchyOf([
        [1, 1],
        [2, 2],
        [3, 4],
        [4, 3],
        [6, 2],
        [6, 4],
      ]);
      const script = fixture({ hierarchy, ledger: [...changed(40, 5), categoryAt(39, 2)] });
      const answer = yield* impacted({}, script);
      // Category 2 reaches its own Products and its child's, never its parent's or a sibling root's.
      expect([answer]).toEqual([{ _tag: 'IMPACTED', productRefs: [2, 3, 5, 6].map((id) => ref(product(id))) }]);
      expect(script.owned).toHaveLength(1);
      const outside = yield* impacted(
        {},
        fixture({
          hierarchy,
          ledger: [...changed(40, 5), categoryAt(38, 1), categoryAt(42, 1), categoryAt(40, 1, foreignTenantId)],
        }),
      );
      expect([outside]).toEqual([{ _tag: 'IMPACTED', productRefs: [ref(product(5))] }]);
      const root = yield* impacted({}, fixture({ hierarchy, ledger: [categoryAt(40, 1), categoryAt(41, 3)] }));
      expect([root]).toEqual([{ _tag: 'IMPACTED', productRefs: [1, 2, 3, 4, 6].map((id) => ref(product(id))) }]);
      const empty = yield* impacted({}, fixture({ hierarchy: hierarchyOf([]), ledger: [categoryAt(40, 2)] }));
      expect([empty]).toEqual([{ _tag: 'IMPACTED', productRefs: [] }]);
    }),
  );

  it.effect(
    'rebuilds when a Category subtree takes the changed set past the limit or an unkeyed impact rides along',
    () =>
      Effect.gen(function* keyedLimit() {
        const thousand = Array.from({ length: 1000 }, (_, index) => index + 1);
        const assigned = thousand.map((id) => [id, 4] as const);
        const exact = yield* impacted(
          {},
          fixture({ hierarchy: hierarchyOf(assigned), ledger: [...changed(40, 1000), categoryAt(41, 1)] }),
        );
        expect([exact]).toEqual([{ _tag: 'IMPACTED', productRefs: thousand.map((id) => ref(product(id))) }]);
        const over = yield* impacted(
          {},
          fixture({ hierarchy: hierarchyOf(assigned), ledger: [...changed(40, 1001), categoryAt(41, 1)] }),
        );
        const unkeyed = yield* impacted(
          {},
          fixture({ hierarchy: hierarchyOf([[1, 2]]), ledger: [categoryAt(40, 2), sharedAt(41)] }),
        );
        expect([over, unkeyed]).toEqual([rebuild, rebuild]);
      }),
  );

  it.effect('compares canonical boundary text at full precision after checking target currentness', () =>
    Effect.gen(function* boundaries() {
      const yearZero = decodeBasis({ ...previousBasis, nextBoundary: '0000-01-01T00:00:00.000000Z' });
      const sameInstant = decodeBasis({ ...previousBasis, nextBoundary: readInstant });
      const future = decodeBasis({ ...previousBasis, nextBoundary: '2026-12-04T10:11:12.345679Z' });
      const { nextBoundary: _edge, ...missing } = previousBasis;
      const script = fixture();
      const zero = yield* impacted({ previousBasis: yearZero }, script);
      const equal = yield* impacted({ previousBasis: sameInstant }, fixture());
      const later = yield* impacted({ previousBasis: future }, fixture());
      const absent = yield* impacted({ previousBasis: missing }, fixture());
      const moved = yield* impacted(
        { previousBasis: yearZero },
        fixture({ owner: { ...ownerRow, sourceEpoch: '42' } }),
      );
      const emptyImpact = { _tag: 'IMPACTED', productRefs: [] };
      expect([zero, equal, later, absent, moved]).toEqual([rebuild, rebuild, emptyImpact, emptyImpact, stale]);
      expect(script.owned).toHaveLength(1);
      const [statement] = script.owned;
      expect(
        boundText(statement?.params ?? [], crossedBoundary.exec(normalized(statement?.sql ?? '')), 'boundary'),
      ).toBe(yearZero.nextBoundary);
    }),
  );

  it.effect('is STALE when the target basis is not current and UNAVAILABLE on a storage failure', () =>
    Effect.gen(function* staleTarget() {
      const movedScript = fixture({ owner: { ...ownerRow, inventoryEpoch: '8' } });
      const moved = yield* impacted({}, movedScript);
      expect(movedScript.owned).toHaveLength(1);
      const foreignScript = fixture();
      const foreign = yield* impacted({ basis: { ...basis, tenantId: foreignTenantId } }, foreignScript);
      expect([moved, foreign]).toEqual([stale, stale]);
      expect(foreignScript.owned).toEqual([]);
      const invalid = fixture({ owner: { ...ownerRow, inventoryEpoch: 'not-an-epoch' } });
      const malformed = yield* impacted({}, invalid);
      const failed = yield* impacted({}, fixture({ fail: true }));
      expect([malformed, failed]).toEqual([unavailable, unavailable]);
      expect(invalid.owned).toHaveLength(1);
    }),
  );
});
