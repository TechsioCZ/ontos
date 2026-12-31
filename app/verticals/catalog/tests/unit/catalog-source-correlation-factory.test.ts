import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { getTableColumns } from 'drizzle-orm';
import { Layer, Effect, Schema, Struct } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { CreateProductPayloadSchema, CreateProductResultSchema } from '../../shared/actions/create-product.ts';
import { readCatalogSourceProductPage } from '../../src/api/catalog-source-product-page.read.ts';
import { readCatalogSourceProducts } from '../../src/api/catalog-source-products.read.ts';
import {
  catalogResultSnapshots,
  catalogSourceCorrelations,
  productLocalizedFactRevisions,
  productLocalizedFacts,
} from '../../src/database/schema.ts';
import { localizedFactsReadsForScope } from '../../src/persistence/localized-facts-reads.ts';
import { localizedProductFactsPersistenceForScope } from '../../src/persistence/localized-product-facts-persistence.ts';
import {
  catalogSourceCorrelationForScope,
  catalogSourceProductPageForScope,
} from '../../src/persistence/catalog-source-correlation.ts';
import { catalogProductCreateFingerprint } from '../../src/persistence/catalog-source-product-intent.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const productId = '33333333-3333-4333-8333-333333333333';
const variantId = '44444444-4444-4444-8444-444444444444';
const invocationId = '55555555-5555-4555-8555-555555555555';
const recordedAt = '2026-11-23T00:00:00.000Z';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '66666666-6666-4666-8666-666666666666',
    authContextRef: 'api-key:fixture-source-page',
    authMethod: 'api_key',
    principalId,
    tenantId,
  }),
  correlationId: 'fixture-source-page',
};
const source = { issuerId: 'symmy-akros', recordNamespace: 'akros-erp', routeScope: 'fixture-route' };
const enrollment = defineDatabaseIdentityEnrollment([]);
const installScopeSql =
  "select current_user::text as role, set_config('ontos.tenant_id', $1, true) as tenant_id, set_config('ontos.legal_entity_id', $2, true) as legal_entity_id";

const withSourceTransaction = <A, E, R>(
  execute: Parameters<typeof makeTestDatabase>[0],
  use: (transaction: ScopedTransactionExecutor) => Effect.Effect<A, E, R>,
) =>
  makeTestDatabase((statement, params) => {
    if (/^(?:BEGIN|COMMIT|ROLLBACK)$/u.test(statement)) {
      return Effect.succeed([]);
    }
    if (statement === installScopeSql) {
      expect(params).toEqual([tenantId, '']);
      return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: tenantId }]);
    }
    return execute(statement, params);
  }).pipe(
    Effect.flatMap((database) =>
      database.transaction((transaction) =>
        installOperationalScope(transaction, scope, enrollment).pipe(Effect.flatMap(use)),
      ),
    ),
  );

// The scripted client converts rows to positional values, just like a native SELECT.
const tableRow = <Row extends object>(columns: readonly (keyof NoInfer<Row> & string)[], row: Row) =>
  Object.fromEntries(columns.map((key) => [key, row[key]]));

const readUnseenPage = (offset: number) => (transaction: ScopedTransactionExecutor) =>
  Effect.flatMap(catalogSourceProductPageForScope(transaction, scope), (services) =>
    readCatalogSourceProductPage({ ...source, limit: 1, offset, search: 'unseen' }, services),
  );

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('constructs the real source page services and returns an unseen search without product hydration', () =>
    Effect.gen(function* test() {
      const phases: string[] = [];
      const answer: Parameters<typeof withSourceTransaction>[0] = (statement) => {
        if (statement.startsWith('select count(*)')) {
          phases.push('total');
          return Effect.succeed([{ total: 3 }]);
        }
        if (statement.includes('(count(*) over ())::int')) {
          phases.push('page');
          // Only the few continued records rule a record out, never the whole SKU history.
          expect(statement).toContain('"previous_source_variant_id" is not null');
          return Effect.succeed([]);
        }
        return Effect.die('Unexpected source page query');
      };
      const read = (offset: number) => withSourceTransaction(answer, readUnseenPage(offset));
      expect(yield* read(0)).toEqual({ count: 0, items: [] });
      expect(phases).toEqual(['page']);
      // A page past the end has no row to carry the total, which is then read alone.
      expect(yield* read(5)).toEqual({ count: 3, items: [] });
      expect(phases).toEqual(['page', 'page', 'total']);
    }),
  );
});

const testScenario = Effect.gen(function* test() {
  const productRef = {
    moduleId: 'commerce.catalog',
    resourceId: productId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  };
  const result = yield* Schema.decodeUnknownEffect(CreateProductResultSchema)({
    product: {
      catalogReady: false,
      createdAt: recordedAt,
      description: 'Original description',
      lifecycle: 'DRAFT',
      name: 'Original',
      productRef,
      revision: 1,
      updatedAt: recordedAt,
      variants: [
        {
          lifecycle: 'WORK_IN_PROGRESS',
          productRef,
          variantId,
          variantRef: {
            moduleId: 'commerce.catalog',
            resourceId: variantId,
            resourceType: 'commerce.catalog.variant',
            tenantId,
          },
        },
      ],
    },
    variantId,
  });
  const original = yield* Schema.decodeUnknownEffect(CreateProductPayloadSchema)({
    description: 'Original description',
    name: 'Original',
    sourceCorrelation: { ...source, mappingRevision: 'v1', recordId: 'record-1' },
  });
  const intentFingerprint = yield* catalogProductCreateFingerprint(original);
  const encodedResult = yield* Schema.encodeEffect(CreateProductResultSchema)(result);
  const recovered = yield* withSourceTransaction(
    (statement) => {
      if (statement.includes('catalog_source_correlations')) {
        return Effect.succeed([
          tableRow(Struct.keys(getTableColumns(catalogSourceCorrelations)), {
            ...source,
            actingPrincipalId: principalId,
            actionInvocationId: invocationId,
            entityKind: 'PRODUCT',
            intentFingerprint,
            mappingRevision: 'v1',
            productId,
            recordedAt,
            recordId: 'record-1',
            tenantId,
            variantId,
          }),
        ]);
      }
      if (statement.includes('catalog_result_snapshots')) {
        return Effect.succeed([
          tableRow(Struct.keys(getTableColumns(catalogResultSnapshots)), {
            actingPrincipalId: principalId,
            actionInvocationId: invocationId,
            actionKey: 'commerce.catalog.create-product',
            encodedResult,
            recordedAt,
            schemaVersion: 1,
            tenantId,
          }),
        ]);
      }
      return Effect.die('Unexpected source recovery query');
    },
    (transaction) =>
      catalogSourceCorrelationForScope(transaction, scope).recoverProduct({
        ...original,
        description: 'Changed description',
        name: 'Changed',
      }),
  );
  expect(recovered).toEqual({ ...result, businessOriginalCreateInvocationId: invocationId });

  const locale = 'cs-CZ';
  const evidenceRefs = ['symmy-product:fixture-source-record'];
  const reason = 'Symmy product import';
  const initialInvocationId = '77777777-7777-4777-8777-777777777777';
  const changedInvocationId = '88888888-8888-4888-8888-888888888888';
  const commands = [
    { actionInvocationId: initialInvocationId, name: 'Původní zobrazovaný název', revision: 1 },
    { actionInvocationId: changedInvocationId, name: 'Změněný název ABRA', revision: 2 },
  ];
  let current: typeof productLocalizedFacts.$inferSelect | undefined;
  const revisions: (typeof productLocalizedFactRevisions.$inferSelect)[] = [];
  const writes: string[] = [];
  yield* withSourceTransaction(
    (statement, params) => {
      if (statement.includes('from "catalog"."products"')) {
        // The mutation locks the owner; the localized read only checks its existence.
        if (statement.startsWith('select "description", "lifecycle_state", "name"')) {
          // The Product's staff search entry is rewritten from the Product as the change left it.
          return Effect.succeed([{ description: null, lifecycleState: 'DRAFT', name: null, productId, revision: 1 }]);
        }
        return Effect.succeed(
          statement.startsWith('select "lifecycle_state"')
            ? [{ lifecycleState: 'DRAFT', productId }]
            : [{ id: productId }],
        );
      }
      if (statement.startsWith('select "description", "locale", "name", "product_id", "current_revision", "state"')) {
        return Effect.succeed(
          current === undefined
            ? []
            : [
                {
                  description: current.description,
                  locale: current.locale,
                  name: current.name,
                  productId: current.productId,
                  revision: current.currentRevision,
                  state: current.state,
                },
              ],
        );
      }
      if (statement.startsWith('select') && statement.includes('"product_localized_facts"')) {
        if (statement.startsWith('select "description", "locale", "name", "product_id" from')) {
          return Effect.succeed(
            current === undefined
              ? []
              : [
                  {
                    description: current.description,
                    locale: current.locale,
                    name: current.name,
                    productId: current.productId,
                  },
                ],
          );
        }
        return Effect.succeed(
          current === undefined ? [] : [tableRow(Struct.keys(getTableColumns(productLocalizedFacts)), current)],
        );
      }
      if (statement.startsWith('select') && statement.includes('"product_localized_fact_revisions"')) {
        const matching = revisions.filter((row) =>
          statement.includes('"action_invocation_id" =')
            ? params.includes(row.actionInvocationId)
            : params.includes(row.revision),
        );
        return Effect.succeed(
          matching.map((row) => tableRow(Struct.keys(getTableColumns(productLocalizedFactRevisions)), row)),
        );
      }
      const command = commands[revisions.length];
      if (command === undefined) {
        return Effect.die(`Unexpected source text query: ${statement}`);
      }
      const fact = {
        description: null,
        locale,
        name: command.name,
        productId,
        shortDescription: null,
        state: 'SET',
        tenantId,
      };
      if (
        statement.startsWith('insert into "catalog"."product_localized_facts"') ||
        statement.startsWith('update "catalog"."product_localized_facts"')
      ) {
        expect(params).toEqual(expect.arrayContaining([tenantId, productId, locale, command.name, command.revision]));
        current = { ...fact, currentRevision: command.revision, updatedAt: new Date(recordedAt) };
        writes.push('current');
        return Effect.succeed([]);
      }
      if (statement.startsWith('insert into "catalog"."product_localized_fact_revisions"')) {
        expect(params).toEqual(
          expect.arrayContaining([
            tenantId,
            productId,
            locale,
            command.name,
            command.revision,
            command.actionInvocationId,
            principalId,
            reason,
          ]),
        );
        revisions.push({
          ...fact,
          actingPrincipalId: principalId,
          actionInvocationId: command.actionInvocationId,
          evidenceRefs,
          reason,
          recordedAt: new Date(recordedAt),
          revision: command.revision,
        });
        writes.push('revision');
        return Effect.succeed([]);
      }
      return Effect.die(`Unexpected source text query: ${statement}`);
    },
    (transaction) =>
      Effect.gen(function* localizedUpdates() {
        const persistence = localizedProductFactsPersistenceForScope(transaction, scope);
        const reads = localizedFactsReadsForScope(transaction, scope);
        const pageServices = yield* catalogSourceProductPageForScope(transaction, scope);
        const row = {
          ...source,
          actingPrincipalId: principalId,
          actionInvocationId: invocationId,
          entityKind: 'PRODUCT',
          intentFingerprint,
          mappingRevision: 'v1',
          productId,
          recordedAt: new Date(recordedAt),
          recordId: 'record-1',
          tenantId,
          variantId,
        };
        const lookup = readCatalogSourceProducts(
          { ...source, entityKind: 'PRODUCT', locale, operation: 'LOOKUP', recordId: row.recordId },
          {
            currentProduct: reads.currentProduct,
            currentVariant: reads.currentVariant,
            products: () => Effect.succeed(new Map([[productId, result.product]])),
            rows: () => Effect.succeed([row]),
            variants: () => Effect.succeed([]),
          },
        );
        const page = readCatalogSourceProductPage(
          { ...source, limit: 1, offset: 0 },
          {
            ...pageServices,
            currentProducts: () => Effect.succeed(new Map([[productId, result.product]])),
            page: () => Effect.succeed({ rows: [row], total: 1 }),
            variantNames: () => Effect.succeed([]),
            variants: () => Effect.succeed([]),
            variantSkus: () => Effect.succeed([]),
          },
        );
        expect((yield* lookup).items[0]?.localized).toEqual({ revision: 0 });
        expect((yield* page).items[0]?.localizedNames).toEqual([]);
        for (const command of commands) {
          const input: Parameters<typeof persistence.changeProduct>[0] = {
            actionInvocationId: command.actionInvocationId,
            evidenceRefs,
            expectedRevision: command.revision - 1,
            locale,
            principalId,
            productRef: result.product.productRef,
            reason,
            value: { facts: { name: command.name }, kind: 'SET' },
          };
          expect(yield* persistence.changeProduct(input)).toEqual({ kind: 'CHANGED', revision: command.revision });
          const readback = yield* lookup;
          expect(readback.items[0]?.localized).toEqual({ name: command.name, revision: command.revision });
          expect(readback.items[0]?.product.name).toBe('Original');
          expect(readback.items[0]?.originalActionInvocationId).toBe(invocationId);
          const sourcePage = yield* page;
          expect(sourcePage.items[0]?.localizedNames).toEqual([{ locale, name: command.name }]);
          expect(sourcePage.items[0]?.product.name).toBe('Original');
          const writesBeforeReplay = writes.length;
          expect(yield* persistence.changeProduct(input)).toEqual({ kind: 'REPLAYED', revision: command.revision });
          expect(writes).toHaveLength(writesBeforeReplay);
          expect((yield* page).items[0]?.localizedNames).toEqual([{ locale, name: command.name }]);
        }
        const stale = yield* persistence.changeProduct({
          actionInvocationId: '99999999-9999-4999-8999-999999999999',
          evidenceRefs,
          expectedRevision: 1,
          locale,
          principalId,
          productRef: result.product.productRef,
          reason,
          value: { facts: { name: 'Stará konkurenční změna' }, kind: 'SET' },
        });
        expect(stale).toEqual({ actualRevision: 2, kind: 'STALE' });
        expect(revisions.map(({ name, revision }) => ({ name, revision }))).toEqual(
          commands.map(({ name, revision }) => ({ name, revision })),
        );
        expect(writes).toEqual(['current', 'revision', 'current', 'revision']);
      }),
  );
});

it.layer(Layer.mergeAll(NodeCrypto.layer, UnrecordedStaffWritersLive))((suite) => {
  suite.effect('keeps the source create immutable while Czech localized facts change and exact writes replay', () =>
    testScenario.pipe(withStandInDatabaseClock),
  );
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect(
    'selects only the requested source parents for the page, and reads all their variant bindings once',
    () =>
      Effect.gen(function* targetedPage() {
        const record = 'variant:variantId:123';
        const second = '33333333-3333-4333-8333-333333333334';
        let statements = 0;
        yield* withSourceTransaction(
          (statement, params) => {
            statements += 1;
            if (statements === 1) {
              expect(statement).toContain('in (select');
              expect(params).toEqual(
                expect.arrayContaining([
                  tenantId,
                  source.issuerId,
                  source.routeScope,
                  source.recordNamespace,
                  'PRODUCT',
                  'VARIANT',
                  record,
                ]),
              );
              // The page, the requested keys and the paged rows are each qualified by the whole source scope.
              expect(params.filter((value) => value === tenantId)).toHaveLength(3);
              expect(params.filter((value) => value === source.issuerId)).toHaveLength(3);
              return Effect.succeed([]);
            }
            expect(params).toEqual([
              tenantId,
              source.issuerId,
              source.routeScope,
              source.recordNamespace,
              'VARIANT',
              productId,
              second,
            ]);
            return Effect.succeed([]);
          },
          (transaction) =>
            Effect.gen(function* scoped() {
              const services = yield* catalogSourceProductPageForScope(transaction, scope);
              const request = { ...source, limit: 100, offset: 0, sourceRecordIds: [record] };
              expect(yield* readCatalogSourceProductPage(request, services)).toEqual({ count: 0, items: [] });
              yield* services.variants(request, [productId, second]);
            }),
        );
        expect(statements).toBe(2);
      }),
  );
});
