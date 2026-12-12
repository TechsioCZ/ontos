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
import { and, eq, sql } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { FinanceStateSchema, InvoiceSchema } from '../../shared/apis/records.ts';
import type { FinanceState } from '../../shared/apis/records.ts';
import { financeStates } from '../../src/database/schema.ts';
import { invoiceStaffIndexUnit } from '../../src/search/invoice.staff-index.ts';
import { writeFinanceStaffEntries } from '../../src/services/finance-staff-index.service.ts';
import { financeBillingManifest } from '../../vertical.manifest.ts';

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);

/*
 * The Invoice unit of Finance in OntOS Search on native PostgreSQL: Core's staff store and Finance's ledger in one
 * database, every write as the runtime role in a company-scoped transaction. An invoice is saved the way the Finance
 * Action saves its ledger, and the saved ledger's staff entries are written in the same transaction: the very next
 * staff page of a staff member granted `finance.billing.invoice.read` in the company finds it by its number, a prefix
 * of its number and its counterparty's name. Without the grant, or with another company selected, the page has no hit
 * and counts nothing, and a rolled-back save leaves no entry.
 */

const registrations = projectOntosStaffSearchRegistrations(financeBillingManifest) ?? [];
const foundInvoiceRegistration = registrations.find(
  ({ unit }) => unit.resourceType === invoiceStaffIndexUnit.resourceType,
);
if (foundInvoiceRegistration === undefined) {
  throw new Error('Finance registers no staff search unit for an invoice');
}
const invoiceRegistration = foundInvoiceRegistration;
const staffWriters = makeCoreSearchStaffWriters({ registrations, writerModuleKey: 'finance.billing' });
const services = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer);
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

class RolledBack extends Schema.TaggedError<RolledBack>()('RolledBack', {}) {}

const tenantScopeOf = (tenantId: string, principalId: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:finance-invoice-staff-search-postgres:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'finance-invoice-staff-search-postgres',
});

/** An issued invoice of the company's ledger. */
const invoiceOf = (tenantId: string, id: string, number: string) =>
  Schema.decodeUnknownSync(InvoiceSchema)({
    accountingCorrelation: `invoice-${id}`,
    accountingSyncState: 'NOT_SYNCED',
    businessState: 'CONFIRMED',
    counterpartyName: 'Stavebniny Procházka s.r.o.',
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: '10000000-0000-4000-8000-0000000000e1',
      resourceType: 'party.registry.counterparty',
      tenantId,
    },
    createdAt: '2026-12-12T09:00:00.000Z',
    currency: 'CZK',
    direction: 'OUTGOING',
    documentNumber: number,
    dueDate: '2026-12-26',
    issueDate: '2026-12-12',
    number,
    paidMinor: 0,
    paymentState: 'UNPAID',
    ref: { moduleId: 'finance.billing', resourceId: id, resourceType: 'finance.billing.invoice', tenantId },
    totalMinor: 121_000,
    updatedAt: '2026-12-12T09:00:00.000Z',
  });

const empty: FinanceState = { financialPlanEntries: [], invoices: [] };

/** The Finance Action's save of a ledger holding one invoice in `transaction`, then its staff entries. */
const saveInvoiceIn = Effect.fn('FinanceInvoiceStaffSearchTest.saveInvoice')(function* saveInvoiceIn(
  transaction: ScopedTransactionExecutor,
  company: OperationalScope,
  id: string,
  number: string,
  fail: boolean,
) {
  const { tenantId } = company;
  const legalEntityId = company.legalEntityId ?? '';
  const where = and(eq(financeStates.tenantId, tenantId), eq(financeStates.legalEntityId, legalEntityId));
  const [row] = yield* transaction.select({ revision: financeStates.revision }).from(financeStates).where(where);
  const before = row?.revision ?? 0;
  const state: FinanceState = { ...empty, invoices: [invoiceOf(tenantId, id, number)] };
  const encoded = yield* Schema.encodeEffect(FinanceStateSchema)(state);
  yield* row === undefined
    ? transaction
        .insert(financeStates)
        .values({ legalEntityId, revision: 1, staffIndexedRevision: 1, state: encoded, tenantId })
    : transaction
        .update(financeStates)
        .set({ revision: before + 1, staffIndexedRevision: before + 1, state: encoded })
        .where(where);
  yield* writeFinanceStaffEntries(
    transaction,
    company,
    { revision: before, staffIndexedRevision: before, state: empty },
    { revision: before + 1, state },
  );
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

it.layer(services, { excludeTestServices: true })('Finance invoice staff search on native PostgreSQL', (suite) => {
  suite.effect(
    'finds a saved invoice in its own commit, by number, number prefix and counterparty, for granted staff only',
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
            values (${tenantId}::uuid, ${slug}, 'Finance staff search', 'active', 'cs')`,
        );
        yield* Effect.forEach(
          [legalEntityId, otherCompanyId],
          (companyId) =>
            owner.executor.execute(
              sql`insert into core.legal_entities
                  (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
                values (${companyId}::uuid, ${tenantId}::uuid, 'Účetní s.r.o.', 'CZ', ${companyId}, 'active')`,
            ),
          { concurrency: 1, discard: true },
        );
        // What Core does when Finance is activated: the Tenant's corpus and Finance's units.
        yield* owner.executor.transaction((transaction) =>
          provisionOntosSearchStaffCorpus(transaction, { moduleKey: 'finance.billing', registrations, tenantId }),
        );
        const tenant = tenantScopeOf(tenantId, principalId);
        const company: OperationalScope = { ...tenant, legalEntityId };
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

        // The unit serves before any invoice: the first build of an empty company.
        yield* inScope(tenant, (transaction) =>
          Effect.gen(function* firstBuild() {
            const writer = yield* (yield* CoreSearchStaffWriters).forTransaction(transaction);
            const { buildingEpoch } = yield* writer.changeEpoch(
              { kind: 'begin-first', unit: invoiceStaffIndexUnit },
              tenant,
            );
            yield* writer.changeEpoch(
              {
                expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
                kind: 'flip',
                nextEpoch: buildingEpoch ?? '',
                unit: invoiceStaffIndexUnit,
              },
              tenant,
            );
          }),
        );
        /** The Finance Action's save of a ledger holding one invoice: the state, then its staff entries, one commit. */
        const saveInvoice = (id: string, number: string, fail = false) =>
          inScope(company, (transaction) => saveInvoiceIn(transaction, company, id, number, fail));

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
                invoiceRegistration,
                deployment.binding.fingerprint,
              ),
              tenantWide: false,
              unit: invoiceStaffIndexUnit,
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

        const invoiceId = yield* nextId;
        const digits = `${invoiceId.replaceAll(/\D/gu, '')}000000`.slice(0, 6);
        const number = `FV-2026-${digits}`;
        yield* saveInvoice(invoiceId, number);
        const found = { hits: [invoiceId], total: 1 };
        const nothing = { hits: [], total: 0 };
        // Found in the very next page after the commit: by the whole number, its prefix and the counterparty's name.
        expect(yield* search(number, granted)).toEqual(found);
        expect(yield* search(number.slice(0, -3), granted)).toEqual(found);
        expect(yield* search('Procházka', granted)).toEqual(found);
        // Staff without the invoice read, or with another company selected, find nothing and count nothing.
        expect(yield* search(number, ungranted)).toEqual(nothing);
        expect(yield* search('Procházka', ungranted)).toEqual(nothing);
        expect(yield* search('Procházka', granted, otherCompanyId)).toEqual(nothing);

        // A save that rolls back leaves no entry.
        const lostId = yield* nextId;
        yield* Effect.flip(saveInvoice(lostId, 'FV-2026-999999', true));
        expect(yield* search('FV-2026-999999', granted)).toEqual(nothing);
      }).pipe(Effect.scoped),
  );
});
