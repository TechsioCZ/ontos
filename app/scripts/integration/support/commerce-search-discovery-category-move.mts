import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  executeAddProductCategoryAssignmentWithAuthorization,
  executeCreateProductCategoryWithAuthorization,
  executeGovernDiscoveryAuthorityWithAuthorization,
  executeMoveProductCategoryWithAuthorization,
  executeRenameProductCategoryWithAuthorization,
} from '@app/catalog/api/client';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import type { Statement } from 'effect/sql';

import { StorefrontProductSearchResultsSchema } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { AddProductCategoryAssignmentResultSchema } from '../../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { CreateProductCategoryResultSchema } from '../../../verticals/catalog/shared/actions/create-product-category.ts';
import { GovernDiscoveryAuthorityResultSchema } from '../../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { MoveProductCategoryResultSchema } from '../../../verticals/catalog/shared/actions/move-product-category.ts';
import { RenameProductCategoryResultSchema } from '../../../verticals/catalog/shared/actions/rename-product-category.ts';
import { observeCatalogProductCategoryChangedWorker } from '../../../verticals/commerce-search/src/workers/observe-catalog-product-category-changed.worker.ts';
import { runDiscoveryOwnerAction } from './commerce-search-discovery-owner-facts.mts';

/**
 * E2 #1684 and G2 #1698 through the real Catalog Category Actions and the real Search Category notice worker, with
 * no Product edit and no governed projection request after the baseline.
 *
 * A published Czech Product P is directly assigned only to the child Category C under root A; root B is empty.
 * E2: the customer filter is SUBTREE, so A finds P although P is not directly in A. Catalog then moves C under B.
 * Only Catalog's MOVED notice tells Search: afterwards B finds P, A finds nothing, and the Category counts of C's
 * listing name B instead of A. G2: Catalog renames C. Only its RENAMED notice tells Search; the shared change rebuilds
 * the lane, and every hit, total and count Guests see stays exactly as after the move.
 */
const locale = 'cs-CZ';
const reason = 'D26 E2/G2 Category move and rename';
const evidenceRefs = ['fixture:d26-category-move:1'] as const;
const catalogModuleId = 'commerce.catalog';
const categoryType = 'commerce.catalog.product-category';
const names = {
  child: 'Čajové konvice',
  first: 'Kuchyňské doplňky',
  renamed: 'Konvice na čaj',
  second: 'Dárkové sady',
} as const;
const { descriptor } = observeCatalogProductCategoryChangedWorker;
const requestActionKey = 'commerce.search.request-search-projection-work';

interface CatalogAccess {
  readonly compositionRevision: string;
  readonly ownerBaseUrl: (appId: 'catalog') => string | URL;
  readonly signBuyer: (audience: 'catalog', legalEntity: false) => Effect.Effect<Redacted.Redacted, Error>;
  readonly tenantId: string;
}
interface Input {
  readonly access: CatalogAccess;
  readonly admin: Statement.Constructor;
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
  readonly legalEntityId: string;
  /** A published Czech Product Guests see, directly assigned to no Category yet. */
  readonly productId: string;
  /** Its Current Czech name. */
  readonly productName: string;
}
interface Reconciled {
  readonly expectedCatalogBasis: CatalogSearchBasis;
  readonly projectionRevision: string;
  readonly requestId: string;
}
interface Controls<CycleError, BasisError, ReconcileError, R> {
  readonly cycle: (
    requestId: string,
    expectedCatalogBasis: CatalogSearchBasis,
    acknowledged: Effect.Effect<boolean, Error>,
  ) => Effect.Effect<{ readonly projectionRevision: string }, CycleError, R>;
  readonly observeBasis: Effect.Effect<CatalogSearchBasis, BasisError, R>;
  readonly reconcile: Effect.Effect<Reconciled, ReconcileError, R>;
}
type Category = (typeof CreateProductCategoryResultSchema.Type)['category'];
type CategoryRef = Category['categoryRef'];
interface Tree {
  readonly child: Category;
  readonly first: Category;
  readonly second: Category;
}

const failure = (detail: string) => new Error(`D26 Category move: ${detail}`);

const catalogAction = <A, I, E>(
  access: CatalogAccess,
  action: Parameters<typeof runDiscoveryOwnerAction>[0],
  schema: Schema.Codec<A, I>,
  invoke: (
    header: string,
    correlation: string,
    options: {
      readonly baseUrl: string | URL;
      readonly compositionRevision: string;
      readonly idempotencyKey: string;
    },
  ) => Effect.Effect<unknown, E>,
) =>
  Effect.gen(function* runCatalogAction() {
    const authorization = yield* access
      .signBuyer('catalog', false)
      .pipe(Effect.mapError(() => failure(`${action} authorization unavailable`)));
    return yield* runDiscoveryOwnerAction(
      action,
      schema,
      invoke(Redacted.value(authorization), randomUUID(), {
        baseUrl: access.ownerBaseUrl('catalog'),
        compositionRevision: access.compositionRevision,
        idempotencyKey: randomUUID(),
      }),
    );
  });

const sameCategory = (left: CategoryRef | undefined, right: CategoryRef) =>
  left !== undefined && left.resourceId === right.resourceId && left.tenantId === right.tenantId;

/** Two roots and one child under the first, every one a Guest facet; P is directly assigned only to the child. */
const seedTree = Effect.fnUntraced(function* seedTree(input: Input) {
  const { access } = input;
  const { tenantId } = access;
  let hierarchyRevision = 0;
  const create = (name: string, parentRef?: CategoryRef) =>
    Effect.gen(function* createCategory() {
      const created = yield* catalogAction(
        access,
        'create-product-category',
        CreateProductCategoryResultSchema,
        (...args) =>
          executeCreateProductCategoryWithAuthorization(
            parentRef === undefined ? { name, reason } : { name, parentRef, reason },
            ...args,
          ),
      );
      const { category } = created;
      if (
        !created.changed ||
        created.hierarchyRevision <= hierarchyRevision ||
        category.categoryRef.tenantId !== tenantId ||
        category.lifecycle !== 'ACTIVE' ||
        category.revision !== 1 ||
        category.name !== name ||
        (parentRef === undefined ? category.parentRef !== undefined : !sameCategory(category.parentRef, parentRef))
      ) {
        return yield* Effect.fail(failure(`unexpected receipt creating "${name}"`));
      }
      ({ hierarchyRevision } = created);
      return category;
    });
  const first = yield* create(names.first);
  const second = yield* create(names.second);
  const child = yield* create(names.child, first.categoryRef);
  const productRef = {
    moduleId: catalogModuleId,
    resourceId: input.productId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  } as const;
  const assignment = yield* catalogAction(
    access,
    'add-product-category-assignment',
    AddProductCategoryAssignmentResultSchema,
    (...args) =>
      executeAddProductCategoryAssignmentWithAuthorization(
        { categoryRef: child.categoryRef, productRef, reason },
        ...args,
      ),
  );
  if (
    !assignment.changed ||
    assignment.productRef.resourceId !== input.productId ||
    assignment.productRef.tenantId !== tenantId ||
    !sameCategory(assignment.categoryRef, child.categoryRef)
  ) {
    return yield* Effect.fail(failure('unexpected receipt assigning the Product to the child Category'));
  }
  // Only identity FACET grants: the Categories filter and count, but name no hit and match no text.
  const effectiveFrom = yield* DateTime.now;
  const facet = ({ categoryRef: { resourceId } }: Category) =>
    ({
      decision: {
        effectiveFrom,
        revision: 1,
        state: 'GRANTED',
        target: {
          field: 'CATEGORY_IDENTITY',
          resourceId,
          resourceType: categoryType,
          scope: 'B2C_GUEST_DISCOVERY',
          tenantId,
        },
        use: 'FACET',
      },
      evidenceRefs,
      expectedRevision: 0,
      kind: 'FIELD_GRANT',
    }) as const;
  const changes = [facet(first), facet(second), facet(child)] as const;
  const granted = yield* catalogAction(
    access,
    'govern-discovery-authority',
    GovernDiscoveryAuthorityResultSchema,
    (...args) => executeGovernDiscoveryAuthorityWithAuthorization({ changes, reason }, ...args),
  );
  if (
    granted.changes.length !== changes.length ||
    granted.changes.some(({ kind, revision }) => kind !== 'FIELD_GRANT' || revision !== 1)
  ) {
    return yield* Effect.fail(failure('unexpected receipt granting the Category facets'));
  }
  return { child, first, hierarchyRevision, second };
});

const decodeResults = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResultsSchema), {
  onExcessProperty: 'error',
});
type Results = typeof StorefrontProductSearchResultsSchema.Type;

/** One Guest Product listing narrowed to one Category: a browse with facets, or the Product's name as the query. */
const ask = Effect.fnUntraced(function* ask(input: Input, categoryId: string, query: string | null) {
  const filters = { categoryIds: [categoryId] };
  const request = query === null ? { facets: true, filters, limit: 24, locale } : { filters, limit: 24, locale, query };
  const label = `${query === null ? 'browse' : 'query'} of ${categoryId}`;
  const response = yield* HttpBody.json(request).pipe(
    Effect.flatMap((body) =>
      HttpClient.post(`${input.d24BaseUrl}/storefront/v1/product-searches`, {
        body,
        headers: {
          authorization: `Bearer ${Redacted.value(input.bearer)}`,
          'ontos-channel': 'B2C',
          'x-correlation-id': randomUUID(),
        },
      }),
    ),
    Effect.withTracerEnabled(false),
    Effect.mapError(() => failure(`${label} transport failure`)),
  );
  const text = yield* response.text.pipe(Effect.mapError(() => failure(`${label} unreadable`)));
  const results = decodeResults(text);
  if (
    response.status !== 200 ||
    response.headers['cache-control'] !== 'no-store' ||
    response.headers['content-type']?.split(';')[0] !== 'application/json' ||
    Option.isNone(results)
  ) {
    return yield* Effect.fail(failure(`${label} answered HTTP ${response.status}`));
  }
  return results.value;
});

/** The counts this answer gives the scenario's own Categories. Search omits a value with no Product. */
const categoryCounts = (results: Results, tree: Tree) => {
  const own = new Set([tree.first, tree.second, tree.child].map(({ categoryRef }) => categoryRef.resourceId));
  const counts: [string, number][] = [];
  if (results.facets?.state !== 'ready') {
    return null;
  }
  for (const facet of results.facets.items) {
    if (facet.kind === 'values' && facet.key.kind === 'category') {
      for (const { count, value } of facet.values) {
        if (value.kind === 'category' && own.has(value.categoryId)) {
          counts.push([value.categoryId, count]);
        }
      }
    }
  }
  return counts.toSorted(([left], [right]) => left.localeCompare(right));
};

interface Answer {
  readonly counts: readonly (readonly [string, number])[] | null;
  readonly items: readonly Pick<Results['items'][number], 'matches' | 'name' | 'productId'>[];
  readonly nextCursor: string | undefined;
  readonly total: number | undefined;
}
interface Answers {
  readonly browse: Readonly<Record<keyof Tree, Answer>>;
  readonly query: Readonly<Record<keyof Tree, Answer>>;
}

const toAnswer = (results: Results, counts: Answer['counts']): Answer => ({
  counts,
  items: results.items.map(({ matches, name, productId }) => ({ matches, name, productId })),
  nextCursor: results.nextCursor,
  total: results.total,
});

/** Both listings of one Category: the browse with its counts, and the Product's name as the query. */
const observeCategory = Effect.fnUntraced(function* observeCategory(input: Input, tree: Tree, role: keyof Tree) {
  const categoryId = tree[role].categoryRef.resourceId;
  const browsed = yield* ask(input, categoryId, null);
  const queried = yield* ask(input, categoryId, input.productName);
  return { browse: toAnswer(browsed, categoryCounts(browsed, tree)), query: toAnswer(queried, null) };
});

/** What Guests see for each Category: hits with names and their matches, the total and the Category counts. */
const observe = Effect.fnUntraced(function* observe(input: Input, tree: Tree) {
  const first = yield* observeCategory(input, tree, 'first');
  const second = yield* observeCategory(input, tree, 'second');
  const child = yield* observeCategory(input, tree, 'child');
  return {
    browse: { child: child.browse, first: first.browse, second: second.browse },
    query: { child: child.query, first: first.query, second: second.query },
  } satisfies Answers;
});

/**
 * The answers Guests must get while C hangs under `parent`: SUBTREE finds P under `parent` and C, never under
 * `other`, and C's listing counts P once for C and once for `parent`.
 */
const isEmptyAnswer = ({ items, nextCursor, total }: Answer) =>
  items.length === 0 && total === 0 && nextCursor === undefined;

const verifyTree = (answers: Answers, input: Input, tree: Tree, parent: 'first' | 'second', stage: string) =>
  Effect.gen(function* verify() {
    const other = parent === 'first' ? 'second' : 'first';
    const expectedCounts = [tree[parent], tree.child]
      .map(({ categoryRef }): [string, number] => [categoryRef.resourceId, 1])
      .toSorted(([left], [right]) => left.localeCompare(right));
    const found = (answer: Answer, browse: boolean) => {
      const [item, extra] = answer.items;
      return (
        item?.productId === input.productId &&
        item.name === input.productName &&
        (browse ? item.matches.length === 0 : item.matches.length > 0) &&
        extra === undefined &&
        answer.total === 1 &&
        answer.nextCursor === undefined &&
        (!browse || isDeepStrictEqual(answer.counts, expectedCounts))
      );
    };
    for (const [label, ok] of [
      [`browse of ${parent}`, found(answers.browse[parent], true)],
      [`query of ${parent}`, found(answers.query[parent], false)],
      ['browse of child', found(answers.browse.child, true)],
      ['query of child', found(answers.query.child, false)],
      [`browse of ${other}`, isEmptyAnswer(answers.browse[other])],
      [`query of ${other}`, isEmptyAnswer(answers.query[other])],
    ] as const) {
      if (!ok) {
        return yield* Effect.fail(failure(`${stage}: Guests get the wrong ${label} Category`));
      }
    }
    return answers;
  });

const noticeRows = (input: Input, categoryId: string, changeKind: 'MOVED' | 'RENAMED') =>
  input.admin<{
    readonly delivery_id: string;
    readonly revision: number;
    readonly status: string;
    readonly succeeded: number;
  }>`
    select d.outbox_delivery_id::text as delivery_id, d.status, (m.payload_json->>'revision')::int as revision,
      (select count(*)::int from core.outbox_attempts a
        where a.outbox_delivery_id = d.outbox_delivery_id and a.finished_at is not null and a.error_message is null
      ) as succeeded
    from core.outbox_messages m
    join core.outbox_deliveries d on d.outbox_message_id = m.outbox_message_id
    where m.tenant_id = ${input.access.tenantId} and m.producer_module_key = ${descriptor.producerModuleKey}
      and m.topic = ${descriptor.topic} and m.matched_at is not null
      and m.payload_json->'categoryRef'->>'resourceId' = ${categoryId}
      and m.payload_json->>'changeKind' = ${changeKind}
      and d.worker_key = ${descriptor.workerKey} and d.consumer_module_key = ${descriptor.consumerModuleKey}
  `.pipe(Effect.mapError(() => failure('Category notice deliveries unreadable')));

const governedRequests = (input: Input) =>
  input.admin<{ readonly requests: number }>`
    select count(*)::int as requests from core.action_invocations
    where tenant_id = ${input.access.tenantId} and legal_entity_id = ${input.legalEntityId}
      and action_key = ${requestActionKey}
  `.pipe(
    Effect.map((rows) => rows[0]?.requests ?? -1),
    Effect.mapError(() => failure('governed requests unreadable')),
  );

/**
 * Core matches Catalog's notice to the Search worker asynchronously (the Shell matcher runs every second). Wait for
 * the one delivery, still waiting for the stopped worker; then run the worker until it acknowledged that delivery
 * and serves the Catalog basis that includes the change.
 */
const publishNotice = Effect.fnUntraced(function* publishNotice<CycleError, BasisError, ReconcileError, R>(
  input: Input,
  controls: Controls<CycleError, BasisError, ReconcileError, R>,
  previous: { readonly basis: CatalogSearchBasis; readonly projectionRevision: string; readonly requestId: string },
  change: { readonly categoryId: string; readonly hierarchyRevision: number; readonly kind: 'MOVED' | 'RENAMED' },
) {
  const rows = yield* noticeRows(input, change.categoryId, change.kind).pipe(
    Effect.tap((found) => (found.length > 0 ? Effect.void : Effect.sleep('200 millis'))),
    Effect.repeat({ until: (found) => found.length > 0 }),
    Effect.timeoutOrElse({ duration: '30 seconds', orElse: () => Effect.succeed([]) }),
  );
  const [notice, extra] = rows;
  if (
    notice === undefined ||
    extra !== undefined ||
    notice.revision !== change.hierarchyRevision ||
    notice.status !== 'pending' ||
    notice.succeeded !== 0
  ) {
    return yield* Effect.fail(failure(`the ${change.kind} notice was not waiting for the Search notice worker`));
  }
  const basis = yield* controls.observeBasis;
  if (BigInt(basis.sourceEpoch) <= BigInt(previous.basis.sourceEpoch)) {
    return yield* Effect.fail(failure(`Catalog did not advance its search basis for ${change.kind}`));
  }
  const acknowledged = noticeRows(input, change.categoryId, change.kind).pipe(
    Effect.map((settled) =>
      settled.some((row) => row.delivery_id === notice.delivery_id && row.status === 'done' && row.succeeded === 1),
    ),
  );
  const { projectionRevision } = yield* controls.cycle(previous.requestId, basis, acknowledged);
  if (projectionRevision === previous.projectionRevision) {
    return yield* Effect.fail(failure(`Search kept serving the lane from before ${change.kind}`));
  }
  return { basis, projectionRevision, requestId: previous.requestId };
});

export const runDiscoveryCategoryMove = Effect.fnUntraced(function* runDiscoveryCategoryMove<
  CycleError,
  BasisError,
  ReconcileError,
  R,
>(input: Input, controls: Controls<CycleError, BasisError, ReconcileError, R>) {
  const seeded = yield* seedTree(input);
  const { child, second } = seeded;
  const tree: Tree = { child, first: seeded.first, second };
  const baseline = yield* controls.reconcile;
  // E2: the parent filter finds the Product that is directly assigned only to its child.
  yield* verifyTree(yield* observe(input, tree), input, tree, 'first', 'before the move');
  const requests = yield* governedRequests(input);
  const moved = yield* catalogAction(
    input.access,
    'move-product-category',
    MoveProductCategoryResultSchema,
    (...args) =>
      executeMoveProductCategoryWithAuthorization(
        { categoryRef: child.categoryRef, expectedRevision: child.revision, parentRef: second.categoryRef, reason },
        ...args,
      ),
  );
  if (
    !moved.changed ||
    moved.hierarchyRevision <= seeded.hierarchyRevision ||
    moved.category.revision !== child.revision + 1 ||
    moved.category.name !== names.child ||
    !sameCategory(moved.category.parentRef, second.categoryRef)
  ) {
    return yield* Effect.fail(failure('Catalog did not move the child Category'));
  }
  const afterMove = yield* publishNotice(
    input,
    controls,
    { ...baseline, basis: baseline.expectedCatalogBasis },
    { categoryId: child.categoryRef.resourceId, hierarchyRevision: moved.hierarchyRevision, kind: 'MOVED' },
  );
  // The old ancestor no longer finds the Product, the new one does, and the child's counts follow the hierarchy.
  const movedAnswers = yield* observe(input, tree);
  yield* verifyTree(movedAnswers, input, tree, 'second', 'after the move');
  // G2: a rename is a shared change. Search rebuilds the lane from Current Catalog and loses nothing on the way.
  const renamed = yield* catalogAction(
    input.access,
    'rename-product-category',
    RenameProductCategoryResultSchema,
    (...args) =>
      executeRenameProductCategoryWithAuthorization(
        { categoryRef: child.categoryRef, expectedRevision: moved.category.revision, name: names.renamed, reason },
        ...args,
      ),
  );
  if (
    !renamed.changed ||
    renamed.hierarchyRevision <= moved.hierarchyRevision ||
    renamed.category.revision !== moved.category.revision + 1 ||
    renamed.category.name !== names.renamed ||
    !sameCategory(renamed.category.parentRef, second.categoryRef)
  ) {
    return yield* Effect.fail(failure('Catalog did not rename the child Category'));
  }
  yield* publishNotice(input, controls, afterMove, {
    categoryId: child.categoryRef.resourceId,
    hierarchyRevision: renamed.hierarchyRevision,
    kind: 'RENAMED',
  });
  const renamedAnswers = yield* observe(input, tree);
  yield* verifyTree(renamedAnswers, input, tree, 'second', 'after the rename');
  if (!isDeepStrictEqual(renamedAnswers, movedAnswers)) {
    return yield* Effect.fail(failure('the rename changed a hit, a total or a count Guests see'));
  }
  if ((yield* governedRequests(input)) !== requests) {
    return yield* Effect.fail(failure('a Category notice created a governed projection request'));
  }
  return { renamedAnswers, tree };
});
