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
import { CATALOG_SEARCH_MAX_CHILD_FACTS } from '@app/catalog-selection-contracts/catalog-search-member';
import type {
  CatalogSearchGrantedText,
  CatalogSearchPublicUses,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchBasisExecutor } from './catalog-search-currentness.ts';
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
const oversize = 'OVERSIZE';
const publicUnavailable = 'PUBLIC_UNAVAILABLE';
const invalidSnapshot = 'INVALID_SNAPSHOT';
const idSchema = CatalogSearchProductRefSchema.fields.resourceId;
const maxRows = CATALOG_SEARCH_MAX_CHILD_FACTS;
const maxDepth = 128;
const PageSchema = Schema.Struct({
  productIds: Schema.Array(idSchema),
  tenantId: CatalogSearchProductRefSchema.fields.tenantId,
});
type Page = typeof PageSchema.Type;
type OwnerFacts = typeof AssortmentProductClassificationFactsV1Schema.Type;

const ClosureRowSchema = Schema.Struct({
  categoryId: Schema.OptionFromNullOr(idSchema),
  directId: Schema.OptionFromNullOr(idSchema),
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
    reason: Schema.Literals([
      'MISSING_FENCE',
      invalidSnapshot,
      'CYCLE',
      'ORPHAN',
      retired,
      oversize,
      publicUnavailable,
    ]),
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

const classificationFenceStatement = (tenantId: string) => sql`
    select assignment_revision as assignments, hierarchy_revision as hierarchy
    from ${productCategoryHierarchyRevisions} where tenant_id = ${tenantId}::uuid for share`;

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

/** Execute fence first, then closure in the SAME pinned transaction. A later statement snapshot
 * cannot trail the fence lock after a concurrent writer, unlike a join with the lock in a CTE. */
export const catalogSearchClassificationStatements = ({ productIds, tenantId }: Page) => ({
  closure: sql`
    select p.product_id as "productId", p.lifecycle_state as "productLifecycle",
      r.direct_id as "directId", r.node_id as "categoryId", r.parent_id as "parentId", r.lifecycle
    from unnest(${sql.param(productIds)}::uuid[]) as page(product_id)
    join ${products} p on (p.tenant_id, p.product_id) = (${tenantId}::uuid, page.product_id)
    left join lateral (
      with recursive closure (direct_id, node_id, parent_id, lifecycle, visited) as (
        select a.category_id, a.category_id, c.parent_category_id, c.lifecycle_state, array[a.category_id]
        from ${productCategoryAssignments} a
        left join ${productCategories} c on (c.tenant_id, c.category_id) = (a.tenant_id, a.category_id)
        where (a.tenant_id, a.product_id) = (p.tenant_id, p.product_id) and p.lifecycle_state = ${active}
        union all
        select r.direct_id, r.parent_id, c.parent_category_id, c.lifecycle_state, r.visited || r.parent_id
        from closure r
        left join ${productCategories} c on (c.tenant_id, c.category_id) = (p.tenant_id, r.parent_id)
        where r.lifecycle = ${active} and r.parent_id is not null
          and not (r.parent_id = any(r.visited)) and cardinality(r.visited) < ${maxDepth}
      )
      select direct_id, node_id, parent_id, lifecycle from closure limit ${maxRows + 1}
    ) r on true`,
  fence: classificationFenceStatement(tenantId),
});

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
    if (path.size >= maxDepth) {
      return Effect.fail(failure(oversize));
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
  const ancestors = [];
  for (const [id, eligible] of ancestorPaths) {
    const [first] = eligible;
    if (first === undefined) {
      continue;
    }
    if (!eligible.every(({ uses }) => uses.size === first.uses.size && [...first.uses].every((use) => uses.has(use)))) {
      return Effect.fail(failure(publicUnavailable));
    }
    ancestors.push({
      ancestorRef: categoryRef(tenantId, id),
      ...labelFor(grants.get(id)?.label, first.uses),
      uses: [...first.uses],
      viaDirectCategories: eligible.map(({ via }) => categoryRef(tenantId, via)),
    });
  }
  return Schema.decodeUnknownEffect(CatalogSearchPublicClassificationSchema)(
    { ancestors, direct, revision },
    CATALOG_SEARCH_PARSE_OPTIONS,
  ).pipe(Effect.mapError(invalid));
};

/** Input rows must come from the two statements above, not an optional or stale category lookup.
 * Omit authority for Assortment; a public build must supply a pinned publication source.
 * Every requested Product lands in exactly one place: `owner` when it is ACTIVE (or the public
 * build's `oversizedProductIds`), `inactive` when it exists and is not ACTIVE (answered
 * `INACTIVE`, with no fact), and nowhere when the Tenant has no such Product. */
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
    const oversizedProductIds = new Set<string>();
    const productPaths = yield* Effect.forEach(
      grouped,
      ([productId, { count, paths }]) => {
        if (count > 0 && revision.assignments === 0) {
          return Effect.fail(failure(invalidSnapshot));
        }
        const complete =
          count > maxRows
            ? Effect.fail(failure(oversize))
            : Effect.forEach(
                [...paths].toSorted(([left], [right]) => left.localeCompare(right)),
                ([id, nodes]) => follow(id, nodes),
                sequential,
              );
        return complete.pipe(
          Effect.map((resolvedPaths) => [[productId, resolvedPaths] as const]),
          Effect.catchIf(
            (error) => error.reason === oversize,
            (error) => {
              if (authority === undefined) {
                return Effect.fail(error);
              }
              oversizedProductIds.add(productId);
              return Effect.succeed([]);
            },
          ),
        );
      },
      sequential,
    );
    const entries = productPaths.flat();
    const owner = new Map(entries.map(([id, paths]) => [id, ownerFor(page.tenantId, revision, paths)]));
    if (authority === undefined) {
      return { inactive, owner, revision };
    }

    const categoryIds = new Set(entries.flatMap(([, paths]) => paths.flat()));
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
    return { inactive, oversizedProductIds, owner, public: new Map(publicEntries), revision, validUntil };
  },
);
