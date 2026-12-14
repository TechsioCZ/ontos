import { DATABASE_POOLS, loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, OutboxWorkerLegalEntityScope, ScopedTransactionExecutor } from '@app/core-runtime';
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
import { OutboxPayloadSchema } from '@app/sales-pipeline/outbox/opportunity-stage-changed';
import { DateTime, Effect, Exit, Layer, Option, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { scopedRoutineInvokerFromTransaction } from '../../../../packages/core-runtime/src/db/scoped-routine.ts';
import type { CoreTransaction } from '../../../../packages/core-runtime/src/db/types.ts';
import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { FinanceStateSchema, InvoiceSchema } from '../../shared/apis/records.ts';
import type { FinanceState, Invoice } from '../../shared/apis/records.ts';
import { opportunityWonInvoiceCommand } from '../../shared/outbox-consumers/opportunity-won-invoice.ts';
import { financeStates } from '../../src/database/schema.ts';
import { FinanceTaxRates } from '../../src/integrations/tax-rates.ts';
import { invoiceStaffIndexUnit } from '../../src/search/invoice.staff-index.ts';
import { writeFinanceStaffEntries } from '../../src/services/finance-staff-index.service.ts';
import { draftOpportunityInvoiceInScope } from '../../src/workers/opportunity-invoice-ledger.ts';
import type { OpportunityWonOriginator } from '../../src/workers/opportunity-invoice-ledger.ts';
import { financeBillingManifest } from '../../vertical.manifest.ts';
import { baselineVatChoices } from '../support/finance-tax-rates.ts';

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);

/*
 * The Invoice unit of Finance in OntOS Search on native PostgreSQL: Core's staff store and Finance's ledger in one
 * database, every write as the runtime role in a company-scoped transaction. An invoice is saved the way the Finance
 * Action saves its ledger, and the saved ledger's staff entries are written in the same transaction: the very next
 * staff page of a staff member granted `finance.billing.invoice.read` in the company finds it by its number, a prefix
 * of its number and its counterparty's name. Without the grant, or with another company selected, the page has no hit
 * and counts nothing, and a rolled-back save leaves no entry.
 *
 * The won-opportunity worker drafts an invoice in its own worker transaction, the way Core's Outbox runs it for the
 * opportunity's company (the company set on the session, Finance's scoped routines, the runtime login): the very next
 * staff page finds the drafted invoice, with no background work in between, and a rolled-back draft leaves no entry.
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
    ? transaction.insert(financeStates).values({ legalEntityId, revision: 1, state: encoded, tenantId })
    : transaction
        .update(financeStates)
        .set({ revision: before + 1, state: encoded })
        .where(where);
  yield* writeFinanceStaffEntries(
    transaction,
    company,
    { revision: before, state: empty },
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

/** A Tenant with two companies whose staff corpus serves Finance's Invoice unit, and how its staff search it. */
const financeTenant = Effect.fn('FinanceInvoiceStaffSearchTest.tenant')(function* financeTenant() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const [tenantId, legalEntityId, otherCompanyId, principalId] = yield* Effect.all([nextId, nextId, nextId, nextId], {
    concurrency: 1,
  });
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
      .transaction((raw) => installOperationalScope(raw, scope, ENROLLMENT).pipe(Effect.orDie, Effect.flatMap(work)))
      .pipe(Effect.provideService(CoreSearchStaffWriters, writers));

  // The unit serves before any invoice: the first build of an empty company.
  yield* inScope(tenant, (transaction) =>
    Effect.gen(function* firstBuild() {
      const writer = yield* (yield* CoreSearchStaffWriters).forTransaction(transaction);
      const { buildingEpoch } = yield* writer.changeEpoch({ kind: 'begin-first', unit: invoiceStaffIndexUnit }, tenant);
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
  const search = (text: string, authorization: CoreSearchStaffAuthorization = granted, selected = legalEntityId) =>
    corpus
      .queryPage(pageRequest(tenantId, deployment.binding.fingerprint, text), authorization, {
        ...tenant,
        legalEntityId: selected,
      })
      .pipe(Effect.map(shown));
  return { company, inScope, legalEntityId, otherCompanyId, runtime, search, tenantId, ungranted, writers };
});

/** The won opportunity's draft command, as the worker reads it from Sales Pipeline's stage change. */
const wonCommand = (opportunityId: string, partyId: string, changedAt: string) =>
  Option.getOrThrow(
    opportunityWonInvoiceCommand(
      Schema.decodeUnknownSync(OutboxPayloadSchema)({
        amountMinor: 100_000,
        changedAt,
        currency: 'CZK',
        fromStage: 'NEGOTIATION',
        lines: [
          { productId: opportunityId, productName: 'Roční servis', quantity: 1, unitPriceMinor: 100_000, vatRate: 21 },
        ],
        opportunityId,
        partyId,
        revision: 1,
        toStage: 'WON',
      }),
    ),
  );

/** What one worker attempt drafts: the won opportunity, its originator, and whether its transaction then rolls back. */
interface WorkerAttempt {
  readonly command: ReturnType<typeof wonCommand>;
  readonly drafted: Ref.Ref<Option.Option<Invoice>>;
  readonly fail: boolean;
  readonly legalEntityId: string;
  readonly originator: OpportunityWonOriginator;
  readonly tenantId: string;
}

/**
 * One attempt of the won-opportunity worker in the opportunity's company inside `transaction`, as Core's Outbox runs it
 * (`legal-entity-scope-fanout.ts`): the company set on the session and Finance's scoped routines over the transaction.
 */
const workerDraftIn = Effect.fn('FinanceInvoiceStaffSearchTest.workerDraft')(function* workerDraftIn(
  transaction: CoreTransaction,
  attempt: WorkerAttempt,
) {
  const { legalEntityId, tenantId } = attempt;
  yield* transaction.execute<Record<string, never>>(
    sql`select set_config('ontos.tenant_id', ${tenantId}, true),
      set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
    'objects',
  );
  const scope: OutboxWorkerLegalEntityScope = {
    completionPublisher: { publish: () => Effect.die('Drafting an invoice publishes no completion evidence') },
    legalEntityId,
    routineInvoker: scopedRoutineInvokerFromTransaction(
      (statement) => transaction.execute<Record<string, never>>(statement, 'objects'),
      { legalEntityId, tenantId },
    ),
    tenantId,
  };
  const invoice = Option.getOrThrow(
    yield* draftOpportunityInvoiceInScope(scope, attempt.command, attempt.originator, 1),
  );
  yield* Ref.set(attempt.drafted, Option.some(invoice));
  return yield* attempt.fail ? Effect.fail(new RolledBack()) : Effect.succeed(invoice);
});

/** One worker attempt in its own runtime transaction: how it ended, and the invoice it drafted before that. */
const attemptDraft = Effect.fn('FinanceInvoiceStaffSearchTest.attempt')(function* attemptDraft(
  database: Pick<Effect.Success<ReturnType<typeof makeCoreDatabase>>, 'executor'>,
  attempt: Omit<WorkerAttempt, 'drafted'>,
) {
  const drafted = yield* Ref.make(Option.none<Invoice>());
  const exit = yield* Effect.exit(
    database.executor.transaction((transaction) => workerDraftIn(transaction, { ...attempt, drafted })),
  );
  return { exit, invoice: yield* Ref.get(drafted) };
});

const nothing = { hits: [], total: 0 };

it.layer(services, { excludeTestServices: true })('Finance invoice staff search on native PostgreSQL', (suite) => {
  suite.effect(
    'finds a saved invoice in its own commit, by number, number prefix and counterparty, for granted staff only',
    () =>
      Effect.gen(function* actionSave() {
        const { company, inScope, otherCompanyId, search, ungranted } = yield* financeTenant();
        /** The Finance Action's save of a ledger holding one invoice: the state, then its staff entries, one commit. */
        const saveInvoice = (id: string, number: string, fail = false) =>
          inScope(company, (transaction) => saveInvoiceIn(transaction, company, id, number, fail));

        const invoiceId = yield* nextId;
        const digits = `${invoiceId.replaceAll(/\D/gu, '')}000000`.slice(0, 6);
        const number = `FV-2026-${digits}`;
        yield* saveInvoice(invoiceId, number);
        const found = { hits: [invoiceId], total: 1 };
        // Found in the very next page after the commit: by the whole number, its prefix and the counterparty's name.
        expect(yield* search(number)).toEqual(found);
        expect(yield* search(number.slice(0, -3))).toEqual(found);
        expect(yield* search('Procházka')).toEqual(found);
        // Staff without the invoice read, or with another company selected, find nothing and count nothing.
        expect(yield* search(number, ungranted)).toEqual(nothing);
        expect(yield* search('Procházka', ungranted)).toEqual(nothing);
        expect(yield* search('Procházka', undefined, otherCompanyId)).toEqual(nothing);

        // A save that rolls back leaves no entry.
        const lostId = yield* nextId;
        yield* Effect.flip(saveInvoice(lostId, 'FV-2026-999999', true));
        expect(yield* search('FV-2026-999999')).toEqual(nothing);
      }).pipe(Effect.scoped),
  );

  suite.effect(
    "finds the invoice the won-opportunity worker drafted in that draft's commit; a rolled-back draft leaves none",
    () =>
      Effect.gen(function* workerDraft() {
        const { company, inScope, legalEntityId, runtime, search, tenantId, ungranted, writers } =
          yield* financeTenant();
        // The company keeps a ledger: an Action saved it once.
        const encodedEmpty = yield* Schema.encodeEffect(FinanceStateSchema)(empty);
        yield* inScope(company, (transaction) =>
          transaction.insert(financeStates).values({ legalEntityId, revision: 1, state: encodedEmpty, tenantId }),
        );
        const today = DateTime.formatIsoDateUtc(yield* DateTime.now);
        const tax = FinanceTaxRates.of({
          choices: () => Effect.die('Tax is asked for the originator only'),
          choicesFor: () => Effect.succeed(baselineVatChoices(tenantId, today)),
        });
        const originator = { actionInvocationId: yield* nextId, compositionRevision: 'finance-invoice-staff-search' };
        const partyId = yield* nextId;
        const changedAt = DateTime.formatIso(yield* DateTime.now);
        const draftAttempt = (fail: boolean) =>
          nextId.pipe(
            Effect.flatMap((opportunityId) =>
              attemptDraft(runtime, {
                command: wonCommand(opportunityId, partyId, changedAt),
                fail,
                legalEntityId,
                originator,
                tenantId,
              }),
            ),
            Effect.provideService(CoreSearchStaffWriters, writers),
            Effect.provideService(FinanceTaxRates, tax),
          );

        const committed = yield* draftAttempt(false);
        expect(Exit.isSuccess(committed.exit)).toBe(true);
        const drafted = Option.getOrThrow(committed.invoice);
        const found = { hits: [drafted.ref.resourceId], total: 1 };
        // The very next staff page after the worker's commit finds it: Finance runs no background work in between.
        expect(yield* search(drafted.documentNumber)).toEqual(found);
        expect(yield* search(drafted.documentNumber, ungranted)).toEqual(nothing);

        // A draft whose worker transaction rolls back leaves no entry.
        const rolledBack = yield* draftAttempt(true);
        expect(Exit.isFailure(rolledBack.exit)).toBe(true);
        const lost = Option.getOrThrow(rolledBack.invoice).documentNumber;
        expect(lost).not.toBe(drafted.documentNumber);
        expect(yield* search(lost)).toEqual(nothing);
        expect(yield* search(drafted.documentNumber)).toEqual(found);
      }).pipe(Effect.scoped),
  );
});
