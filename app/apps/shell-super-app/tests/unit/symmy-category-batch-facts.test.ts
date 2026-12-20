import {
  CatalogCategorySourceRequestSchema,
  CatalogCategorySourceResponseSchema,
} from '@app/catalog/api/catalog-category-source';
import { SymmyCategoryRowsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { Effect, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { readSymmyCategoryFacts } from '../../api/symmy/category-batch-facts.ts';
import type { SymmySourceReadScope } from '../../api/symmy/source-read-projections.ts';
import type { SymmyIngressAdmission } from '../../api/symmy/transport.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const routeId = '33333333-3333-4333-8333-333333333333';
const revision = 'a'.repeat(64);
const read = 'commerce.catalog.api.catalog-category-source';
const scope = (operations: readonly string[]): SymmySourceReadScope => ({
  allowedOwnerOperations: operations.map((entrypointKey) => ({
    entrypointKey,
    moduleId: 'commerce.catalog',
    schemaVersion: '1',
  })),
  issuerId: 'erp',
  mappingVersion: 'v1',
  routeId,
  routeRevision: 'r1',
  sourceNamespace: 'abra',
  tenantId,
});
const category = (recordId: string, suffix: number) => ({
  categoryRef: {
    moduleId: 'commerce.catalog',
    resourceId: `22222222-2222-4222-8222-${String(suffix).padStart(12, '0')}`,
    resourceType: 'commerce.catalog.product-category',
    tenantId,
  },
  hidden: false,
  lifecycle: 'ACTIVE',
  name: recordId,
  position: 0,
  recordId,
  revision: 1,
});
const assertion = (audience: string) => ({
  apiBaseUrl: `/shell-super-app-api/module-api/${audience}/release/${audience}-api`,
  assertion: Redacted.make('test-assertion'),
  compositionRevision: revision,
});
const admission: SymmyIngressAdmission = {
  ...assertion('symmy-integration'),
  acquireOwnerAssertion: ({ audience }) => Effect.succeed(assertion(audience)),
};
const rows = Schema.decodeUnknownSync(SymmyCategoryRowsSchema)([
  { categoryId: 'child', name: 'Child', parentId: 'parent' },
  { categoryId: 'new', name: 'New' },
]);

/** Catalog holds the parent on the first page and the child on the second; nothing holds `new`. */
const harness = () => {
  const requests: (typeof CatalogCategorySourceRequestSchema.Type)[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const query = Schema.decodeUnknownSync(CatalogCategorySourceRequestSchema)(await request.json());
    requests.push(query);
    const first = query.operation === 'LIST' && query.afterRecordId === undefined;
    const page = first
      ? { categories: [category('category:other', 1), category('category:parent', 2)], next: 'category:parent' }
      : { categories: [category('category:child', 3)], next: null };
    const answer = { categories: page.categories, hierarchyRevision: 1, operation: 'LIST' };
    if (page.next !== null) {
      Object.assign(answer, { nextAfterRecordId: page.next });
    }
    return Response.json(
      Schema.encodeSync(CatalogCategorySourceResponseSchema)(
        Schema.decodeUnknownSync(CatalogCategorySourceResponseSchema)(answer),
      ),
    );
  };
  const facts = (routeScope: SymmySourceReadScope) =>
    readSymmyCategoryFacts({ admission, routeScope, rows }, Effect.succeed('request-id')).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  return { facts, requests };
};

describe('public Symmy category facts', () => {
  it.effect('reads every page under the route source and keeps only the categories the rows name', () =>
    Effect.gen(function* readsCategories() {
      const h = harness();
      const facts = yield* h.facts(scope([read]));
      expect(facts).toMatchObject({ issuerId: 'erp', recordNamespace: 'abra', routeScope: routeId });
      expect(facts.categories.map(({ recordId }) => recordId)).toEqual(['category:parent', 'category:child']);
      expect(h.requests).toEqual([
        { issuerId: 'erp', operation: 'LIST', recordNamespace: 'abra', routeScope: routeId },
        {
          afterRecordId: 'category:parent',
          issuerId: 'erp',
          operation: 'LIST',
          recordNamespace: 'abra',
          routeScope: routeId,
        },
      ]);
    }),
  );

  it.effect('refuses a route that does not enroll the category source read before any owner call', () =>
    Effect.gen(function* refusesRoute() {
      const h = harness();
      expect(yield* Effect.flip(h.facts(scope([])))).toMatchObject({ status: 403 });
      expect(h.requests).toEqual([]);
    }),
  );
});
