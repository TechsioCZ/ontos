import { storedApprovalEvidence } from '../support/order-approval-gateway-state.ts';
import { hashOrderIdentity } from '../../src/services/order-commitment-persistence.ts';
import { DATABASE_POOLS, loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import { CORE_SEARCH_STAFF_NO_EPOCH, CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { commitmentAttempts, committedOrders, consumptionObligations } from '../../src/db/schema.ts';
import { orderStaffIndexUnit } from '../../src/search/order.staff-index.ts';
import { writeOrderStaffEntry } from '../../src/services/order-staff-index.service.ts';
import { commerceOrderManifest } from '../../vertical.manifest.ts';

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);

/*
 * The Order unit of the OntOS Search staff corpus on native PostgreSQL: Core's staff store (its definer routines) and
 * the Order tables in one database, every Order write as the runtime role in a company-scoped transaction. The commit
 * stores the Order rows the way the Order commit does (Order, consumption obligation, the attempt COMMITTED) and writes
 * its staff entry in that transaction: the entry is served as soon as the commit is, a rolled-back commit leaves no
 * entry, and completing the consumption moves the entry to its next version in its own commit. The Order commit Action
 * itself needs the genuine Pricing, Tax and approval proofs of a full storefront journey, which no native fixture
 * issues; these rows are exactly what it stores.
 */

const registrations = projectOntosStaffSearchRegistrations(commerceOrderManifest) ?? [];
const staffWritersLive = CoreSearchStaffWritersLive({
  registrations,
  writerModuleKey: orderStaffIndexUnit.writerModuleKey,
});
const services = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer);
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

/** The tenant-wide scope of a unit's epoch change (a first build). */
const tenantScopeOf = (tenantId: string, principalId: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:order-staff-search-postgres:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'order-staff-search-postgres',
});

/** One served staff row of an Order: its exact codes, whether it is in the company, keyed by the Order and live. */
const ServedSchema = Schema.Struct({
  codes: Schema.String,
  inCompany: Schema.String,
  keyedByOrder: Schema.String,
  live: Schema.String,
  version: Schema.String,
});

type RawTransaction = Parameters<
  Parameters<Effect.Success<ReturnType<typeof makeCoreDatabase>>['executor']['transaction']>[0]
>[0];

class RolledBack extends Schema.TaggedError<RolledBack>()('RolledBack', {}) {}

const makeOrderDatabase = Effect.fn('OrderStaffSearchPostgres.database')(function* orderDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const tenantId = yield* nextId;
  const legalEntityId = yield* nextId;
  const principalId = yield* nextId;
  const slug = `order-staff-${tenantId}`;
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
        values (${tenantId}::uuid, ${slug}, 'Order staff search', 'active', 'cs')`,
  );
  yield* owner.executor.execute(
    sql`insert into core.legal_entities
          (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
        values (${legalEntityId}::uuid, ${tenantId}::uuid, 'Prodejce s.r.o.', 'CZ', ${legalEntityId}, 'active')`,
  );
  // What Core does when Commerce Order is activated: the Tenant's corpus and the Order unit.
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, {
      moduleKey: orderStaffIndexUnit.moduleId,
      registrations,
      tenantId,
    }),
  );
  /** One runtime-role transaction in `scope`; it commits when `work` succeeds and rolls back otherwise. */
  const inScope = <Value, Failure>(
    scope: OperationalScope,
    work: (
      transaction: ScopedTransactionExecutor,
      raw: RawTransaction,
    ) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
  ) =>
    runtime.executor
      .transaction((raw: RawTransaction) =>
        installOperationalScope(raw, scope, ENROLLMENT).pipe(
          Effect.orDie,
          Effect.flatMap((transaction) => work(transaction, raw)),
        ),
      )
      .pipe(Effect.provide(staffWritersLive));
  const tenant = tenantScopeOf(tenantId, principalId);
  const company: OperationalScope = { ...tenant, legalEntityId };
  const served = (orderId: string) =>
    owner.executor
      .execute(
        sql`select v.live::text as live, v.version::text as version,
                   (e.record_key = v.resource_id)::text as "keyedByOrder",
                   (e.legal_entity_id = ${legalEntityId}::uuid)::text as "inCompany",
                   coalesce((select string_agg(c.code_value, ',' order by c.code_value)
                               from core.search_structured_codes c
                              where c.tenant_id = e.tenant_id and c.scope_id = e.scope_id
                                and c.entry_id = e.entry_id), '') as codes
              from core.search_structured_units u
              join core.search_structured_staff_versions v
                on v.tenant_id = u.tenant_id and v.scope_id = u.scope_id and v.unit_id = u.unit_id
                   and v.unit_epoch = u.serving_epoch
              join core.search_structured_entries e
                on e.tenant_id = v.tenant_id and e.scope_id = v.scope_id and e.unit_id = v.unit_id
                   and e.unit_epoch = v.unit_epoch and e.resource_id = v.resource_id
             where u.tenant_id = ${tenantId}::uuid and u.source_module_key = ${orderStaffIndexUnit.moduleId}
               and u.source_resource_type = ${orderStaffIndexUnit.resourceType} and v.resource_id = ${orderId}`,
        'objects',
      )
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ServedSchema))));
  return { company, inScope, legalEntityId, principalId, served, tenant, tenantId };
});

/** The facts the buyer accepted, as the acceptance bundle freezes them (only what the staff view reads). */
const bundleSnapshot = (tenantId: string) => ({
  bundleVersion: 'order-acceptance-bundle.v1',
  proposal: {
    deliveryDestination: {
      address: { addressLine1: 'Křenová 12', city: 'Brno', countryCode: 'CZ', postalCode: '602 00' },
    },
    identity: {
      counterpartyRef: {
        moduleId: 'party.registry',
        resourceId: '10000000-0000-4000-8000-0000000000e1',
        resourceType: 'party.registry.counterparty',
        tenantId,
      },
    },
    invoiceRecipient: {
      address: { addressLine1: 'Na Příkopě 1', city: 'Praha', countryCode: 'CZ', postalCode: '110 00' },
    },
    lines: [
      {
        configuration: {},
        lineId: 'one',
        lineTotal: { amount: '1210', currency: 'CZK' },
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: 'p1',
          resourceType: 'commerce.catalog.product',
          tenantId,
        },
        quantity: 1,
        tax: { amount: '210', currency: 'CZK' },
        unitPrice: { amount: '1000', currency: 'CZK' },
      },
    ],
    purchaseValue: { monetaryAmount: { amount: '1000', currency: 'CZK' } },
    totals: {
      subtotal: { amount: '1000', currency: 'CZK' },
      tax: { amount: '210', currency: 'CZK' },
      total: { amount: '1210', currency: 'CZK' },
    },
  },
  storefrontId: 'akros-b2b',
});

describe('Order staff search entries on native PostgreSQL', () => {
  it.live('serves a committed Order in its commit, never a rolled-back one, and follows its completion', () =>
    Effect.gen(function* orderStaffSearch() {
      const database = yield* makeOrderDatabase();
      const { company, legalEntityId, principalId, tenantId } = database;
      const ownerScope = { legalEntityId, tenantId };

      const committedAt = '2026-12-11T10:05:00.000Z';
      const orderRef = (kind: string, resourceId: string) => ({
        moduleId: 'commerce.order',
        resourceId,
        resourceType: `commerce.order.${kind}`,
        tenantId,
      });

      // The unit serves before any Order: the first build of an empty company.
      yield* database.inScope(database.tenant, (transaction) =>
        Effect.gen(function* firstBuild() {
          const writer = yield* (yield* CoreSearchStaffWriters).forTransaction(transaction);
          const { buildingEpoch } = yield* writer.changeEpoch(
            { kind: 'begin-first', unit: orderStaffIndexUnit },
            database.tenant,
          );
          yield* writer.changeEpoch(
            {
              expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
              kind: 'flip',
              nextEpoch: buildingEpoch ?? '',
              unit: orderStaffIndexUnit,
            },
            database.tenant,
          );
        }),
      );

      /** A prepared attempt of `attemptId`, committed by the preparation before the Order commit. */
      const prepare = (attemptId: string) =>
        database.inScope(company, (transaction, raw) =>
          Effect.gen(function* prepareAttempt() {
            const bundleId = `bundle-${attemptId}`;
            const requestId = `request-${attemptId}`;
            const approvalRequestRef = {
              moduleId: 'commerce.customer-context',
              resourceId: requestId,
              resourceType: 'commerce.customer-context.purchase-approval-request',
              tenantId,
            };
            const bundleRef = orderRef('acceptance-bundle', bundleId);
            const identity = {
              ...bundleSnapshot(tenantId),
              approvalRequestRef,
              bundleRef,
              buyerPrincipalId: principalId,
              legalEntityId,
              orderCommitmentTime: committedAt,
            };
            const bundleHash = yield* hashOrderIdentity(identity);
            yield* raw.execute(
              sql`insert into commerce_order.acceptance_bundles
                    (tenant_id, legal_entity_id, bundle_id, buyer_principal_id, approval_request_id, bundle_hash, snapshot)
                  values (${tenantId}::uuid, ${legalEntityId}::uuid, ${bundleId}, ${principalId}::uuid,
                          ${requestId}, ${bundleHash}, ${JSON.stringify({ ...identity, bundleHash })}::jsonb)`,
            );
            yield* transaction.insert(commitmentAttempts).values({
              ...ownerScope,
              attemptId,
              bundleHash,
              bundleId,
              buyerPrincipalId: principalId,
              commitmentCorrelationId: `correlation-${attemptId}`,
              createdAt: new Date('2026-12-11T10:00:00Z'),
              revision: 1,
              status: 'READY',
              updatedAt: new Date('2026-12-11T10:00:00Z'),
            });
            return {
              approvalRequestRef,
              binding: {
                attemptRef: orderRef('commitment-attempt', attemptId),
                bundleHash,
                bundleRef,
                bundleVersion: identity.bundleVersion,
              },
            };
          }),
        );
      expect(
        yield* Effect.isFailure(
          database.inScope(company, (transaction) => writeOrderStaffEntry(transaction, company, 'missing-order')),
        ),
      ).toBe(true);
      /** The Order commit's rows and its staff entry in one transaction; `fail` rolls the whole commit back. */
      const commit = (
        prepared: Effect.Success<ReturnType<typeof prepare>>,
        orderId: string,
        orderNumber: string,
        fail = false,
      ) =>
        database.inScope(company, (transaction) =>
          Effect.gen(function* commitOrder() {
            const attemptId = prepared.binding.attemptRef.resourceId;
            yield* transaction.insert(committedOrders).values({
              ...ownerScope,
              approvalRequestId: `request-${attemptId}`,
              attemptId,
              committedAt: new Date(committedAt),
              orderId,
              orderNumber,
              snapshot: {
                ...prepared,
                ...storedApprovalEvidence(
                  principalId,
                  `correlation-${attemptId}`,
                  prepared.approvalRequestRef,
                  prepared.binding,
                ),
                acceptedAt: committedAt,
                committedAt,
                consumptionIntent: `consume:${attemptId}`,
                orderRef: orderRef('order', orderId),
              },
            });
            yield* transaction
              .insert(consumptionObligations)
              .values({ ...ownerScope, consumptionIntent: `consume:${attemptId}`, orderId });
            yield* transaction
              .update(commitmentAttempts)
              .set({ orderId, revision: 2, status: 'COMMITTED', updatedAt: new Date('2026-12-11T10:05:00Z') })
              .where(and(eq(commitmentAttempts.attemptId, attemptId), eq(commitmentAttempts.revision, 1)));
            yield* writeOrderStaffEntry(transaction, company, orderId);
            yield* fail ? Effect.fail(new RolledBack()) : Effect.void;
          }),
        );

      const number = yield* nextId;
      const orderId = `order:${number}`;
      const codes = ['0000000001', orderId].toSorted().join(',');
      const prepared1 = yield* prepare('attempt-1');
      expect(yield* database.served(orderId)).toEqual([]);
      yield* commit(prepared1, orderId, '0000000001');
      // Served in the commit that stored the Order: in its company, keyed by the Order, found by its number.
      expect(yield* database.served(orderId)).toEqual([
        { codes, inCompany: 'true', keyedByOrder: 'true', live: 'true', version: '3' },
      ]);

      // A commit that rolls back leaves neither the Order nor its entry.
      const lostNumber = yield* nextId;
      const lost = `order:${lostNumber}`;
      const prepared2 = yield* prepare('attempt-2');
      yield* Effect.flip(commit(prepared2, lost, '0000000002', true));
      expect(yield* database.served(lost)).toEqual([]);

      // Completing the approval consumption moves the entry to its next version in that commit.
      yield* database.inScope(company, (transaction) =>
        transaction
          .update(consumptionObligations)
          .set({ completedAt: new Date('2026-12-11T10:10:00Z') })
          .where(eq(consumptionObligations.orderId, orderId))
          .pipe(Effect.andThen(writeOrderStaffEntry(transaction, company, orderId))),
      );
      expect(yield* database.served(orderId)).toEqual([
        { codes, inCompany: 'true', keyedByOrder: 'true', live: 'true', version: '4' },
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
