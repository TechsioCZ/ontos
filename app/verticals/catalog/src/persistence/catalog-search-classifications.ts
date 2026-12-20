import type { AssortmentProductClassificationFactsV1Schema } from '@app/catalog-selection-contracts/assortment-product-classification-v1';
import {
  DiscoveryClassificationRevisionSchema,
  formatDiscoveryClassificationBasis,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type { DiscoveryClassificationInactive } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  CatalogSearchPublicClassificationSchema,
} from '@app/catalog-selection-contracts/catalog-search-facts';
import { CatalogSearchProductRefSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchGrantedText,
  CatalogSearchPublicUses,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchBasisExecutor } from './catalog-search-currentness.ts';
import type { SQL } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import {
  productCategories,
  productCategoryAssignments,
  productCategoryHierarchyRevisions,
  products,
} from '../database/schema.ts';

const active = 'ACTIVE';
const retired = 'RETIRED';
const publicUnavailable = 'PUBLIC_UNAVAILABLE';
const invalidSnapshot = 'INVALID_SNAPSHOT';
const idSchema = CatalogSearchProductRefSchema.fields.resourceId;
/**
 * The most category identities one hierarchy statement reads. A physical batch size only: a hierarchy of any depth
 * and a Product with any number of paths is walked completely, in as many bounded statements as it needs.
 */
export const CATEGORY_NODE_BATCH = 1000;
const PageSchema = Schema.Struct({
  productIds: Schema.Array(idSchema),
  tenantId: CatalogSearchProductRefSchema.fields.tenantId,
});
type Page = typeof PageSchema.Type;
type OwnerFacts = typeof AssortmentProductClassificationFactsV1Schema.Type;

const ClosureRowSchema = Schema.Struct({
  categoryId: Schema.OptionFromNullOr(idSchema),
  directId: Schema.OptionFromNullOr(idSchema),
  /** Stated only for a hidden category, which a public classification withholds with everything below it. */
  hidden: Schema.optionalKey(Schema.Boolean),
  lifecycle: Schema.OptionFromNullOr(Schema.Literals([active, retired])),
  parentId: Schema.OptionFromNullOr(idSchema),
  productId: idSchema,
  productLifecycle: Schema.Literals([active, retired, 'DRAFT']),
});
type ClosureRow = typeof ClosureRowSchema.Type;
type PathNode = Pick<ClosureRow, 'lifecycle' | 'parentId'>;

export class DiscoveryClassificationUnavailable extends Schema.TaggedError<DiscoveryClassificationUnavailable>()(
  'DiscoveryClassificationUnavailable',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    reason: Schema.Literals(['MISSING_FENCE', invalidSnapshot, 'CYCLE', 'ORPHAN', retired, publicUnavailable]),
  },
) {}
const failure = (reason: DiscoveryClassificationUnavailable['reason']) =>
  new DiscoveryClassificationUnavailable({ reason });
const invalid = (cause: unknown) => new DiscoveryClassificationUnavailable({ cause, reason: invalidSnapshot });

const decodeClassificationRevision = (rows: readonly unknown[]) => {
  if (rows.length === 0) {
    return Effect.fail(failure('MISSING_FENCE'));
  }
  if (rows.length !== 1) {
    return Effect.fail(failure(invalidSnapshot));
  }
  return Schema.decodeUnknownEffect(DiscoveryClassificationRevisionSchema)(rows[0], CATALOG_SEARCH_PARSE_OPTIONS).pipe(
    Effect.mapError(invalid),
  );
};

const classificationFenceRow = (tenantId: string) => sql`
    select assignment_revision as assignments, hierarchy_revision as hierarchy
    from ${productCategoryHierarchyRevisions} where tenant_id = ${tenantId}::uuid`;

const classificationFenceStatement = (tenantId: string) => sql`${classificationFenceRow(tenantId)} for share`;

/** The fence row of one Tenant as one nullable jsonb value, read without any row lock. */
export const observedClassificationFence = (tenantId: string) =>
  sql<unknown>`(select to_jsonb(fence) from (${classificationFenceRow(tenantId)}) as fence)`;

/** The formatted fence of zero or one fence row; absence is MISSING_FENCE, never zero. */
export const decodeDiscoveryClassificationBasis = (rows: readonly unknown[]) =>
  decodeClassificationRevision(rows).pipe(Effect.map(formatDiscoveryClassificationBasis));

/** Resolve only the fence row for the executor's verified tenant; absence is not zero. */
export const readDiscoveryClassificationBasis = (executor: CatalogSearchBasisExecutor) =>
  executor
    .select({ row: sql<unknown>`to_jsonb(x)` })
    .from(sql`(${classificationFenceStatement(executor.scope.tenantId)}) as x`)
    .pipe(
      Effect.flatMap((rows) => decodeClassificationRevision(rows.map(({ row }) => row))),
      Effect.map(formatDiscoveryClassificationBasis),
      Effect.option,
    );

/**
 * The fence first, then the direct assignments of the page, then the hierarchy in bounded batches, all in the SAME
 * pinned transaction: a later statement snapshot cannot trail the fence lock after a concurrent writer.
 */
export const catalogSearchClassificationStatements = ({ productIds, tenantId }: Page) => ({
  direct: sql`
    select p.product_id as "productId", p.lifecycle_state as "productLifecycle", a.category_id as "directId"
    from unnest(${sql.param(productIds)}::uuid[]) as page(product_id)
    join ${products} p on (p.tenant_id, p.product_id) = (${tenantId}::uuid, page.product_id)
    left join ${productCategoryAssignments} a
      on (a.tenant_id, a.product_id) = (p.tenant_id, p.product_id) and p.lifecycle_state = ${active}`,
  fence: classificationFenceStatement(tenantId),
});

/** One bounded hierarchy batch: each requested category once, with its parent and lifecycle, or none when absent. */
export const catalogSearchCategoryNodeStatement = (tenantId: string, categoryIds: readonly string[]) => sql`
    select node.category_id as "categoryId", c.parent_category_id as "parentId", c.lifecycle_state as "lifecycle",
      c.hidden as "hidden"
    from unnest(${sql.param(categoryIds)}::uuid[]) as node(category_id)
    left join ${productCategories} c on (c.tenant_id, c.category_id) = (${tenantId}::uuid, node.category_id)`;

const DirectRowSchema = Schema.Struct({
  directId: Schema.OptionFromNullOr(idSchema),
  productId: idSchema,
  productLifecycle: ClosureRowSchema.fields.productLifecycle,
});
type DirectRow = typeof DirectRowSchema.Type;
const NodeRowSchema = Schema.Struct({
  categoryId: idSchema,
  hidden: Schema.OptionFromOptionalNullOr(Schema.Boolean),
  lifecycle: ClosureRowSchema.fields.lifecycle,
  parentId: ClosureRowSchema.fields.parentId,
});
type NodeRow = typeof NodeRowSchema.Type;

/** Runs one owner statement of this read on the caller's pinned executor and returns its rows. */
export type ClassificationStatementRunner<E> = (statement: SQL, family: string) => Effect.Effect<readonly unknown[], E>;

const decodeRows = <S extends Schema.Top>(schema: S, rows: readonly unknown[]) =>
  Schema.decodeUnknownEffect(Schema.Array(schema))(rows, CATALOG_SEARCH_PARSE_OPTIONS).pipe(Effect.mapError(invalid));

/**
 * Walks upward from the direct assignments until every reached category is known: each category is read once, in
 * batches of at most `CATEGORY_NODE_BATCH`. A missing category is kept as an orphan and a retired one as retired;
 * the walk never climbs past either, and a category already reached is never read again, so a cycle terminates.
 */
const walkHierarchy = <E>(
  tenantId: string,
  run: ClassificationStatementRunner<E>,
  nodes: Map<string, NodeRow>,
  pending: readonly string[],
): Effect.Effect<ReadonlyMap<string, NodeRow>, E | DiscoveryClassificationUnavailable> => {
  if (pending.length === 0) {
    return Effect.succeed(nodes);
  }
  const batch = pending.slice(0, CATEGORY_NODE_BATCH);
  const rest = pending.slice(CATEGORY_NODE_BATCH);
  return run(catalogSearchCategoryNodeStatement(tenantId, batch), 'classifications.nodes').pipe(
    Effect.flatMap((rows) => decodeRows(NodeRowSchema, rows)),
    Effect.flatMap((rows) => {
      const requested = new Set(batch);
      if (rows.length !== batch.length || rows.some(({ categoryId }) => !requested.has(categoryId))) {
        return Effect.fail(failure(invalidSnapshot));
      }
      const queued = new Set(rest);
      for (const row of rows) {
        nodes.set(row.categoryId, row);
      }
      const parents = rows.flatMap(({ lifecycle, parentId }) =>
        Option.isSome(parentId) && Option.getOrUndefined(lifecycle) === active ? [parentId.value] : [],
      );
      const next = [...new Set(parents)].filter((id) => !nodes.has(id) && !queued.has(id));
      return walkHierarchy(tenantId, run, nodes, [...rest, ...next]);
    }),
  );
};

const nullable = <A>(value: Option.Option<A>) => Option.getOrNull(value);

/** The closure rows of one direct assignment: each category on its path, up to the root, an orphan or a retired one. */
const pathRows = (row: DirectRow, directId: string, nodes: ReadonlyMap<string, NodeRow>) => {
  const emitted: object[] = [];
  const visited = new Set<string>();
  let current: string | undefined = directId;
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    const node = nodes.get(current);
    const hidden = node !== undefined && Option.contains(node.hidden, true);
    const lifecycle = node === undefined ? Option.none() : node.lifecycle;
    const parentId = node === undefined ? Option.none<string>() : node.parentId;
    const closureRow = {
      categoryId: current,
      directId,
      lifecycle: nullable(lifecycle),
      parentId: nullable(parentId),
      productId: row.productId,
      productLifecycle: row.productLifecycle,
    };
    emitted.push(hidden ? { ...closureRow, hidden } : closureRow);
    current = Option.getOrUndefined(lifecycle) === active ? Option.getOrUndefined(parentId) : undefined;
  }
  return emitted;
};

/**
 * The complete closure of one page, in bounded statements on the caller's executor: the direct assignments, then the
 * hierarchy batch by batch. Rows have the shape `assembleDiscoveryClassifications` validates: one bare row for an
 * existing Product that is not ACTIVE or has no assignment, and one row per category on each direct path.
 */
const closureRowsOf = (direct: readonly DirectRow[], nodes: ReadonlyMap<string, NodeRow>) =>
  direct.flatMap((row) =>
    Option.match(row.directId, {
      onNone: () => [
        {
          categoryId: null,
          directId: null,
          lifecycle: null,
          parentId: null,
          productId: row.productId,
          productLifecycle: row.productLifecycle,
        },
      ],
      onSome: (directId) => pathRows(row, directId, nodes),
    }),
  );

export const readCatalogSearchClassificationClosure = <E>(
  page: Page,
  run: ClassificationStatementRunner<E>,
): Effect.Effect<readonly object[], E | DiscoveryClassificationUnavailable> =>
  run(catalogSearchClassificationStatements(page).direct, 'classifications.direct').pipe(
    Effect.flatMap((rows) => decodeRows(DirectRowSchema, rows)),
    Effect.flatMap((direct) =>
      walkHierarchy(page.tenantId, run, new Map(), [
        ...new Set(direct.flatMap(({ directId }) => Option.toArray(directId))),
      ]).pipe(Effect.map((nodes) => closureRowsOf(direct, nodes))),
    ),
    Effect.withSpan('Catalog.readCatalogSearchClassificationClosure'),
  );

const catalogModule = 'commerce.catalog';
const categoryRef = (tenantId: string, resourceId: string) =>
  ({
    moduleId: catalogModule,
    resourceId,
    resourceType: 'commerce.catalog.product-category',
    tenantId,
  }) as const;

/** OBSERVED answer for a requested Product that exists and is not ACTIVE: no fact, no reason. */
const inactiveAnswer = (tenantId: string, resourceId: string): DiscoveryClassificationInactive => ({
  _tag: 'INACTIVE',
  productRef: { moduleId: catalogModule, resourceId, resourceType: 'commerce.catalog.product', tenantId },
});

const follow = (directId: string, nodes: ReadonlyMap<string, PathNode>) => {
  const path = new Set<string>();
  let current: string | null = directId;
  while (current !== null) {
    if (path.has(current)) {
      return Effect.fail(failure('CYCLE'));
    }
    const node: PathNode | undefined = nodes.get(current);
    if (node === undefined || Option.isNone(node.lifecycle)) {
      return Effect.fail(failure('ORPHAN'));
    }
    if (node.lifecycle.value === retired) {
      return Effect.fail(failure(retired));
    }
    path.add(current);
    current = Option.getOrNull(node.parentId);
  }
  return path.size === nodes.size ? Effect.succeed([...path]) : Effect.fail(failure(invalidSnapshot));
};

const hasClosure = (row: ClosureRow): boolean =>
  Option.isSome(row.directId) ||
  Option.isSome(row.categoryId) ||
  Option.isSome(row.lifecycle) ||
  Option.isSome(row.parentId);

const groupRows = (page: Page, rows: readonly ClosureRow[]) => {
  const requested = new Set(page.productIds);
  const grouped = new Map<string, { anchor: boolean; count: number; paths: Map<string, Map<string, PathNode>> }>();
  const inactive = new Set<string>();
  if (requested.size !== page.productIds.length) {
    return Effect.fail(failure(invalidSnapshot));
  }
  for (const row of rows) {
    if (!requested.has(row.productId) || inactive.has(row.productId)) {
      return Effect.fail(failure(invalidSnapshot));
    }
    if (row.productLifecycle !== active) {
      // The closure walks only from an ACTIVE Product, so an existing inactive one is exactly one
      // bare row and never also an ACTIVE group.
      if (hasClosure(row) || grouped.has(row.productId)) {
        return Effect.fail(failure(invalidSnapshot));
      }
      inactive.add(row.productId);
      continue;
    }
    const group = grouped.get(row.productId) ?? {
      anchor: false,
      count: 0,
      paths: new Map<string, Map<string, PathNode>>(),
    };
    grouped.set(row.productId, group);
    if (Option.isNone(row.directId) || Option.isNone(row.categoryId)) {
      if (hasClosure(row) || group.anchor || group.count > 0) {
        return Effect.fail(failure(invalidSnapshot));
      }
      group.anchor = true;
    } else {
      if (group.anchor) {
        return Effect.fail(failure(invalidSnapshot));
      }
      group.count += 1;
      const path = group.paths.get(row.directId.value) ?? new Map<string, PathNode>();
      if (path.has(row.categoryId.value)) {
        return Effect.fail(failure(invalidSnapshot));
      }
      path.set(row.categoryId.value, row);
      group.paths.set(row.directId.value, path);
    }
  }
  return Effect.succeed({ grouped, inactive });
};

const groupAncestors = <A>(
  paths: readonly (readonly string[])[],
  value: (path: readonly string[], index: number) => A[],
) => {
  const ancestors = new Map<string, A[]>();
  for (const path of paths) {
    for (const [index, id] of path.slice(1).entries()) {
      const entries = ancestors.get(id) ?? [];
      entries.push(...value(path, index + 1));
      ancestors.set(id, entries);
    }
  }
  return [...ancestors.entries()].toSorted(([left], [right]) => left.localeCompare(right));
};

const ownerFor = (
  tenantId: string,
  revision: OwnerFacts['revision'],
  paths: readonly (readonly string[])[],
): OwnerFacts => ({
  ancestors: groupAncestors(paths, (path) => path.slice(0, 1)).map(([id, vias]) => ({
    ancestorRef: categoryRef(tenantId, id),
    viaDirectCategories: vias.map((via) => categoryRef(tenantId, via)),
  })),
  directCategories: paths.flatMap((path) => path.slice(0, 1).map((id) => categoryRef(tenantId, id))),
  revision,
});

type PublicUse = CatalogSearchPublicUses[number];

export interface CategoryPublication {
  readonly expiries: readonly DateTime.Utc[];
  readonly label?: CatalogSearchGrantedText;
  readonly uses: CatalogSearchPublicUses;
}

/** Bound to one pinned tenant and exact locale. None is verified withholding, not lookup failure. */
export interface CategoryPublicationSource {
  readonly locale: string;
  readonly resolve: (
    categoryId: string,
  ) => Effect.Effect<Option.Option<CategoryPublication>, DiscoveryClassificationUnavailable>;
  readonly tenantId: string;
  readonly validUntil?: DateTime.Utc;
}

type Publication = Omit<CategoryPublication, 'uses'> & { readonly uses: ReadonlySet<PublicUse> };

const sequential = { concurrency: 1 } as const;
const labelFor = (label: CategoryPublication['label'], permitted: ReadonlySet<PublicUse>) => {
  if (label === undefined) {
    return {};
  }
  const approved = label.uses.filter((use) => permitted.has(use));
  return approved.length > 0 ? { label: { ...label, uses: approved } } : {};
};

const earliestExpiry = (expiries: Iterable<DateTime.Utc>) => {
  let earliest: DateTime.Utc | undefined;
  for (const expiry of expiries) {
    if (earliest === undefined || DateTime.isLessThan(expiry, earliest)) {
      earliest = expiry;
    }
  }
  return earliest;
};

const publicFor = (
  tenantId: string,
  revision: OwnerFacts['revision'],
  paths: readonly (readonly string[])[],
  grants: ReadonlyMap<string, Publication>,
) => {
  const direct = paths.flatMap((path) =>
    path.slice(0, 1).flatMap((id) => {
      const grant = grants.get(id);
      return grant === undefined
        ? []
        : [{ categoryRef: categoryRef(tenantId, id), ...labelFor(grant.label, grant.uses), uses: [...grant.uses] }];
    }),
  );
  const ancestorPaths = groupAncestors(paths, (path, depth) => {
    const [via] = path;
    const id = path[depth];
    const pathUses = (id === undefined ? [] : [...(grants.get(id)?.uses ?? [])]).filter((use) =>
      path.slice(0, depth).every((node) => grants.get(node)?.uses.has(use) === true),
    );
    return via !== undefined && pathUses.length > 0 ? [{ uses: new Set(pathUses), via }] : [];
  });
  // An ancestor reached through paths with different effective uses or label grants is one group per
  // (uses, label uses): each use and each label use stays joined to the via paths that grant it, never
  // widened to their union, narrowed to their intersection or lent from one path to another.
  const ancestors = ancestorPaths.flatMap(([id, eligible]) => {
    const groups = new Map<
      string,
      { readonly label: ReturnType<typeof labelFor>; readonly uses: readonly PublicUse[]; readonly vias: string[] }
    >();
    for (const { uses, via } of eligible) {
      const ordered = [...uses].toSorted();
      const label = labelFor(grants.get(id)?.label, uses);
      const key = `${ordered.join(' ')}|${label.label === undefined ? '' : [...label.label.uses].toSorted().join(' ')}`;
      const group = groups.get(key) ?? { label, uses: ordered, vias: [] };
      group.vias.push(via);
      groups.set(key, group);
    }
    return [...groups.entries()]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([, { label, uses, vias }]) => ({
        ancestorRef: categoryRef(tenantId, id),
        ...label,
        uses: [...uses],
        viaDirectCategories: vias.map((via) => categoryRef(tenantId, via)),
      }));
  });
  return Schema.decodeUnknownEffect(CatalogSearchPublicClassificationSchema)(
    { ancestors, direct, revision },
    CATALOG_SEARCH_PARSE_OPTIONS,
  ).pipe(Effect.mapError(invalid));
};

/** Input rows must come from the fence statement and `readCatalogSearchClassificationClosure`, not an optional
 * or stale category lookup. Omit authority for Assortment; a public build must supply a pinned publication source.
 * Every requested Product lands in exactly one place: `owner` when it is ACTIVE, `inactive` when it exists and is
 * not ACTIVE (answered `INACTIVE`, with no fact), and nowhere when the Tenant has no such Product. No depth or path
 * count refuses a Product: every acyclic path is assembled. */
export const assembleDiscoveryClassifications = Effect.fn('Catalog.assembleDiscoveryClassifications')(
  function* assembleDiscoveryClassifications(
    input: Page,
    fenceRows: readonly unknown[],
    closureRows: readonly unknown[],
    authority?: CategoryPublicationSource,
  ) {
    const page = yield* Schema.decodeUnknownEffect(PageSchema)(input, CATALOG_SEARCH_PARSE_OPTIONS).pipe(
      Effect.mapError(invalid),
    );
    const revision = yield* decodeClassificationRevision(fenceRows);
    if (authority !== undefined && authority.tenantId !== page.tenantId) {
      return yield* failure(publicUnavailable);
    }
    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(ClosureRowSchema))(
      closureRows,
      CATALOG_SEARCH_PARSE_OPTIONS,
    ).pipe(Effect.mapError(invalid));
    const grouping = yield* groupRows(page, rows);
    const { grouped } = grouping;
    const inactive = new Map(
      page.productIds.flatMap((id) =>
        grouping.inactive.has(id) ? [[id, inactiveAnswer(page.tenantId, id)] as const] : [],
      ),
    );
    const productPaths = yield* Effect.forEach(
      grouped,
      ([productId, { count, paths }]) =>
        count > 0 && revision.assignments === 0
          ? Effect.fail(failure(invalidSnapshot))
          : Effect.forEach(
              [...paths].toSorted(([left], [right]) => left.localeCompare(right)),
              ([id, nodes]) => follow(id, nodes),
              sequential,
            ).pipe(Effect.map((resolvedPaths) => [[productId, resolvedPaths] as const])),
      sequential,
    );
    const entries = productPaths.flat();
    const owner = new Map(entries.map(([id, paths]) => [id, ownerFor(page.tenantId, revision, paths)]));
    if (authority === undefined) {
      return { inactive, owner, revision };
    }

    // A path runs from the direct category to the root, so everything up to its topmost hidden node is that node's
    // subtree and is withheld like a category that was never published.
    const hidden = new Set(rows.flatMap((row) => (row.hidden === true ? Option.toArray(row.categoryId) : [])));
    const withheld = new Set(
      entries.flatMap(([, paths]) =>
        paths.flatMap((path) => path.slice(0, path.findLastIndex((id) => hidden.has(id)) + 1)),
      ),
    );
    const categoryIds = new Set(entries.flatMap(([, paths]) => paths.flat()));
    for (const id of withheld) {
      categoryIds.delete(id);
    }
    const publications = yield* Effect.forEach(
      categoryIds,
      (id) =>
        authority.resolve(id).pipe(
          Effect.mapError((cause) => new DiscoveryClassificationUnavailable({ cause, reason: publicUnavailable })),
          Effect.flatMap((decision) => {
            if (Option.isNone(decision)) {
              return Effect.succeed([]);
            }
            const { label } = decision.value;
            if (label !== undefined && label.locale !== authority.locale) {
              return Effect.fail(failure(publicUnavailable));
            }
            return Effect.succeed([[id, { ...decision.value, uses: new Set(decision.value.uses) }] as const]);
          }),
        ),
      sequential,
    );
    const grants = new Map(publications.flat());
    const publicEntries = yield* Effect.forEach(
      entries,
      ([id, paths]) =>
        publicFor(page.tenantId, revision, paths, grants).pipe(Effect.map((facts) => [id, facts] as const)),
      sequential,
    );
    const expiries = [...grants.values()].flatMap((grant) => grant.expiries);
    const validUntil = earliestExpiry(
      authority.validUntil === undefined ? expiries : [...expiries, authority.validUntil],
    );
    return { inactive, owner, public: new Map(publicEntries), revision, validUntil };
  },
);
