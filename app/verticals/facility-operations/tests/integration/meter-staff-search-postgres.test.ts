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
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Effect, Layer, Schema, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { describe, expect, it } from 'effect-rstest';

import { provisionOntosSearchStaffCorpus } from '../../../../packages/core-runtime/src/search/foundation/staff-provisioning.ts';
import { ApplyCommandPayloadSchema } from '../../shared/actions/apply-command.ts';
import { meterStaffIndexUnit } from '../../src/search/meter.staff-index.ts';
import { persistenceService } from '../../src/services/persistence.service.ts';
import { facilityOperationsManifest } from '../../vertical.manifest.ts';

/*
 * The Meter unit of the OntOS Search staff corpus on native PostgreSQL: Core's staff store and the meter agenda row in
 * one database, every meter command applied by Facility Operations' own persistence as the runtime role in a company
 * transaction, and every search asked through Core's production staff page. A meter is found by its serial number,
 * its serial number prefix, its supply point and medium in the commit that creates it, never by the supplier its
 * operational read does not open; a command that rolls back leaves nothing to find. A staff member without the meter
 * read or in another company finds nothing and learns no count. A retired meter leaves the corpus in the commit that
 * retires it.
 */

const ENROLLMENT = defineDatabaseIdentityEnrollment([]);
const registrations = projectOntosStaffSearchRegistrations(facilityOperationsManifest) ?? [];
const staffWritersLive = CoreSearchStaffWritersLive({
  registrations,
  writerModuleKey: meterStaffIndexUnit.writerModuleKey,
});
const services = Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Reactivity.layer);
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
const tenantSlug = (tenantId: string) => ['meter-staff', tenantId].join('-');

/** A meter command as the Action payload at `expectedRevision`. */
const command = (value: (typeof ApplyCommandPayloadSchema.Encoded)['command'], expectedRevision: number) =>
  Schema.decodeEffect(ApplyCommandPayloadSchema)({ command: value, expectedRevision });

/** A facility manager's prepared grants: every agenda read and written. */
const manager = { readAll: true, readOperational: true, writeAll: true, writeOperational: true } as const;

const makeFacilityDatabase = Effect.fn('MeterStaffSearchPostgres.database')(function* facilityDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const runtime = yield* makeCoreDatabase(connections.runtime, DATABASE_POOLS.ownerRequest);
  const owner = yield* makeCoreDatabase(connections.admin, DATABASE_POOLS.operator);
  const tenantId = yield* nextId;
  const legalEntityId = yield* nextId;
  const otherLegalEntityId = yield* nextId;
  const principalId = yield* nextId;
  yield* owner.executor.execute(
    sql`insert into core.tenants (tenant_id, slug, name, status, default_locale)
        values (${tenantId}::uuid, ${tenantSlug(tenantId)}, 'Meter staff search', 'active', 'cs')`,
  );
  for (const company of [legalEntityId, otherLegalEntityId]) {
    yield* owner.executor.execute(
      sql`insert into core.legal_entities
            (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
          values (${company}::uuid, ${tenantId}::uuid, 'Servis s.r.o.', 'CZ', ${company}, 'active')`,
    );
  }
  // What Core does when Facility Operations is activated: the Tenant's corpus and its units.
  yield* owner.executor.transaction((transaction) =>
    provisionOntosSearchStaffCorpus(transaction, {
      moduleKey: meterStaffIndexUnit.moduleId,
      registrations,
      tenantId,
    }),
  );
  const tenant: OperationalScope = {
    ...Schema.decodeSync(TrustedPrincipalContextSchema)({
      authContextRef: 'job:meter-staff-search-postgres:run:1',
      authMethod: 'system',
      principalId,
      tenantId,
    }),
    correlationId: 'meter-staff-search-postgres',
  };
  const company: OperationalScope = { ...tenant, legalEntityId };
  /** One runtime-role transaction in `scope`; it commits when `work` succeeds and rolls back otherwise. */
  const inScope = <Value, Failure>(
    scope: OperationalScope,
    work: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, CoreSearchStaffWriters>,
  ) =>
    runtime.executor
      .transaction((raw: RawTransaction) =>
        installOperationalScope(raw, scope, ENROLLMENT).pipe(Effect.orDie, Effect.flatMap(work)),
      )
      .pipe(Effect.provide(staffWritersLive));
  const deployment = yield* ontosSearchCorpusDeployment(tenantId);
  const corpus = makePostgresCoreSearchStaffCorpus(runtime, { ...deployment, enrollment: ENROLLMENT });
  const profileFingerprint = deployment.binding.fingerprint;
  /** A staff member's authorization of the facility units with `predicate` in the company, or of nothing. */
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
    binding: 'meter-staff-search-postgres',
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
  /** The record ids a staff member finds for `text` and the total they are told. */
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

describe('Meter staff search on native PostgreSQL', () => {
  it.live('finds a meter in the commit that creates it, only by its operational facts and staff its read admits', () =>
    Effect.gen(function* meterStaffSearch() {
      const database = yield* makeFacilityDatabase();
      const { company } = database;

      // The unit serves before any meter: the first build of an empty Tenant.
      yield* database.inScope(database.tenant, (transaction) =>
        Effect.gen(function* firstBuild() {
          const writer = yield* (yield* CoreSearchStaffWriters).forTransaction(transaction);
          const { buildingEpoch } = yield* writer.changeEpoch(
            { kind: 'begin-first', unit: meterStaffIndexUnit },
            database.tenant,
          );
          yield* writer.changeEpoch(
            {
              expectedEpoch: CORE_SEARCH_STAFF_NO_EPOCH,
              kind: 'flip',
              nextEpoch: buildingEpoch ?? '',
              unit: meterStaffIndexUnit,
            },
            database.tenant,
          );
        }),
      );
      /** Applies one meter command as Action `invocationId` in a company transaction; `fail` rolls it back. */
      const apply = (payload: Effect.Success<ReturnType<typeof command>>, invocationId: string, fail = false) =>
        database.inScope(company, (transaction) =>
          persistenceService(transaction, { preparedGrants: manager, scope: company }).pipe(
            Effect.flatMap((facility) => facility.apply(payload.command, payload.expectedRevision, invocationId)),
            Effect.andThen(fail ? Effect.fail(new RolledBack()) : Effect.void),
          ),
        );

      const meterId = yield* nextId;
      const meter = {
        _tag: 'MeterCreate',
        consumer: 'Nájemce Kavárna',
        medium: 'ELECTRICITY',
        serialNumber: 'EL-2026-0042',
        supplier: 'Dodavatel Proudomil',
        supplyPoint: 'EAN859182400100000042',
        unit: 'kWh',
      } as const;
      yield* apply(yield* command(meter, 0), meterId);
      // A creation that rolls back leaves no meter and nothing to find.
      yield* Effect.flip(
        apply(
          yield* command({ ...meter, medium: 'WATER', serialNumber: 'VO-2026-0007', unit: 'm3' }, 1),
          yield* nextId,
          true,
        ),
      );

      const everyMeter = database.authorized(allInScope);
      const found = { ids: [`${company.legalEntityId}.${meterId}`], total: 1 };
      const nothing = { ids: [], total: 0 };
      expect(yield* database.search('EL-2026-0042', everyMeter)).toEqual(found);
      expect(yield* database.search('EL-20', everyMeter, { kind: 'prefix' })).toEqual(found);
      expect(yield* database.search('EAN859182400100000042', everyMeter, { kind: 'code' })).toEqual(found);
      expect(yield* database.search('Elektřina', everyMeter)).toEqual(found);
      // The supplier and consumer are not facts the meter read opens: no entry carries them.
      expect(yield* database.search('Proudomil', everyMeter)).toEqual(nothing);
      expect(yield* database.search('VO-2026-0007', everyMeter)).toEqual(nothing);

      // Without the meter read or in another company: nothing is found and the total stays zero.
      for (const [text, kind] of [
        ['EL-2026-0042', 'word'],
        ['EL-20', 'prefix'],
        ['EAN859182400100000042', 'code'],
      ] as const) {
        expect(yield* database.search(text, database.authorized(), { kind })).toEqual(nothing);
        expect(yield* database.search(text, everyMeter, { kind, legalEntityId: database.otherLegalEntityId })).toEqual(
          nothing,
        );
      }

      // Retiring the meter tombstones its entry in the commit that retires it.
      const { _tag: _create, ...fields } = meter;
      yield* apply(yield* command({ ...fields, _tag: 'MeterUpdate', meterId, status: 'RETIRED' }, 1), yield* nextId);
      expect(yield* database.search('EL-2026-0042', everyMeter)).toEqual(nothing);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
