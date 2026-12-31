import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { and, eq } from 'drizzle-orm';
import { DateTime, Effect, Match, Schema } from 'effect';

import { CategoryValidSchema, validateCategoryMove } from '../../shared/domain/category-hierarchy.ts';
import type { CatalogSourceCorrelation } from '../../shared/domain/catalog-source-correlation.ts';
import {
  catalogCategorySourceCorrelations,
  productCategories,
  productCategoryAssignments,
  productCategoryEvents,
  productCategoryHierarchyRevisions,
  products,
} from '../database/schema.ts';

import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import type { ProductCategoryRef } from '@app/catalog-selection-contracts/resources/product-category';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { writeProductCategoryStaffEntry } from '../services/catalog-staff-index.service.ts';
import type { ProductCategoryStaffRow } from './catalog-staff-rows.ts';

export class CategoryPersistenceUnavailable extends Schema.TaggedError<CategoryPersistenceUnavailable>()(
  'CategoryPersistenceUnavailable',
  { code: Schema.Literal('category_persistence_unavailable'), reason: Schema.String },
) {}

interface CategoryRecord {
  readonly categoryRef: ProductCategoryRef;
  readonly hidden: boolean;
  readonly lifecycle: 'ACTIVE' | 'RETIRED';
  readonly name: string;
  readonly parentRef?: ProductCategoryRef;
  readonly position: number;
  readonly revision: number;
}

interface MutationBase {
  readonly actionInvocationId: string;
  readonly principalId: string;
  readonly reason: string;
  readonly tenantId: string;
}

export interface CreateCategoryInput extends MutationBase {
  readonly categoryId: string;
  readonly hidden?: boolean | undefined;
  readonly name: string;
  readonly parentCategoryId?: string | undefined;
  readonly position?: number | undefined;
  readonly source?: CatalogSourceCorrelation | undefined;
}

export interface RenameCategoryInput extends MutationBase {
  readonly categoryId: string;
  readonly expectedRevision: number;
  readonly hidden?: boolean | undefined;
  readonly name: string;
  readonly position?: number | undefined;
}

interface MoveCategoryInput extends MutationBase {
  readonly categoryId: string;
  readonly expectedRevision: number;
  readonly parentCategoryId?: string;
}

interface RetireCategoryInput extends MutationBase {
  readonly categoryId: string;
  readonly expectedRevision: number;
}

interface ReactivateCategoryInput extends MutationBase {
  readonly categoryId: string;
  readonly expectedRevision: number;
}

interface CategoryAssignmentInput extends MutationBase {
  readonly categoryId: string;
  readonly productId: string;
}

interface CategoryAssignmentSetInput extends MutationBase {
  readonly categoryIds: readonly string[];
  readonly productId: string;
}

const CategoryRecordSchema = Schema.Struct({
  categoryRef: ProductCategoryRefSchema,
  hidden: Schema.Boolean,
  lifecycle: Schema.Literals(['ACTIVE', 'RETIRED']),
  name: Schema.String,
  parentRef: Schema.optionalKey(ProductCategoryRefSchema),
  position: Schema.Finite,
  revision: Schema.Finite,
});
const MutationSuccessFields = {
  category: CategoryRecordSchema,
  changed: Schema.Boolean,
  hierarchyRevision: Schema.Finite,
};
const CategoryMutationOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('created', MutationSuccessFields),
  Schema.TaggedStruct('renamed', MutationSuccessFields),
  Schema.TaggedStruct('moved', MutationSuccessFields),
  Schema.TaggedStruct('retired', MutationSuccessFields),
  Schema.TaggedStruct('reactivated', MutationSuccessFields),
  Schema.TaggedStruct('not_found', { reason: Schema.String }),
  Schema.TaggedStruct('lifecycle_conflict', { reason: Schema.String }),
  Schema.TaggedStruct('hierarchy_conflict', { reason: Schema.String }),
  Schema.TaggedStruct('reference_conflict', { reason: Schema.String }),
  Schema.TaggedStruct('revision_conflict', { actualRevision: Schema.Finite, reason: Schema.String }),
]);
export type CategoryMutationOutcome = typeof CategoryMutationOutcomeSchema.Type;

const AssignmentSuccessFields = {
  assignmentRevision: Schema.Finite,
  categoryRef: ProductCategoryRefSchema,
  productRef: ProductRefSchema,
};
const CategoryAssignmentOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('added', AssignmentSuccessFields),
  Schema.TaggedStruct('removed', AssignmentSuccessFields),
  Schema.TaggedStruct('unchanged', AssignmentSuccessFields),
  Schema.TaggedStruct('not_found', { reason: Schema.String }),
  Schema.TaggedStruct('lifecycle_conflict', { reason: Schema.String }),
  Schema.TaggedStruct('reference_conflict', { reason: Schema.String }),
]);
export type CategoryAssignmentOutcome = typeof CategoryAssignmentOutcomeSchema.Type;
const CategoryAssignmentSetOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('set', {
    added: Schema.Array(ProductCategoryRefSchema),
    assignmentRevision: Schema.Finite,
    productRef: ProductRefSchema,
    removed: Schema.Array(ProductCategoryRefSchema),
  }),
  Schema.TaggedStruct('not_found', { reason: Schema.String }),
  Schema.TaggedStruct('lifecycle_conflict', { reason: Schema.String }),
]);
export type CategoryAssignmentSetOutcome = typeof CategoryAssignmentSetOutcomeSchema.Type;

/** An owner-local service bound to Core's already-scoped transaction. */
export interface CategoryPersistence {
  readonly addAssignment: (
    input: CategoryAssignmentInput,
  ) => Effect.Effect<CategoryAssignmentOutcome, CategoryPersistenceUnavailable>;
  readonly createCategory: (
    input: CreateCategoryInput,
  ) => Effect.Effect<CategoryMutationOutcome, CategoryPersistenceUnavailable, CoreSearchStaffWriters>;
  readonly moveCategory: (
    input: MoveCategoryInput,
  ) => Effect.Effect<CategoryMutationOutcome, CategoryPersistenceUnavailable>;
  readonly reactivateCategory: (
    input: ReactivateCategoryInput,
  ) => Effect.Effect<CategoryMutationOutcome, CategoryPersistenceUnavailable, CoreSearchStaffWriters>;
  readonly removeAssignment: (
    input: CategoryAssignmentInput,
  ) => Effect.Effect<CategoryAssignmentOutcome, CategoryPersistenceUnavailable>;
  readonly renameCategory: (
    input: RenameCategoryInput,
  ) => Effect.Effect<CategoryMutationOutcome, CategoryPersistenceUnavailable, CoreSearchStaffWriters>;
  readonly retireCategory: (
    input: RetireCategoryInput,
  ) => Effect.Effect<CategoryMutationOutcome, CategoryPersistenceUnavailable, CoreSearchStaffWriters>;
  readonly setAssignments: (
    input: CategoryAssignmentSetInput,
  ) => Effect.Effect<CategoryAssignmentSetOutcome, CategoryPersistenceUnavailable>;
}

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
type CategoryRow = typeof productCategories.$inferSelect;

/** The listed facts of a Category row this transaction stored: what its staff search entry is made of. */
const staffRow = (row: CategoryRow): ProductCategoryStaffRow => ({
  categoryId: row.categoryId,
  lifecycleState: row.lifecycleState,
  name: row.name,
  parentCategoryId: row.parentCategoryId,
  revision: row.currentRevision,
});
type MutationInput =
  | CreateCategoryInput
  | RenameCategoryInput
  | MoveCategoryInput
  | RetireCategoryInput
  | ReactivateCategoryInput
  | CategoryAssignmentInput
  | CategoryAssignmentSetInput;

const tenantMismatchReason = 'Tenant mismatch';
const categoryNotFoundReason = 'Category not found';
const revisionChangedReason = 'Revision changed';
const categoryRetiredReason = 'Category retired';
const assignmentTargetNotFoundReason = 'Product or category not found';
const inconsistentHierarchyReason = 'Hierarchy is inconsistent';

const unavailable = (cause?: unknown): CategoryPersistenceUnavailable => {
  const failure = new CategoryPersistenceUnavailable({
    code: 'category_persistence_unavailable',
    reason: 'Category persistence is temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const categoryRef = (tenantId: string, resourceId: string): ProductCategoryRef => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product-category',
  tenantId,
});
const productRef = (tenantId: string, resourceId: string): ProductRef => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product',
  tenantId,
});
const record = (row: CategoryRow): CategoryRecord => {
  const result = {
    categoryRef: categoryRef(row.tenantId, row.categoryId),
    hidden: row.hidden,
    lifecycle: row.lifecycleState === 'RETIRED' ? 'RETIRED' : 'ACTIVE',
    name: row.name,
    position: row.position,
    revision: row.currentRevision,
  } satisfies CategoryRecord;
  return row.parentCategoryId === null
    ? result
    : { ...result, parentRef: categoryRef(row.tenantId, row.parentCategoryId) };
};

const query = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, CategoryPersistenceUnavailable> =>
  effect.pipe(Effect.mapError(unavailable));

/**
 * Core has already opened and scoped this transaction. The revision row serializes this tenant's category writes and is
 * held until the commit, so a write takes it only once it has something to write. Two writes never wait for each other
 * in a circle because every one of them locks in the same order: the Category row, then the revision row, then the rows
 * it writes. An assignment takes the revision row alone and reads the Category again under it, which keeps the Category
 * from being retired under it. It never locks the Category row: PostgreSQL grants a shared row lock past a waiting
 * exclusive one, so overlapping assignments would keep a change of that Category waiting for as long as they came.
 */
export const categoryPersistenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): Effect.Effect<CategoryPersistence> => {
  const { tenantId } = scope;
  const lock = Effect.fn('CategoryPersistence.lock')(function* lock() {
    const lockedRow = query(
      transaction
        .select()
        .from(productCategoryHierarchyRevisions)
        .where(eq(productCategoryHierarchyRevisions.tenantId, tenantId))
        .for('update')
        .limit(1),
    );
    const [held] = yield* lockedRow;
    if (held !== undefined) {
      return held;
    }
    // The first category write of the tenant.
    yield* query(transaction.insert(productCategoryHierarchyRevisions).values({ tenantId }).onConflictDoNothing());
    const [row] = yield* lockedRow;
    return row ?? (yield* unavailable());
  });
  const find = Effect.fn('CategoryPersistence.find')(function* find(categoryId: string) {
    const [row] = yield* query(
      transaction
        .select()
        .from(productCategories)
        .where(and(eq(productCategories.tenantId, tenantId), eq(productCategories.categoryId, categoryId)))
        .limit(1),
    );
    return row;
  });
  /** The Category a write is about to change. It is locked before the revision row; its key is never changed. */
  const findForChange = Effect.fn('CategoryPersistence.findForChange')(function* findForChange(categoryId: string) {
    const [row] = yield* query(
      transaction
        .select()
        .from(productCategories)
        .where(and(eq(productCategories.tenantId, tenantId), eq(productCategories.categoryId, categoryId)))
        .for('no key update')
        .limit(1),
    );
    return row;
  });
  const event = (
    input: MutationInput,
    kind: string,
    before: CategoryRow | undefined,
    after: CategoryRow,
    revisions: {
      assignmentRevision: number;
      hierarchyRevision: number;
    },
    productId?: string,
  ) =>
    query(
      transaction.insert(productCategoryEvents).values({
        actingPrincipalId: input.principalId,
        actionInvocationId: input.actionInvocationId,
        assignmentRevision: revisions.assignmentRevision,
        categoryId: after.categoryId,
        categoryRevision: after.currentRevision,
        changeKind: kind,
        hierarchyRevision: revisions.hierarchyRevision,
        nextHidden: after.hidden,
        nextLifecycleState: after.lifecycleState,
        nextName: after.name,
        nextParentCategoryId: after.parentCategoryId,
        nextPosition: after.position,
        previousHidden: before?.hidden ?? null,
        previousLifecycleState: before?.lifecycleState ?? null,
        previousName: before?.name ?? null,
        previousParentCategoryId: before?.parentCategoryId ?? null,
        previousPosition: before?.position ?? null,
        productId: productId ?? null,
        reason: input.reason,
        tenantId,
      }),
    );
  const bump = Effect.fn('CategoryPersistence.bump')(function* bump(
    kind: 'hierarchy' | 'assignment',
    current: {
      assignmentRevision: number;
      hierarchyRevision: number;
    },
  ) {
    const next = {
      assignmentRevision: current.assignmentRevision + (kind === 'assignment' ? 1 : 0),
      hierarchyRevision: current.hierarchyRevision + (kind === 'hierarchy' ? 1 : 0),
    };
    yield* query(
      transaction
        .update(productCategoryHierarchyRevisions)
        .set({ ...next, updatedAt: DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie)) })
        .where(eq(productCategoryHierarchyRevisions.tenantId, tenantId)),
    );
    return next;
  });
  const validParent = Effect.fn('CategoryPersistence.validParent')(function* validParent(parentId?: string) {
    if (parentId === undefined) {
      return true;
    }
    const parent = yield* find(parentId);
    return parent?.lifecycleState === 'ACTIVE';
  });
  const sourceRecord = (source: CatalogSourceCorrelation) =>
    query(
      transaction
        .select({ categoryId: catalogCategorySourceCorrelations.categoryId })
        .from(catalogCategorySourceCorrelations)
        .where(
          and(
            eq(catalogCategorySourceCorrelations.tenantId, tenantId),
            eq(catalogCategorySourceCorrelations.issuerId, source.issuerId),
            eq(catalogCategorySourceCorrelations.routeScope, source.routeScope),
            eq(catalogCategorySourceCorrelations.recordNamespace, source.recordNamespace),
            eq(catalogCategorySourceCorrelations.recordId, source.recordId),
          ),
        )
        .limit(1),
    ).pipe(Effect.map((rows) => rows[0]?.categoryId));
  const createCategory: CategoryPersistence['createCategory'] = Effect.fn('CategoryPersistence.createCategory')(
    function* createCategory(input) {
      if (input.tenantId !== tenantId) {
        return { _tag: 'not_found', reason: tenantMismatchReason } as const;
      }
      const revision = yield* lock();
      // The tenant row lock above serializes two creations of one source record.
      const createdId = input.source === undefined ? undefined : yield* sourceRecord(input.source);
      if (createdId !== undefined) {
        const existing = yield* find(createdId);
        if (existing === undefined) {
          return yield* unavailable();
        }
        return {
          _tag: 'created',
          category: record(existing),
          changed: false,
          hierarchyRevision: revision.hierarchyRevision,
        } as const;
      }
      if ((yield* find(input.categoryId)) !== undefined) {
        return { _tag: 'reference_conflict', reason: 'Category already exists' } as const;
      }
      if (!(yield* validParent(input.parentCategoryId))) {
        return { _tag: 'reference_conflict', reason: 'Parent is not active' } as const;
      }
      const [created] = yield* query(
        transaction
          .insert(productCategories)
          .values({
            categoryId: input.categoryId,
            createdByActionInvocationId: input.actionInvocationId,
            createdByPrincipalId: input.principalId,
            hidden: input.hidden ?? false,
            name: input.name,
            parentCategoryId: input.parentCategoryId ?? null,
            position: input.position ?? 0,
            tenantId,
          })
          .returning(),
      );
      if (created === undefined) {
        return yield* unavailable();
      }
      if (input.source !== undefined) {
        const { issuerId, mappingRevision, recordId, recordNamespace, routeScope } = input.source;
        yield* query(
          transaction.insert(catalogCategorySourceCorrelations).values({
            actingPrincipalId: input.principalId,
            actionInvocationId: input.actionInvocationId,
            categoryId: created.categoryId,
            issuerId,
            mappingRevision,
            recordId,
            recordNamespace,
            routeScope,
            tenantId,
          }),
        );
      }
      const next = yield* bump('hierarchy', revision);
      yield* event(input, 'CREATED', undefined, created, next);
      // The new Category's staff search entry is written in this same transaction.
      yield* writeProductCategoryStaffEntry(transaction, scope, staffRow(created), unavailable);
      return {
        _tag: 'created',
        category: record(created),
        changed: true,
        hierarchyRevision: next.hierarchyRevision,
      } as const;
    },
  );

  const renameCategory: CategoryPersistence['renameCategory'] = Effect.fn('CategoryPersistence.renameCategory')(
    function* renameCategory(input) {
      if (input.tenantId !== tenantId) {
        return { _tag: 'not_found', reason: tenantMismatchReason } as const;
      }
      const current = yield* findForChange(input.categoryId);
      const revision = yield* lock();
      if (current === undefined) {
        return { _tag: 'not_found', reason: categoryNotFoundReason } as const;
      }
      if (current.currentRevision !== input.expectedRevision) {
        return {
          _tag: 'revision_conflict',
          actualRevision: current.currentRevision,
          reason: revisionChangedReason,
        } as const;
      }
      if (current.lifecycleState !== 'ACTIVE') {
        return { _tag: 'lifecycle_conflict', reason: categoryRetiredReason } as const;
      }
      const position = input.position ?? current.position;
      const hidden = input.hidden ?? current.hidden;
      if (current.name === input.name && current.position === position && current.hidden === hidden) {
        return {
          _tag: 'renamed',
          category: record(current),
          changed: false,
          hierarchyRevision: revision.hierarchyRevision,
        } as const;
      }
      const [updated] = yield* query(
        transaction
          .update(productCategories)
          .set({
            currentRevision: current.currentRevision + 1,
            hidden,
            name: input.name,
            position,
            updatedAt: DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie)),
          })
          .where(and(eq(productCategories.tenantId, tenantId), eq(productCategories.categoryId, input.categoryId)))
          .returning(),
      );
      if (updated === undefined) {
        return yield* unavailable();
      }
      const next = yield* bump('hierarchy', revision);
      yield* event(input, current.name === input.name ? 'REVISED' : 'RENAMED', current, updated, next);
      // The new name reaches the Category's staff search entry in this same transaction.
      yield* writeProductCategoryStaffEntry(transaction, scope, staffRow(updated), unavailable);
      return {
        _tag: 'renamed',
        category: record(updated),
        changed: true,
        hierarchyRevision: next.hierarchyRevision,
      } as const;
    },
  );

  const moveCategory: CategoryPersistence['moveCategory'] = Effect.fn('CategoryPersistence.moveCategory')(
    function* moveCategory(input) {
      if (input.tenantId !== tenantId) {
        return { _tag: 'not_found', reason: tenantMismatchReason } as const;
      }
      const current = yield* findForChange(input.categoryId);
      const revision = yield* lock();
      if (current === undefined) {
        return { _tag: 'not_found', reason: categoryNotFoundReason } as const;
      }
      if (current.currentRevision !== input.expectedRevision) {
        return {
          _tag: 'revision_conflict',
          actualRevision: current.currentRevision,
          reason: revisionChangedReason,
        } as const;
      }
      if (current.lifecycleState !== 'ACTIVE') {
        return { _tag: 'lifecycle_conflict', reason: categoryRetiredReason } as const;
      }
      const hierarchy = yield* query(
        transaction.select().from(productCategories).where(eq(productCategories.tenantId, tenantId)),
      );
      const validation = validateCategoryMove(
        hierarchy.map(record),
        categoryRef(tenantId, input.categoryId),
        input.parentCategoryId === undefined ? undefined : categoryRef(tenantId, input.parentCategoryId),
      );
      if (!Schema.is(CategoryValidSchema)(validation)) {
        return Match.value(validation.reason).pipe(
          Match.when('CATEGORY_NOT_FOUND', () => ({ _tag: 'not_found', reason: categoryNotFoundReason }) as const),
          Match.when(
            'CATEGORY_RETIRED',
            () => ({ _tag: 'lifecycle_conflict', reason: categoryRetiredReason }) as const,
          ),
          Match.when('PARENT_RETIRED', () => ({ _tag: 'lifecycle_conflict', reason: 'Parent retired' }) as const),
          Match.when('PARENT_NOT_FOUND', () => ({ _tag: 'reference_conflict', reason: 'Parent not found' }) as const),
          Match.when('CROSS_TENANT_PARENT', () => ({ _tag: 'reference_conflict', reason: 'Foreign parent' }) as const),
          Match.when('SELF_PARENT', () => ({ _tag: 'hierarchy_conflict', reason: 'Self-parent cycle' }) as const),
          Match.when('CYCLE', () => ({ _tag: 'hierarchy_conflict', reason: 'Move would create a cycle' }) as const),
          Match.when(
            'INCONSISTENT_HIERARCHY',
            () => ({ _tag: 'hierarchy_conflict', reason: inconsistentHierarchyReason }) as const,
          ),
          Match.when(
            'DIRECT_CHILDREN_REMAIN',
            () => ({ _tag: 'hierarchy_conflict', reason: inconsistentHierarchyReason }) as const,
          ),
          Match.when(
            'DIRECT_ASSIGNMENTS_REMAIN',
            () => ({ _tag: 'hierarchy_conflict', reason: inconsistentHierarchyReason }) as const,
          ),
          Match.exhaustive,
        );
      }
      if (current.parentCategoryId === (input.parentCategoryId ?? null)) {
        return {
          _tag: 'moved',
          category: record(current),
          changed: false,
          hierarchyRevision: revision.hierarchyRevision,
        } as const;
      }
      const [updated] = yield* query(
        transaction
          .update(productCategories)
          .set({
            currentRevision: current.currentRevision + 1,
            parentCategoryId: input.parentCategoryId ?? null,
            updatedAt: DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie)),
          })
          .where(and(eq(productCategories.tenantId, tenantId), eq(productCategories.categoryId, input.categoryId)))
          .returning(),
      );
      if (updated === undefined) {
        return yield* unavailable();
      }
      const next = yield* bump('hierarchy', revision);
      yield* event(input, 'MOVED', current, updated, next);
      return {
        _tag: 'moved',
        category: record(updated),
        changed: true,
        hierarchyRevision: next.hierarchyRevision,
      } as const;
    },
  );

  const retireCategory: CategoryPersistence['retireCategory'] = Effect.fn('CategoryPersistence.retireCategory')(
    function* retireCategory(input) {
      if (input.tenantId !== tenantId) {
        return { _tag: 'not_found', reason: tenantMismatchReason } as const;
      }
      const current = yield* findForChange(input.categoryId);
      const revision = yield* lock();
      if (current === undefined) {
        return { _tag: 'not_found', reason: categoryNotFoundReason } as const;
      }
      if (current.currentRevision !== input.expectedRevision) {
        return {
          _tag: 'revision_conflict',
          actualRevision: current.currentRevision,
          reason: revisionChangedReason,
        } as const;
      }
      if (current.lifecycleState !== 'ACTIVE') {
        return { _tag: 'lifecycle_conflict', reason: categoryRetiredReason } as const;
      }
      const [child] = yield* query(
        transaction
          .select({ categoryId: productCategories.categoryId })
          .from(productCategories)
          .where(
            and(eq(productCategories.tenantId, tenantId), eq(productCategories.parentCategoryId, input.categoryId)),
          )
          .limit(1),
      );
      if (child !== undefined) {
        return { _tag: 'reference_conflict', reason: 'Category has children' } as const;
      }
      const [dependentAssignment] = yield* query(
        transaction
          .select({ productId: productCategoryAssignments.productId })
          .from(productCategoryAssignments)
          .where(
            and(
              eq(productCategoryAssignments.tenantId, tenantId),
              eq(productCategoryAssignments.categoryId, input.categoryId),
            ),
          )
          .limit(1),
      );
      if (dependentAssignment !== undefined) {
        return { _tag: 'reference_conflict', reason: 'Category has assignments' } as const;
      }
      const [updated] = yield* query(
        transaction
          .update(productCategories)
          .set({
            currentRevision: current.currentRevision + 1,
            lifecycleState: 'RETIRED',
            updatedAt: DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie)),
          })
          .where(and(eq(productCategories.tenantId, tenantId), eq(productCategories.categoryId, input.categoryId)))
          .returning(),
      );
      if (updated === undefined) {
        return yield* unavailable();
      }
      const next = yield* bump('hierarchy', revision);
      yield* event(input, 'RETIRED', current, updated, next);
      // A retired Category leaves staff search in this same transaction.
      yield* writeProductCategoryStaffEntry(transaction, scope, staffRow(updated), unavailable);
      return {
        _tag: 'retired',
        category: record(updated),
        changed: true,
        hierarchyRevision: next.hierarchyRevision,
      } as const;
    },
  );

  const reactivateCategory: CategoryPersistence['reactivateCategory'] = Effect.fn(
    'CategoryPersistence.reactivateCategory',
  )(function* reactivateCategory(input) {
    if (input.tenantId !== tenantId) {
      return { _tag: 'not_found', reason: tenantMismatchReason } as const;
    }
    const current = yield* findForChange(input.categoryId);
    const revision = yield* lock();
    if (current === undefined) {
      return { _tag: 'not_found', reason: categoryNotFoundReason } as const;
    }
    if (current.currentRevision !== input.expectedRevision) {
      return {
        _tag: 'revision_conflict',
        actualRevision: current.currentRevision,
        reason: revisionChangedReason,
      } as const;
    }
    if (current.lifecycleState === 'ACTIVE') {
      return {
        _tag: 'reactivated',
        category: record(current),
        changed: false,
        hierarchyRevision: revision.hierarchyRevision,
      } as const;
    }
    // An active Category never sits under a retired one, so the parent comes back first.
    if (!(yield* validParent(current.parentCategoryId ?? undefined))) {
      return { _tag: 'reference_conflict', reason: 'Parent is not active' } as const;
    }
    const [updated] = yield* query(
      transaction
        .update(productCategories)
        .set({
          currentRevision: current.currentRevision + 1,
          lifecycleState: 'ACTIVE',
          updatedAt: DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie)),
        })
        .where(and(eq(productCategories.tenantId, tenantId), eq(productCategories.categoryId, input.categoryId)))
        .returning(),
    );
    if (updated === undefined) {
      return yield* unavailable();
    }
    const next = yield* bump('hierarchy', revision);
    yield* event(input, 'REACTIVATED', current, updated, next);
    // The Category is listed in staff search again in this same transaction.
    yield* writeProductCategoryStaffEntry(transaction, scope, staffRow(updated), unavailable);
    return {
      _tag: 'reactivated',
      category: record(updated),
      changed: true,
      hierarchyRevision: next.hierarchyRevision,
    } as const;
  });

  /** Everything an assignment decides from before it takes the revision row, in one statement that locks nothing. */
  const findAssignmentTarget = Effect.fn('CategoryPersistence.findAssignmentTarget')(function* findAssignmentTarget({
    categoryId,
    productId,
  }: CategoryAssignmentInput) {
    const [target] = yield* query(
      transaction
        .select({
          assigned: productCategoryAssignments.productId,
          category: productCategories,
          product: products.productId,
          revisions: productCategoryHierarchyRevisions,
        })
        .from(productCategories)
        .leftJoin(products, and(eq(products.tenantId, productCategories.tenantId), eq(products.productId, productId)))
        .leftJoin(
          productCategoryAssignments,
          and(
            eq(productCategoryAssignments.tenantId, productCategories.tenantId),
            eq(productCategoryAssignments.productId, productId),
            eq(productCategoryAssignments.categoryId, productCategories.categoryId),
          ),
        )
        .leftJoin(
          productCategoryHierarchyRevisions,
          eq(productCategoryHierarchyRevisions.tenantId, productCategories.tenantId),
        )
        .where(and(eq(productCategories.tenantId, tenantId), eq(productCategories.categoryId, categoryId)))
        .limit(1),
    );
    return target;
  });
  const assignment = Effect.fn('CategoryPersistence.assignment')(function* assignment(
    kind: 'add' | 'remove',
    input: CategoryAssignmentInput,
  ) {
    if (input.tenantId !== tenantId) {
      return { _tag: 'not_found', reason: tenantMismatchReason } as const;
    }
    const target = yield* findAssignmentTarget(input);
    if (target === undefined) {
      return { _tag: 'not_found', reason: assignmentTargetNotFoundReason } as const;
    }
    const { assigned, product, revisions } = target;
    if (target.category.lifecycleState !== 'ACTIVE') {
      return { _tag: 'lifecycle_conflict', reason: categoryRetiredReason } as const;
    }
    if (product === null) {
      return { _tag: 'not_found', reason: assignmentTargetNotFoundReason } as const;
    }
    const unchanged = (assignmentRevision: number) =>
      ({
        _tag: 'unchanged',
        assignmentRevision,
        categoryRef: categoryRef(tenantId, input.categoryId),
        productRef: productRef(tenantId, input.productId),
      }) as const;
    if ((kind === 'add') === (assigned !== null)) {
      return unchanged(revisions?.assignmentRevision ?? 0);
    }
    const revision = yield* lock();
    // Another write may have changed the Category while this one waited; from here on none can.
    const category = yield* find(input.categoryId);
    if (category === undefined) {
      return { _tag: 'not_found', reason: assignmentTargetNotFoundReason } as const;
    }
    if (category.lifecycleState !== 'ACTIVE') {
      return { _tag: 'lifecycle_conflict', reason: categoryRetiredReason } as const;
    }
    const assignmentKey = { productId: productCategoryAssignments.productId };
    const written = yield* query(
      kind === 'add'
        ? transaction
            .insert(productCategoryAssignments)
            .values({
              assignedByActionInvocationId: input.actionInvocationId,
              assignedByPrincipalId: input.principalId,
              categoryId: input.categoryId,
              productId: input.productId,
              tenantId,
            })
            .onConflictDoNothing()
            .returning(assignmentKey)
        : transaction
            .delete(productCategoryAssignments)
            .where(
              and(
                eq(productCategoryAssignments.tenantId, tenantId),
                eq(productCategoryAssignments.productId, input.productId),
                eq(productCategoryAssignments.categoryId, input.categoryId),
              ),
            )
            .returning(assignmentKey),
    );
    // Another write did the same while this one waited for the revision row.
    if (written.length === 0) {
      return unchanged(revision.assignmentRevision);
    }
    const next = yield* bump('assignment', revision);
    yield* event(input, kind === 'add' ? 'ASSIGNED' : 'UNASSIGNED', category, category, next, input.productId);
    return {
      _tag: kind === 'add' ? 'added' : 'removed',
      assignmentRevision: next.assignmentRevision,
      categoryRef: categoryRef(tenantId, input.categoryId),
      productRef: productRef(tenantId, input.productId),
    } as const;
  });

  /** Adds and removes in one transaction until the direct assignments are exactly the named ones. */
  const setAssignments: CategoryPersistence['setAssignments'] = Effect.fn('CategoryPersistence.setAssignments')(
    function* setAssignments(input) {
      if (input.tenantId !== tenantId) {
        return { _tag: 'not_found', reason: tenantMismatchReason } as const;
      }
      const revision = yield* lock();
      const [product] = yield* query(
        transaction
          .select({ productId: products.productId })
          .from(products)
          .where(and(eq(products.tenantId, tenantId), eq(products.productId, input.productId)))
          .limit(1),
      );
      if (product === undefined) {
        return { _tag: 'not_found', reason: assignmentTargetNotFoundReason } as const;
      }
      const held = yield* query(
        transaction
          .select({ categoryId: productCategoryAssignments.categoryId })
          .from(productCategoryAssignments)
          .where(
            and(
              eq(productCategoryAssignments.tenantId, tenantId),
              eq(productCategoryAssignments.productId, input.productId),
            ),
          ),
      );
      const heldIds = new Set(held.map(({ categoryId }) => categoryId));
      const wantedIds = new Set(input.categoryIds);
      const added = input.categoryIds.filter((categoryId) => !heldIds.has(categoryId));
      const removed = [...heldIds].filter((categoryId) => !wantedIds.has(categoryId)).toSorted();
      // Every row is checked before the first write, so a refused statement changes nothing.
      const rows = yield* Effect.forEach([...added, ...removed], find, { concurrency: 1 });
      const found = rows.filter((row) => row !== undefined);
      if (found.length !== rows.length) {
        return { _tag: 'not_found', reason: assignmentTargetNotFoundReason } as const;
      }
      if (found.some((row) => row.lifecycleState !== 'ACTIVE')) {
        return { _tag: 'lifecycle_conflict', reason: categoryRetiredReason } as const;
      }
      const next = found.length === 0 ? revision : yield* bump('assignment', revision);
      yield* Effect.forEach(
        found,
        Effect.fn('CategoryPersistence.setAssignment')(function* setAssignment(category) {
          const adds = !heldIds.has(category.categoryId);
          yield* query(
            adds
              ? transaction.insert(productCategoryAssignments).values({
                  assignedByActionInvocationId: input.actionInvocationId,
                  assignedByPrincipalId: input.principalId,
                  categoryId: category.categoryId,
                  productId: input.productId,
                  tenantId,
                })
              : transaction
                  .delete(productCategoryAssignments)
                  .where(
                    and(
                      eq(productCategoryAssignments.tenantId, tenantId),
                      eq(productCategoryAssignments.productId, input.productId),
                      eq(productCategoryAssignments.categoryId, category.categoryId),
                    ),
                  ),
          );
          yield* event(input, adds ? 'ASSIGNED' : 'UNASSIGNED', category, category, next, input.productId);
        }),
        { concurrency: 1, discard: true },
      );
      return {
        _tag: 'set',
        added: added.map((categoryId) => categoryRef(tenantId, categoryId)),
        assignmentRevision: next.assignmentRevision,
        productRef: productRef(tenantId, input.productId),
        removed: removed.map((categoryId) => categoryRef(tenantId, categoryId)),
      } as const;
    },
  );

  return Effect.succeed({
    addAssignment: (input) => assignment('add', input),
    createCategory,
    moveCategory,
    reactivateCategory,
    removeAssignment: (input) => assignment('remove', input),
    renameCategory,
    retireCategory,
    setAssignments,
  });
};
