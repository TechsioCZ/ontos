import { randomUUID } from 'node:crypto';

import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { writeTestTenantScopes } from '@app/core-runtime/testing/tenant-access';
import { symmyCategorySourceRecordId } from '@app/shared-contracts/symmy';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { expect, it } from 'effect-rstest';
import { Effect, Layer, Schema } from 'effect';
import { FetchHttpClient, HttpBody } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { prepareEnrolledSymmyTenant } from './support/symmy-c14-enrolled-tenant.mts';
import type { EnrolledSymmyTenantScopeInput } from './support/symmy-c14-enrolled-tenant.mts';

/*
 * `POST /categories/batch` through the real Shell, the operator's route enrollment command, the real Symmy and
 * Catalog owners and the Symmy worker: the tree is created with parents before children, a changed parent moves a
 * category, the hidden flag and the position are kept as sent, a row whose parent is unknown is refused alone, and a
 * resend changes nothing.
 */

const catalogModule = 'commerce.catalog';
const sourceIssuer = 'INTERNAL_C14_CATEGORIES_ERP';
const sourceNamespace = 'INTERNAL_C14_CATEGORIES';
const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);
/** A category as Catalog holds it; a root category has no parent record. */
const StoredCategoriesSchema = Schema.Array(
  Schema.Struct({
    hidden: Schema.Boolean,
    lifecycle_state: Schema.String,
    name: Schema.String,
    parent: Schema.String,
    position: Schema.Int,
    record_id: Schema.String,
    revision: Schema.Int,
    updated_at: Schema.String,
  }),
);
/** What the job poll says of each submitted category, in request order. */
const JobItemsSchema = Schema.Array(
  Schema.Struct({ effects: Schema.Array(Schema.Struct({ status: Schema.String })), outcome: Schema.String }),
);
/** The access scopes and Ready fences Core's Tenant bootstrap writes. */
const initializeScopes = ({ admin, legalEntityId, principalId, tenantId }: EnrolledSymmyTenantScopeInput) =>
  testCoreDatabase.pipe(
    Effect.provideService(PgClient.PgClient, admin),
    Effect.flatMap((core) => writeTestTenantScopes(core, { legalEntityIds: [legalEntityId], principalId, tenantId })),
  );

const fasteners = { categoryId: 'C-10', name: 'Spojovací materiál', position: 1 };
const internal = { categoryId: 'C-20', name: 'Interní sortiment', position: 5 };
const screws = { categoryId: 'C-30', name: 'Šrouby', parentId: fasteners.categoryId, position: 2 };
const orphan = { categoryId: 'C-40', name: 'Sirotek', parentId: 'C-MISSING' };
/** The child is sent before its parent, one category is hidden, and one names a parent nobody sent. */
const tree = [screws, fasteners, { ...internal, hidden: true }, orphan];
const movedScrews = { ...screws, name: 'Šrouby a vruty', parentId: internal.categoryId, position: 7 };
const root = '';
const storedCategory = (
  category: { readonly categoryId: string; readonly name: string; readonly position: number },
  placement: { readonly hidden: boolean; readonly parent: string },
) => ({
  ...placement,
  lifecycle_state: 'ACTIVE',
  name: category.name,
  position: category.position,
  record_id: symmyCategorySourceRecordId(category.categoryId),
});
const factsOf = (rows: typeof StoredCategoriesSchema.Type) =>
  rows.map(({ hidden, lifecycle_state, name, parent, position, record_id }) => ({
    hidden,
    lifecycle_state,
    name,
    parent,
    position,
    record_id,
  }));
const accepted = (status: string) => ['accepted', status];
const changed = accepted('accepted_change');
const unchanged = accepted('accepted_no_change');
const partial = 'completed_partial';

it.live(
  'INTERNAL_C14 the ERP category tree is created, moved and hidden in Catalog as sent, an orphan is refused alone and a resend changes nothing',
  () =>
    Effect.scoped(
      Effect.gen(function* categoryTree() {
        const tenant = yield* prepareEnrolledSymmyTenant({
          initializeScopes,
          integrationWorkloads: [
            'integration.symmy-admit',
            'integration.symmy-poll',
            'commerce.catalog.symmy-product-import',
            'commerce.catalog.symmy-product-read',
          ],
          ownerApps: ['symmy-integration', 'catalog', 'pricing', 'commerce-market-catalog'],
        });
        const { admin, client, headers, shell, tenantId } = tenant;
        const routeId = randomUUID();
        const policy = { policyId: 'INTERNAL_C14_CATEGORIES', revision: 'v1' };
        const environment = yield* tenant.environmentFor([{ ...policy, routeId }]);
        expect(
          yield* tenant.enroll(environment, {
            configuration: {
              items: [
                {
                  effects: [
                    'commerce.catalog.create-product-category',
                    'commerce.catalog.rename-product-category',
                    'commerce.catalog.move-product-category',
                    'commerce.catalog.reactivate-product-category',
                    'commerce.catalog.api.catalog-category-source',
                  ].map((entrypointKey, index) => ({
                    effectKey: `enrolled-${index}`,
                    operation: { entrypointKey, moduleId: catalogModule, schemaVersion: '1' },
                  })),
                  itemKey: 'category',
                  source: {
                    entityKind: 'CATEGORY',
                    issuerId: sourceIssuer,
                    sourceNamespace,
                    sourceRecordId: 'enrollment-category',
                  },
                },
              ],
            },
            legalEntityId: tenant.legalEntityId,
            lifecyclePolicy: policy,
            mappingVersion: 'INTERNAL_C14_CATEGORY_MAP_V1',
            routeId,
            routeKey: 'categoriesBatch',
            routeRevision: 'INTERNAL_C14_CATEGORY_ROUTE_V1',
          }),
        ).toBe('enrolled');
        yield* tenant.startOwners(environment, [
          ['catalog', '/catalog-api'],
          ['symmy-integration', '/symmy-integration-api'],
        ]);
        yield* tenant.startWorker(environment);

        const stored = admin`select c.name, c.position, c.hidden, c.lifecycle_state, c.current_revision as revision,
            c.updated_at::text as updated_at, s.record_id, coalesce(ps.record_id, ${root}) as parent
          from catalog.product_categories c
          join catalog.catalog_category_source_correlations s on s.tenant_id=c.tenant_id and s.category_id=c.category_id
          left join catalog.catalog_category_source_correlations ps
            on ps.tenant_id=c.tenant_id and ps.category_id=c.parent_category_id
          where c.tenant_id=${tenantId} and s.issuer_id=${sourceIssuer} and s.record_namespace=${sourceNamespace}
          order by s.record_id`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(StoredCategoriesSchema)));
        const submit = Effect.fn('SymmyC14Categories.submit')(function* submit(
          idempotencyKey: string,
          categories: readonly Schema.Json[],
        ) {
          const job = yield* tenant.submitJob('categories/batch', idempotencyKey, { categories });
          const items = yield* Schema.decodeUnknownEffect(JobItemsSchema)(job.items ?? []);
          return {
            answers: items.map(({ effects, outcome }) => [outcome, ...effects.map(({ status }) => status)]),
            jobId: job.jobId,
            status: job.status,
          };
        });

        const created = yield* submit('INTERNAL_C14_CATEGORIES_1', tree);
        expect(created.status).toBe(partial);
        expect(created.answers.slice(0, 3)).toEqual([changed, changed, changed]);
        expect(created.answers[3]?.[0]).toBe('not_accepted');
        const afterCreate = yield* stored;
        expect(factsOf(afterCreate)).toEqual([
          storedCategory(fasteners, { hidden: false, parent: root }),
          storedCategory(internal, { hidden: true, parent: root }),
          storedCategory(screws, { hidden: false, parent: symmyCategorySourceRecordId(fasteners.categoryId) }),
        ]);

        // The same tree again, under its key and under a new one: every category is answered as unchanged, and no
        // row, revision or change time moves.
        expect(yield* submit('INTERNAL_C14_CATEGORIES_1', tree)).toEqual(created);
        const resent = yield* submit('INTERNAL_C14_CATEGORIES_2', tree);
        expect(resent.status).toBe(partial);
        expect(resent.answers.slice(0, 3)).toEqual([unchanged, unchanged, unchanged]);
        expect(resent.answers[3]?.[0]).toBe('not_accepted');
        expect(yield* stored).toEqual(afterCreate);

        // A changed parent is a move; the name, position and hidden flag are overwritten, and a flag no longer sent
        // is reset.
        const moved = yield* submit('INTERNAL_C14_CATEGORIES_3', [
          { ...fasteners, hidden: true },
          internal,
          movedScrews,
        ]);
        expect(moved.status).toBe('completed_all');
        expect(factsOf(yield* stored)).toEqual([
          storedCategory(fasteners, { hidden: true, parent: root }),
          storedCategory(internal, { hidden: false, parent: root }),
          storedCategory(movedScrews, { hidden: false, parent: symmyCategorySourceRecordId(internal.categoryId) }),
        ]);

        // The body rules: a replay key is required and two rows may not name one category.
        const url = `${shell.baseUrl}/api/symmy/v1/categories/batch`;
        const withoutKey = yield* client.post(url, { body: yield* HttpBody.json({ categories: tree }), headers });
        expect(withoutKey.status).toBe(400);
        const duplicate = yield* client.post(url, {
          body: yield* HttpBody.json({ categories: [fasteners, fasteners] }),
          headers: { ...headers, 'idempotency-key': 'INTERNAL_C14_CATEGORIES_DUPLICATE' },
        });
        expect(duplicate.status).toBe(400);
      }),
    ).pipe(Effect.provide(services)),
  480_000,
);
