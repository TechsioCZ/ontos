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

import type { CrmSeedOwnerClient as SeedOwnerClient } from '../../../../scripts/demo/crm-seed.mts';
import { opportunities } from '../../../../scripts/demo/sales-plan.mts';
import { DemoSeedError } from '../../../../scripts/demo/seed-client.mts';
import { seedPipeline } from '../../../../scripts/demo/seed-crm-demo.mts';
import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { ApplyCommandPayloadSchema, ApplyCommandResultSchema } from '../../shared/actions/apply-command.ts';
import { RecordsResponseSchema } from '../../shared/apis/records.ts';
import { opportunityStaffIndexUnit } from '../../src/search/opportunity.staff-index.ts';
import { finishSalesPipelineRecords, persistenceService } from '../../src/services/persistence.service.ts';
import type { SalesPipelineRecordsGrants } from '../../src/services/persistence.service.ts';
import { salesPipelineManifest } from '../../vertical.manifest.ts';

/*
 * The commercial company's sales pipeline demo seed (scripts/demo/seed-crm-demo.mts) on native PostgreSQL. The seed
 * runs unchanged; its owner session is the Sales Pipeline itself: every records read is the pipeline's own read of the
 * company's document, and every command is its own apply in a company-scoped runtime-role transaction with Core's
 * production staff writers, both crossing the JSON wire the seed's HTTP session crosses. The seeded Opportunities are
 * found by Core's production staff page in the company, and by nobody in another company; a second run of the seed
 * writes nothing and the page is unchanged.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const registrations = projectOntosStaffSearchRegistrations(salesPipelineManifest) ?? [];
const staffWriters = makeCoreSearchStaffWriters({
  registrations,
  writerModuleKey: opportunityStaffIndexUnit.writerModuleKey,
});
// The seed's owner session is typed as its HTTP session; this one answers in process and sends no request.
const services = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer, FetchHttpClient.layer);
/** The seed day: the planned close dates are relative to it. */
const SEED_DAY = DateTime.makeUnsafe('2026-12-12T09:00:00.000Z');
const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
/** The head of sales: every Opportunity of the company, read and written, as the seed's signed-in person holds it. */
const HEAD_GRANTS: SalesPipelineRecordsGrants = {
  predicate: { groups: [{ clauses: [{ conditions: [{ _tag: 'AllInScope' }] }] }] },
  readAll: true,
  writeAll: true,
};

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

const pipelineDemoSeed = Effect.fn('PipelineDemoSeedPostgres.run')(function* pipelineDemoSeed() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const [tenantId, legalEntityId, otherCompanyId] = yield* Effect.all([nextId, nextId, nextId], { concurrency: 1 });
  const slug = ['pipeline-demo-seed', tenantId].join('-');
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
        values (${tenantId}::uuid, ${slug}, 'Pipeline demo seed', 'active', 'cs')`,
  );
  for (const companyId of [legalEntityId, otherCompanyId]) {
    yield* owner.executor.execute(
      sql`insert into core.legal_entities
            (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
          values (${companyId}::uuid, ${tenantId}::uuid, 'Demo Obchod s.r.o.', 'CZ', ${companyId}, 'active')`,
    );
  }
  // What Core does when the Sales Pipeline is activated: the Tenant's corpus and the module's units.
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, {
      moduleKey: opportunityStaffIndexUnit.moduleId,
      registrations,
      tenantId,
    }),
  );
  const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:pipeline-demo-seed-postgres:run:1',
    authMethod: 'system',
    principalId: yield* nextId,
    tenantId,
  });
  const tenant: OperationalScope = { ...principal, correlationId: 'pipeline-demo-seed-postgres' };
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

  /** The pipeline's records read of the company, as its records endpoint answers the head of sales. */
  const records = inScope(company, (transaction) =>
    Effect.gen(function* pipelineRecords() {
      const pipeline = yield* persistenceService(transaction, { scope: company });
      const loaded = yield* pipeline.loadRecords(HEAD_GRANTS);
      return yield* finishSalesPipelineRecords({}, loaded, HEAD_GRANTS, company);
    }),
  );
  /** The pipeline's apply-command Action of one command, prepared: one company transaction. */
  const applyCommand = Effect.fn('PipelineDemoSeedPostgres.apply')(function* applyCommand(
    command: typeof ApplyCommandPayloadSchema.Type,
  ) {
    const actionInvocationId = yield* nextId;
    const prepared = { actionInvocationId, payload: command };
    return yield* inScope(company, (transaction) =>
      persistenceService(transaction, { prepared, scope: company }).pipe(
        Effect.flatMap((pipeline) => pipeline.apply(command.command, command.expectedRevision, actionInvocationId)),
      ),
    );
  });
  let writes = 0;
  /** The seed's owner session: the pipeline's records read and apply-command Action, across the JSON wire. */
  const session: SeedOwnerClient = {
    call: (audience, path, payloadSchema, payload, resultSchema) =>
      Effect.gen(function* pipelineAction() {
        expect([audience, path]).toEqual(['sales-pipeline', '/sales-pipeline/actions/apply-command']);
        const wire = yield* Schema.encodeUnknownEffect(payloadSchema)(payload);
        const { result } = yield* applyCommand(yield* Schema.decodeUnknownEffect(ApplyCommandPayloadSchema)(wire));
        writes += 1;
        const encoded = yield* Schema.encodeEffect(ApplyCommandResultSchema)(result);
        return yield* Schema.decodeUnknownEffect(resultSchema)(encoded);
      }).pipe(Effect.mapError(refused('Sales pipeline apply-command')), Effect.provide(services)),
    read: (audience, schema) =>
      Effect.gen(function* pipelineRead() {
        expect(audience).toBe('sales-pipeline');
        const encoded = yield* Schema.encodeEffect(RecordsResponseSchema)(yield* records);
        return yield* Schema.decodeUnknownEffect(schema)(encoded);
      }).pipe(Effect.mapError(refused('Sales pipeline records read'))),
  };

  const deployment = yield* ontosSearchCorpusDeployment(tenantId);
  const corpus = makePostgresCoreSearchStaffCorpus(runtime, { ...deployment, enrollment: ENROLLMENT });
  /** The head of sales' authorization: the Opportunity unit in the company, every record. */
  const head: CoreSearchStaffAuthorization = {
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
      .queryPage(pageRequest(tenantId, deployment.binding.fingerprint, text), head, {
        ...tenant,
        legalEntityId: selected,
      })
      .pipe(Effect.map(shown));

  yield* seedPipeline(session, SEED_DAY);
  const seeded = yield* records;
  const writtenOnce = writes;
  expect(writtenOnce).toBe(opportunities.length);
  expect(seeded.items).toHaveLength(opportunities.length);

  // A seeded Opportunity is found by its title in the company, and by nobody in another company.
  const [{ title } = { title: '' }] = opportunities;
  const titled: readonly string[] = seeded.items.filter((item) => item.title === title).map(({ id }) => id);
  const word = title.split(/\s+/u).toSorted((left, right) => right.length - left.length)[0] ?? '';
  const found = yield* search(word);
  expect(titled.length).toBeGreaterThan(0);
  expect(found.total).toBe(titled.length);
  expect(found.ids.every((id) => titled.includes(id))).toBe(true);
  expect(found.ids).toHaveLength(Math.min(10, titled.length));
  expect(yield* search(word, otherCompanyId)).toEqual({ ids: [], total: 0 });

  // A second run finds everything in place: no Action, the same document revision, the same page.
  yield* seedPipeline(session, SEED_DAY);
  expect(writes).toBe(writtenOnce);
  expect((yield* records).revision).toBe(seeded.revision);
  expect(yield* search(word)).toEqual(found);
});

it.layer(services, { excludeTestServices: true })('Sales pipeline demo seed on native PostgreSQL', (suite) => {
  suite.effect(
    'seeds the Opportunities through the pipeline, finds one in staff search and writes nothing on a rerun',
    () => pipelineDemoSeed().pipe(Effect.scoped),
    { timeout: 120_000 },
  );
});
