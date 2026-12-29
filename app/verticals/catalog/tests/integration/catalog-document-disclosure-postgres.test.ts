import { CatalogDocumentDisclosureRequestSchema } from '@app/catalog-customer-product-contracts/catalog-document-disclosure';
import {
  DATABASE_POOLS,
  loadDatabaseConnectionPair,
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
} from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { ConfigProvider, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { runCatalogDocumentDisclosure } from '../../src/api/catalog-document-disclosure.read.ts';
import { catalogMediaAssignments, catalogMediaAssignmentSets, products } from '../../src/database/schema.ts';
import { CatalogDocumentAssetCheck } from '../../src/integrations/core-media-document-bytes.ts';
import { catalogDocumentDisclosureReadsForScope } from '../../src/persistence/catalog-document-reads.ts';

/**
 * [#1791] Catalog's REAL document disclosure over REAL Catalog assignments on native PostgreSQL. The substitutes are
 * the asking module (its sealed worker identity is made here) and Core Media's answer about the asset, whose real answer
 * is proven in the Shell's `core-media-e2e-document-download`. The Communications half runs against the same public
 * contract in `communications/tests/integration/catalog-document-owner`.
 */

const LINK_BASE = 'https://shell.example.test/api';
const REVISION = 'a'.repeat(64);
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

const sealedHandoffScope = (tenantId: string) =>
  Effect.gen(function* seal() {
    const workload = yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: yield* nextId,
      bindingIncarnation: yield* nextId,
      declarationKey: 'commerce.catalog.catalog-document-disclosure.read',
      entrypointKey: 'commerce.catalog.api.catalog-document-disclosure',
      jobKey: 'internal-1791-disclosure',
      legalEntityScope: 'optional',
      originalOwnerBindingIncarnation: yield* nextId,
      originalPrincipalId: yield* nextId,
      originalWorkloadBindingIncarnation: yield* nextId,
      originalWorkloadKey: 'communications.core.request-source',
      runReference: yield* nextId,
      schemaVersion: '2',
      sourceAppId: 'communications',
      sourceBuildMarker: 'internal-test-source',
      sourceMode: 'worker',
      workerKey: 'communications.core.prepare-message-handoff',
      workloadKey: 'commerce.catalog.communications-document-disclosure',
    });
    const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authContextRef: 'job:internal-1791-disclosure:run:1',
      authMethod: 'system',
      principalId: yield* nextId,
      tenantId,
    });
    return trustVerifiedGatewayPrincipalContext(
      // sealed together: the seal is on the object itself, so nothing can be added to it afterwards
      { ...principal, correlationId: 'catalog-document-owner-test' },
      REVISION,
      { assertion: Redacted.make('test-only-redeemed-token'), audience: 'catalog' },
      undefined,
      workload,
    );
  });

/** The Catalog tables as the runtime role sees them, each program in one scoped Core transaction of the Tenant. */
const makeWorld = Effect.fn('CatalogDocumentDisclosureTest.world')(function* world() {
  const connections = yield* loadDatabaseConnectionPair();
  const { executor } = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const tenantId = yield* nextId;
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:internal-1791-disclosure:run:1',
    authMethod: 'system',
    principalId: yield* nextId,
    tenantId,
  });
  const database = {
    inTenant: <Value, Failure, Requirements>(
      _tenantId: string,
      program: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
    ) =>
      executor.transaction(
        Effect.fn('CatalogDocumentDisclosureTest.inTenant')(function* inTenant(transaction) {
          return yield* program(
            yield* installOperationalScope(
              transaction,
              { ...principal, correlationId: 'catalog-disclosure-test' },
              defineDatabaseIdentityEnrollment([]),
            ),
          );
        }),
      ),
  };
  return { database, tenantId };
});
type World = Effect.Success<ReturnType<typeof makeWorld>>;

/** One Catalog product with one document assignment of one asset. */
const seedAssignment = Effect.fn('CatalogDocumentDisclosureTest.seed')(function* seed(world: World) {
  const { database, tenantId } = world;
  const [assetId, assignmentId, assignmentSetId, productId] = yield* Effect.all([nextId, nextId, nextId, nextId]);
  yield* database.inTenant(tenantId, (transaction) =>
    Effect.gen(function* insert() {
      yield* transaction.insert(products).values({
        createdByActionInvocationId: yield* nextId,
        createdByPrincipalId: yield* nextId,
        productId,
        tenantId,
      });
      yield* transaction
        .insert(catalogMediaAssignmentSets)
        .values({ assignmentSetId, currentRevision: 1, productId, tenantId });
      yield* transaction.insert(catalogMediaAssignments).values({
        assignmentId,
        assignmentSetId,
        currentRevision: 1,
        ownerModuleId: 'core.media',
        ownerResourceId: assetId,
        ownerResourceType: 'core.media.asset',
        ownerTenantId: tenantId,
        position: 1,
        purpose: 'manual',
        resourceKind: 'DOCUMENT',
        state: 'ACTIVE',
        tenantId,
      });
    }),
  );
  const change = (values: Partial<typeof catalogMediaAssignments.$inferInsert>) =>
    database.inTenant(tenantId, (transaction) =>
      transaction
        .update(catalogMediaAssignments)
        // Catalog changes an assignment only as its next revision
        .set({ currentRevision: 2, ...values })
        .where(eq(catalogMediaAssignments.assignmentId, assignmentId)),
    );
  return { assetId, assignmentId, change };
});

/** One question of the asking module, answered by the real decision with Core Media saying `readable`. */
const ask = Effect.fn('CatalogDocumentDisclosureTest.ask')(function* ask(
  world: World,
  assignmentId: string,
  readable: boolean,
) {
  const scope = yield* sealedHandoffScope(world.tenantId);
  const asked: (readonly [string, string])[] = [];
  const standIn = makeExecutionStandIn(
    {},
    {
      answers: {},
      operationAt: DateTime.makeUnsafe('2026-12-10T00:00:00.000Z'),
      services: () => ({
        assignment: (id: string) =>
          world.database
            .inTenant(world.tenantId, (transaction) =>
              catalogDocumentDisclosureReadsForScope(transaction, scope).assignment(id),
            )
            .pipe(Effect.orDie),
      }),
    },
  );
  const request = yield* Schema.decodeUnknownEffect(CatalogDocumentDisclosureRequestSchema)({
    attemptId: 'attempt-1',
    documentRef: {
      moduleId: 'commerce.catalog',
      resourceId: assignmentId,
      resourceType: 'commerce.catalog.document-assignment',
      tenantId: world.tenantId,
    },
    recipientRef: {
      moduleId: 'commerce.customer-context',
      resourceId: 'customer-1',
      resourceType: 'commerce.customer-context.customer',
      tenantId: world.tenantId,
    },
  });
  const { result } = yield* runCatalogDocumentDisclosure(request, {
    access: {},
    call: standIn.call,
    execution: {
      compositionRevision: REVISION,
      identity: RequestExecutionSchema.make({ via: 'person' }),
      operationKey: 'commerce.catalog.api.catalog-document-disclosure',
      owningModuleKey: 'commerce.catalog',
    },
    readKey: 'commerce.catalog.api.catalog-document-disclosure',
    scope,
    transaction: standIn.transaction,
  }).pipe(
    Effect.provideService(CatalogDocumentAssetCheck, ({ documentRef, mediaAssetRef }) => {
      asked.push([documentRef.resourceId, mediaAssetRef.resourceId]);
      return Effect.succeed(readable);
    }),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ ONTOS_DOCUMENT_LINK_BASE_URL: LINK_BASE }),
    ),
  );
  return { asked, result };
});

const linkOf = (assetId: string) => `${LINK_BASE}/core/media/assets/${assetId}/content`;

it.layer(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, FetchHttpClient.layer), { excludeTestServices: true })(
  (suite) => {
    suite.effect('approves the asset its own assignment holds now, and nothing for a removed or unreadable one', () =>
      Effect.gen(function* realAssignments() {
        const world = yield* makeWorld();
        const { assetId, assignmentId, change } = yield* seedAssignment(world);

        const approved = yield* ask(world, assignmentId, true);
        expect(approved.result).toMatchObject({
          assetRef: { resourceId: assetId, tenantId: world.tenantId },
          link: linkOf(assetId),
          status: 'APPROVED',
        });
        expect(approved.asked).toEqual([[assignmentId, assetId]]);
        expect((yield* ask(world, assignmentId, false)).result).toEqual({ status: 'MEDIA_UNAVAILABLE' });
        expect((yield* ask(world, yield* nextId, true)).result).toEqual({ status: 'FORBIDDEN' });

        const replacement = yield* nextId;
        yield* change({ ownerResourceId: replacement });
        expect((yield* ask(world, assignmentId, true)).result).toMatchObject({ link: linkOf(replacement) });

        // the next revision of the same assignment again
        yield* change({ currentRevision: 3, state: 'REMOVED' });
        const removed = yield* ask(world, assignmentId, true);
        expect(removed.result).toEqual({ status: 'FORBIDDEN' });
        expect(removed.asked).toEqual([]);
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make)),
    );
  },
);
