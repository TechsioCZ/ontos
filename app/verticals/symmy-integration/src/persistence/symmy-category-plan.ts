import { symmyCategorySourceRecordId } from '@app/shared-contracts/symmy';
import { Effect, Option, Schema } from 'effect';

import type {
  SymmyCategoryFact,
  SymmyCategoryFacts,
  SymmyCategoryRows,
} from '../../shared/domain/symmy-category-batch.ts';
import { SYMMY_CATEGORY_REASON } from '../../shared/domain/symmy-category-intents.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { uuidFromDigest } from './derived-identity.ts';
import { enrolledItem } from './symmy-price-list-plan.ts';

const catalogModule = 'commerce.catalog';

export const createCategoryOperation = {
  entrypointKey: 'commerce.catalog.create-product-category',
  moduleId: catalogModule,
  schemaVersion: '1',
} as const;
export const renameCategoryOperation = {
  entrypointKey: 'commerce.catalog.rename-product-category',
  moduleId: catalogModule,
  schemaVersion: '1',
} as const;
export const moveCategoryOperation = {
  entrypointKey: 'commerce.catalog.move-product-category',
  moduleId: catalogModule,
  schemaVersion: '1',
} as const;
export const reactivateCategoryOperation = {
  entrypointKey: 'commerce.catalog.reactivate-product-category',
  moduleId: catalogModule,
  schemaVersion: '1',
} as const;

const createKey = 'category-create';
const renameKey = 'category-rename';
const moveKey = 'category-move';
const keepKey = 'category-keep';
const reactivateKey = 'category-reactivate';

export interface SymmyCategoryPlanInput<Failure> {
  /** A stable hex digest. Replays of one Idempotency-Key must reproduce every derived identity. */
  readonly digest: (value: string) => Effect.Effect<string, Failure>;
  /** What Catalog held for the named categories when the request arrived. */
  readonly facts: SymmyCategoryFacts;
  readonly idempotencyKey: string;
  readonly route: { readonly mappingVersion: string; readonly routeId: string };
  readonly rows: SymmyCategoryRows;
  readonly template: SymmyFixtureExecutionPlan;
  readonly tenantId: string;
}

type Row = SymmyCategoryRows[number];
const VerdictSchema = Schema.Literals(['CONFLICT', 'UNRESOLVED', 'WRITE']);
type Verdict = typeof VerdictSchema.Type;
/** An effect of another item, which a dependency names. */
interface EffectReference {
  readonly effectKey: string;
  readonly itemKey: string;
}

interface Tree {
  readonly held: ReadonlyMap<string, SymmyCategoryFact>;
  readonly rows: ReadonlyMap<string, { readonly index: number; readonly row: Row }>;
}

const itemKeyOf = (index: number) => `category-${index}`;

const isRetired = (fact: SymmyCategoryFact | undefined) => fact?.lifecycle === 'RETIRED';

/**
 * Whether a row can be written at all. A retired category the request names is reactivated, but nothing can be put
 * under a retired one the request does not name. A row whose parent is neither in the request nor in Catalog cannot
 * be placed. Both reach every descendant in the request.
 */
const verdictsOf = (rows: SymmyCategoryRows, tree: Tree): ReadonlyMap<string, Verdict> => {
  const verdicts = new Map<string, Verdict>();
  const verdictOf = (row: Row): Verdict => {
    const known = verdicts.get(row.categoryId);
    if (known !== undefined) {
      return known;
    }
    const { categoryId, parentId } = row;
    const parentRow = parentId === undefined ? undefined : tree.rows.get(parentId);
    const parentVerdict = parentRow === undefined ? 'WRITE' : verdictOf(parentRow.row);
    const parentFact = parentId === undefined ? undefined : tree.held.get(parentId);
    const retired = parentRow === undefined && isRetired(parentFact);
    const unknownParent = parentId !== undefined && parentRow === undefined && parentFact === undefined;
    let verdict: Verdict = parentVerdict === 'CONFLICT' || retired ? 'CONFLICT' : 'WRITE';
    if (parentVerdict === 'UNRESOLVED' || unknownParent) {
      verdict = 'UNRESOLVED';
    }
    verdicts.set(categoryId, verdict);
    return verdict;
  };
  for (const row of rows) {
    verdictOf(row);
  }
  return verdicts;
};

/** What Catalog would have to change for a held category to read as the row states it. */
const differences = (row: Row, fact: SymmyCategoryFact, tree: Tree) => {
  const parentFact = row.parentId === undefined ? undefined : tree.held.get(row.parentId);
  return {
    // A parent this job creates has no ref yet, and no category is under it.
    moved:
      (row.parentId !== undefined && parentFact === undefined) ||
      parentFact?.categoryRef.resourceId !== fact.parentRef?.resourceId,
    renamed: fact.name !== row.name || fact.position !== (row.position ?? 0) || fact.hidden !== (row.hidden ?? false),
  };
};

/**
 * The effects that place a category, by category id: its create, its move, or the reactivation of a retired one that
 * stays where it is. A move depends on the nearest ancestor that is placed by this job, so the tree is rebuilt from
 * the root down and no move meets a cycle that is about to end.
 */
const placementsOf = (
  rows: SymmyCategoryRows,
  tree: Tree,
  verdicts: ReadonlyMap<string, Verdict>,
): ReadonlyMap<string, EffectReference> =>
  new Map(
    rows.flatMap((row, index): [string, EffectReference][] => {
      if (verdicts.get(row.categoryId) !== 'WRITE') {
        return [];
      }
      const fact = tree.held.get(row.categoryId);
      const itemKey = itemKeyOf(index);
      if (fact === undefined) {
        return [[row.categoryId, { effectKey: createKey, itemKey }]];
      }
      if (differences(row, fact, tree).moved) {
        return [[row.categoryId, { effectKey: moveKey, itemKey }]];
      }
      return isRetired(fact) ? [[row.categoryId, { effectKey: reactivateKey, itemKey }]] : [];
    }),
  );

const ancestorPlacement = (
  row: Row,
  tree: Tree,
  placements: ReadonlyMap<string, EffectReference>,
): EffectReference | undefined => {
  let { parentId } = row;
  while (parentId !== undefined) {
    const placement = placements.get(parentId);
    if (placement !== undefined) {
      return placement;
    }
    parentId = tree.rows.get(parentId)?.row.parentId;
  }
  return undefined;
};

interface ItemContext {
  readonly mappingRevision: string;
  readonly placements: ReadonlyMap<string, EffectReference>;
  readonly routeScope: string;
  readonly source: { readonly issuerId: string; readonly sourceNamespace: string };
  readonly tree: Tree;
}

const categoryName = (row: Row) => ({
  hidden: row.hidden ?? false,
  name: row.name,
  position: row.position ?? 0,
});

const createEffect = (
  { occurrenceId, row }: { readonly occurrenceId: string; readonly row: Row },
  context: ItemContext,
) => {
  const payload = {
    ...categoryName(row),
    reason: SYMMY_CATEGORY_REASON,
    sourceCorrelation: {
      issuerId: context.source.issuerId,
      mappingRevision: context.mappingRevision,
      recordId: symmyCategorySourceRecordId(row.categoryId),
      recordNamespace: context.source.sourceNamespace,
      routeScope: context.routeScope,
      sourceOccurrenceId: occurrenceId,
    },
  };
  const effect = { effectKey: createKey, operation: createCategoryOperation };
  const parentFact = row.parentId === undefined ? undefined : context.tree.held.get(row.parentId);
  const parent = row.parentId === undefined ? undefined : context.placements.get(row.parentId);
  if (parentFact !== undefined) {
    const held = {
      ...effect,
      intent: { _tag: 'CatalogCategoryCreate', payload: { ...payload, parentRef: parentFact.categoryRef } },
    };
    // A retired parent takes a child only once this job has reactivated it.
    return isRetired(parentFact) && parent !== undefined ? { ...held, dependsOn: [parent] } : held;
  }
  return parent === undefined
    ? { ...effect, intent: { _tag: 'CatalogCategoryCreate', payload } }
    : { ...effect, dependsOn: [parent], intent: { _tag: 'CatalogCategoryCreateUnderParent', parent, payload } };
};

/** `after` are the writes of the same item that run first, and `revision` is what they leave the category at. */
const moveEffect = (
  row: Row,
  fact: SymmyCategoryFact,
  { after: own, revision }: { readonly after: readonly string[]; readonly revision: number },
  context: ItemContext,
) => {
  const payload = { categoryRef: fact.categoryRef, expectedRevision: revision, reason: SYMMY_CATEGORY_REASON };
  const parentFact = row.parentId === undefined ? undefined : context.tree.held.get(row.parentId);
  const createdParent =
    row.parentId === undefined || parentFact !== undefined ? undefined : context.placements.get(row.parentId);
  const after = createdParent ?? ancestorPlacement(row, context.tree, context.placements);
  const dependsOn = [...own, ...(after === undefined ? [] : [after])];
  const effect = {
    effectKey: moveKey,
    operation: moveCategoryOperation,
    originalTarget: fact.categoryRef,
  };
  const ordered = dependsOn.length === 0 ? effect : { ...effect, dependsOn };
  if (createdParent !== undefined) {
    return { ...ordered, intent: { _tag: 'CatalogCategoryMoveUnderParent', parent: createdParent, payload } };
  }
  return {
    ...ordered,
    intent: {
      _tag: 'CatalogCategoryMove',
      payload: parentFact === undefined ? payload : { ...payload, parentRef: parentFact.categoryRef },
    },
  };
};

/**
 * Catalog brings a Category back only under an active parent, so one that stays under a retired Category this request
 * names waits for that one's reactivation. It follows the parent Catalog holds, not the row's: a move comes later.
 */
const parentReactivation = (fact: SymmyCategoryFact, tree: Tree, placements: ItemContext['placements']) => {
  const parent = [...tree.held].find(
    ([categoryId, held]) =>
      held.categoryRef.resourceId === fact.parentRef?.resourceId && isRetired(held) && placements.has(categoryId),
  );
  const row = parent === undefined ? undefined : tree.rows.get(parent[0]);
  return row === undefined ? [] : [{ effectKey: reactivateKey, itemKey: itemKeyOf(row.index) }];
};

const reactivateEffect = (fact: SymmyCategoryFact, context: ItemContext) => {
  const dependsOn = parentReactivation(fact, context.tree, context.placements);
  const effect = {
    effectKey: reactivateKey,
    intent: {
      _tag: 'CatalogCategoryReactivate',
      payload: { categoryRef: fact.categoryRef, expectedRevision: fact.revision, reason: SYMMY_CATEGORY_REASON },
    },
    operation: reactivateCategoryOperation,
    originalTarget: fact.categoryRef,
  };
  return dependsOn.length === 0 ? effect : { ...effect, dependsOn };
};

const renameEffect = (row: Row, fact: SymmyCategoryFact, revision: number, effectKey: string) => ({
  effectKey,
  intent: {
    _tag: 'CatalogCategoryRename',
    payload: {
      ...categoryName(row),
      categoryRef: fact.categoryRef,
      expectedRevision: revision,
      reason: SYMMY_CATEGORY_REASON,
    },
  },
  operation: renameCategoryOperation,
  originalTarget: fact.categoryRef,
});

const keepEffect = (verdict: 'CONFLICT' | 'UNRESOLVED', fact: SymmyCategoryFact | undefined) => {
  const effect = {
    effectKey: keepKey,
    intent: { _tag: 'CatalogCategoryKeep', verdict },
    operation: createCategoryOperation,
  };
  return fact === undefined ? effect : { ...effect, originalTarget: fact.categoryRef };
};

const rowEffects = (row: Row, verdict: Verdict, occurrenceId: string, context: ItemContext): readonly object[] => {
  const fact = context.tree.held.get(row.categoryId);
  if (verdict !== 'WRITE') {
    return [keepEffect(verdict, fact)];
  }
  if (fact === undefined) {
    return [createEffect({ occurrenceId, row }, context)];
  }
  const { moved, renamed } = differences(row, fact, context.tree);
  const reactivated = isRetired(fact) ? [reactivateEffect(fact, context)] : [];
  const afterReactivation = reactivated.map(({ effectKey }) => effectKey);
  // Every write takes the revision the ones before it left.
  const revision = fact.revision + reactivated.length;
  const rename = renameEffect(row, fact, revision, renameKey);
  const before = {
    after: [...afterReactivation, ...(renamed ? [renameKey] : [])],
    revision: revision + (renamed ? 1 : 0),
  };
  const effects = [
    ...reactivated,
    ...(renamed ? [afterReactivation.length === 0 ? rename : { ...rename, dependsOn: afterReactivation }] : []),
    ...(moved ? [moveEffect(row, fact, before, context)] : []),
  ];
  // A row Catalog already reads as sent is stated once more on the compared revision: Catalog changes nothing while
  // it still holds that revision and refuses one that moved, so `unchanged` is never answered from stale facts.
  return effects.length === 0 ? [renameEffect(row, fact, fact.revision, keepKey)] : effects;
};

/** What Catalog held, by ERP category id, or none when it was read under another source than the route enrolls. */
const heldCategories = <Failure>(
  input: SymmyCategoryPlanInput<Failure>,
  categoryIds: readonly string[],
  asked: { readonly issuerId: string; readonly recordNamespace: string; readonly routeScope: string },
): Option.Option<ReadonlyMap<string, SymmyCategoryFact>> => {
  const { facts, tenantId } = input;
  const byRecord = new Map(facts.categories.map((fact) => [fact.recordId, fact]));
  const sameSource =
    facts.issuerId === asked.issuerId &&
    facts.recordNamespace === asked.recordNamespace &&
    facts.routeScope === asked.routeScope &&
    facts.categories.every(
      ({ categoryRef, parentRef }) =>
        categoryRef.tenantId === tenantId && (parentRef === undefined || parentRef.tenantId === tenantId),
    );
  return sameSource
    ? Option.some(
        new Map(
          categoryIds.flatMap((categoryId): [string, SymmyCategoryFact][] => {
            const fact = byRecord.get(symmyCategorySourceRecordId(categoryId));
            return fact === undefined ? [] : [[categoryId, fact]];
          }),
        ),
      )
    : Option.none();
};

/**
 * One item per submitted category, in request order. A category Catalog does not hold is created under its parent, a
 * held one is rewritten and moved where it differs, and a parent the job creates is created before its children. A
 * route that does not enroll the three writes, or facts read under another source, yields no plan.
 */
export const buildSymmyCategoryPlan = Effect.fn('SymmyCategoryPlan.build')(function* buildSymmyCategoryPlan<Failure>(
  input: SymmyCategoryPlanInput<Failure>,
): Effect.fn.Return<Option.Option<SymmyFixtureExecutionPlan>, Failure> {
  const { digest, idempotencyKey, route, rows, template } = input;
  const enrolled = enrolledItem(template, 'CATEGORY', createCategoryOperation);
  if (
    Option.isNone(enrolled) ||
    Option.isNone(enrolledItem(template, 'CATEGORY', renameCategoryOperation)) ||
    Option.isNone(enrolledItem(template, 'CATEGORY', moveCategoryOperation))
  ) {
    return Option.none();
  }
  const { source } = enrolled.value;
  const routeScope = template.sourceRouteId ?? route.routeId;
  const categoryIds = rows.flatMap(({ categoryId, parentId }) =>
    parentId === undefined ? [categoryId] : [categoryId, parentId],
  );
  const held = heldCategories(input, categoryIds, {
    issuerId: source.issuerId,
    recordNamespace: source.sourceNamespace,
    routeScope,
  });
  if (Option.isNone(held)) {
    return Option.none();
  }
  const tree: Tree = {
    held: held.value,
    rows: new Map(rows.map((row, index) => [row.categoryId, { index, row }])),
  };
  const verdicts = verdictsOf(rows, tree);
  const context: ItemContext = {
    mappingRevision: template.sourceMappingVersion ?? route.mappingVersion,
    placements: placementsOf(rows, tree, verdicts),
    routeScope,
    source,
    tree,
  };
  const revives = rows.some(
    ({ categoryId }) => verdicts.get(categoryId) === 'WRITE' && isRetired(tree.held.get(categoryId)),
  );
  // A route that cannot reactivate yields no plan for a request that needs it, so nothing is silently left retired.
  if (revives && Option.isNone(enrolledItem(template, 'CATEGORY', reactivateCategoryOperation))) {
    return Option.none();
  }
  const items = yield* Effect.forEach(
    rows,
    Effect.fn('SymmyCategoryPlan.row')(function* planRow(row, index) {
      const occurrence = yield* digest(`category-occurrence\u0000${idempotencyKey}\u0000${index}`);
      const occurrenceId = uuidFromDigest(occurrence);
      return {
        effects: rowEffects(row, verdicts.get(row.categoryId) ?? 'UNRESOLVED', occurrenceId, context),
        itemKey: itemKeyOf(index),
        source: {
          entityKind: 'CATEGORY',
          issuerId: source.issuerId,
          sourceNamespace: source.sourceNamespace,
          sourceRecordId: symmyCategorySourceRecordId(row.categoryId),
        },
        sourceOccurrenceId: occurrenceId,
      };
    }),
    { concurrency: 1 },
  );
  return Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)({ items });
});
