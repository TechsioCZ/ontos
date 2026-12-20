import { CatalogCategorySourceRequestSchema } from '@app/catalog/api/catalog-category-source';
import { executeCatalogCategorySourceWithAuthorization } from '@app/catalog/api/catalog-category-source-client';
import { symmyCategorySourceRecordId } from '@app/shared-contracts/symmy';
import type { SymmyCategoryFacts, SymmyCategoryRows } from '@app/symmy-integration/symmy-internal-contracts';
import { Effect, Redacted, Schema } from 'effect';

import { symmyUnavailableProblem } from './contract.ts';
import type { SymmyIngressProblem } from './contract.ts';
import { acquireSymmyReadAssertion, mapSymmyOwnerReadProblem, requireRouteRead } from './source-read-projections.ts';
import type { SymmySourceReadScope } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';

const catalogModule = 'commerce.catalog';
const categorySourceRead = 'commerce.catalog.api.catalog-category-source';

type RequestIdentifier = Effect.Effect<string, typeof symmyUnavailableProblem>;
type HeldCategory = SymmyCategoryFacts['categories'][number];

export interface CategoryBatchFactsInput {
  readonly admission: SymmyIngressAdmission;
  /** The scope of the categories route: the issuer, namespace and source route its categories are created under. */
  readonly routeScope: SymmySourceReadScope;
  readonly rows: SymmyCategoryRows;
}

/** The source identity the categories of this route are created and read under. */
export const symmyCategorySource = (routeScope: SymmySourceReadScope) => ({
  issuerId: routeScope.issuerId,
  recordNamespace: routeScope.sourceNamespace,
  routeScope: routeScope.sourceRouteId ?? routeScope.routeId,
});

interface CategorySearch {
  readonly admission: SymmyIngressAdmission;
  readonly newRequestIdentifier: RequestIdentifier;
  readonly source: ReturnType<typeof symmyCategorySource>;
  readonly wanted: ReadonlySet<string>;
}

/** One page of the source's categories after the other, until all wanted ones are found or there are no more. */
const readPages = Effect.fn('SymmyCategoryBatch.pages')(function* readPages(
  search: CategorySearch,
  held: readonly HeldCategory[],
  afterRecordId?: string,
): Effect.fn.Return<readonly HeldCategory[], SymmyIngressProblem> {
  const { admission, newRequestIdentifier, source, wanted } = search;
  const query = { ...source, operation: 'LIST' };
  if (afterRecordId !== undefined) {
    Object.assign(query, { afterRecordId });
  }
  const request = yield* Schema.decodeUnknownEffect(CatalogCategorySourceRequestSchema)(query).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
  );
  const assertion = yield* acquireSymmyReadAssertion(admission, 'catalog');
  const page = yield* executeCatalogCategorySourceWithAuthorization(
    request,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  if (page.operation !== 'LIST') {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const found = [...held, ...page.categories.filter(({ recordId }) => wanted.has(recordId))];
  return page.nextAfterRecordId === undefined || found.length >= wanted.size
    ? found
    : yield* readPages(search, found, page.nextAfterRecordId);
});

/** Reads what Catalog holds for the categories the rows and their parents name. */
export const readSymmyCategoryFacts = Effect.fn('SymmyCategoryBatch.facts')(function* categoryFacts(
  input: CategoryBatchFactsInput,
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<SymmyCategoryFacts, SymmyIngressProblem> {
  const { admission, routeScope, rows } = input;
  yield* requireRouteRead(routeScope, catalogModule, categorySourceRead);
  const source = symmyCategorySource(routeScope);
  const wanted = new Set(
    rows.flatMap(({ categoryId, parentId }) =>
      parentId === undefined
        ? [symmyCategorySourceRecordId(categoryId)]
        : [symmyCategorySourceRecordId(categoryId), symmyCategorySourceRecordId(parentId)],
    ),
  );
  const categories = yield* readPages({ admission, newRequestIdentifier, source, wanted }, []);
  return { ...source, categories };
});

/**
 * What a categories submit sends the owner admission. A key the route already admitted is answered from its saved
 * job, so nothing is read from any owner for it.
 */
export const symmyCategorySubmitSource = Effect.fn('SymmyCategoryBatch.submitSource')(function* submitSource(
  input: Omit<CategoryBatchFactsInput, 'routeScope'> & {
    readonly route: SymmySourceReadScope & { readonly replayIdempotencyDigest?: string | undefined };
  },
  newRequestIdentifier: RequestIdentifier,
) {
  const { admission, route, rows } = input;
  return {
    categories: rows,
    categoryFacts:
      route.replayIdempotencyDigest === undefined
        ? yield* readSymmyCategoryFacts({ admission, routeScope: route, rows }, newRequestIdentifier)
        : { ...symmyCategorySource(route), categories: [] },
  };
});
