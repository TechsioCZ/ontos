import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchBasis,
  CatalogSearchInterval,
  CatalogSearchPosition,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchImpact,
  CatalogSearchImpactPosition,
} from '@app/catalog-selection-contracts/catalog-search-impact';
import { CatalogSearchSourceRequestSchema } from '@app/catalog-selection-contracts/catalog-search-source-contract';
import type {
  CatalogSearchSourceResponse,
  CatalogSearchSourceRow,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Match, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import { readCatalogSearchSource } from '../../src/persistence/catalog-search-source-batch.ts';
import { readCatalogSearchImpacts } from '../../src/persistence/catalog-search-source-impact.ts';

const uuid = (prefix: string, suffix: number) => `${prefix}-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const tenantId = uuid('a1111111', 1);
const foreignTenantId = uuid('b1111111', 1);
const incarnation = uuid('c1111111', 1);
const otherIncarnation = uuid('d1111111', 1);
const product = (suffix: number) => uuid('e1111111', suffix);
const instant = '2026-12-04T10:11:12.345Z';
const boundary = '2027-01-01T00:00:00.123456Z';
const laterBoundary = '2027-01-01T00:00:00.123457Z';
const role = 'catalog_test_admin';
const productType = 'commerce.catalog.product';
const activeLifecycle = 'ACTIVE';
const injectedFault = 'Injected persistence fault';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:catalog-search-source-batch-test:run:1',
    authMethod: 'system',
    principalId: uuid('f1111111', 1),
    tenantId,
  }),
  correlationId: 'catalog-search-source-batch-test',
};

interface OwnerRow {
  readonly incarnation: string;
  readonly inventoryEpoch: string;
  readonly nextBoundary: string | null;
  readonly sourceEpoch: string;
}
const ownerRow: OwnerRow = { incarnation, inventoryEpoch: '7', nextBoundary: boundary, sourceEpoch: '41' };
const decodeBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema);
const basisOf = (row: OwnerRow): CatalogSearchBasis => {
  const unbounded = {
    incarnation: row.incarnation,
    inventoryEpoch: row.inventoryEpoch,
    locale: 'cs',
    schemaVersion: '1',
    sourceEpoch: row.sourceEpoch,
    tenantId,
  };
  return decodeBasis(row.nextBoundary === null ? unbounded : { ...unbounded, nextBoundary: row.nextBoundary });
};
const basis = basisOf(ownerRow);
const request = Schema.decodeUnknownSync(CatalogSearchSourceRequestSchema);
const productRef = (resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: productType,
  tenantId,
});

interface ProductFixture {
  readonly description?: string;
  readonly id: string;
  readonly lifecycle: 'ACTIVE' | 'DRAFT' | 'RETIRED';
  readonly localized?: 'REMOVED' | 'SET';
  readonly name?: string;
}
const titled = (suffix: number): ProductFixture => ({
  id: product(suffix),
  lifecycle: activeLifecycle,
  localized: 'SET',
  name: `Produkt ${suffix}`,
});

interface Statement {
  readonly params: readonly unknown[];
  readonly sql: string;
}
interface Script {
  readonly bases?: readonly OwnerRow[];
  readonly closure?: Readonly<Record<string, readonly object[]>>;
  readonly failOn?: string;
  readonly families?: Readonly<Record<string, readonly object[]>>;
  readonly inventory?: readonly ProductFixture[];
}

const normalized = (text: string) => text.replaceAll(/\s+/gu, ' ');
const positional = (values: readonly unknown[]) => Object.fromEntries(values.map((value, index) => [index, value]));
const scopedRows = (sql: string) => {
  if (sql.includes('current_setting')) {
    return [{ legal_entity_id: '', role, tenant_id: tenantId }];
  }
  return sql.includes('current_user') ? [{ role }] : [];
};
const failure = () => new SqlError({ reason: new UnknownError({ cause: injectedFault }) });
const familyTag = /\/\* catalog-search-source (?<family>[\w.]+) \*\//u;
const familyOf = (sql: string) => familyTag.exec(sql)?.groups?.['family'];
const textParams = (params: readonly unknown[]) => params.filter((param) => Schema.is(Schema.String)(param));
const idParam = (params: readonly unknown[]) =>
  Schema.decodeUnknownSync(Schema.Array(Schema.String))(params.find((param) => Array.isArray(param)) ?? []);
const boundAt = (params: readonly unknown[], position: string | undefined) =>
  position === undefined ? undefined : params[Number(position) - 1];

const headRow = (fixture: ProductFixture) => ({
  brandClaim: null,
  brandComplete: true,
  brandHeadRevision: null,
  brandId: null,
  brandLifecycle: null,
  brandRevision: null,
  description: fixture.description ?? null,
  localizedComplete: true,
  localizedRevision: fixture.localized === undefined ? null : 1,
  localizedState: fixture.localized ?? null,
  name: fixture.name ?? null,
  productId: fixture.id,
});
const closureAnchor = (productId: string) => ({
  categoryId: null,
  directId: null,
  lifecycle: null,
  parentId: null,
  productId,
  productLifecycle: activeLifecycle,
});

const categoryId = (suffix: number) => uuid('c2222222', suffix);
const categoryType = 'commerce.catalog.product-category';
const grantedSince = '2026-01-01T00:00:00.000Z';
const categoryCount = (count: number) => Array.from({ length: count }, (_, index) => categoryId(index + 1));
/** Direct root categories of one Product, each ACTIVE. */
const categorized = (productId: string, count: number) =>
  categoryCount(count).map((id) => ({
    categoryId: id,
    directId: id,
    lifecycle: activeLifecycle,
    parentId: null,
    productId,
    productLifecycle: activeLifecycle,
  }));
const categoryGrant = (id: string, index: number, field: string, language: string | null) => ({
  attributeDefinitionId: null,
  effectiveFrom: grantedSince,
  effectiveTo: null,
  field,
  grantId: uuid(language === null ? '81111111' : '82222222', index + 1),
  language,
  memberVariantId: null,
  resourceId: id,
  resourceType: categoryType,
  revision: 1,
  scope: 'B2C_GUEST_DISCOVERY',
  state: 'GRANTED',
  use: 'DISPLAY',
});
/** Every category displayed with an approved 4,000-character label: about 4 KB of document each. */
const labelledCategories = (count: number) => ({
  'classifications.fence': [{ assignments: 1, hierarchy: 1 }],
  'profile.grants': categoryCount(count).flatMap((id, index) => [
    categoryGrant(id, index, 'CATEGORY_IDENTITY', null),
    categoryGrant(id, index, 'CATEGORY_LABEL', 'cs'),
  ]),
  'profile.labels': categoryCount(count).map((id, index) => ({
    label: 'x'.repeat(4000),
    labelId: uuid('83333333', index + 1),
    locale: 'cs',
    resourceId: id,
    resourceType: categoryType,
    revision: 1,
    state: 'APPROVED',
  })),
});

const sourceFixture = (script: Script = {}) => {
  const owned: Statement[] = [];
  const bases = [...(script.bases ?? [ownerRow])];
  const inventory = (script.inventory ?? []).toSorted((left, right) => (left.id < right.id ? -1 : 1));
  const byId = new Map(inventory.map((entry) => [entry.id, entry]));
  const familyRows = (family: string, params: readonly unknown[]): readonly object[] => {
    if (family === 'heads') {
      return idParam(params).flatMap((id) => {
        const fixture = byId.get(id);
        return fixture === undefined ? [] : [headRow(fixture)];
      });
    }
    if (family === 'classifications.fence') {
      return script.families?.[family] ?? [{ assignments: 0, hierarchy: 0 }];
    }
    if (family === 'classifications.closure') {
      return idParam(params).flatMap((id) => script.closure?.[id] ?? [closureAnchor(id)]);
    }
    return script.families?.[family] ?? [];
  };
  /** The keyset statement over the in-memory inventory: identities behind the bound start, bounded. */
  const keyset = (sql: string, params: readonly unknown[]) => {
    const after = boundAt(params, /"product_id" > \$(?<after>\d+)/u.exec(sql)?.groups?.['after']);
    const limit = Number(boundAt(params, /limit \$(?<limit>\d+)/u.exec(sql)?.groups?.['limit']));
    const start = after === undefined ? '' : Schema.decodeUnknownSync(Schema.String)(after);
    const page = inventory.filter(({ id }) => id > start).slice(0, limit);
    const epoch = bases[0]?.inventoryEpoch ?? '0';
    return page.length === 0
      ? [positional([null, epoch, null, null])]
      : page.map(({ id, lifecycle }) => positional([1, epoch, lifecycle, id]));
  };
  const requested = (params: readonly unknown[]) =>
    idParam(params).map((id) => {
      const fixture = byId.get(id);
      return positional([fixture === undefined ? null : 1, fixture?.lifecycle ?? null, fixture?.id ?? null, id]);
    });
  const basisRow = () => {
    const row = bases.length > 1 ? bases.shift() : bases[0];
    return row === undefined
      ? []
      : [positional([row.incarnation, row.inventoryEpoch, row.nextBoundary, row.sourceEpoch])];
  };
  const answer = (text: string, params: readonly unknown[]) => {
    const family = familyOf(text);
    if (family !== undefined) {
      return familyRows(family, params).map((row) => positional([row]));
    }
    if (text.includes('inventory_anchor')) {
      return keyset(text, params);
    }
    if (text.includes('with ordinality')) {
      return requested(params);
    }
    return text.includes('search_source_basis') ? basisRow() : [positional([instant])];
  };
  const execute = (sql: string, params: readonly unknown[]) => {
    const text = normalized(sql);
    if (!text.includes('"catalog"') && !text.includes('clock_timestamp') && !text.includes('unnest')) {
      return Effect.succeed(scopedRows(text));
    }
    owned.push({ params, sql: text });
    const failing = script.failOn !== undefined && (familyOf(text) === script.failOn || text.includes(script.failOn));
    return failing ? Effect.fail(failure()) : Effect.succeed(answer(text, params));
  };
  return {
    layer: scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(Layer.provideMerge(Reactivity.layer)),
    owned,
  };
};

const scoped = <A, E>(
  layer: ReturnType<typeof sourceFixture>['layer'],
  run: (executor: ScopedTransactionExecutor) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* transact() {
    const db = yield* makeWithDefaults();
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope).pipe(Effect.flatMap(run)),
    );
  }).pipe(Effect.provide(layer));

const read = (input: ReturnType<typeof request>, script: ReturnType<typeof sourceFixture>) =>
  scoped(script.layer, (executor) => readCatalogSearchSource(executor, input));

const kindOf = (statement: Statement): string => {
  const family = familyOf(statement.sql);
  if (family !== undefined) {
    return family;
  }
  if (statement.sql.includes('inventory_anchor')) {
    return 'page';
  }
  if (statement.sql.includes('with ordinality')) {
    return 'refs';
  }
  return statement.sql.includes('search_source_basis') ? 'basis' : 'instant';
};
const kinds = (script: ReturnType<typeof sourceFixture>) => script.owned.map(kindOf);
const factFamilies = [
  'classifications.fence',
  'classifications.closure',
  'profile.grants',
  'profile.labels',
  'codes.gtins',
  'members.allowances',
  'members.axes',
  'members.axisHeads',
  'members.localized',
  'members.packages',
  'members.values',
  'members.variants',
  'codes.skus',
  'values.rules',
  'values.sets',
  'values.units',
  'values.variants',
];
const root = (limit = 30) => request({ _tag: 'ROOT', limit, locale: 'cs' });
const after = (afterProductId: string, from: CatalogSearchBasis, limit = 30) =>
  request({ _tag: 'AFTER', afterProductId, basis: from, limit });

const responseKind = (response: CatalogSearchSourceResponse) =>
  Match.value(response).pipe(
    Match.tag('PAGE', () => 'page'),
    Match.tag('REFS', () => 'refs'),
    Match.tag('IMPACTS', () => 'impacts'),
    Match.tag('RESTART', () => 'restart'),
    Match.tag('UNAVAILABLE', () => 'unavailable'),
    Match.exhaustive,
  );
const restartBasis = (response: CatalogSearchSourceResponse) =>
  Match.value(response).pipe(
    Match.tag('RESTART', ({ currentBasis }) => currentBasis),
    Match.orElse(() => expect.unreachable('Expected a RESTART')),
  );
const pageOf = (response: CatalogSearchSourceResponse) =>
  Match.value(response).pipe(
    Match.tag('PAGE', (page) => page),
    Match.orElse(() => expect.unreachable('Expected a PAGE')),
  );
const refsOf = (response: CatalogSearchSourceResponse) =>
  Match.value(response).pipe(
    Match.tag('REFS', ({ rows }) => rows),
    Match.orElse(() => expect.unreachable('Expected REFS')),
  );
const rowKind = (row: CatalogSearchSourceRow) =>
  Match.value(row).pipe(
    Match.tag('CANDIDATE', () => 'candidate'),
    Match.tag('NOT_CANDIDATE', ({ reason }) => `omitted ${reason}`),
    Match.tag('NOT_FOUND', () => 'not found'),
    Match.tag('OVERSIZE', () => 'oversize'),
    Match.exhaustive,
  );
const present = (row: CatalogSearchSourceRow | undefined) => row ?? expect.unreachable('Expected a row');
const candidateOf = (row: CatalogSearchSourceRow | undefined) =>
  Match.value(present(row)).pipe(
    Match.tag('CANDIDATE', (candidate) => candidate),
    Match.orElse(() => expect.unreachable('Expected a CANDIDATE')),
  );
const omittedOf = (row: CatalogSearchSourceRow | undefined) =>
  Match.value(present(row)).pipe(
    Match.tag('NOT_CANDIDATE', (omitted) => omitted),
    Match.orElse(() => expect.unreachable('Expected a NOT_CANDIDATE row')),
  );
const intervalOf = (interval: CatalogSearchInterval) =>
  Match.value(interval).pipe(
    Match.tag('ROOT', ({ throughProductId }) => ({ start: 'root', through: throughProductId ?? 'empty' })),
    Match.tag('AFTER', ({ afterProductId, throughProductId }) => ({
      start: afterProductId,
      through: throughProductId ?? 'empty',
    })),
    Match.exhaustive,
  );
const positionOf = (position: CatalogSearchPosition) =>
  Match.value(position).pipe(
    Match.tag('MORE', ({ cursor }) => cursor),
    Match.tag('SUFFIX_EXHAUSTED', () => 'exhausted'),
    Match.exhaustive,
  );

describe('catalog search source batch reader', () => {
  it.effect('answers an empty inventory with an empty SUFFIX_EXHAUSTED page and no set statement', () =>
    Effect.gen(function* empty() {
      const script = sourceFixture();
      const page = pageOf(yield* read(root(), script));
      expect(page.basis).toEqual(basis);
      expect(intervalOf(page.interval)).toEqual({ start: 'root', through: 'empty' });
      expect(positionOf(page.position)).toBe('exhausted');
      expect(page.rows).toEqual([]);
      expect(kinds(script)).toEqual(['instant', 'basis', 'page', 'basis']);
    }),
  );

  it.effect('enumerates every identity as a row, manually created and inactive Products included', () =>
    Effect.gen(function* everyIdentity() {
      const script = sourceFixture({
        inventory: [
          { id: product(1), lifecycle: 'DRAFT' },
          { ...titled(2), lifecycle: 'RETIRED' },
          { id: product(3), lifecycle: activeLifecycle },
          { id: product(4), lifecycle: activeLifecycle, localized: 'REMOVED' },
          { description: 'Jen popis', id: product(5), lifecycle: activeLifecycle, localized: 'SET' },
        ],
      });
      const page = pageOf(yield* read(root(), script));
      expect(page.rows.map(rowKind)).toEqual([
        'omitted PRODUCT_NOT_ACTIVE',
        'omitted PRODUCT_NOT_ACTIVE',
        'omitted LOCALIZED_FACTS_ABSENT',
        'omitted LOCALIZED_FACTS_ABSENT',
        'omitted TITLE_ABSENT',
      ]);
      expect(page.rows.map((row) => row.productRef.resourceId)).toEqual([1, 2, 3, 4, 5].map(product));
      expect(intervalOf(page.interval)).toEqual({ start: 'root', through: product(5) });
      expect(positionOf(page.position)).toBe('exhausted');
      // The identity read is the Product table alone: no source correlation decides who is enumerated.
      const identity = script.owned.find((statement) => kindOf(statement) === 'page');
      expect(identity?.sql).toContain('from "catalog"."products"');
      expect(identity?.sql).not.toContain('correlation');
      expect(kinds(script)).toEqual(['instant', 'basis', 'page', 'heads', 'basis']);
    }),
  );

  it.effect('builds a candidate whose every set statement and boundary use the one captured instant', () =>
    Effect.gen(function* candidate() {
      const script = sourceFixture({ inventory: [titled(1)] });
      const page = pageOf(yield* read(root(), script));
      expect(page.rows.map(rowKind)).toEqual(['candidate']);
      const row = candidateOf(page.rows[0]);
      expect(row).toMatchObject({
        brand: { kind: 'UNKNOWN' },
        categories: { ancestors: [], direct: [], revision: { assignments: 0, hierarchy: 0 } },
        lifecycle: activeLifecycle,
        locale: 'cs',
        productRef: productRef(product(1)),
        productValues: [],
        title: { locale: 'cs', revision: 1, text: 'Produkt 1' },
        validUntil: { kind: 'UNBOUNDED' },
        variants: [],
        vector: {
          attributes: { state: 'ESTABLISHED_EMPTY' },
          brand: { state: 'ESTABLISHED_EMPTY' },
          codes: { state: 'ESTABLISHED_EMPTY' },
          localized: { revision: 1, state: 'PRESENT' },
          members: { state: 'ESTABLISHED_EMPTY' },
          product: 1,
          publicFields: { state: 'PRESENT' },
        },
      });
      expect(row.docDigest).toMatch(/^[0-9a-f]{64}$/u);
      expect(kinds(script)).toEqual(['instant', 'basis', 'page', 'heads', ...factFamilies, 'basis']);
      const [capture, ...rest] = script.owned;
      expect(capture?.sql).toContain("date_trunc('milliseconds', clock_timestamp())");
      expect(script.owned.filter((statement) => statement.sql.includes('clock_timestamp'))).toHaveLength(1);
      const basisReads = rest.filter((statement) => kindOf(statement) === 'basis');
      expect(basisReads.map((statement) => textParams(statement.params))).toEqual([
        [tenantId, instant, tenantId],
        [tenantId, instant, tenantId],
      ]);
      const asOf = [
        'members.axes',
        'members.packages',
        'members.values',
        'values.rules',
        'values.sets',
        'values.units',
      ];
      const timed = rest.filter((statement) => asOf.includes(kindOf(statement)));
      expect(timed.map(kindOf).toSorted()).toEqual(asOf.toSorted());
      expect(timed.every((statement) => textParams(statement.params).includes(instant))).toBe(true);
      // No statement of the read binds any other instant than the captured one.
      const instants = script.owned.flatMap((statement) =>
        textParams(statement.params).filter((param) => /^\d{4}-\d{2}-\d{2}T/u.test(param)),
      );
      expect(new Set(instants)).toEqual(new Set([instant]));
    }),
  );

  it.effect('runs the same fixed number of statements for one and for three presentable Products', () =>
    Effect.gen(function* fixedCount() {
      const one = sourceFixture({ inventory: [titled(1)] });
      const three = sourceFixture({ inventory: [titled(1), titled(2), titled(3)] });
      const small = pageOf(yield* read(root(), one));
      const large = pageOf(yield* read(root(), three));
      expect(small.rows.map(rowKind)).toEqual(['candidate']);
      expect(large.rows.map(rowKind)).toEqual(['candidate', 'candidate', 'candidate']);
      expect(three.owned).toHaveLength(one.owned.length);
    }),
  );

  const changes: readonly (readonly [string, OwnerRow])[] = [
    ['source epoch', { ...ownerRow, sourceEpoch: '42' }],
    ['inventory epoch', { ...ownerRow, inventoryEpoch: '8' }],
    ['boundary', { ...ownerRow, nextBoundary: laterBoundary }],
    ['incarnation', { ...ownerRow, incarnation: otherIncarnation }],
  ];
  for (const [name, later] of changes) {
    it.effect(`answers RESTART on the later basis when the ${name} changed between the two readings`, () =>
      Effect.gen(function* changed() {
        const response = yield* read(root(), sourceFixture({ bases: [ownerRow, later], inventory: [titled(1)] }));
        expect(restartBasis(response)).toEqual(basisOf(later));
      }),
    );
  }

  it.effect('answers an AFTER request on another basis with RESTART before any set statement', () =>
    Effect.gen(function* stale() {
      const script = sourceFixture({ inventory: [titled(1), titled(2)] });
      const response = yield* read(after(product(1), { ...basis, sourceEpoch: '40' }), script);
      expect(restartBasis(response)).toEqual(basis);
      expect(kinds(script)).toEqual(['instant', 'basis']);
    }),
  );

  it.effect('continues a MORE cursor on the same basis behind the last enumerated identity', () =>
    Effect.gen(function* continued() {
      const inventory: readonly ProductFixture[] = [titled(1), { id: product(2), lifecycle: 'DRAFT' }, titled(3)];
      const first = pageOf(yield* read(root(2), sourceFixture({ inventory })));
      expect(first.rows.map((row) => row.productRef.resourceId)).toEqual([product(1), product(2)]);
      expect(positionOf(first.position)).toEqual({ afterProductId: product(2), basis });
      const second = pageOf(yield* read(after(product(2), basis, 2), sourceFixture({ inventory })));
      expect(intervalOf(second.interval)).toEqual({ start: product(2), through: product(3) });
      expect(second.rows.map(rowKind)).toEqual(['candidate']);
      expect(positionOf(second.position)).toBe('exhausted');
      const suffix = pageOf(yield* read(after(product(3), basis, 2), sourceFixture({ inventory })));
      expect(intervalOf(suffix.interval)).toEqual({ start: product(3), through: 'empty' });
      expect(positionOf(suffix.position)).toBe('exhausted');
      expect(suffix.rows).toEqual([]);
    }),
  );

  it.effect('answers BY_REFS with one row per ref in request order and NOT_FOUND for an unknown one', () =>
    Effect.gen(function* byRefs() {
      const script = sourceFixture({ inventory: [titled(1), { id: product(2), lifecycle: 'RETIRED' }] });
      const rows = refsOf(
        yield* read(
          request({
            _tag: 'BY_REFS',
            locale: 'cs',
            productRefs: [productRef(product(2)), productRef(product(9)), productRef(product(1))],
          }),
          script,
        ),
      );
      expect(rows.map((row) => [rowKind(row), row.productRef.resourceId])).toEqual([
        ['omitted PRODUCT_NOT_ACTIVE', product(2)],
        ['not found', product(9)],
        ['candidate', product(1)],
      ]);
      expect(kinds(script)).toEqual(['instant', 'basis', 'refs', 'heads', ...factFamilies, 'basis']);
    }),
  );

  it.effect('withholds the title by a revoked grant as PRESENTATION_WITHHELD', () =>
    Effect.gen(function* withheld() {
      const grant = {
        attributeDefinitionId: null,
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        effectiveTo: null,
        field: 'PRODUCT_TITLE',
        grantId: uuid('91111111', 1),
        language: 'cs',
        memberVariantId: null,
        resourceId: product(1),
        resourceType: productType,
        revision: 2,
        scope: 'B2C_GUEST_DISCOVERY',
        state: 'REVOKED',
        use: 'DISPLAY',
      };
      const script = sourceFixture({ families: { 'profile.grants': [grant] }, inventory: [titled(1)] });
      const page = pageOf(yield* read(root(), script));
      expect(page.rows.map(rowKind)).toEqual(['omitted PRESENTATION_WITHHELD']);
      expect(omittedOf(page.rows[0])).toMatchObject({
        lifecycle: activeLifecycle,
        productRef: productRef(product(1)),
        vector: { localized: { revision: 1, state: 'PRESENT' }, product: 1 },
      });
    }),
  );

  it.effect('answers a family above the child-fact bound with an OVERSIZE row, never a truncated Product', () =>
    Effect.gen(function* oversize() {
      const variants = Array.from({ length: 4097 }, (_, index) => ({
        axisRevision: 0,
        combinationKey: `k${index}`,
        complete: true,
        lifecycle: activeLifecycle,
        productId: product(1),
        productLifecycle: activeLifecycle,
        revision: 1,
        tenantId,
        variantId: uuid('71111111', index + 1),
      }));
      const script = sourceFixture({ families: { 'members.variants': variants }, inventory: [titled(1), titled(2)] });
      const page = pageOf(yield* read(root(), script));
      expect(page.rows.map((row) => [rowKind(row), row.productRef])).toEqual([
        ['oversize', productRef(product(1))],
        ['candidate', productRef(product(2))],
      ]);
    }),
  );

  it.effect('answers a Product whose document exceeds 1 MiB with an OVERSIZE row', () =>
    Effect.gen(function* overBudget() {
      const script = sourceFixture({
        closure: { [product(1)]: categorized(product(1), 300) },
        families: labelledCategories(300),
        inventory: [titled(1), titled(2)],
      });
      const page = pageOf(yield* read(root(), script));
      expect(page.rows.map((row) => [rowKind(row), row.productRef])).toEqual([
        ['oversize', productRef(product(1))],
        ['candidate', productRef(product(2))],
      ]);
      expect(positionOf(page.position)).toBe('exhausted');
    }),
  );

  it.effect('ends a page early on the 1 MiB page budget and continues behind its last whole row', () =>
    Effect.gen(function* pageBudget() {
      const script = sourceFixture({
        closure: { [product(1)]: categorized(product(1), 150), [product(2)]: categorized(product(2), 150) },
        families: labelledCategories(150),
        inventory: [titled(1), titled(2)],
      });
      const page = pageOf(yield* read(root(), script));
      expect(page.rows.map(rowKind)).toEqual(['candidate']);
      expect(candidateOf(page.rows[0]).categories.direct).toHaveLength(150);
      expect(intervalOf(page.interval)).toEqual({ start: 'root', through: product(1) });
      expect(positionOf(page.position)).toEqual({ afterProductId: product(1), basis });
    }),
  );

  it.effect('answers a storage failure and a request of another Tenant with UNAVAILABLE', () =>
    Effect.gen(function* failures() {
      const identityFault = yield* read(root(), sourceFixture({ failOn: 'inventory_anchor', inventory: [titled(1)] }));
      const familyFault = yield* read(root(), sourceFixture({ failOn: 'values.sets', inventory: [titled(1)] }));
      const foreign = sourceFixture();
      const foreignAnswer = yield* read(after(product(1), { ...basis, tenantId: foreignTenantId }, 1), foreign);
      expect([identityFault, familyFault, foreignAnswer].map(responseKind)).toEqual([
        'unavailable',
        'unavailable',
        'unavailable',
      ]);
      expect(foreign.owned).toEqual([]);
    }),
  );
});

// -------------------------------------------------------------------------------------------------
// Impact ledger

interface LedgerRow {
  readonly epoch: number | null;
  readonly kind: 'PRODUCT' | 'SHARED_FAMILY';
  readonly productId?: string;
  readonly seq: number;
}
interface LedgerScript {
  readonly fail?: boolean;
  readonly ledger?: readonly LedgerRow[];
  readonly now?: string;
  readonly owner?: OwnerRow;
}

const ledgerRange =
  /i\.tenant_id = \$(?<tenant>\d+)::uuid and i\.epoch is not null and i\.epoch > \$(?<epoch>\d+)::bigint and i\.impact_seq > \$(?<after>\d+)::bigint order by i\.impact_seq limit \$(?<limit>\d+)/u;
const settledPosition =
  /\(\$(?<zero>\d+)::bigint = 0 or exists \( select 1 from "catalog"\."search_source_impacts" p where p\.tenant_id = \$(?<tenant>\d+)::uuid and p\.impact_seq = \$(?<position>\d+)::bigint and p\.epoch is not null \)\)/u;
const crossedEdge = /\$(?<edge>\d+)::timestamptz <= read_instant\.at/u;
const bound = (params: readonly unknown[], match: RegExpExecArray | null, group: string) =>
  boundAt(params, match?.groups?.[group]);
const micros = (text: string) =>
  DateTime.toEpochMillis(DateTime.makeUnsafe(`${text.slice(0, 23)}Z`)) * 1000 +
  Number(text.slice(23, -1).padEnd(3, '0').slice(0, 3));

/** Evaluates the ledger statement over an in-memory ledger, exactly as its bound predicates say. */
const ledgerAnswer = (text: string, params: readonly unknown[], script: LedgerScript) => {
  const owner = script.owner ?? ownerRow;
  const range = ledgerRange.exec(text);
  const position = settledPosition.exec(text);
  expect(bound(params, range, 'tenant')).toBe(tenantId);
  expect(bound(params, position, 'tenant')).toBe(tenantId);
  const startEpoch = Number(bound(params, range, 'epoch'));
  const afterSeq = Number(bound(params, range, 'after'));
  const limit = Number(bound(params, range, 'limit'));
  const ledger = script.ledger ?? [];
  const rows = ledger
    .filter(({ epoch, seq }) => epoch !== null && epoch > startEpoch && seq > afterSeq)
    .toSorted((left, right) => left.seq - right.seq)
    .slice(0, limit)
    .map(({ epoch, kind, productId, seq }) => ({
      epoch: String(epoch),
      impactSeq: String(seq),
      kind,
      productId: productId ?? null,
    }));
  const at = Number(bound(params, position, 'position'));
  const settled = at === 0 || ledger.some(({ epoch, seq }) => seq === at && epoch !== null);
  const edge = bound(params, crossedEdge.exec(text), 'edge');
  const crossed =
    edge !== undefined && micros(Schema.decodeUnknownSync(Schema.String)(edge)) <= micros(script.now ?? instant);
  return [
    positional([
      crossed,
      owner.incarnation,
      owner.inventoryEpoch,
      rows,
      owner.nextBoundary,
      settled,
      owner.sourceEpoch,
    ]),
  ];
};

const ledgerFixture = (script: LedgerScript = {}) => {
  const owned: Statement[] = [];
  const execute = (sql: string, params: readonly unknown[]) => {
    const text = normalized(sql);
    if (!text.includes('"catalog"')) {
      return Effect.succeed(scopedRows(text));
    }
    owned.push({ params, sql: text });
    return script.fail === true ? Effect.fail(failure()) : Effect.succeed(ledgerAnswer(text, params, script));
  };
  return {
    layer: scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(Layer.provideMerge(Reactivity.layer)),
    owned,
  };
};

const impacts = (
  script: ReturnType<typeof ledgerFixture>,
  input: { readonly afterImpactSeq: string; readonly basis: CatalogSearchBasis; readonly limit: number },
) => scoped(script.layer, (executor) => readCatalogSearchImpacts(executor, input));

const productImpact = (seq: number, epoch: number, productId: string): LedgerRow => ({
  epoch,
  kind: 'PRODUCT',
  productId,
  seq,
});
const receiptOf = (response: CatalogSearchSourceResponse) =>
  Match.value(response).pipe(
    Match.tag('IMPACTS', (receipt) => receipt),
    Match.orElse(() => expect.unreachable('Expected IMPACTS')),
  );
const impactOf = (impact: CatalogSearchImpact) =>
  Match.value(impact).pipe(
    Match.tag('PRODUCT', ({ impactSeq, productRef: ref, sourceEpoch }) => [impactSeq, sourceEpoch, ref.resourceId]),
    Match.tag('SHARED_FAMILY', ({ impactSeq, sourceEpoch }) => [impactSeq, sourceEpoch, 'shared family']),
    Match.exhaustive,
  );
const impactRef = (impact: CatalogSearchImpact) =>
  Match.value(impact).pipe(
    Match.tag('PRODUCT', ({ productRef: ref }) => ref),
    Match.tag('SHARED_FAMILY', () => {}),
    Match.exhaustive,
  );
const receiptPosition = (position: CatalogSearchImpactPosition) =>
  Match.value(position).pipe(
    Match.tag('MORE', () => 'more'),
    Match.tag('WATERMARK_REACHED', () => 'watermark'),
    Match.exhaustive,
  );
const startBasis = (sourceEpoch: string) => basisOf({ ...ownerRow, sourceEpoch });

describe('catalog search impact reader', () => {
  it.effect('reads the current basis and the settled ledger in one statement at the truncated instant', () =>
    Effect.gen(function* oneStatement() {
      const script = ledgerFixture({
        ledger: [productImpact(3, 41, product(1)), productImpact(4, 41, product(2)), productImpact(2, 40, product(3))],
      });
      const receipt = receiptOf(yield* impacts(script, { afterImpactSeq: '0', basis: startBasis('40'), limit: 30 }));
      expect(receipt.basis).toEqual(basis);
      expect(receipt.afterImpactSeq).toBe('0');
      expect(receipt.impacts.map(impactOf)).toEqual([
        ['3', '41', product(1)],
        ['4', '41', product(2)],
      ]);
      expect(receipt.impacts.map(impactRef)).toEqual([productRef(product(1)), productRef(product(2))]);
      expect(receiptPosition(receipt.position)).toBe('watermark');
      expect(receipt.throughImpactSeq).toBe('4');
      expect(script.owned).toHaveLength(1);
      const [statement] = script.owned;
      expect(statement?.sql).toContain("(select date_trunc('milliseconds', clock_timestamp()) as at) as read_instant");
      expect(statement?.sql).toContain('"catalog"."search_source_next_boundary"($');
      expect(statement?.sql).toContain('read_instant.at) at time zone');
    }),
  );

  it.effect('delivers a 31-row statement of one epoch completely over two calls on the same start basis', () =>
    Effect.gen(function* oneEpoch() {
      const ledger = Array.from({ length: 31 }, (_, index) => productImpact(index + 1, 41, product(index + 1)));
      const start = startBasis('40');
      const first = receiptOf(
        yield* impacts(ledgerFixture({ ledger }), { afterImpactSeq: '0', basis: start, limit: 30 }),
      );
      expect(first.impacts).toHaveLength(30);
      expect(receiptPosition(first.position)).toBe('more');
      expect(first.throughImpactSeq).toBe('30');
      const second = receiptOf(
        yield* impacts(ledgerFixture({ ledger }), { afterImpactSeq: first.throughImpactSeq, basis: start, limit: 30 }),
      );
      expect(second.impacts.map(impactOf)).toEqual([['31', '41', product(31)]]);
      expect(receiptPosition(second.position)).toBe('watermark');
    }),
  );

  it.effect('returns the rows of every later epoch after a MORE', () =>
    Effect.gen(function* severalEpochs() {
      const ledger = [
        productImpact(1, 41, product(1)),
        productImpact(2, 41, product(2)),
        productImpact(5, 42, product(3)),
        productImpact(8, 43, product(4)),
      ];
      const owner = { ...ownerRow, sourceEpoch: '43' };
      const start = startBasis('40');
      const first = receiptOf(
        yield* impacts(ledgerFixture({ ledger, owner }), { afterImpactSeq: '0', basis: start, limit: 2 }),
      );
      expect(receiptPosition(first.position)).toBe('more');
      const second = receiptOf(
        yield* impacts(ledgerFixture({ ledger, owner }), {
          afterImpactSeq: first.throughImpactSeq,
          basis: start,
          limit: 2,
        }),
      );
      expect(second.impacts.map(impactOf)).toEqual([
        ['5', '42', product(3)],
        ['8', '43', product(4)],
      ]);
      expect(receiptPosition(second.position)).toBe('watermark');
      expect(second.basis).toEqual(basisOf(owner));
    }),
  );

  it.effect('returns a write committed between the build and the first read, and nothing the build saw', () =>
    Effect.gen(function* raced() {
      const ledger = [productImpact(7, 41, product(1)), productImpact(9, 42, product(2))];
      const owner = { ...ownerRow, sourceEpoch: '42' };
      const receipt = receiptOf(
        yield* impacts(ledgerFixture({ ledger, owner }), { afterImpactSeq: '0', basis: startBasis('41'), limit: 30 }),
      );
      expect(receipt.impacts.map(impactOf)).toEqual([['9', '42', product(2)]]);
      expect(receipt.basis.sourceEpoch).toBe('42');
    }),
  );

  it.effect('returns SHARED_FAMILY rows as such', () =>
    Effect.gen(function* shared() {
      const ledger: readonly LedgerRow[] = [{ epoch: 41, kind: 'SHARED_FAMILY', seq: 4 }];
      const receipt = receiptOf(
        yield* impacts(ledgerFixture({ ledger }), { afterImpactSeq: '0', basis: startBasis('40'), limit: 30 }),
      );
      expect(receipt.impacts.map(impactOf)).toEqual([['4', '41', 'shared family']]);
    }),
  );

  const restarts: readonly (readonly [string, LedgerScript, CatalogSearchBasis, string])[] = [
    ['a foreign incarnation', {}, basisOf({ ...ownerRow, incarnation: otherIncarnation }), '0'],
    ['an inverted source epoch', {}, startBasis('45'), '0'],
    ['an inverted inventory epoch', {}, basisOf({ ...ownerRow, inventoryEpoch: '9' }), '0'],
    ['a crossed start boundary', { now: '2027-01-01T00:00:00.124Z' }, basis, '0'],
    ['a position with no row', { ledger: [productImpact(16, 41, product(1))] }, startBasis('40'), '17'],
    [
      'a position that is still pending',
      { ledger: [{ epoch: null, kind: 'PRODUCT', productId: product(1), seq: 17 }] },
      startBasis('40'),
      '17',
    ],
  ];
  for (const [name, script, start, afterImpactSeq] of restarts) {
    it.effect(`answers RESTART with the current basis for ${name}`, () =>
      Effect.gen(function* restart() {
        const response = yield* impacts(ledgerFixture(script), { afterImpactSeq, basis: start, limit: 30 });
        expect(restartBasis(response)).toEqual(basis);
      }),
    );
  }

  it.effect('keeps an unreached start boundary and answers through the source reader as well', () =>
    Effect.gen(function* notCrossed() {
      const script = ledgerFixture({ now: '2027-01-01T00:00:00.123Z' });
      const response = yield* scoped(script.layer, (executor) =>
        readCatalogSearchSource(executor, request({ _tag: 'IMPACT_SINCE', afterImpactSeq: '0', basis, limit: 30 })),
      );
      const receipt = receiptOf(response);
      expect(receipt.impacts).toEqual([]);
      expect(receiptPosition(receipt.position)).toBe('watermark');
    }),
  );

  it.effect('answers a storage failure and a start basis of another Tenant with UNAVAILABLE', () =>
    Effect.gen(function* unavailable() {
      const faulty = yield* impacts(ledgerFixture({ fail: true }), { afterImpactSeq: '0', basis, limit: 30 });
      const foreign = ledgerFixture();
      const foreignAnswer = yield* impacts(foreign, {
        afterImpactSeq: '0',
        basis: { ...basis, tenantId: foreignTenantId },
        limit: 30,
      });
      expect([faulty, foreignAnswer].map(responseKind)).toEqual(['unavailable', 'unavailable']);
      expect(foreign.owned).toEqual([]);
    }),
  );
});
