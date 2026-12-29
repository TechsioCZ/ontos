import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CoreSearchStructuredBinding, OperationalScope, ScopedRoutineInvoker } from '@app/core-runtime';
import { projectOntosStaffSearchRegistrations } from '@app/core-runtime/modules/manifest';
import {
  CoreSearchStaffWriters,
  admitCoreSearchStaffRegistration,
  coreSearchStaffRegistrationFingerprint,
} from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffUnitInput,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { SymmyEffectIdSchema } from '@app/shared-contracts/symmy';
import { Layer, Context, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { SymmySyncAdmissionStaffRecordSchema } from '../../shared/domain/symmy-staff-records.ts';
import { symmyJobDetailRead } from '../../src/api/symmy-job-detail.read.ts';
import { symmySyncAdmissionDetailRead } from '../../src/api/symmy-sync-admission-detail.read.ts';
import { importJobStaffIndexUnit, upsertImportJobStaffIndexEntry } from '../../src/search/import-job.staff-index.ts';
import {
  syncAdmissionStaffIndexUnit,
  upsertSyncAdmissionStaffIndexEntry,
} from '../../src/search/sync-admission.staff-index.ts';
import {
  SymmyJobExecutionPersistence,
  SymmyJobExecutionPersistenceLive,
} from '../../src/services/symmy-job-execution-persistence.service.ts';
import {
  symmyJobStaffIndexEntry,
  symmySyncAdmissionStaffIndexEntry,
} from '../../src/services/symmy-staff-index.service.ts';
import { symmyIntegrationManifest } from '../../vertical.manifest.ts';

/*
 * Symmy jobs and synchronous admissions in the OntOS Search staff corpus. Each is indexed under its staff detail read
 * (`integration.symmy.import-job.read`, `integration.symmy.sync-admission.read`), decided by Core in the record's Legal
 * Entity: a staff member holding the read finds a record by its route, partner, id and status, by text and by prefix;
 * one without it finds nothing and learns no count. A changed record is found by its new status at once.
 */

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const jobId = '50000000-0000-4000-8000-000000000001';
const admissionId = '50000000-0000-4000-8000-000000000002';
const partnerPrincipalId = '60000000-0000-4000-8000-000000000001';

const tenantScope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:symmy-staff-search-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'symmy-staff-search-test',
};
const scope: OperationalScope = { ...tenantScope, legalEntityId };

const registrations = projectOntosStaffSearchRegistrations(symmyIntegrationManifest) ?? [];
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [
    { key: 'title', typo: true, weightClass: 'A' },
    { key: 'secondary', typo: true, weightClass: 'B' },
    { key: 'body', typo: false, weightClass: 'C' },
  ],
});
const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
const lexicalScope = {
  actualLanguage: 'cs',
  consumer: 'ontos-search',
  consumerScope: 'staff-corpus',
  tenantId,
} as const;
const decodedLexicalScope = Schema.decodeSync(LexicalScopeSchema)(lexicalScope);
const binding: CoreSearchStructuredBinding = {
  fingerprint: profileFingerprint,
  lexicalScope: decodedLexicalScope,
  profile,
  slicePin: coreSearchStableJson(decodedLexicalScope),
};
const corpusUnit = {
  moduleId: 'ontos-search',
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: 'ontos-search' },
  resourceType: 'ontos-search.entry',
  tenantId,
};

/** A staff member holding both Symmy staff reads in the Legal Entity and Tenant-wide. */
const granted: CoreSearchStaffAuthorization = {
  units: registrations.map((registration) => ({
    hiddenTitle: false,
    hiddenWeightClasses: [],
    legalEntityIds: [legalEntityId],
    predicate: {
      groups: [{ clauses: [{ conditions: [Schema.decodeSync(ListAccessConditionSchema)({ _tag: 'AllInScope' })] }] }],
    },
    registrationFingerprint: coreSearchStaffRegistrationFingerprint(registration, profileFingerprint),
    tenantWide: true,
    unit: registration.unit,
  })),
};
/** A staff member holding neither read: Core authorizes no Symmy unit. */
const ungranted: CoreSearchStaffAuthorization = { units: [] };

const request = (text: string, prefix: boolean): CoreSearchStructuredPageRequestInput => ({
  binding: 'symmy-staff-search',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  lexical: {
    query: text,
    request: {
      policy: { morphology: { kind: 'disabled' }, prefix, synonyms: false, typo: { kind: 'disabled' } },
      rules: [],
      scope: lexicalScope,
      slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
    },
  },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusUnit,
});
const found = (page: CoreSearchStructuredPage) => ({
  ids: page.hits.map(({ document }) => document.ref.resourceId),
  total: page.total,
});

const jobEntry = (status: string, version: number) =>
  symmyJobStaffIndexEntry({
    jobId,
    legalEntityId: Option.some(legalEntityId),
    partnerPrincipalId,
    routeKey: 'customersBatch',
    status,
    version,
  });
const admissionEntry = symmySyncAdmissionStaffIndexEntry({
  record: Schema.decodeUnknownSync(SymmySyncAdmissionStaffRecordSchema)({
    admissionId,
    admittedAt: '2026-12-01T10:00:00.000Z',
    legalEntityId,
    partnerPrincipalId,
    routeKey: 'inventoryStockBatch',
    status: 'admitted',
  }),
  version: 1,
});

const staffSearch = Effect.gen(function* staffSearch() {
  const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
    binding,
    corpus: yield* Schema.decodeEffect(CoreSearchProjectionUnitSchema)(corpusUnit),
    units: registrations,
  });
  const writer = corpus.writer(importJobStaffIndexUnit.writerModuleKey);
  const serve = (unit: CoreSearchStaffUnitInput) =>
    Effect.gen(function* serveUnit() {
      const opened = yield* writer.changeEpoch({ kind: 'begin', unit }, tenantScope);
      yield* writer.changeEpoch(
        { expectedEpoch: opened.servingEpoch, kind: 'flip', nextEpoch: opened.buildingEpoch ?? '', unit },
        tenantScope,
      );
    });
  yield* serve(importJobStaffIndexUnit);
  yield* serve(syncAdmissionStaffIndexUnit);
  const write = <Value, Failure>(operation: Effect.Effect<Value, Failure, CoreSearchStaffWriter>) =>
    operation.pipe(Effect.provideService(CoreSearchStaffWriter, writer));
  const search = (text: string, prefix: boolean, authorization: CoreSearchStaffAuthorization) =>
    corpus.queryPage(request(text, prefix), authorization, scope).pipe(Effect.map(found));
  return { search, write, writer };
});

describe('Symmy staff search', () => {
  it('indexes jobs and admissions under their staff detail reads', () => {
    expect(
      registrations.map((registration) => [registration.unit, admitCoreSearchStaffRegistration(registration)]),
    ).toEqual(
      expect.arrayContaining([
        [importJobStaffIndexUnit, { kind: 'indexed' }],
        [syncAdmissionStaffIndexUnit, { kind: 'indexed' }],
      ]),
    );
    expect(symmyJobDetailRead.descriptor.accessDeclaration?.key).toBe('integration.symmy.import-job.read');
    expect(symmySyncAdmissionDetailRead.descriptor.accessDeclaration?.key).toBe(
      'integration.symmy.sync-admission.read',
    );
    expect(new Map(registrations.map(({ listRead, unit }) => [unit.resourceType, listRead?.readKey]))).toEqual(
      new Map([
        [importJobStaffIndexUnit.resourceType, symmyJobDetailRead.descriptor.readKey],
        [syncAdmissionStaffIndexUnit.resourceType, symmySyncAdmissionDetailRead.descriptor.readKey],
      ]),
    );
  });

  it.effect('finds a job and an admission by text and prefix with the read, nothing and no count without it', () =>
    Effect.gen(function* symmySearch() {
      const { search, write } = yield* staffSearch;
      yield* write(upsertImportJobStaffIndexEntry(jobEntry('running', 2), scope));
      yield* write(upsertSyncAdmissionStaffIndexEntry(admissionEntry, scope));

      expect(yield* search('customersBatch', false, granted)).toEqual({ ids: [jobId], total: 1 });
      expect(yield* search('custom', true, granted)).toEqual({ ids: [jobId], total: 1 });
      expect(yield* search('inventoryStockBatch', false, granted)).toEqual({ ids: [admissionId], total: 1 });
      expect(yield* search('invent', true, granted)).toEqual({ ids: [admissionId], total: 1 });
      expect(yield* search('Symmy', false, granted)).toEqual({ ids: [jobId, admissionId], total: 2 });

      for (const [text, prefix] of [
        ['customersBatch', false],
        ['custom', true],
        ['inventoryStockBatch', false],
        ['Symmy', false],
      ] as const) {
        expect(yield* search(text, prefix, ungranted)).toEqual({ ids: [], total: 0 });
      }

      // The settlement rewrites the entry: the job is found by its new status, no longer by the old one.
      yield* write(upsertImportJobStaffIndexEntry(jobEntry('completed_all', 3), scope));
      expect(yield* search('completed', false, granted)).toEqual({ ids: [jobId], total: 1 });
      expect(yield* search('running', false, granted)).toEqual({ ids: [], total: 0 });
    }),
  );

  it.effect('writes the staff entry from narrow facts once per delivery without loading the full execution', () =>
    Effect.gen(function* narrowStaffFacts() {
      const { search, writer } = yield* staffSearch;
      const persistence = Context.get(
        yield* Layer.build(SymmyJobExecutionPersistenceLive).pipe(
          Effect.provideService(CoreSearchStaffWriters, { forTransaction: () => Effect.succeed(writer) }),
        ),
        SymmyJobExecutionPersistence,
      );
      const routeId = '70000000-0000-4000-8000-000000000001';
      const itemId = '70000000-0000-4000-8000-000000000002';
      const effectId = yield* Schema.decodeEffect(SymmyEffectIdSchema)('70000000-0000-4000-8000-000000000003');
      const effect = {
        effectKey: 'effect',
        itemId,
        ref: {
          effectId,
          mappingVersion: '1',
          occurrence: {
            occurrenceId: 'original',
            record: {
              entityKind: 'customer',
              issuerId: 'internal',
              route: { integrationRouteId: routeId, tenantId },
              sourceNamespace: 'fixtures',
              sourceRecordId: 'customer',
            },
          },
          operation: {
            entrypointKey: 'integration.symmy.fixture-effect',
            moduleId: 'integration.symmy',
            schemaVersion: '1',
          },
          routeRevision: '1',
        },
      };
      const outcome = { effectId, owner: 'integration.symmy', status: 'denied' } as const;
      let state: 'planned' | 'attempting' | 'indeterminate' | 'settled' = 'planned';
      let version = 0;
      let fullExecutionReads = 0;
      let staffFactReads = 0;
      const phaseOf = () => {
        if (state === 'settled') {
          return 'completed_all';
        }
        if (state === 'planned') {
          return 'admitted';
        }
        if (state === 'indeterminate') {
          return 'indeterminate';
        }
        return 'running';
      };
      const routineRow = (key: string) => {
        if (key === 'symmy-job.claim-effect') {
          version += 1;
          state = 'attempting';
          return { effect, mode: version === 1 ? 'execute' : 'recover', version };
        }
        if (key === 'symmy-job.settle-effect' && state === 'attempting') {
          version += 1;
          state = 'settled';
          return { applied: true };
        }
        if (key === 'symmy-job.read-staff-facts') {
          staffFactReads += 1;
          return {
            facts: {
              jobId,
              legalEntityId,
              partnerPrincipalId,
              routeKey: 'customersBatch',
              status: phaseOf(),
              version: version + 1,
            },
            state: 'FOUND',
          };
        }
        if (key === 'symmy-job.read-execution') {
          fullExecutionReads += 1;
          return { job: null, state: 'UNAVAILABLE' };
        }
        return { applied: false };
      };
      const invoker = (): ScopedRoutineInvoker => ({
        invoke: (routine) =>
          Schema.decodeUnknownEffect(routine.resultSchema)(routineRow(routine.routineKey)).pipe(
            Effect.map((row) => [row]),
            Effect.orDie,
          ),
      });
      const store = persistence.storeFor(invoker(), tenantId);
      const claim = yield* store.claim(jobId, effectId, 'original');
      // Claiming is a state transition only: the old per-transition staff writes are gone.
      expect(yield* search('running', false, granted)).toEqual({ ids: [], total: 0 });
      state = 'indeterminate';
      expect(yield* store.settle(jobId, effectId, 'original', claim.version, outcome)).toBe(false);
      expect(yield* store.markBlocked(jobId, effectId, 'original', claim.version)).toBe(false);
      expect(yield* store.markIndeterminate(jobId, effectId, 'original', claim.version)).toBe(false);
      expect(yield* store.markIndeterminate(jobId, effectId, 'original', claim.version, 'unavailable')).toBe(false);
      expect(yield* search('indeterminate', false, granted)).toEqual({ ids: [], total: 0 });
      yield* persistence.refreshStaffFor(invoker(), tenantId, jobId);
      expect(yield* search('indeterminate', false, granted)).toEqual({ ids: [jobId], total: 1 });
      const retry = yield* store.claim(jobId, effectId, 'retry');
      expect(retry).toMatchObject({ mode: 'recover', version: 2 });
      expect(yield* store.settle(jobId, effectId, 'retry', retry.version, outcome)).toBe(true);
      yield* persistence.refreshStaffFor(invoker(), tenantId, jobId);
      expect(yield* search('completed', false, granted)).toEqual({ ids: [jobId], total: 1 });
      expect(yield* search('running', false, granted)).toEqual({ ids: [], total: 0 });
      expect(fullExecutionReads).toBe(0);
      expect(staffFactReads).toBe(2);
    }),
  );
});
