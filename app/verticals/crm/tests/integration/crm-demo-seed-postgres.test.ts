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
import { sql } from 'drizzle-orm';
import { DateTime, Effect, Layer, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { seedCrmPlan } from '../../../../scripts/demo/crm-seed.mts';
import type { CrmSeedOwnerClient } from '../../../../scripts/demo/crm-seed.mts';
import { crmPersonaPrincipalIds } from '../../../../scripts/demo/permissions.mts';
import { DemoSeedError } from '../../../../scripts/demo/seed-client.mts';
import { hanakCrmPlan } from '../../../../scripts/demo/seed-crm-demo.mts';
import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { ApplyCommandPayloadSchema, ApplyCommandResultSchema } from '../../shared/actions/apply-command.ts';
import { RecordsResponseSchema } from '../../shared/apis/records.ts';
import type { CrmGrants } from '../../shared/domain/access.ts';
import { clientStaffIndexUnit } from '../../src/search/client.staff-index.ts';
import { finishCrmRecords, persistenceService } from '../../src/services/persistence.service.ts';
import { crmManifest } from '../../vertical.manifest.ts';

/*
 * Velkoobchod Hanák's CRM demo seed (scripts/demo/crm-seed.mts) on native PostgreSQL. The seed runs unchanged; its
 * owner session is the CRM itself: every records read is CRM's own read of the company's document, and every command
 * is CRM's own apply in a company-scoped runtime-role transaction with Core's production staff writers, both crossing
 * the JSON wire the seed's HTTP session crosses. The seeded clients are found by Core's production staff page in the
 * company, and by nobody in another company; a second run of the seed writes nothing and the page is unchanged.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const registrations = projectOntosStaffSearchRegistrations(crmManifest) ?? [];
const staffWriters = makeCoreSearchStaffWriters({
  registrations,
  writerModuleKey: clientStaffIndexUnit.writerModuleKey,
});
// The seed's owner session is typed as its HTTP session; this one answers in process and sends no request.
const services = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer, FetchHttpClient.layer);
/** The seed day: the plan's dates are relative to it. */
const SEED_DAY = DateTime.makeUnsafe('2026-12-12T09:00:00.000Z');
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
/** The company's CRM lead: the whole company, write and assignment, as the seed's signed-in person holds it. */
const LEAD_GRANTS: CrmGrants = { assign: true, readSelector: 'all', write: true };

/** The discovery page request of one search word, as OntOS Search asks it: text and code by prefix. */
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

/** What a page shows a caller: the record ids it finds, in id order, and the count. */
const shown = (page: CoreSearchStaffPage) => ({
  ids: page.hits.map(({ document }) => document.ref.resourceId).toSorted(),
  total: page.total,
});

/** A failed owner step, as the seed's HTTP session reports a refused request. */
const refused = (operation: string) => (cause: unknown) =>
  Object.defineProperty(new DemoSeedError({ reason: `${operation} failed` }), 'cause', { value: cause });

const crmDemoSeed = Effect.fn('CrmDemoSeedPostgres.run')(function* crmDemoSeed() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const [tenantId, legalEntityId, otherCompanyId] = yield* Effect.all([nextId, nextId, nextId], { concurrency: 1 });
  const slug = ['crm-demo-seed', tenantId].join('-');
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
        values (${tenantId}::uuid, ${slug}, 'CRM demo seed', 'active', 'cs')`,
  );
  for (const companyId of [legalEntityId, otherCompanyId]) {
    yield* owner.executor.execute(
      sql`insert into core.legal_entities
            (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
          values (${companyId}::uuid, ${tenantId}::uuid, 'Velkoobchod Hanák s.r.o.', 'CZ', ${companyId}, 'active')`,
    );
  }
  // The lead and both salespeople are active people of the company, as the demo's accounts are.
  for (const principalId of [
    crmPersonaPrincipalIds.manager,
    crmPersonaPrincipalIds.repA,
    crmPersonaPrincipalIds.repB,
  ]) {
    yield* owner.executor.execute(
      sql`insert into core.principals (principal_id, tenant_id, kind, status, display_name)
          values (${principalId}::uuid, ${tenantId}::uuid, 'human', 'active', 'Hanák demo')`,
    );
    yield* owner.executor.execute(
      sql`insert into core.principal_company_memberships (tenant_id, legal_entity_id, principal_id, affiliation, status)
          values (${tenantId}::uuid, ${legalEntityId}::uuid, ${principalId}::uuid, 'employee', 'active')`,
    );
  }
  // What Core does when CRM is activated: the Tenant's corpus and the module's units.
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, { moduleKey: clientStaffIndexUnit.moduleId, registrations, tenantId }),
  );
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:crm-demo-seed-postgres:run:1',
    authMethod: 'system',
    principalId: crmPersonaPrincipalIds.manager,
    tenantId,
  });
  const tenant: OperationalScope = { ...principal, correlationId: 'crm-demo-seed-postgres' };
  const company: OperationalScope = { ...tenant, legalEntityId };
  const writers = yield* staffWriters;
  /** One runtime-role transaction in `scope`; it commits when `work` succeeds and rolls back otherwise. */
  const inScope = <Value, Failure>(
    scope: OperationalScope,
    work: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
  ) =>
    runtime.executor
      .transaction((raw) => installOperationalScope(raw, scope, ENROLLMENT).pipe(Effect.orDie, Effect.flatMap(work)))
      .pipe(Effect.provideService(CoreSearchStaffWriters, writers));

  // The units serve before the seed: the first build of an empty Tenant.
  yield* inScope(tenant, (transaction) =>
    Effect.gen(function* firstBuild() {
      const writer = yield* (yield* CoreSearchStaffWriters).forTransaction(transaction);
      for (const { unit } of registrations) {
        const { buildingEpoch } = yield* writer.changeEpoch({ kind: 'begin-first', unit }, tenant);
        yield* writer.changeEpoch(
          { expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH, kind: 'flip', nextEpoch: buildingEpoch ?? '', unit },
          tenant,
        );
      }
    }),
  );

  /** CRM's records read of the company, as its records endpoint answers the lead. */
  const records = inScope(company, (transaction) =>
    Effect.gen(function* crmRecords() {
      const crm = yield* persistenceService(transaction, { scope: company });
      const loaded = yield* crm.loadRecords(LEAD_GRANTS);
      const finished = yield* finishCrmRecords({}, loaded, LEAD_GRANTS, company);
      return { ...finished, assignmentCandidates: [], departedPrincipalIds: [] };
    }),
  );
  /** CRM's apply-command Action of one command, prepared as the lead's: one company transaction. */
  const applyCommand = Effect.fn('CrmDemoSeedPostgres.apply')(function* applyCommand(
    command: typeof ApplyCommandPayloadSchema.Type,
  ) {
    const actionInvocationId = yield* nextId;
    const prepared = { actionInvocationId, grants: LEAD_GRANTS, payload: command, verifiedParties: null };
    return yield* inScope(company, (transaction) =>
      persistenceService(transaction, { prepared, scope: company }).pipe(
        Effect.flatMap((crm) => crm.apply(command.command, command.expectedRevision, actionInvocationId)),
      ),
    );
  });
  let writes = 0;
  /** The seed's owner session: the CRM's records read and apply-command Action, across the JSON wire. */
  const session: CrmSeedOwnerClient = {
    call: (audience, path, payloadSchema, payload, resultSchema) =>
      Effect.gen(function* crmAction() {
        expect([audience, path]).toEqual(['crm', '/crm/actions/apply-command']);
        const wire = yield* Schema.encodeUnknownEffect(payloadSchema)(payload);
        const result = yield* applyCommand(yield* Schema.decodeUnknownEffect(ApplyCommandPayloadSchema)(wire));
        writes += 1;
        const encoded = yield* Schema.encodeEffect(ApplyCommandResultSchema)(result);
        return yield* Schema.decodeUnknownEffect(resultSchema)(encoded);
      }).pipe(Effect.mapError(refused('CRM apply-command')), Effect.provide(services)),
    read: (audience, schema) =>
      Effect.gen(function* crmRead() {
        expect(audience).toBe('crm');
        const encoded = yield* Schema.encodeEffect(RecordsResponseSchema)({ ...(yield* records), now: SEED_DAY });
        return yield* Schema.decodeUnknownEffect(schema)(encoded);
      }).pipe(Effect.mapError(refused('CRM records read'))),
  };

  const deployment = yield* ontosSearchCorpusDeployment(tenantId);
  const corpus = makePostgresCoreSearchStaffCorpus(runtime, { ...deployment, enrollment: ENROLLMENT });
  /** The lead's authorization: both CRM units in the company, every record. */
  const lead: CoreSearchStaffAuthorization = {
    units: registrations.map((registration) => ({
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [legalEntityId],
      predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
      registrationFingerprint: coreSearchStaffRegistrationFingerprint(registration, deployment.binding.fingerprint),
      tenantWide: false,
      unit: registration.unit,
    })),
  };
  const search = (text: string, selected = legalEntityId) =>
    corpus
      .queryPage(pageRequest(tenantId, deployment.binding.fingerprint, text), lead, {
        ...tenant,
        legalEntityId: selected,
      })
      .pipe(Effect.map(shown));

  const plan = hanakCrmPlan(SEED_DAY);
  yield* seedCrmPlan(session, plan);
  const seeded = yield* records;
  const writtenOnce = writes;
  expect(writtenOnce).toBeGreaterThan(plan.clients.length);
  expect(seeded.state.clients.items.map(({ name }) => name).toSorted()).toEqual(
    plan.clients.map(({ create }) => create.name).toSorted(),
  );

  // A seeded client is found by its registration number in the company, and by nobody in another company.
  const first = plan.clients.find(({ archived, create }) => archived !== true && create.regNo !== undefined);
  const regNo = first?.create.regNo ?? '';
  const client = seeded.state.clients.items.find(({ name }) => name === first?.create.name);
  expect(yield* search(regNo)).toEqual({ ids: [client?.id ?? ''], total: 1 });
  expect(yield* search(regNo, otherCompanyId)).toEqual({ ids: [], total: 0 });

  // A second run finds everything in place: no Action, the same document revision, the same page.
  const before = yield* search(regNo);
  yield* seedCrmPlan(session, plan);
  expect(writes).toBe(writtenOnce);
  expect((yield* records).revision).toBe(seeded.revision);
  expect(yield* search(regNo)).toEqual(before);
});

it.layer(services, { excludeTestServices: true })('CRM demo seed on native PostgreSQL', (suite) => {
  suite.effect(
    'seeds Velkoobchod Hanák through CRM, finds a seeded client in staff search and writes nothing on a rerun',
    () => crmDemoSeed().pipe(Effect.scoped),
    { timeout: 120_000 },
  );
});
