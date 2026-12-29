import { DATABASE_POOLS, loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  CORE_SEARCH_STAFF_NO_EPOCH,
  CoreSearchStaffWriters,
  coreSearchStaffRegistrationFingerprint,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffAuthorization } from '@app/core-runtime/search/foundation/contracts';
import { ontosSearchCorpusDeployment } from '@app/core-runtime/search/foundation/staff-corpus';
import type { CoreSearchStructuredPageRequestInput } from '@app/core-runtime/search/structured/contracts';
import { makePostgresCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/live';
import { makeCoreSearchStaffWriters } from '@app/core-runtime/search/structured/persistence-write';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Effect, Layer, Schema, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { expect, it } from 'effect-rstest';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { ApplyCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import { SubmitStorefrontInquiryPayloadSchema } from '../../shared/actions/submit-storefront-inquiry.ts';
import { taskStaffIndexUnit } from '../../src/search/task.staff-index.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { workTasksManifest } from '../../vertical.manifest.ts';

/*
 * The Task unit of the OntOS Search staff corpus on native PostgreSQL: Core's staff store and the Work row in one
 * database, every Work change made by Work Tasks' own persistence as the runtime role in a company transaction, and
 * every search asked through Core's production staff page. A Task is found by its title and its title prefix, its id and its
 * inquiry's sender in the commit that files it; a change that rolls back leaves nothing to find. A staff member
 * without the Task read, one whose read admits only Tasks assigned to them, or one in another company finds nothing
 * and learns no count. A hidden Task leaves the corpus in the commit that hides it.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const registrations = projectOntosStaffSearchRegistrations(workTasksManifest) ?? [];
const staffWriters = makeCoreSearchStaffWriters({
  registrations,
  writerModuleKey: taskStaffIndexUnit.writerModuleKey,
});

const nextId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

class RolledBack extends Schema.TaggedError<RolledBack>()('RolledBack', {}) {}

type RawTransaction = Parameters<
  Parameters<Effect.Success<ReturnType<typeof makeCoreDatabase>>['executor']['transaction']>[0]
>[0];

/** A list predicate of one condition. */
const only = (condition: typeof ListAccessConditionSchema.Encoded): ListAccessPredicate => ({
  groups: [{ clauses: [{ conditions: [Schema.decodeSync(ListAccessConditionSchema)(condition)] }] }],
});
const allInScope = only({ _tag: 'AllInScope' });
const tenantSlug = (tenantId: string) => ['task-staff', tenantId].join('-');

/** A storefront inquiry about `subject`, filed as a new Task. */
const inquiry = (requestId: string, subject: string) =>
  Schema.decodeEffect(SubmitStorefrontInquiryPayloadSchema)({
    description: 'Zákazník se ptá na dostupnost.',
    storefrontInquiry: {
      email: 'jana.novakova@example.cz',
      kind: 'PRODUCT_QUESTION',
      message: 'Máte skladem?',
      name: 'Jana Nováková',
      requestId,
      subject,
    },
    title: `Dotaz: ${subject}`,
  }).pipe(Effect.map((payload) => ({ _tag: 'CreateTask' as const, ...payload })));

const makeWorkDatabase = Effect.fn('TaskStaffSearchPostgres.database')(function* workDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const tenantId = yield* nextId;
  const legalEntityId = yield* nextId;
  const otherLegalEntityId = yield* nextId;
  const principalId = yield* nextId;
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
        values (${tenantId}::uuid, ${tenantSlug(tenantId)}, 'Task staff search', 'active', 'cs')`,
  );
  for (const company of [legalEntityId, otherLegalEntityId]) {
    yield* owner.executor.execute(
      sql`insert into core.legal_entities
            (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
          values (${company}::uuid, ${tenantId}::uuid, 'Servis s.r.o.', 'CZ', ${company}, 'active')`,
    );
  }
  // What Core does when Work Tasks is activated: the Tenant's corpus and the Task unit.
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, { moduleKey: taskStaffIndexUnit.moduleId, registrations, tenantId }),
  );
  const tenant: OperationalScope = {
    ...(yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authContextRef: 'job:task-staff-search-postgres:run:1',
      authMethod: 'system',
      principalId,
      tenantId,
    })),
    correlationId: 'task-staff-search-postgres',
  };
  const company: OperationalScope = { ...tenant, legalEntityId };
  const writers = yield* staffWriters;
  /** One runtime-role transaction in `scope`; it commits when `work` succeeds and rolls back otherwise. */
  const inScope = <Value, Failure>(
    scope: OperationalScope,
    work: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
  ) =>
    runtime.executor
      .transaction((raw: RawTransaction) =>
        installOperationalScope(raw, scope, ENROLLMENT).pipe(Effect.orDie, Effect.flatMap(work)),
      )
      .pipe(Effect.provideService(CoreSearchStaffWriters, writers));
  const deployment = yield* ontosSearchCorpusDeployment(tenantId);
  const corpus = makePostgresCoreSearchStaffCorpus(runtime, { ...deployment, enrollment: ENROLLMENT });
  const profileFingerprint = deployment.binding.fingerprint;
  /** A staff member's authorization of the Task unit with `predicate` in the company, or of nothing. */
  const authorized = (predicate?: ListAccessPredicate): CoreSearchStaffAuthorization => ({
    units:
      predicate === undefined
        ? []
        : registrations.map((registration) => ({
            hiddenTitle: false,
            hiddenWeightClasses: [],
            legalEntityIds: [legalEntityId],
            predicate,
            registrationFingerprint: coreSearchStaffRegistrationFingerprint(registration, profileFingerprint),
            tenantWide: false,
            unit: registration.unit,
          })),
  });
  const lexicalRequest = (text: string, prefix: boolean): CoreSearchStructuredPageRequestInput => ({
    binding: 'task-staff-search-postgres',
    counts: [],
    filters: [],
    include: { matchedMembers: 0, total: true },
    lexical: {
      query: text,
      request: {
        policy: { morphology: { kind: 'disabled' }, prefix, synonyms: false, typo: { kind: 'disabled' } },
        rules: [],
        scope: deployment.binding.lexicalScope,
        slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
      },
    },
    order: { kind: 'name' },
    pageSize: 10,
    profileFingerprint,
    unit: deployment.corpus,
  });
  /** A typed word or prefix is a lexical request; a whole code is an exact code probe, as the Shell asks both. */
  const request = (text: string, kind: 'code' | 'prefix' | 'word'): CoreSearchStructuredPageRequestInput => {
    const lexical = lexicalRequest(text, kind === 'prefix');
    return kind === 'code'
      ? { ...Struct.omit(lexical, ['lexical']), codes: { compatibility: 'strict', prefix: false, probes: [text] } }
      : lexical;
  };
  /** The Task ids a staff member finds for `text` and the total they are told. */
  const search = (
    text: string,
    authorization: CoreSearchStaffAuthorization,
    options: { readonly kind?: 'code' | 'prefix' | 'word'; readonly legalEntityId?: string } = {},
  ) =>
    corpus
      .queryPage(request(text, options.kind ?? 'word'), authorization, {
        ...tenant,
        legalEntityId: options.legalEntityId ?? legalEntityId,
      })
      .pipe(
        Effect.map((page) => ({ ids: page.hits.map(({ document }) => document.ref.resourceId), total: page.total })),
      );
  return { authorized, company, inScope, otherLegalEntityId, principalId, search, tenant };
});

it.layer(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer), { excludeTestServices: true })(
  'Task staff search on native PostgreSQL',
  (suite) => {
    suite.effect(
      'finds a Task in the commit that files it, only by staff its read admits, and loses it when hidden',
      () =>
        Effect.gen(function* taskStaffSearch() {
          const database = yield* makeWorkDatabase();
          const { company } = database;

          // The unit serves before any Task: the first build of an empty Tenant.
          yield* database.inScope(database.tenant, (transaction) =>
            Effect.gen(function* firstBuild() {
              const writer = yield* (yield* CoreSearchStaffWriters).forTransaction(transaction);
              const { buildingEpoch } = yield* writer.changeEpoch(
                { kind: 'begin-first', unit: taskStaffIndexUnit },
                database.tenant,
              );
              yield* writer.changeEpoch(
                {
                  expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
                  kind: 'flip',
                  nextEpoch: buildingEpoch ?? '',
                  unit: taskStaffIndexUnit,
                },
                database.tenant,
              );
            }),
          );

          // A storefront inquiry files the Task and its entry in one commit.
          const taskId = yield* nextId;
          const filed = yield* inquiry(yield* nextId, 'Šroubovák Kryptonit');
          yield* database.inScope(company, (transaction) =>
            persistenceService(transaction, { scope: company }).pipe(
              Effect.flatMap((work) => work.submitStorefrontInquiry(filed, taskId)),
            ),
          );
          // A filing that rolls back leaves no Task and nothing to find.
          const lostId = yield* nextId;
          const lost = yield* inquiry(yield* nextId, 'Kladivo Ztracené');
          yield* Effect.flip(
            database.inScope(company, (transaction) =>
              persistenceService(transaction, { scope: company }).pipe(
                Effect.flatMap((work) => work.submitStorefrontInquiry(lost, lostId)),
                Effect.andThen(Effect.fail(new RolledBack())),
              ),
            ),
          );

          const everyTask = database.authorized(allInScope);
          const found = { ids: [taskId], total: 1 };
          const nothing = { ids: [], total: 0 };
          expect(yield* database.search('Kryptonit', everyTask)).toEqual(found);
          expect(yield* database.search('Kryptoni', everyTask, { kind: 'prefix' })).toEqual(found);
          expect(yield* database.search(taskId, everyTask, { kind: 'code' })).toEqual(found);
          expect(yield* database.search('Nováková', everyTask)).toEqual(found);
          expect(yield* database.search('Ztracené', everyTask)).toEqual(nothing);

          // Without the Task read, with a read of only the Tasks assigned to someone else, or in another company:
          // nothing is found and the total stays zero.
          const assignedElsewhere = database.authorized(
            only({ _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: yield* nextId } }),
          );
          for (const [text, kind] of [
            ['Kryptonit', 'word'],
            ['Kryptoni', 'prefix'],
            [taskId, 'code'],
            ['Nováková', 'word'],
          ] as const) {
            expect(yield* database.search(text, database.authorized(), { kind })).toEqual(nothing);
            expect(yield* database.search(text, assignedElsewhere, { kind })).toEqual(nothing);
            expect(
              yield* database.search(text, everyTask, { kind, legalEntityId: database.otherLegalEntityId }),
            ).toEqual(nothing);
          }

          // Cancelling and hiding the Task tombstones its entry in the commit that hides it.
          const taskRef = {
            moduleId: 'work.tasks',
            resourceId: taskId,
            resourceType: 'work.tasks.task',
            tenantId: company.tenantId,
          };
          for (const [index, command] of [
            { _tag: 'ChangeTaskState', state: 'CANCELLED', taskRef },
            { _tag: 'SetTaskArchived', archived: true, taskRef },
          ].entries()) {
            const payload = yield* Schema.decodeUnknownEffect(ApplyCommandPayloadSchema)({
              command,
              expectedRevision: index + 1,
            });
            yield* database.inScope(company, (transaction) =>
              persistenceService(transaction, { prepared: payload, scope: company }).pipe(
                Effect.flatMap((work) => work.apply(payload.command, payload.expectedRevision, `${taskId}-${index}`)),
              ),
            );
            if (index === 0) {
              expect(yield* database.search('Zrušený', everyTask)).toEqual(found);
            }
          }
          expect(yield* database.search('Kryptonit', everyTask)).toEqual(nothing);
        }),
    );
  },
);
