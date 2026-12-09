import type { OperationalScope } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { Context, Effect, Match } from 'effect';

import type { Product } from '../../shared/domain/product.ts';
import type { CatalogPersistence } from './catalog-persistence.ts';
import type { CategoryMutationOutcome, CategoryPersistence } from './category-persistence.ts';
import { CategoryPersistenceUnavailable } from './category-persistence.ts';
import { catalogProductCategoryStaffIndex, catalogProductStaffIndex } from './catalog-staff-index.ts';
import type { CatalogStaffIndexRecord, CatalogStaffIndexUnit } from './catalog-staff-index.ts';
import { CatalogPersistenceUnavailable } from './errors.ts';

/*
 * The Catalog persistence of the business transactions that change an indexed record: every
 * create, change, correction, retirement and reactivation of a Product, and every creation,
 * rename, move and retirement of a Product Category, also writes the record's staff entry through
 * the staff writer of the same transaction. An unchanged or refused outcome writes nothing; a
 * refused staff write (an unprovisioned corpus included) fails the owner's change, so the corpus
 * changes exactly in the commit that changes the record.
 */

const STAFF_WRITE_FAILED = 'The Catalog staff search entry was not written';

type CategoryRecord = Extract<CategoryMutationOutcome, { readonly category: unknown }>['category'];

/** The staff record of a Product: its name, description, lifecycle and revision. */
export const catalogProductStaffRecord = (product: Product): CatalogStaffIndexRecord => ({
  body: product.description ?? null,
  live: product.lifecycle !== 'RETIRED',
  resourceId: product.productRef.resourceId,
  title: product.name ?? null,
  version: product.revision,
});

/** The staff record of a Product Category: its name, lifecycle and revision. */
export const catalogProductCategoryStaffRecord = (category: CategoryRecord): CatalogStaffIndexRecord => ({
  body: null,
  live: category.lifecycle !== 'RETIRED',
  resourceId: category.categoryRef.resourceId,
  title: category.name,
  version: category.revision,
});

const productStaffWriteFailed = (cause: CoreSearchStaffWriteFailure): CatalogPersistenceUnavailable => {
  const failure = new CatalogPersistenceUnavailable({
    code: 'catalog_persistence_unavailable',
    reason: STAFF_WRITE_FAILED,
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

const categoryStaffWriteFailed = (cause: CoreSearchStaffWriteFailure): CategoryPersistenceUnavailable => {
  const failure = new CategoryPersistenceUnavailable({
    code: 'category_persistence_unavailable',
    reason: STAFF_WRITE_FAILED,
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

/**
 * The staff write of one changed record on the writer Core composes for the transaction, with the
 * writers composition provides; it needs nothing more than the owner's own change.
 */
const staffWrites = Effect.fn('CatalogStaffWrites.bind')(function* staffWrites(
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
) {
  const writers = yield* CoreSearchStaffWriters;
  return (unit: CatalogStaffIndexUnit, record: CatalogStaffIndexRecord) =>
    writers
      .forTransaction(transaction)
      .pipe(
        Effect.flatMap((writer) =>
          unit.write(record, scope).pipe(Effect.provideContext(Context.make(CoreSearchStaffWriter, writer))),
        ),
      );
});

/**
 * The Product persistence of one business transaction whose Product changes also write the
 * Product's staff entry in that transaction: a creation, a change, a correction, a retirement
 * (the entry leaves) and a reactivation (it returns).
 */
export const indexCatalogProductWrites = Effect.fn('CatalogStaffWrites.products')(function* indexCatalogProductWrites(
  persistence: CatalogPersistence,
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
) {
  const write = yield* staffWrites(transaction, scope);
  const index = (product: Product) =>
    write(catalogProductStaffIndex, catalogProductStaffRecord(product)).pipe(Effect.mapError(productStaffWriteFailed));
  const indexed: CatalogPersistence = {
    ...persistence,
    correct: (input) =>
      Effect.tap(persistence.correct(input), (outcome) =>
        Match.value(outcome).pipe(
          Match.tag('corrected', ({ changed, product }) => (changed ? index(product) : Effect.void)),
          Match.orElse(() => Effect.void),
        ),
      ),
    create: (input) =>
      Effect.tap(persistence.create(input), (outcome) =>
        Match.value(outcome).pipe(
          Match.tag('created', ({ product }) => index(product)),
          Match.orElse(() => Effect.void),
        ),
      ),
    reactivate: (input) =>
      Effect.tap(persistence.reactivate(input), (outcome) =>
        Match.value(outcome).pipe(
          Match.tag('reactivated', ({ product }) => index(product)),
          Match.orElse(() => Effect.void),
        ),
      ),
    retire: (input) =>
      Effect.tap(persistence.retire(input), (outcome) =>
        Match.value(outcome).pipe(
          Match.tag('retired', ({ product }) => index(product)),
          Match.orElse(() => Effect.void),
        ),
      ),
    update: (input) =>
      Effect.tap(persistence.update(input), (outcome) =>
        Match.value(outcome).pipe(
          Match.tag('updated', ({ changed, product }) => (changed ? index(product) : Effect.void)),
          Match.orElse(() => Effect.void),
        ),
      ),
  };
  return indexed;
});

/**
 * The Product Category persistence of one business transaction whose Category changes also write
 * the Category's staff entry in that transaction: a creation, a rename, a move and a retirement
 * (the entry leaves). Assignments of Products do not change a Category entry.
 */
export const indexCatalogProductCategoryWrites = Effect.fn('CatalogStaffWrites.categories')(
  function* indexCatalogProductCategoryWrites(
    persistence: CategoryPersistence,
    transaction: CoreSearchStaffWriterTransaction,
    scope: OperationalScope,
  ) {
    const write = yield* staffWrites(transaction, scope);
    const indexChanged = (outcome: CategoryMutationOutcome) =>
      'category' in outcome && outcome.changed
        ? write(catalogProductCategoryStaffIndex, catalogProductCategoryStaffRecord(outcome.category)).pipe(
            Effect.mapError(categoryStaffWriteFailed),
          )
        : Effect.void;
    const indexed: CategoryPersistence = {
      ...persistence,
      createCategory: (input) => Effect.tap(persistence.createCategory(input), indexChanged),
      moveCategory: (input) => Effect.tap(persistence.moveCategory(input), indexChanged),
      renameCategory: (input) => Effect.tap(persistence.renameCategory(input), indexChanged),
      retireCategory: (input) => Effect.tap(persistence.retireCategory(input), indexChanged),
    };
    return indexed;
  },
);
