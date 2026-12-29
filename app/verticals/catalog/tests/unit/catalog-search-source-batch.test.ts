import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import {
  CatalogSearchBasisSchema,
  CatalogSearchProductIdSchema,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchBasis,
  CatalogSearchInterval,
  CatalogSearchPosition,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchImpact,
  CatalogSearchImpactPosition,
} from '@app/catalog-selection-contracts/catalog-search-impact';
import {
  CATALOG_SEARCH_MAX_CODES,
  CATALOG_SEARCH_MAX_MEMBERS,
} from '@app/catalog-selection-contracts/catalog-search-member';
import {
  CATALOG_SEARCH_FRAME_BYTES,
  CatalogSearchSourceRequestSchema,
  CatalogSearchSourceResponseSchema,
  CatalogSearchSourceRowSchema,
  catalogSearchCandidateFromParts,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import type {
  CatalogSearchCandidatePart,
  CatalogSearchSourceRequest,
  CatalogSearchSourceResponse,
  CatalogSearchSourceRow,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Match, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import { readCatalogSearchSource } from '../../src/persistence/catalog-search-source-batch.ts';
import { allowedValueKeyHash, recordedVariantCombinationKey } from '../../src/persistence/variant-axis-persistence.ts';
import { DiscoveryResourceIdSchema } from '../../shared/domain/discovery-field-use.ts';
import { readCatalogSearchImpacts } from '../../src/persistence/catalog-search-source-impact.ts';
import { catalogSearchMemberPopulation } from '../support/catalog-search-member-population.ts';

const uuid = (prefix: string, suffix: number) => `${prefix}-0000-4000-8000-${suffix.toString(16).padStart(12, '0')}`;
const tenantId = uuid('a1111111', 1);
const foreignTenantId = uuid('b1111111', 1);
const incarnation = uuid('c1111111', 1);
const otherIncarnation = uuid('d1111111', 1);
const product = (suffix: number) => uuid('e1111111', suffix);
const instant = '2026-12-04T10:11:12.345Z';
const boundary = '2027-01-01T00:00:00.123456Z';
const laterBoundary = '2027-01-01T00:00:00.123457Z';
const role = 'ontos_runtime';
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
const basisOf = (row: OwnerRow, locale = 'cs'): CatalogSearchBasis => {
  const unbounded = {
    incarnation: row.incarnation,
    inventoryEpoch: row.inventoryEpoch,
    locale,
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
/** How a broken envelope differs: its first family absent, an extra family, its first family not rows, or no object. */
const EnvelopeChangeSchema = Schema.Literals(['extra', 'malformed', 'missing', 'none', 'unchanged']);
type EnvelopeChange = typeof EnvelopeChangeSchema.Type;
interface Script {
  readonly bases?: readonly OwnerRow[];
  readonly brand?: { readonly assignmentRevision: number; readonly evidence: string; readonly revision: number };
  readonly closure?: Readonly<Record<string, readonly ClosureEntry[]>>;
  /** Breaks the envelope one page statement answers, as a broken owner answer would. */
  readonly envelope?: { readonly change: EnvelopeChange; readonly family: string };
  readonly failOn?: string;
  readonly families?: Readonly<Record<string, readonly object[]>>;
  readonly inventory?: readonly ProductFixture[];
  readonly now?: string;
}

const normalized = (text: string) => text.replaceAll(/\s+/gu, ' ');
const positional = (values: readonly unknown[]) => Object.fromEntries(values.map((value, index) => [index, value]));
const scopedRows = (sql: string) => {
  if (sql.includes("set_config('ontos.tenant_id'")) {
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

/** Where one family of a page statement starts: its name bound as text, then its own rows. */
const envelopeKey = /\$(?<position>\d+)::text, coalesce\(\(select jsonb_agg\(to_jsonb\(family_rows\)\) from \(/gu;
const envelopeFamilies = /coalesce\(\(select jsonb_agg\(to_jsonb\(family_rows\)\) from \(/gu;
/** One family of a page statement: its bound name, its own sub-statement and the parameters it binds. */
interface FamilySegment {
  readonly name: unknown;
  readonly params: readonly unknown[];
  readonly shared: string;
  readonly sql: string;
}
/**
 * The families of one page statement, each cut at its own bound name. `shared` is the statement text
 * before the first family (the `with` clause its families share); `params` are exactly the parameters
 * the family's own sub-statement references.
 */
const familySegments = ({ params, sql }: Statement): readonly FamilySegment[] => {
  const keys = [...sql.matchAll(envelopeKey)];
  const shared = sql.slice(0, keys[0]?.index ?? 0);
  return keys.map((key, index) => {
    const own = sql.slice(key.index + key[0].length, keys[index + 1]?.index ?? sql.length);
    return {
      name: boundAt(params, key.groups?.['position']),
      params: [...own.matchAll(/\$(?<position>\d+)/gu)].map((reference) =>
        boundAt(params, reference.groups?.['position']),
      ),
      shared,
      sql: own,
    };
  });
};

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

/** One closure row of the fixture: a category on a direct path, or the bare row of a Product without one. */
interface ClosureEntry {
  readonly categoryId: string | null;
  readonly directId: string | null;
  readonly lifecycle: string | null;
  readonly parentId: string | null;
  readonly productId: string;
  readonly productLifecycle: string;
}
/** The direct assignments the closure rows of one Product start from, as the direct statement answers them. */
const directRows = (productId: string, closure: readonly ClosureEntry[]) => {
  const directIds = [...new Set(closure.flatMap(({ directId }) => (directId === null ? [] : [directId])))];
  const productLifecycle = closure[0]?.productLifecycle ?? activeLifecycle;
  const starts: readonly (string | null)[] = directIds.length === 0 ? [null] : directIds;
  return starts.map((directId) => ({ directId, productId, productLifecycle }));
};
/** One category as the hierarchy batch statement answers it, taken from any closure row that names it. */
const categoryNode = (categoryId: string, closure: readonly ClosureEntry[]) => {
  const entry = closure.find((candidate) => candidate.categoryId === categoryId);
  return { categoryId, lifecycle: entry?.lifecycle ?? null, parentId: entry?.parentId ?? null };
};
/** The classification statements of the walker, answered from the fixture's closure rows. */
const classificationRows = (family: string, params: readonly unknown[], script: Script) => {
  if (family === 'classifications.direct') {
    return idParam(params).flatMap((id) => directRows(id, script.closure?.[id] ?? [closureAnchor(id)]));
  }
  return family === 'classifications.nodes'
    ? idParam(params).map((id) => categoryNode(id, Object.values(script.closure ?? {}).flat()))
    : undefined;
};

const brandId = uuid('b2222222', 1);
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

const facetGrant = (id: string, index: number) => ({
  ...categoryGrant(id, index, 'CATEGORY_IDENTITY', null),
  use: 'FACET',
});
const productTextGrant = (field: string, index: number, use: string, state: string) => ({
  ...categoryGrant(product(1), index, field, 'cs'),
  resourceType: productType,
  state,
  use,
});

/** Every category displayed with an approved 4,000-character label: about 4 KB of document each. */
const labelledCategories = (count: number) => ({
  'classifications.fence': [{ assignments: 1, hierarchy: 1 }],
  'profile.grants': categoryCount(count).flatMap((id, index) => [
    categoryGrant(id, index, 'CATEGORY_IDENTITY', null),
    categoryGrant(id, index, 'CATEGORY_LABEL', 'cs'),
  ]),
  'profile.labels': categoryCount(count).map((id, index) => ({
    label: 'é'.repeat(2000),
    labelId: uuid('83333333', index + 1),
    locale: 'cs',
    resourceId: id,
    resourceType: categoryType,
    revision: 1,
    state: 'APPROVED',
  })),
});

const microseconds = (time: string) => time.replace(/(?<millis>\.\d{3})Z$/u, '$<millis>000Z');
const floorMillis = (time: string) => time.replace(/(?<millis>\.\d{3})\d{3}Z$/u, '$<millis>Z');
const GrantWindowSchema = Schema.Struct({
  effectiveFrom: Schema.String,
  effectiveTo: Schema.OptionFromNullOr(Schema.String),
});
const projectedGrant = ({ effectiveFrom, effectiveTo }: typeof GrantWindowSchema.Type, at: string) => {
  const floor = Option.match(effectiveTo, { onNone: () => null, onSome: floorMillis });
  const roundedEnd =
    floor === null || microseconds(floor) === microseconds(Option.getOrElse(effectiveTo, () => ''))
      ? floor
      : DateTime.formatIso(DateTime.addDuration(DateTime.makeUnsafe(floor), '1 millis'));
  return {
    effectiveFrom: floorMillis(effectiveFrom),
    effectiveTo: roundedEnd,
    inWindow:
      microseconds(effectiveFrom) <= microseconds(at) &&
      Option.match(effectiveTo, { onNone: () => true, onSome: (end) => microseconds(at) < microseconds(end) }),
  };
};

const sourceFixture = (script: Script = {}) => {
  const owned: Statement[] = [];
  const bases = [...(script.bases ?? [ownerRow])];
  const inventory = (script.inventory ?? []).toSorted((left, right) => (left.id < right.id ? -1 : 1));
  const byId = new Map(inventory.map((entry) => [entry.id, entry]));
  /** The attributed rows of one authority family, as its own statement answered them. */
  const profileFamilyRows = (family: 'profile.grants' | 'profile.labels', params: readonly unknown[], text: string) => {
    const grants = family === 'profile.grants';
    const rows = script.families?.[family] ?? [];
    // Every head of the page's targets, each once; no count or category depth refuses a Product.
    expect(text).not.toMatch(/\blimit\b|\bdepth\b/u);
    // This family's own heads set, not the other one that shares the `with` clause, loads each head once.
    expect(normalized(text)).toContain(
      `, ${grants ? 'grant_heads' : 'label_heads'} as ( select distinct heads.head_id from unnest(`,
    );
    const language = /\(g\.language is null or g\.language = \$(?<locale>\d+)::text\)/u.exec(text);
    const inWindow =
      /r\.effective_from <= \$(?<start>\d+)::timestamptz and \(r\.effective_to is null or \$(?<end>\d+)::timestamptz < r\.effective_to\)/u.exec(
        text,
      );
    const at = script.now ?? instant;
    if (grants) {
      expect(text).toMatch(
        /or g\.member_variant_id in \(select variant_id from page_variants where product_id = requested\.product_id\)/u,
      );
      expect(language).not.toBeNull();
      expect(boundAt(params, inWindow?.groups?.['start'])).toBe(at);
      expect(boundAt(params, inWindow?.groups?.['end'])).toBe(at);
      expect(text).toContain("date_trunc('milliseconds', r.effective_to + interval '999 microseconds')");
    }
    const target = Schema.Struct({
      language: Schema.optionalKey(Schema.Unknown),
      memberVariantId: Schema.optionalKey(Schema.Unknown),
      resourceId: DiscoveryResourceIdSchema,
    });
    const variant = Schema.Struct({ productId: CatalogSearchProductIdSchema, variantId: DiscoveryResourceIdSchema });
    const category = Schema.Struct({ categoryId: Schema.Unknown });
    const variantOwners = new Map(
      (script.families?.['members.variants'] ?? []).flatMap((entry) =>
        Schema.is(variant)(entry) ? [[entry.variantId, entry.productId] as const] : [],
      ),
    );
    const attributed = idParam(params).map((id) => {
      const categories = new Set(
        (script.closure?.[id] ?? []).flatMap((entry) => (Schema.is(category)(entry) ? [entry.categoryId] : [])),
      );
      return {
        id,
        rows: new Set(
          rows.filter(
            (row) =>
              Schema.is(target)(row) &&
              (!grants || row.language === null || row.language === boundAt(params, language?.groups?.['locale'])) &&
              (row.resourceId === id ||
                (script.brand !== undefined && row.resourceId === brandId) ||
                categories.has(row.resourceId) ||
                (Schema.is(DiscoveryResourceIdSchema)(row.memberVariantId) &&
                  variantOwners.get(row.memberVariantId) === id)),
          ),
        ),
      };
    });
    return rows.flatMap((row) =>
      attributed.some((entry) => entry.rows.has(row))
        ? [grants ? { ...row, ...projectedGrant(Schema.decodeUnknownSync(GrantWindowSchema)(row), at) } : row]
        : [],
    );
  };
  const familyRows = (family: string, params: readonly unknown[], text: string): readonly unknown[] => {
    if (family === 'heads') {
      return idParam(params).flatMap<object>((id) => {
        const fixture = byId.get(id);
        if (fixture === undefined) {
          return [];
        }
        const head = headRow(fixture);
        const { brand } = script;
        return brand === undefined
          ? [head]
          : [
              {
                ...head,
                brandClaim: 'BRANDED',
                brandComplete: brand.assignmentRevision === 1 && brand.revision === 1 && brand.evidence === 'review',
                brandHeadRevision: 1,
                brandId,
                brandLifecycle: activeLifecycle,
                brandRevision: 1,
              },
            ];
      });
    }
    if (family === 'classifications.fence') {
      return script.families?.[family] ?? [{ assignments: 0, hierarchy: 0 }];
    }
    const classification = classificationRows(family, params, script);
    if (classification !== undefined) {
      return classification;
    }
    const segments = familySegments({ params, sql: text });
    if (segments.length > 0) {
      // A page statement answers each family it names from that family's own sub-statement; the
      // authority families also read the `with` clause both of them share.
      const answered = Object.fromEntries(
        segments.map((segment) => {
          const name = Schema.decodeUnknownSync(Schema.String)(segment.name);
          return [
            name,
            family === 'profile.authority'
              ? profileFamilyRows(
                  name === 'grants' ? 'profile.grants' : 'profile.labels',
                  params,
                  segment.shared + segment.sql,
                )
              : familyRows(`${family}.${name}`, params, segment.sql),
          ];
        }),
      );
      const [first] = Object.keys(answered);
      return Match.value(script.envelope?.family === family ? script.envelope.change : 'unchanged').pipe(
        Match.when('extra', () => [{ ...answered, extra: [] }]),
        Match.when('malformed', () => [{ ...answered, [first ?? 'none']: {} }]),
        Match.when('missing', () => [Object.fromEntries(Object.entries(answered).filter(([name]) => name !== first))]),
        Match.when('none', () => [null]),
        Match.when('unchanged', () => [answered]),
        Match.exhaustive,
      );
    }
    const rows = script.families?.[family] ?? [];
    if (rows.length === 0) {
      return [];
    }
    const productRow = Schema.Struct({ productId: CatalogSearchProductIdSchema });
    return rows.filter((row) => !Schema.is(productRow)(row) || idParam(params).includes(row.productId));
  };
  /** The keyset statement over the in-memory inventory: identities behind the bound start, bounded. */
  const keyset = (sql: string, params: readonly unknown[]) => {
    const bounded =
      /left join lateral \(select "current_revision", "lifecycle_state", "product_id" from "catalog"\."products" where (?:\(\()?"catalog"\."products"\."tenant_id" = \$(?<tenant>\d+)(?:\) and \("catalog"\."products"\."product_id" > \$(?<after>\d+)\)\))? order by "catalog"\."products"\."product_id" asc limit \$(?<limit>\d+)\) "inventory_page" on true/u.exec(
        sql,
      );
    expect(bounded, sql).not.toBeNull();
    expect(sql).toContain(
      'from (values (true)) as inventory_anchor(present) left join "catalog"."product_inventory_epochs"',
    );
    expect(boundAt(params, bounded?.groups?.['tenant'])).toBe(tenantId);
    const after = boundAt(params, bounded?.groups?.['after']);
    const limit = Number(boundAt(params, bounded?.groups?.['limit']));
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
      return familyRows(family, params, text).map((row) => positional([row]));
    }
    if (text.includes('inventory_anchor')) {
      return keyset(text, params);
    }
    if (text.includes('with ordinality')) {
      return requested(params);
    }
    return text.includes('search_source_basis') ? basisRow() : [positional([script.now ?? instant])];
  };
  /** A statement that carries many families fails on a fault of any one of them. */
  const faulted = (family: string | undefined) =>
    script.failOn !== undefined &&
    (family === script.failOn || (family !== undefined && script.failOn.startsWith(`${family}.`)));
  const execute = (sql: string, params: readonly unknown[]) => {
    const text = normalized(sql);
    if (!text.includes('"catalog"') && !text.includes('clock_timestamp') && !text.includes('unnest')) {
      return Effect.succeed(scopedRows(text));
    }
    owned.push({ params, sql: text });
    const failing = faulted(familyOf(text)) || (script.failOn !== undefined && text.includes(script.failOn));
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
    const databaseContext = yield* Layer.build(layer);
    const db = yield* makeWithDefaults().pipe(Effect.provideContext(databaseContext));
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(Effect.flatMap(run)),
    );
  }).pipe(Effect.scoped);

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
/**
 * Every family one statement reads, each with the parameters its own (sub-)statement binds: a page
 * statement yields each family it carries as `<statement>.<family>`.
 */
const familyStatements = (statement: Statement) => {
  const kind = kindOf(statement);
  const segments = familySegments(statement);
  return segments.length === 0
    ? [{ family: kind, params: statement.params }]
    : segments.map(({ name, params }) => ({ family: `${kind}.${String(name)}`, params }));
};
const factFamilies = [
  'profile.authority',
  'classifications.fence',
  'classifications.direct',
  'codes',
  'values.conversions',
  'members',
  'values.unitSymbols',
  'values',
];
/** The families each page statement carries, in the order it binds their names. */
const pageStatementFamilies = {
  codes: ['gtins', 'skus'],
  members: ['allowances', 'axes', 'axisHeads', 'localized', 'packages', 'values', 'variants'],
  'profile.authority': ['grants', 'labels'],
  values: ['rules', 'sets', 'units', 'variants', 'standardConversions'],
};
const wireBytes = (response: CatalogSearchSourceResponse) =>
  new TextEncoder().encode(Schema.encodeSync(Schema.fromJsonString(CatalogSearchSourceResponseSchema))(response))
    .length;
const byRefs = (...ids: readonly string[]) =>
  request({ _tag: 'BY_REFS', locale: 'cs', productRefs: ids.map(productRef) });
const root = (limit = 30) => request({ _tag: 'ROOT', limit, locale: 'cs' });
const after = (afterProductId: string, from: CatalogSearchBasis, limit = 30) =>
  request({ _tag: 'AFTER', afterProductId, basis: from, limit });

const responseKind = (response: CatalogSearchSourceResponse) =>
  Match.value(response).pipe(
    Match.tag('PAGE', () => 'page'),
    Match.tag('REFS', () => 'refs'),
    Match.tag('PARTS', () => 'parts'),
    Match.tag('IMPACTS', () => 'impacts'),
    Match.tag('RESTART', () => 'restart'),
    Match.tag('UNAVAILABLE', () => 'unavailable'),
    Match.exhaustive,
  );
const expectUnavailable = (response: CatalogSearchSourceResponse) => {
  expect(responseKind(response)).toBe('unavailable');
  expect(Object.keys(response)).toEqual(['_tag']);
};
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
    Match.tag('CANDIDATE_PART', () => 'part'),
    Match.exhaustive,
  );
const present = (row: CatalogSearchSourceRow | undefined) => row ?? expect.unreachable('Expected a row');
const candidateOf = (row: CatalogSearchSourceRow | undefined) =>
  Match.value(present(row)).pipe(
    Match.tag('CANDIDATE', (candidate) => candidate),
    Match.orElse(() => expect.unreachable('Expected a CANDIDATE')),
  );
const partOf = (row: CatalogSearchSourceRow | undefined): CatalogSearchCandidatePart =>
  Match.value(present(row)).pipe(
    Match.tag('CANDIDATE_PART', (part) => part),
    Match.orElse(() => expect.unreachable('Expected a CANDIDATE_PART')),
  );
const encodedBytes = (row: CatalogSearchSourceRow) =>
  new TextEncoder().encode(Schema.encodeSync(Schema.fromJsonString(CatalogSearchSourceRowSchema))(row)).length;
const partsFrom = (from: CatalogSearchBasis, fromPart: number, id = product(1)) =>
  request({ _tag: 'PARTS_FROM', basis: from, fromPart, productRef: productRef(id) });
type PartsAnswer = Extract<CatalogSearchSourceResponse, { readonly _tag: 'PARTS' }>;
type ReadError = Effect.Error<ReturnType<typeof read>>;
/** Every later part of the candidate a first part opens, read on its basis as a consumer reads them. */
const restOfParts = (
  script: ReturnType<typeof sourceFixture>,
  from: CatalogSearchBasis,
  head: CatalogSearchCandidatePart,
): Effect.Effect<readonly PartsAnswer[], ReadError> => {
  const step = (next: number, answers: readonly PartsAnswer[]): Effect.Effect<readonly PartsAnswer[], ReadError> =>
    next >= head.parts
      ? Effect.succeed(answers)
      : read(partsFrom(from, next, head.productRef.resourceId), script).pipe(
          Effect.map((response) =>
            Match.value(response).pipe(
              Match.tag('PARTS', (answer) => answer),
              Match.orElse(() => expect.unreachable('Expected PARTS')),
            ),
          ),
          Effect.flatMap((answer) => step(next + answer.parts.length, [...answers, answer])),
        );
  return step(1, []);
};
const skuRow = (productId: string, variantId: string, index: number, state: string) => {
  const code = `SKU-${variantId.slice(24)}-${index}`.toUpperCase();
  return {
    ambiguous: false,
    code,
    complete: true,
    displayCode: code,
    eligible: true,
    packageDefinitionId: null,
    productId,
    revision: 1,
    state,
    tenantId,
    variantId,
  };
};
/**
 * Product 1 with `members` indexed members, each published by its identity grant and carrying
 * `codesOf(index)` granted SKUs (one current, the rest historical); Product 2 a plain neighbor.
 */
const indexedPopulation = (members: number, codesOf: (index: number) => number): Script => {
  const rows = catalogSearchMemberPopulation({
    attributeDefinitionId: uuid('75555555', 1),
    count: members,
    productId: product(1),
    tenantId,
    variantId: (index) => uuid('74444444', index + 1),
  });
  const variantIds = rows.variants.map(({ variantId }) => variantId);
  const grant = (variantId: string, index: number, field: string, use: string) => ({
    ...categoryGrant(variantId, index, field, null),
    grantId: uuid(field === 'SKU' ? '76666666' : '77777777', index + 1),
    memberVariantId: variantId,
    resourceType: 'commerce.catalog.variant',
    use,
  });
  return {
    families: {
      'codes.skus': variantIds.flatMap((variantId, index) =>
        Array.from({ length: codesOf(index) }, (_, code) =>
          skuRow(product(1), variantId, code, code === 0 ? 'CURRENT' : 'HISTORICAL'),
        ),
      ),
      'members.allowances': rows.allowances,
      'members.axes': rows.axes,
      'members.axisHeads': rows.axisHeads,
      'members.values': rows.values,
      'members.variants': rows.variants,
      'profile.grants': variantIds.flatMap((variantId, index) => [
        grant(variantId, index, 'VARIANT_IDENTITY', 'DISPLAY'),
        grant(variantId, index, 'SKU', 'MATCH'),
      ]),
    },
    inventory: [titled(1), titled(2)],
  };
};
/** The envelope tests assemble thousands of facts; Rstest stops them only beyond this. */
const largeEnvelopeTimeout = 60_000;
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

const readBrandHistory = Effect.fn('Test.readBrandHistory')(function* readBrandHistory(
  brand: NonNullable<Script['brand']>,
) {
  const script = sourceFixture({
    brand,
    families: {
      'profile.grants': [
        {
          ...categoryGrant(brandId, 0, 'BRAND_IDENTITY', null),
          resourceType: 'commerce.catalog.brand',
        },
      ],
    },
    inventory: [titled(1)],
  });
  const result = yield* read(root(), script);
  const sql = script.owned.find((entry) => kindOf(entry) === 'heads')?.sql;
  expect(sql).toMatch(
    /product_brand_assignment_revisions" r where \(r.tenant_id, r.product_id\) = \(p.tenant_id, p.product_id\) order by r.revision desc limit 1/u,
  );
  expect(sql).toMatch(
    /brand_revisions" r where \(r.tenant_id, r.brand_id\) = \(b.tenant_id, b.brand_id\) order by r.revision desc limit 1/u,
  );
  expect(sql).toContain('b.product_id is null and br.revision is null');
  expect(sql).toContain('br.revision = b.current_revision and br.claim_kind = b.claim_kind');
  expect(sql).toContain(
    'br.brand_id is not distinct from b.brand_id and br.evidence_ref is not distinct from b.evidence_ref',
  );
  expect(sql).toContain(
    'bhr.revision = bh.current_revision and bhr.name = bh.name and bhr.lifecycle_state = bh.lifecycle_state',
  );
  return result;
});

const measuredWidth = () => {
  const attributeDefinitionId = uuid('73333333', 1);
  const typeId = uuid('73333333', 2);
  const productId = product(1);
  const subject = { attributeDefinitionId, productId, tenantId };
  const effectiveFrom = grantedSince;
  const rule = {
    ...subject,
    allowsNone: 0,
    allowsNotApplicable: 0,
    allowsUnknown: 0,
    applicabilityRemoved: false,
    applicabilityVerified: true,
    canonicalUnit: 'cm',
    controlledKind: null,
    decimalPlaces: 2,
    definitionEligible: true,
    definitionRevision: 1,
    effectiveFrom,
    levels: ['PRODUCT'],
    maximumValue: '1000',
    meaning: 'Width',
    measuredQuantity: 'length',
    minimumValue: '0',
    multiplicity: 'SINGLE',
    name: 'Width',
    productRule: 'OPTIONAL',
    typeEligible: true,
    typeId,
    typeRevision: 1,
    typeRevisionId: uuid('73333333', 3),
    valueKind: 'MEASUREMENT',
    variantRule: 'NOT_APPLICABLE',
    verifiedDefinitionRevision: 1,
  };
  const set = {
    ...subject,
    amount: '1.00',
    controlledEligible: null,
    controlledId: null,
    controlledKind: null,
    controlledRevision: null,
    kind: 'MEASUREMENT',
    ordinal: 0,
    revision: 1,
    revisionState: 'SET',
    setId: uuid('73333333', 4),
    snapshot: {
      attributeDefinitionRevision: 1,
      classification: null,
      productTypeId: typeId,
      productTypeRevision: 1,
      sourceProductValueRevision: null,
      values: [{ amount: 1, kind: 'MEASUREMENT', unit: 'cm' }],
    },
    snapshotAmount: '1',
    special: null,
    state: 'SET',
    text: null,
    unit: 'cm',
    variantId: null,
  };
  const unit = {
    ...subject,
    dimension: 'length',
    effectiveFrom,
    effectiveTo: '2026-12-07T00:00:00.004Z',
    evidenceRefs: [],
    meaning: 'Centimetre',
    revision: 1,
    unitId: uuid('73333333', 5),
    unitRevision: 2,
    unitSymbol: 'cm',
    verifiedBindingRevision: 1,
  };
  return { rule, set, unit };
};

const measuredAxis = (sourceVariantId?: string) => {
  const { rule, set, unit } = measuredWidth();
  const { attributeDefinitionId, productId } = rule;
  const variantId = uuid('74444444', 1);
  const rows = catalogSearchMemberPopulation({
    attributeDefinitionId,
    count: 1,
    productId,
    tenantId,
    variantId: () => variantId,
  });
  const snapshot = { amount: 1, kind: 'MEASUREMENT', unit: 'cm' } as const;
  const item = {
    attributeDefinitionId,
    attributeValueSetId: set.setId,
    controlledAttributeValueId: null,
    numericValue: set.amount,
    ordinal: 0,
    specialState: null,
    tenantId,
    textValue: null,
    unit: snapshot.unit,
    valueKind: snapshot.kind,
  };
  const combinationKey = recordedVariantCombinationKey(
    [
      {
        attributeDefinitionId,
        definitionRevision: 1,
        items: [item],
        source: 'VARIANT',
        sourceRevision: 1,
        sourceValueSetRef: { attributeValueSetId: set.setId, tenantId },
      },
    ],
    tenantId,
  );
  const levels = ['VARIANT'];
  const currentDefinition = {
    label: rule.name,
    levels,
    meaning: rule.meaning,
    measurement: { canonicalUnit: snapshot.unit, decimalPlaces: 2, maximum: 1000, minimum: 0, quantity: 'length' },
    multiplicity: rule.multiplicity,
    ref: {
      moduleId: 'commerce.catalog',
      resourceId: attributeDefinitionId,
      resourceType: 'commerce.catalog.attribute-definition',
      tenantId,
    },
    specialStates: [],
    valueKind: snapshot.kind,
  };
  const member = { memberVariantId: variantId, resourceType: 'commerce.catalog.variant' };
  const identity = { ...categoryGrant(variantId, 0, 'VARIANT_IDENTITY', null), ...member };
  const facet = {
    ...categoryGrant(variantId, 1, 'VARIANT_AXIS_VALUE', null),
    ...member,
    attributeDefinitionId,
    use: 'FACET',
  };
  const run = (
    grants: readonly object[],
    units: readonly object[] = [{ ...unit, eligible: true }],
    now = instant,
    nextBoundary: string | null = unit.effectiveTo,
  ) => {
    const owner = { ...ownerRow, nextBoundary: nextBoundary === null ? null : microseconds(nextBoundary) };
    return read(
      root(),
      sourceFixture({
        bases: [owner, owner],
        families: {
          'members.allowances': rows.allowances.map((row) => ({
            ...row,
            valueKey: allowedValueKeyHash(snapshot),
            valueSnapshot: snapshot,
          })),
          'members.axes': rows.axes.map((row) => ({ ...row, currentDefinition, valueKind: snapshot.kind })),
          'members.axisHeads': rows.axisHeads,
          'members.values': rows.values.map((row) => ({ ...row, ...item, snapshotElement: snapshot })),
          'members.variants': rows.variants.map((row) => ({ ...row, combinationKey })),
          'profile.grants': [identity, ...grants],
          'values.rules': [{ ...rule, levels, productRule: null, variantRule: 'OPTIONAL' }],
          'values.sets': [{ ...set, variantId: sourceVariantId ?? variantId }],
          'values.units': units,
          'values.variants': [{ productId, tenantId, variantId }],
        },
        inventory: [titled(1)],
        now,
      }),
    );
  };
  return { facet, run, unit, variantId };
};

/** Products 1 and 3 sit in Category 1, Product 2 in Category 2, Product 4 in none; every label is granted. */
const ownClassificationPage = (
  labels: readonly [string, string],
  fence: { assignments: number; hierarchy: number },
  revisions: readonly [number, number] = [1, 1],
) => {
  const families = labelledCategories(2);
  return read(
    root(),
    sourceFixture({
      closure: {
        [product(1)]: categorized(product(1), 1),
        [product(2)]: categorized(product(2), 2).slice(1),
        [product(3)]: categorized(product(3), 1),
      },
      families: {
        ...families,
        'classifications.fence': [fence],
        'profile.labels': families['profile.labels'].map((label, index) => ({
          ...label,
          label: labels[index],
          revision: revisions[index],
        })),
      },
      inventory: [titled(1), titled(2), titled(3), titled(4)],
    }),
  ).pipe(Effect.map((response) => pageOf(response).rows.map(candidateOf)));
};
const unmovedFence = { assignments: 1, hierarchy: 1 };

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
          { ...titled(3) },
          { id: product(4), lifecycle: activeLifecycle, localized: 'REMOVED' },
          { description: 'Jen popis', id: product(5), lifecycle: activeLifecycle, localized: 'SET' },
        ],
      });
      const page = pageOf(yield* read(root(), script));
      expect(page.rows.map(rowKind)).toEqual([
        'omitted PRODUCT_NOT_ACTIVE',
        'omitted PRODUCT_NOT_ACTIVE',
        'candidate',
        'omitted LOCALIZED_FACTS_ABSENT',
        'omitted TITLE_ABSENT',
      ]);
      expect(page.rows.map((row) => row.productRef.resourceId)).toEqual([1, 2, 3, 4, 5].map(product));
      expect(intervalOf(page.interval)).toEqual({ start: 'root', through: product(5) });
      expect(positionOf(page.position)).toBe('exhausted');
      // The identity read is the Product table alone: no source correlation decides who is enumerated.
      const identity = script.owned.find((statement) => kindOf(statement) === 'page');
      expect(identity?.sql).toContain('from "catalog"."products"');
      expect(identity?.params).toEqual([tenantId, tenantId, 31]);
      expect(kinds(script)).toEqual(['instant', 'basis', 'page', 'heads', ...factFamilies, 'basis']);
      expect(pageOf(yield* read(after(product(5), basis), script)).rows).toEqual([]);
      expect(script.owned.findLast((statement) => kindOf(statement) === 'page')?.params).toEqual([
        tenantId,
        tenantId,
        product(5),
        31,
      ]);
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
        categories: { ancestors: [], direct: [] },
        lifecycle: activeLifecycle,
        locale: 'cs',
        productRef: productRef(product(1)),
        productValues: [],
        title: { locale: 'cs', revision: 1, text: 'Produkt 1' },
        validUntil: { at: '2027-01-01T00:00:00.123Z', kind: 'BOUNDED' },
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
      // The emitted title carries the uses the publication gate decided, and the digest covers them.
      expect([...row.title.uses].toSorted()).toEqual(['DISPLAY', 'MATCH']);
      expect(row.docDigest).toBe('bea58e5914ca9a3bc1db4eafaeb5fc080969a96937b01e264f5eececba8a90ef');
      expect(kinds(script)).toEqual(['instant', 'basis', 'page', 'heads', ...factFamilies, 'basis']);
      const [capture, ...rest] = script.owned;
      expect(capture?.sql).toContain("date_trunc('milliseconds', clock_timestamp())");
      expect(script.owned.filter((statement) => statement.sql.includes('clock_timestamp'))).toHaveLength(1);
      const basisReads = rest.filter((statement) => kindOf(statement) === 'basis');
      expect(basisReads.map((statement) => textParams(statement.params))).toEqual([
        [tenantId, instant, tenantId],
        [tenantId, instant, tenantId],
      ]);
      // Each family that reads at the instant binds it in its own sub-statement of its page statement.
      const asOf = [
        'members.axes',
        'members.packages',
        'members.values',
        'values.conversions',
        'values.rules',
        'values.sets',
        'values.unitSymbols',
        'values.units',
      ];
      const timed = rest.flatMap(familyStatements).filter(({ family }) => asOf.includes(family));
      expect(timed.map(({ family }) => family).toSorted()).toEqual(asOf.toSorted());
      expect(timed.every(({ params }) => textParams(params).includes(instant))).toBe(true);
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
      // 13 statements per page however many Products it carries: the authority, code, member and page
      // value families are each read by one statement that carries all of them; the Tenant's Unit
      // revisions and BOUND bindings keep a statement each.
      expect(one.owned).toHaveLength(13);
      expect(kinds(one)).toEqual(['instant', 'basis', 'page', 'heads', ...factFamilies, 'basis']);
    }),
  );

  it.effect('binds the name of every family a page statement carries as text, each family once', () =>
    Effect.gen(function* boundNames() {
      const script = sourceFixture({ inventory: [titled(1)] });
      expect(pageOf(yield* read(root(), script)).rows.map(rowKind)).toEqual(['candidate']);
      const pageStatements = script.owned.filter((statement) => familySegments(statement).length > 0);
      expect(
        Object.fromEntries(
          pageStatements.map((statement) => [kindOf(statement), familySegments(statement).map(({ name }) => name)]),
        ),
      ).toEqual(pageStatementFamilies);
      // jsonb_build_object takes VARIADIC "any": an untyped name would fail the statement (42P18), so
      // every family's rows follow a name bound as `$n::text`.
      expect(pageStatements.map((statement) => statement.sql.match(envelopeFamilies)?.length)).toEqual(
        pageStatements.map((statement) => familySegments(statement).length),
      );
    }),
  );

  it.effect('refuses a page statement whose envelope misses, adds or malforms a family as UNAVAILABLE', () =>
    Effect.gen(function* brokenEnvelope() {
      const changes: readonly NonNullable<Script['envelope']>[] = [
        { change: 'unchanged', family: 'codes' },
        { change: 'missing', family: 'codes' },
        { change: 'extra', family: 'members' },
        { change: 'malformed', family: 'values' },
        { change: 'none', family: 'profile.authority' },
      ];
      const answers = yield* Effect.forEach(
        changes,
        (envelope) => read(root(), sourceFixture({ envelope, inventory: [titled(1)] })),
        { concurrency: 1 },
      );
      expect(answers.map(responseKind)).toEqual(['page', 'unavailable', 'unavailable', 'unavailable', 'unavailable']);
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
    Effect.gen(function* requestedOrder() {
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

  it.effect('requires MATCH separately from DISPLAY for each plain Product text', () =>
    Effect.gen(function* dualUse() {
      const inventory = [{ ...titled(1), description: 'Popis' }];
      const title = productTextGrant('PRODUCT_TITLE', 1, 'DISPLAY', 'GRANTED');
      const description = productTextGrant('PRODUCT_DESCRIPTION', 2, 'DISPLAY', 'GRANTED');
      const run = (grants: readonly object[]) =>
        read(root(), sourceFixture({ families: { 'profile.grants': grants }, inventory }));
      const denied = pageOf(yield* run([title, productTextGrant('PRODUCT_TITLE', 3, 'MATCH', 'REVOKED')]));
      expect(denied.rows.map(rowKind)).toEqual(['omitted PRESENTATION_WITHHELD']);
      const allowedTitle = productTextGrant('PRODUCT_TITLE', 3, 'MATCH', 'GRANTED');
      const noDescription = pageOf(
        yield* run([title, description, allowedTitle, productTextGrant('PRODUCT_DESCRIPTION', 4, 'MATCH', 'REVOKED')]),
      );
      expect(candidateOf(noDescription.rows[0]).description).toBeUndefined();
      const both = pageOf(
        yield* run([title, description, allowedTitle, productTextGrant('PRODUCT_DESCRIPTION', 4, 'MATCH', 'GRANTED')]),
      );
      expect(candidateOf(both.rows[0]).description?.text).toBe('Popis');
    }),
  );

  it.effect('withholds titles that cannot attest a language while advancing the page', () =>
    Effect.gen(function* nonAttestingTitle() {
      const locale = 'mul';
      const pin = basisOf(ownerRow, locale);
      const script = sourceFixture({ inventory: [titled(1), titled(2)] });
      const first = pageOf(yield* read(request({ _tag: 'ROOT', limit: 1, locale }), script));
      expect(first.rows[0]).toMatchObject({ reason: 'PRESENTATION_WITHHELD' });
      expect(positionOf(first.position)).toEqual({ afterProductId: product(1), basis: pin });
      const second = pageOf(yield* read(after(product(1), pin, 1), script));
      expect(second.rows[0]).toMatchObject({ productRef: productRef(product(2)), reason: 'PRESENTATION_WITHHELD' });
      expect(positionOf(second.position)).toBe('exhausted');
    }),
  );

  it.effect('does not release a member on the strength of its package DISPLAY grant', () =>
    Effect.gen(function* independentMember() {
      const variantId = uuid('71111111', 1);
      const definitionId = uuid('72222222', 1);
      const subject = { productId: product(1), tenantId, variantId };
      const variants = [
        {
          ...subject,
          axisRevision: 0,
          combinationKey: recordedVariantCombinationKey([], tenantId),
          complete: true,
          lifecycle: activeLifecycle,
          productLifecycle: activeLifecycle,
          revision: 1,
        },
      ];
      const packages = [
        {
          ...subject,
          contentLifecycle: activeLifecycle,
          currentRevision: 1,
          definitionId,
          historyComplete: true,
          independentlyRequested: true,
          lifecycle: activeLifecycle,
          looseUnitsSubstitutable: false,
          nextContentMillis: null,
          optionState: activeLifecycle,
          revision: 1,
          roleContentRevision: 1,
          roleEffectiveAtMillis: DateTime.toEpochMillis(DateTime.makeUnsafe(instant)) - 1,
          roleRevision: 1,
          roleState: activeLifecycle,
          unitLifecycle: activeLifecycle,
          unitResourceType: 'commerce.catalog.product-unit',
        },
      ];
      const packageDisplay = {
        ...categoryGrant(definitionId, 0, 'PACKAGE_ROLE', null),
        memberVariantId: variantId,
        resourceType: 'commerce.catalog.package-definition',
      };
      const identityDisplay = {
        ...categoryGrant(variantId, 1, 'VARIANT_IDENTITY', null),
        memberVariantId: variantId,
        resourceType: 'commerce.catalog.variant',
      };
      const run = (grants: readonly object[]) =>
        read(
          root(),
          sourceFixture({
            families: { 'members.packages': packages, 'members.variants': variants, 'profile.grants': grants },
            inventory: [titled(1)],
          }),
        );
      expect(candidateOf(pageOf(yield* run([packageDisplay])).rows[0]).variants).toEqual([]);
      expect(candidateOf(pageOf(yield* run([packageDisplay, identityDisplay])).rows[0]).variants).toMatchObject([
        {
          packages: [{ definitionRef: { resourceId: definitionId }, uses: ['DISPLAY'] }],
          variantRef: { resourceId: variantId },
        },
      ]);
    }),
  );

  it.effect('requires latest matching assignment and brand revisions before publishing ASSIGNED', () =>
    Effect.gen(function* brandHistory() {
      const clean = { assignmentRevision: 1, evidence: 'review', revision: 1 };
      expect(candidateOf(pageOf(yield* readBrandHistory(clean)).rows[0]).brand).toMatchObject({ kind: 'ASSIGNED' });
      expectUnavailable(yield* readBrandHistory({ ...clean, revision: 2 }));
      expectUnavailable(yield* readBrandHistory({ ...clean, assignmentRevision: 2 }));
      expectUnavailable(yield* readBrandHistory({ ...clean, evidence: 'different review' }));
    }),
  );

  it.effect('publishes measured axes only for the exact member FACET grant, independently of descriptive values', () =>
    Effect.gen(function* measuredPublication() {
      const { facet, run, unit, variantId } = measuredAxis();
      const published = candidateOf(pageOf(yield* run([facet])).rows[0]);
      expect(published.productValues).toEqual([]);
      expect(published.variants).toMatchObject([
        {
          axes: [
            {
              definitionRef: { resourceId: facet.attributeDefinitionId, tenantId },
              definitionRevision: 1,
              values: [
                {
                  uses: ['FACET'],
                  value: {
                    amount: '1.00',
                    dimension: 'length',
                    kind: 'MEASUREMENT',
                    unit: {
                      revision: 2,
                      unitRef: { resourceId: unit.unitId, resourceType: 'commerce.catalog.unit', tenantId },
                    },
                  },
                },
              ],
            },
          ],
          effectiveValues: [],
          variantRef: { resourceId: variantId, tenantId },
        },
      ]);
      expect(published.validUntil).toEqual({ at: unit.effectiveTo, kind: 'BOUNDED' });
      const revoked = candidateOf(pageOf(yield* run([{ ...facet, state: 'REVOKED' }])).rows[0]);
      expect(revoked.variants).toMatchObject([{ axes: [], effectiveValues: [] }]);
      for (const family of ['attributes', 'measurementUnits'] as const) {
        expect(published.vector[family].state).toBe('PRESENT');
        expect(published.vector[family].digest).not.toBe(revoked.vector[family].digest);
      }
      const expiry = '2026-12-06T00:00:00.002Z';
      const limited = { ...facet, effectiveTo: expiry };
      expect(candidateOf(pageOf(yield* run([limited], undefined, instant, expiry)).rows[0]).validUntil).toEqual({
        at: expiry,
        kind: 'BOUNDED',
      });
      for (const grants of [
        [],
        [limited],
        [{ ...facet, attributeDefinitionId: uuid('73333333', 9) }],
        [{ ...facet, memberVariantId: uuid('74444444', 2), resourceId: uuid('74444444', 2) }],
      ]) {
        expect(candidateOf(pageOf(yield* run(grants, undefined, expiry)).rows[0]).variants).toMatchObject([
          { axes: [], effectiveValues: [] },
        ]);
      }
    }),
  );

  it.effect('withholds measured axes without an exact effective Unit binding', () =>
    Effect.gen(function* measuredAuthority() {
      const { facet, run, unit } = measuredAxis();
      const bound = { ...unit, eligible: true };
      const invalidUnits = [
        [],
        [{ ...bound, dimension: 'mass' }],
        [{ ...bound, unitSymbol: 'mm' }],
        [{ ...bound, attributeDefinitionId: uuid('73333333', 9) }],
        [{ ...bound, verifiedBindingRevision: null }],
        [{ ...bound, unitRevision: null }],
        [{ ...bound, eligible: false }],
      ];
      for (const attempt of [
        ...invalidUnits.map((units) => run([facet], units)),
        run([{ ...facet, scope: 'OTHER' }]),
        measuredAxis(uuid('74444444', 2)).run([facet]),
      ]) {
        const response = yield* attempt;
        if (responseKind(response) === 'unavailable') {
          expectUnavailable(response);
        } else {
          expect(candidateOf(pageOf(response).rows[0]).variants).toMatchObject([{ axes: [], effectiveValues: [] }]);
        }
      }
      const ended = yield* run([facet], [{ ...bound, eligible: false }], unit.effectiveTo, null);
      expect(candidateOf(pageOf(ended).rows[0]).variants).toMatchObject([{ axes: [], effectiveValues: [] }]);
    }),
  );

  it.effect('moves through grant starts, grant expiry and unit expiry without an epoch change', () =>
    Effect.gen(function* effectiveEdges() {
      const start = '2026-12-05T00:00:00.001001Z';
      const expiry = '2026-12-06T00:00:00.002500Z';
      const unitEnd = '2026-12-07T00:00:00.003500Z';
      const expiryFloor = '2026-12-06T00:00:00.002Z';
      const { rule, set, unit } = measuredWidth();
      const { attributeDefinitionId, productId } = rule;
      const description = {
        ...categoryGrant(productId, 1, 'PRODUCT_DESCRIPTION', 'cs'),
        effectiveFrom: '2026-12-05T00:00:00.002Z',
        effectiveTo: expiry,
        resourceType: productType,
      };
      const value = {
        ...categoryGrant(productId, 2, 'ATTRIBUTE_VALUE', null),
        attributeDefinitionId,
        resourceType: productType,
        use: 'FACET',
      };
      const run = Effect.fn('Test.readAtEffectiveEdge')(function* run(
        now: string,
        nextBoundary: string | null,
        operation?: CatalogSearchSourceRequest,
      ) {
        const owner = { ...ownerRow, nextBoundary };
        const pin = basisOf(owner);
        const script = sourceFixture({
          bases: [owner, owner],
          families: {
            'profile.grants': [description, value],
            'values.rules': [rule],
            'values.sets': [set],
            'values.units': [{ ...unit, eligible: now < unit.effectiveTo }],
          },
          inventory: [{ ...titled(1), description: 'Popis' }],
          now,
        });
        const response = yield* read(operation ?? after(product(0), pin), script);

        expect(kinds(script).filter((kind) => kind === 'basis')).toHaveLength(2);
        const values = script.owned.find((entry) => kindOf(entry) === 'values');
        const units = values === undefined ? undefined : familySegments(values).find(({ name }) => name === 'units');
        expect(units?.sql).toMatch(/u\.effective_to is null or \$\d+::timestamptz < u\.effective_to/u);
        const rows = Match.value(response).pipe(
          Match.tag('REFS', refsOf),
          Match.orElse((other) => {
            const page = pageOf(other);
            expect(page.basis).toEqual(pin);
            return page.rows;
          }),
        );
        return candidateOf(rows[0]);
      });
      const before = yield* run('2026-12-05T00:00:00.001Z', start);
      expect(before.description).toBeUndefined();
      expect(before.validUntil).toEqual({ at: '2026-12-05T00:00:00.001Z', kind: 'BOUNDED' });
      const started = yield* run(description.effectiveFrom, expiry);
      expect(started.description?.text).toBe('Popis');
      expect(started.validUntil).toEqual({ at: expiryFloor, kind: 'BOUNDED' });
      const preExpiry = yield* run('2026-12-06T00:00:00.001Z', expiry, root());
      expect(preExpiry.description?.text).toBe('Popis');
      expect(yield* run(expiryFloor, expiry)).toEqual(preExpiry);
      expect(yield* run(expiryFloor, expiry, byRefs(productId))).toEqual(preExpiry);
      const expired = yield* run('2026-12-06T00:00:00.003Z', unitEnd);
      expect(expired.description).toBeUndefined();
      expect(expired.productValues).toHaveLength(1);
      expect(expired.validUntil).toEqual({ at: '2026-12-07T00:00:00.003Z', kind: 'BOUNDED' });
      const ended = yield* run(unit.effectiveTo, null);
      expect(ended.description).toBeUndefined();
      expect(ended.productValues).toEqual([]);
      expect(ended.validUntil).toEqual({ kind: 'UNBOUNDED' });
    }),
  );

  it.effect('keeps an expiring title MATCH grant active until its exact exclusive edge', () =>
    Effect.gen(function* expiringTitle() {
      const expiry = '2026-12-05T10:00:00.123500Z';
      const owner = { ...ownerRow, nextBoundary: expiry };
      const grant = { ...productTextGrant('PRODUCT_TITLE', 1, 'MATCH', 'GRANTED'), effectiveTo: expiry };
      const run = (now: string, input: CatalogSearchSourceRequest, current: OwnerRow = owner) =>
        read(
          input,
          sourceFixture({
            bases: [current, current],
            families: { 'profile.grants': [grant] },
            inventory: [titled(1)],
            now,
          }),
        );
      const first = pageOf(yield* run('2026-12-05T10:00:00.122Z', root()));
      const candidate = candidateOf(first.rows[0]);
      expect(candidate.validUntil).toEqual({ at: '2026-12-05T10:00:00.123Z', kind: 'BOUNDED' });
      const before = '2026-12-05T10:00:00.123Z';
      expect(pageOf(yield* run(before, after(product(0), first.basis))).rows).toEqual([candidate]);
      expect(refsOf(yield* run(before, byRefs(product(1))))).toEqual([candidate]);
      const afterExpiry = pageOf(yield* run('2026-12-05T10:00:00.124Z', root(), ownerRow));
      expect(afterExpiry.rows[0]).toMatchObject({ reason: 'PRESENTATION_WITHHELD' });
    }),
  );

  it.effect('keeps the same candidate and digest when an expiring category belongs only to a neighbor', () =>
    Effect.gen(function* neighbor() {
      const families = labelledCategories(1);
      const script = sourceFixture({
        closure: { [product(2)]: categorized(product(2), 1) },
        families: {
          ...families,
          'profile.grants': families['profile.grants'].map((grant) => ({
            ...grant,
            effectiveTo: '2026-12-10T00:00:00.000Z',
          })),
        },
        inventory: [titled(1), titled(2)],
      });
      const page = pageOf(yield* read(root(), script));
      const a = candidateOf(page.rows[0]);
      expect(a.validUntil).toEqual({ at: '2027-01-01T00:00:00.123Z', kind: 'BOUNDED' });
      expect(candidateOf(page.rows[1]).validUntil).toEqual({ at: '2026-12-10T00:00:00.000Z', kind: 'BOUNDED' });
      expect(refsOf(yield* read(byRefs(product(1)), script))).toEqual([a]);
      expect(pageOf(yield* read(after(product(0), basis, 1), script)).rows).toEqual([a]);
      expect(refsOf(yield* read(byRefs(product(2), product(1)), script))).toEqual([page.rows[1], a]);
    }),
  );

  it.effect('digests only the Product own public classification, whatever else moves in the hierarchy', () =>
    Effect.gen(function* ownClassification() {
      const before = yield* ownClassificationPage(['Nářadí', 'Zahrada'], unmovedFence);
      const [one, two, three, bare] = before.map(({ vector }) => vector.classification);
      expect([one?.state, two?.state, three?.state, bare?.state]).toEqual([
        'PRESENT',
        'PRESENT',
        'PRESENT',
        'ESTABLISHED_EMPTY',
      ]);
      // Equal public classifications digest equally, different ones differently.
      expect(three).toEqual(one);
      expect(two?.digest).not.toBe(one?.digest);
      // A sibling Category renamed while the tenant-wide counters moved: only its own Product changes,
      // and every other candidate stays byte-identical, its document digest included.
      const sibling = yield* ownClassificationPage(['Nářadí', 'Zahrádka'], { assignments: 7, hierarchy: 9 });
      expect([sibling[0], sibling[2], sibling[3]]).toEqual([before[0], before[2], before[3]]);
      expect(sibling[1]?.vector.classification.digest).not.toBe(two?.digest);
      expect(sibling[1]?.docDigest).not.toBe(before[1]?.docDigest);
      // Its own Category renamed: the Product's classification digest moves.
      const own = yield* ownClassificationPage(['Kladiva', 'Zahrada'], unmovedFence);
      expect(own[0]?.vector.classification.digest).not.toBe(one?.digest);
      expect(own[0]?.vector.classification).toEqual(own[2]?.vector.classification);
      expect(own[1]).toEqual(before[1]);
    }),
  );

  it.effect('keeps the classification digest when a label is approved again with the same text', () =>
    Effect.gen(function* reapprovedLabel() {
      const before = yield* ownClassificationPage(['Nářadí', 'Zahrada'], unmovedFence);
      // Category 1's label approved again with the same text, locale and uses: the public classification is
      // unchanged and so is every digest. Only the label revision the document's category field carries moves,
      // so the documents of Category 1 are rewritten all the same.
      const reapproved = yield* ownClassificationPage(['Nářadí', 'Zahrada'], unmovedFence, [2, 1]);
      expect(reapproved.map(({ vector }) => vector.classification)).toEqual(
        before.map(({ vector }) => vector.classification),
      );
      const [first, second, third, bare] = reapproved;
      expect([before[0], first].map((row) => row?.categories.direct[0]?.label?.revision)).toEqual([1, 2]);
      expect([first?.docDigest === before[0]?.docDigest, third?.docDigest === before[2]?.docDigest]).toEqual([
        false,
        false,
      ]);
      expect([second, bare]).toEqual([before[1], before[3]]);
    }),
  );

  it.effect('ignores grants of another language for the Czech page', () =>
    Effect.gen(function* foreignGrants() {
      const grants = ['en', 'de', 'sk'].map((language, index) => ({
        ...productTextGrant('PRODUCT_TITLE', index, 'MATCH', 'REVOKED'),
        language,
      }));
      const script = sourceFixture({ families: { 'profile.grants': grants }, inventory: [titled(1)] });
      expect(pageOf(yield* read(root(), script)).rows.map(rowKind)).toEqual(['candidate']);
    }),
  );

  it.effect('loads any number of authority heads of a page without refusing its Product', () =>
    Effect.gen(function* denseAuthority() {
      const uses = ['DISPLAY', 'MATCH', 'FACET', 'LOOKUP'];
      const variants = Array.from({ length: 1025 }, (_, index) => ({
        axisRevision: 0,
        combinationKey: `retired-${index}`,
        complete: true,
        lifecycle: 'RETIRED',
        productId: product(1),
        productLifecycle: activeLifecycle,
        revision: 1,
        tenantId,
        variantId: uuid('71111111', index + 1),
      }));
      const grants = variants.flatMap(({ variantId }, index) =>
        uses.map((use, offset) => ({
          ...categoryGrant(variantId, index * uses.length + offset, 'VARIANT_IDENTITY', null),
          memberVariantId: variantId,
          resourceType: 'commerce.catalog.variant',
          use,
        })),
      );
      const script = sourceFixture({
        families: { 'members.variants': variants, 'profile.grants': grants },
        inventory: [titled(1)],
      });
      const candidate = candidateOf(pageOf(yield* read(root(), script)).rows[0]);
      expect(candidate.variants).toEqual([]);
    }),
  );

  it.effect('withholds a title without MATCH however many codes the Product stores', () =>
    Effect.gen(function* withheldWithManyCodes() {
      const skus = Array.from({ length: 4097 }, (_, index) =>
        skuRow(product(1), uuid('71111111', 1), index, 'HISTORICAL'),
      );
      const display = productTextGrant('PRODUCT_TITLE', 1, 'DISPLAY', 'GRANTED');
      const revoked = productTextGrant('PRODUCT_TITLE', 2, 'MATCH', 'REVOKED');
      const fixture = (matchGrant: typeof revoked) =>
        sourceFixture({
          families: { 'codes.skus': skus, 'profile.grants': [display, matchGrant] },
          inventory: [titled(1)],
        });
      const denied = fixture(revoked);
      const page = pageOf(yield* read(root(), denied));
      expect(page.rows.map(rowKind)).toEqual(['omitted PRESENTATION_WITHHELD']);
      expect(refsOf(yield* read(byRefs(product(1)), denied))).toEqual(page.rows);
      // Stored codes of a Variant that is not an indexed member are not indexed codes: no refusal.
      const granted = fixture({ ...revoked, state: 'GRANTED' });
      const whole = pageOf(yield* read(root(), granted));
      expect(whole.rows.map(rowKind)).toEqual(['candidate']);
      expect(refsOf(yield* read(byRefs(product(1)), granted))).toEqual(whole.rows);
    }),
  );

  it.effect(
    'carries a legal 1,000-member, 4,000-code Product above the old 1 MiB bound completely in parts',
    () =>
      Effect.gen(function* legalEnvelope() {
        const script = sourceFixture(indexedPopulation(CATALOG_SEARCH_MAX_MEMBERS, () => 4));
        const page = pageOf(yield* read(root(), script));
        expect(page.rows.map(rowKind)).toEqual(['part']);
        expect(positionOf(page.position)).toEqual({ afterProductId: product(1), basis });
        expect(wireBytes(page)).toBeLessThanOrEqual(CATALOG_SEARCH_FRAME_BYTES);
        const head = partOf(page.rows[0]);
        const answers = yield* restOfParts(script, page.basis, head);
        expect(answers.every((answer) => wireBytes(answer) <= CATALOG_SEARCH_FRAME_BYTES)).toBe(true);
        const candidate = Option.getOrThrow(catalogSearchCandidateFromParts(page.basis, head, answers));
        expect(candidate.variants).toHaveLength(CATALOG_SEARCH_MAX_MEMBERS);
        expect(candidate.variants.flatMap(({ codes }) => codes)).toHaveLength(CATALOG_SEARCH_MAX_CODES);
        expect(
          candidate.variants.every(
            ({ codes }) =>
              codes
                .map(({ _tag }) => _tag)
                .toSorted()
                .join(',') === 'CURRENT_SKU,HISTORICAL_SKU,HISTORICAL_SKU,HISTORICAL_SKU',
          ),
        ).toBe(true);
        expect(encodedBytes(candidate)).toBeGreaterThan(CATALOG_SEARCH_FRAME_BYTES);
        expect(head.docDigest).toBe(candidate.docDigest);
        // A part never joins a sequence of another basis, Product, digest or position.
        const restarted = { ...page.basis, sourceEpoch: '42' };
        expect(catalogSearchCandidateFromParts(restarted, head, answers)).toEqual(Option.none());
        expect(catalogSearchCandidateFromParts(page.basis, head, answers.slice(1))).toEqual(Option.none());
        expect(catalogSearchCandidateFromParts(page.basis, { ...head, docDigest: '0'.repeat(64) }, answers)).toEqual(
          Option.none(),
        );
        // BY_REFS answers exactly one row per ref, the same first part, and the neighbor whole.
        expect(refsOf(yield* read(byRefs(product(1)), script))).toEqual([head]);
        const pair = refsOf(yield* read(byRefs(product(2), product(1)), script));
        expect(pair.map(rowKind)).toEqual(['candidate', 'part']);
        expect(pair[1]).toEqual(head);
        const next = pageOf(yield* read(after(product(1), basis), script));
        expect(next.rows).toEqual([pair[0]]);
        expect(positionOf(next.position)).toBe('exhausted');
        // Parts are read on the presented basis only: a changed basis restarts, a part beyond the end is no answer.
        const other = basisOf({ ...ownerRow, sourceEpoch: '40' });
        expect(restartBasis(yield* read(partsFrom(other, 1), script))).toEqual(basis);
        expectUnavailable(yield* read(partsFrom(basis, head.parts), script));
      }),
    largeEnvelopeTimeout,
  );

  it.effect(
    'identifies a Product beyond 1,000 indexed members or 4,000 indexed codes as OVERSIZE',
    () =>
      Effect.gen(function* beyondEnvelope() {
        const cases: readonly (readonly [number, (index: number) => number])[] = [
          [CATALOG_SEARCH_MAX_MEMBERS + 1, () => 0],
          [CATALOG_SEARCH_MAX_MEMBERS, (index) => (index === 0 ? 5 : 4)],
        ];
        const answers = yield* Effect.all(
          cases.map(([members, codesOf]) => {
            const script = sourceFixture(indexedPopulation(members, codesOf));
            return Effect.all([read(root(), script), read(byRefs(product(1)), script)]);
          }),
        );
        expect(
          answers.map(([page, refs]) => [
            pageOf(page).rows.map((row) => [rowKind(row), row.productRef.resourceId]),
            refsOf(refs).map(rowKind),
          ]),
        ).toEqual(
          cases.map(() => [
            [
              ['oversize', product(1)],
              ['candidate', product(2)],
            ],
            ['oversize'],
          ]),
        );
      }),
    largeEnvelopeTimeout,
  );

  it.effect(
    'publishes the root grant of a 129-category path and more than 4,096 path incidences',
    () =>
      Effect.gen(function* completeClassification() {
        const chain = categoryCount(129);
        const deep = chain.map((id, index) => ({
          categoryId: id,
          directId: chain[0] ?? id,
          lifecycle: activeLifecycle,
          parentId: chain[index + 1] ?? null,
          productId: product(1),
          productLifecycle: activeLifecycle,
        }));
        const wide = Array.from({ length: 4097 }, (_, index) => uuid('c3333333', index + 1)).map((id) => ({
          categoryId: id,
          directId: id,
          lifecycle: activeLifecycle,
          parentId: null,
          productId: product(2),
          productLifecycle: activeLifecycle,
        }));
        const script = sourceFixture({
          closure: { [product(1)]: deep, [product(2)]: wide },
          families: {
            'classifications.fence': [{ assignments: 1, hierarchy: 1 }],
            'profile.grants': [...deep, ...wide].map(({ categoryId: id }, index) => facetGrant(id, index)),
          },
          inventory: [titled(1), titled(2)],
        });
        const page = pageOf(yield* read(root(), script));
        const [first, second] = page.rows.map((row) => candidateOf(row));
        expect(first?.categories.ancestors).toHaveLength(128);
        expect(
          first?.categories.ancestors.find(({ ancestorRef }) => ancestorRef.resourceId === chain.at(-1)),
        ).toMatchObject({
          uses: ['FACET'],
          viaDirectCategories: [{ resourceId: chain[0] }],
        });
        expect(second?.categories.direct).toHaveLength(4097);
        expect(refsOf(yield* read(byRefs(product(1), product(2)), script))).toEqual(page.rows);
      }),
    largeEnvelopeTimeout,
  );

  it.effect('ends a page early on the frame and carries rows above their share of a reference answer in parts', () =>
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
      expect(wireBytes(page)).toBeLessThanOrEqual(CATALOG_SEARCH_FRAME_BYTES);
      const next = pageOf(yield* read(after(product(1), basis), script));
      expect(next.rows.map(rowKind)).toEqual(['candidate']);
      expect(positionOf(next.position)).toBe('exhausted');
      expect(wireBytes(next)).toBeLessThanOrEqual(CATALOG_SEARCH_FRAME_BYTES);
      const both = yield* read(byRefs(product(2), product(1)), script);
      expect(wireBytes(both)).toBeLessThanOrEqual(CATALOG_SEARCH_FRAME_BYTES);
      const heads = refsOf(both).map((row) => partOf(row));
      const whole = yield* Effect.all(
        heads.map((head) =>
          restOfParts(script, basis, head).pipe(
            Effect.map((answers) => Option.getOrThrow(catalogSearchCandidateFromParts(basis, head, answers))),
          ),
        ),
      );
      expect(whole).toEqual([...next.rows, ...page.rows]);
      expect(refsOf(yield* read(byRefs(product(1)), script))).toEqual(page.rows);
    }),
  );

  it.effect('reserves singleton AFTER/MORE framing down to the exact encoded byte', () =>
    Effect.gen(function* exactBytes() {
      const count = 220;
      const families = labelledCategories(count);
      const build = (extra: number) =>
        sourceFixture({
          closure: { [product(1)]: categorized(product(1), count) },
          families: {
            ...families,
            'profile.labels': families['profile.labels'].map((label, index) => ({
              ...label,
              label: label.label + 'a'.repeat(Math.max(0, Math.min(2000, extra - index * 2000))),
            })),
          },
          inventory: [titled(1), titled(2)],
        });
      const readAfter = after(product(0), basis, 1);
      const baseline = pageOf(yield* read(readAfter, build(0)));
      expect(baseline.rows.map(rowKind)).toEqual(['candidate']);
      const remaining = CATALOG_SEARCH_FRAME_BYTES - wireBytes(baseline);
      expect(remaining).toBeGreaterThan(0);
      const exact = build(remaining);
      const at = pageOf(yield* read(readAfter, exact));
      expect(wireBytes(at)).toBe(CATALOG_SEARCH_FRAME_BYTES);
      expect(at.rows.map(rowKind)).toEqual(['candidate']);
      const excess = build(remaining + 1);
      const over = pageOf(yield* read(readAfter, excess));
      expect(over.rows.map(rowKind)).toEqual(['part']);
      expect(positionOf(over.position)).toEqual({ afterProductId: product(1), basis });
      const head = partOf(over.rows[0]);
      const whole = Option.getOrThrow(
        catalogSearchCandidateFromParts(basis, head, yield* restOfParts(excess, basis, head)),
      );
      expect(encodedBytes(whole)).toBeGreaterThan(encodedBytes(candidateOf(at.rows[0])));
      // ROOT framing carries no afterProductId, so the byte that overflowed AFTER still fits it whole.
      expect(pageOf(yield* read(root(1), excess)).rows).toEqual([whole]);
      // The reference frame is smaller than the page frame, so the same Product fits it whole.
      expect(refsOf(yield* read(byRefs(product(1)), excess))).toEqual([whole]);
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
  /** The Products the statement finds under a Category marker's subtree; absent for any other marker. */
  readonly subtreeProductIds?: readonly string[];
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
const crossedEdge =
  /\$(?<edge>\d+)::text collate "C" <= to_char\(read_instant\.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'\)/u;
const bound = (params: readonly unknown[], match: RegExpExecArray | null, group: string) =>
  boundAt(params, match?.groups?.[group]);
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
    .map(({ epoch, kind, productId, seq, subtreeProductIds }) => {
      const row = { epoch: String(epoch), impactSeq: String(seq), kind, productId: productId ?? null };
      // The statement adds the subtree key to shared markers only.
      return kind === 'PRODUCT' ? row : { ...row, subtreeProductIds: subtreeProductIds ?? null };
    });
  const at = Number(bound(params, position, 'position'));
  const settled = at === 0 || ledger.some(({ epoch, seq }) => seq === at && epoch !== null);
  const edge = bound(params, crossedEdge.exec(text), 'edge');
  const crossed =
    edge !== undefined &&
    Schema.decodeUnknownSync(Schema.String)(edge) <= `${(script.now ?? instant).slice(0, 23)}000Z`;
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
    Match.tag('SHARED_KEYED', ({ impactSeq, productRefs, sourceEpoch }) => [
      impactSeq,
      sourceEpoch,
      productRefs.map(({ resourceId }) => resourceId),
    ]),
    Match.tag('SHARED_FAMILY', ({ impactSeq, sourceEpoch }) => [impactSeq, sourceEpoch, 'shared family']),
    Match.exhaustive,
  );
const impactRef = (impact: CatalogSearchImpact) =>
  Match.value(impact).pipe(
    Match.tag('PRODUCT', ({ productRef: ref }) => ref),
    Match.tag('SHARED_KEYED', ({ productRefs }) => productRefs),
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
const productRange = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => product(from + index));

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

  it.effect('returns a settled empty receipt from an unbounded epoch-zero basis', () =>
    Effect.gen(function* zeroBasis() {
      const owner = { ...ownerRow, inventoryEpoch: '0', nextBoundary: null, sourceEpoch: '0' };
      const pin = basisOf(owner);
      const script = ledgerFixture({ owner });
      const receipt = receiptOf(yield* impacts(script, { afterImpactSeq: '0', basis: pin, limit: 1 }));
      expect(receipt.basis).toEqual(pin);
      expect(receipt.impacts).toEqual([]);
      expect(receiptPosition(receipt.position)).toBe('watermark');
      expect(script.owned).toHaveLength(1);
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

  it.effect('names the Products under a Category marker and keeps unkeyed markers unbounded', () =>
    Effect.gen(function* keyed() {
      const ledger: readonly LedgerRow[] = [
        { epoch: 41, kind: 'SHARED_FAMILY', seq: 4, subtreeProductIds: [product(1), product(2)] },
        { epoch: 41, kind: 'SHARED_FAMILY', seq: 5 },
        { epoch: 41, kind: 'SHARED_FAMILY', seq: 6, subtreeProductIds: [] },
      ];
      const receipt = receiptOf(
        yield* impacts(ledgerFixture({ ledger }), { afterImpactSeq: '0', basis: startBasis('40'), limit: 30 }),
      );
      expect(receipt.impacts.map(impactOf)).toEqual([
        ['4', '41', [product(1), product(2)]],
        ['5', '41', 'shared family'],
        ['6', '41', []],
      ]);
      expect(receipt.impacts.map(impactRef)[0]).toEqual([productRef(product(1)), productRef(product(2))]);
    }),
  );

  it.effect('keeps a Category marker unbounded once its Products exceed the keyed budget of the receipt', () =>
    Effect.gen(function* overBudget() {
      const ledger: readonly LedgerRow[] = [
        { epoch: 41, kind: 'SHARED_FAMILY', seq: 4, subtreeProductIds: productRange(1, 1001) },
        { epoch: 41, kind: 'SHARED_FAMILY', seq: 5, subtreeProductIds: productRange(1, 600) },
        { epoch: 41, kind: 'SHARED_FAMILY', seq: 6, subtreeProductIds: productRange(1, 401) },
        { epoch: 41, kind: 'SHARED_FAMILY', seq: 7, subtreeProductIds: productRange(1, 400) },
      ];
      const receipt = receiptOf(
        yield* impacts(ledgerFixture({ ledger }), { afterImpactSeq: '0', basis: startBasis('40'), limit: 30 }),
      );
      const named = receipt.impacts.map((entry) => {
        const ids = impactOf(entry).at(-1);
        return Array.isArray(ids) ? ids.length : ids;
      });
      expect(named).toEqual(['shared family', 600, 'shared family', 400]);
    }),
  );

  const restarts: readonly (readonly [string, LedgerScript, CatalogSearchBasis, string])[] = [
    ['a foreign incarnation', {}, basisOf({ ...ownerRow, incarnation: otherIncarnation }), '0'],
    ['an inverted source epoch', {}, startBasis('45'), '0'],
    ['an inverted inventory epoch', {}, basisOf({ ...ownerRow, inventoryEpoch: '9' }), '0'],
    ['a decoded year-zero boundary', {}, basisOf({ ...ownerRow, nextBoundary: '0000-01-01T00:00:00.000000Z' }), '0'],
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
