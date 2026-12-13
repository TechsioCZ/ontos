import { DATABASE_POOLS, loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  CORE_SEARCH_STAFF_NO_EPOCH,
  coreSearchStaffRegistrationFingerprint,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffAuthorization, CoreSearchStaffPage } from '@app/core-runtime/search/foundation/contracts';
import {
  ontosSearchCorpusDeployment,
  ontosSearchCorpusUnit,
  ontosSearchLexicalScope,
} from '@app/core-runtime/search/foundation/staff-corpus';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makePostgresCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/live';
import { makeCoreSearchStaffWriters } from '@app/core-runtime/search/structured/persistence-write';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { eq, sql } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { OrderSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { catalogHeads, orders } from '../../src/database/schema.ts';
import { orderStaffIndexUnit } from '../../src/search/order.staff-index.ts';
import { writeMerchandiseStaffEntries } from '../../src/services/merchandise-staff-index.service.ts';
import { orderRowOf } from '../../src/services/merchandise-store.ts';
import { merchandiseManifest } from '../../vertical.manifest.ts';

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);

/*
 * The Order unit of Merchandise in OntOS Search on native PostgreSQL: Core's staff store and Merchandise's tables in one
 * database, every write as the runtime role in a company-scoped transaction. A storefront order is written the way a
 * Merchandise command writes it, and its staff entry in the same transaction: the very next staff page of a staff
 * member granted `demo.merchandise.order.read` in the company finds it by its number, a prefix of its number and the
 * customer's name. Without the grant, or with another company selected, the page has no hit and counts nothing, and a
 * rolled-back write leaves no entry.
 */

const registrations = projectOntosStaffSearchRegistrations(merchandiseManifest) ?? [];
const foundOrderRegistration = registrations.find(({ unit }) => unit.resourceType === orderStaffIndexUnit.resourceType);
if (foundOrderRegistration === undefined) {
  throw new Error('Merchandise registers no staff search unit for an order');
}
const orderRegistration = foundOrderRegistration;
const staffWriters = makeCoreSearchStaffWriters({ registrations, writerModuleKey: 'demo.merchandise' });
const services = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer);
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

class RolledBack extends Schema.TaggedError<RolledBack>()('RolledBack', {}) {}

const tenantScopeOf = (tenantId: string, principalId: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:merchandise-order-staff-search-postgres:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'merchandise-order-staff-search-postgres',
});

/** A storefront guest's order as the checkout places it. */
const storefrontOrder = (id: string, number: string) =>
  Schema.decodeUnknownSync(OrderSchema)({
    channel: 'STOREFRONT',
    contact: { email: 'jana.prochazkova@example.cz', name: 'Jana Procházková', phone: '+420 600 100 200' },
    createdAt: '2026-12-12T09:00:00.000Z',
    deliveryAddress: { city: 'Brno', postalCode: '602 00', street: 'Křenová 12' },
    id,
    lines: [
      {
        productId: 'p1',
        productName: 'Trubka 20 mm',
        quantity: 2,
        sku: 'TR-20',
        taxClassificationCode: 'cz.vat.standard',
        unitPriceMinor: 10_000,
        vatRate: 21,
      },
    ],
    number,
    partyId: 'storefront-guest',
    status: 'NEW',
    totalMinor: 24_200,
    totalVatMinor: 4200,
    updatedAt: '2026-12-12T09:00:00.000Z',
  });

/** A Merchandise command's write of one order in `transaction`: its row, the next head revision, its staff entry. */
const placeOrderIn = Effect.fn('MerchandiseOrderStaffSearchTest.placeOrder')(function* placeOrderIn(
  transaction: ScopedTransactionExecutor,
  company: OperationalScope,
  id: string,
  number: string,
  fail: boolean,
) {
  const store = { legalEntityId: company.legalEntityId ?? '', tenantId: company.tenantId };
  yield* transaction.insert(orders).values(yield* orderRowOf(store, storefrontOrder(id, number)));
  yield* transaction
    .update(catalogHeads)
    .set({ revision: sql`${catalogHeads.revision} + 1` })
    .where(eq(catalogHeads.tenantId, store.tenantId));
  yield* writeMerchandiseStaffEntries(transaction, company, { orderIds: [id], productIds: [] });
  return yield* fail ? Effect.fail(new RolledBack()) : Effect.void;
});

/** The discovery page request of one search word, as OntOS Search asks it. */
const pageRequest = (tenantId: string, fingerprint: string, text: string): CoreSearchStructuredPageRequestInput => ({
  binding: 'ontos-search.discovery',
  codes: { compatibility: 'strict', prefix: true, probes: [text] },
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  lexical: {
    query: text,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix: true, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: ontosSearchLexicalScope(tenantId),
      slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
    },
  },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint: fingerprint,
  unit: ontosSearchCorpusUnit(tenantId),
});

/** What a page shows a caller: the hits and the count. */
const shown = (page: CoreSearchStaffPage) => ({
  hits: page.hits.map(({ document }) => document.ref.resourceId),
  total: page.total,
});

it.layer(services, { excludeTestServices: true })('Merchandise order staff search on native PostgreSQL', (suite) => {
  suite.effect(
    'finds a storefront order in its own commit, by number, number prefix and customer, for granted staff only',
    () =>
      Effect.gen(function* orderStaffSearch() {
        const connections = yield* loadDatabaseConnectionPair();
        const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
        const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
        const [tenantId, legalEntityId, otherCompanyId, principalId] = yield* Effect.all(
          [nextId, nextId, nextId, nextId],
          { concurrency: 1 },
        );
        const slug = `staff-search-${tenantId}`;
        yield* owner.executor.execute(
          sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
            values (${tenantId}::uuid, ${slug}, 'Merchandise staff search', 'active', 'cs')`,
        );
        yield* Effect.forEach(
          [legalEntityId, otherCompanyId],
          (companyId) =>
            owner.executor.execute(
              sql`insert into core.legal_entities
                  (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
                values (${companyId}::uuid, ${tenantId}::uuid, 'AKROS s.r.o.', 'CZ', ${companyId}, 'active')`,
            ),
          { concurrency: 1, discard: true },
        );
        // What Core does when Merchandise is activated: the Tenant's corpus and Merchandise's units.
        yield* owner.executor.transaction((transaction) =>
          provisionOntosSearchStaffCorpus(transaction, { moduleKey: 'demo.merchandise', registrations, tenantId }),
        );
        const tenant = tenantScopeOf(tenantId, principalId);
        const company: OperationalScope = { ...tenant, legalEntityId };
        const store = { legalEntityId, tenantId };
        const writers = yield* staffWriters;
        const inScope = <Value, Failure>(
          scope: OperationalScope,
          work: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
        ) =>
          runtime.executor
            .transaction((raw) =>
              installOperationalScope(raw, scope, ENROLLMENT).pipe(Effect.orDie, Effect.flatMap(work)),
            )
            .pipe(Effect.provideService(CoreSearchStaffWriters, writers));

        // The unit serves before any order: the first build of an empty company.
        yield* inScope(tenant, (transaction) =>
          Effect.gen(function* firstBuild() {
            const writer = yield* (yield* CoreSearchStaffWriters).forTransaction(transaction);
            const { buildingEpoch } = yield* writer.changeEpoch(
              { kind: 'begin-first', unit: orderStaffIndexUnit },
              tenant,
            );
            yield* writer.changeEpoch(
              {
                expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
                kind: 'flip',
                nextEpoch: buildingEpoch ?? '',
                unit: orderStaffIndexUnit,
              },
              tenant,
            );
          }),
        );
        yield* inScope(company, (transaction) => transaction.insert(catalogHeads).values({ ...store, revision: 1 }));

        /** A Merchandise command's write of one order: the row, the head revision and the staff entry, one commit. */
        const placeOrder = (id: string, number: string, fail = false) =>
          inScope(company, (transaction) => placeOrderIn(transaction, company, id, number, fail));

        const deployment = yield* ontosSearchCorpusDeployment(tenantId);
        const corpus = makePostgresCoreSearchStaffCorpus(runtime, { ...deployment, enrollment: ENROLLMENT });
        const granted: CoreSearchStaffAuthorization = {
          units: [
            {
              hiddenTitle: false,
              hiddenWeightClasses: [],
              legalEntityIds: [legalEntityId],
              predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
              registrationFingerprint: coreSearchStaffRegistrationFingerprint(
                orderRegistration,
                deployment.binding.fingerprint,
              ),
              tenantWide: false,
              unit: orderStaffIndexUnit,
            },
          ],
        };
        const ungranted: CoreSearchStaffAuthorization = { units: [] };
        const search = (text: string, authorization: CoreSearchStaffAuthorization, selected = legalEntityId) =>
          corpus
            .queryPage(pageRequest(tenantId, deployment.binding.fingerprint, text), authorization, {
              ...tenant,
              legalEntityId: selected,
            })
            .pipe(Effect.map(shown));

        const orderId = yield* nextId;
        const number = `OBJ-2026-${orderId.slice(0, 6)}`;
        yield* placeOrder(orderId, number);
        const found = { hits: [orderId], total: 1 };
        const nothing = { hits: [], total: 0 };
        // Found in the very next page after the commit: by the whole number, its prefix and the customer's name.
        expect(yield* search(number, granted)).toEqual(found);
        expect(yield* search(number.slice(0, -3), granted)).toEqual(found);
        expect(yield* search('Procházková', granted)).toEqual(found);
        // Staff without the order read, or with another company selected, find nothing and count nothing.
        expect(yield* search(number, ungranted)).toEqual(nothing);
        expect(yield* search('Procházková', ungranted)).toEqual(nothing);
        expect(yield* search('Procházková', granted, otherCompanyId)).toEqual(nothing);

        // A write that rolls back leaves neither the order nor its entry.
        const lostId = yield* nextId;
        yield* Effect.flip(placeOrder(lostId, `OBJ-2026-${lostId.slice(0, 6)}`, true));
        expect(yield* search(`OBJ-2026-${lostId.slice(0, 6)}`, granted)).toEqual(nothing);
      }).pipe(Effect.scoped),
  );
});
