import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { CoreSearchStaffUnitSchema } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochCommandInput,
  CoreSearchStaffUnitRegistration,
} from '@app/core-runtime/search/foundation/contracts';
import {
  ontosSearchCorpusDeployment,
  ontosSearchCorpusUnit,
  ontosSearchLexicalScope,
} from '@app/core-runtime/search/foundation/staff-corpus';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { compareCoreSearchText } from '@app/core-runtime/search/structured/contracts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/in-memory';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ProjectPersistenceUnavailable, ProjectSchema } from '../../shared/domain/project.ts';
import type { Project } from '../../shared/domain/project.ts';
import { makeCreateProjectHandler } from '../../src/actions/create-project.action.ts';
import { makeUpdateProjectHandler } from '../../src/actions/update-project.action.ts';
import {
  projectStaffIndexer,
  projectStaffIndexUnit,
  projectStaffIndexUpsert,
  rebuildProjectStaffIndex,
} from '../../src/search/project-staff-index.ts';
import type {
  ProjectStaffIndexTransact,
  ProjectStaffSource,
  ProjectStaffState,
  ProjectStaffWork,
} from '../../src/search/project-staff-index.ts';
import { projectsManifest } from '../../vertical.manifest.ts';
import { creatorId, ownerId, tenantId } from '../support/project.ts';

/*
 * The Project unit of the OntOS Search staff corpus, proven on both sides of a commit. The owner
 * database below keeps the Project rows and the staff corpus as one committed state: a
 * transaction works on a copy of the committed Projects, its staff writes run on Core's in-memory
 * staff corpus rebuilt from every committed staff write, and only a successful transaction
 * publishes its Project changes and its staff writes together. The Project changes run through the
 * real Create and Update handlers with services that write the entry the way the registered
 * service factories do: the persistence change, then the indexer of the same transaction.
 */

const MODULE = projectStaffIndexUnit.writerModuleKey;
const companyA = '30000000-0000-4000-8000-00000000000a';
const principalInput = {
  authBindingId: '40000000-0000-4000-8000-000000000002',
  authContextRef: 'better-auth-session:project-staff-index-test',
  authMethod: 'session',
  principalId: creatorId,
  tenantId,
} as const;
const decodePrincipal = Schema.decodeSync(TrustedPrincipalContextSchema);
const correlationId = 'project-staff-index-test';
/** Every Project change and the rebuild run in Tenant context. */
const tenantScope: OperationalScope = { ...decodePrincipal(principalInput), correlationId };
/** A caller who selected a company: Projects stay Tenant records. */
const companyScope: OperationalScope = {
  ...decodePrincipal({ ...principalInput, legalEntityId: companyA }),
  correlationId,
};

const projectId = (suffix: string) => `50000000-0000-4000-8000-${suffix.padStart(12, '0')}`;
const APOLLO = projectId('1');
const GEMINI = projectId('2');
const MERCURY = projectId('3');

/** The registrations the module manifest publishes, exactly as Core provisions them. */
const RegistrationsSchema = Schema.Struct({
  staffSearch: Schema.Array(
    Schema.Struct({
      declaration: Schema.Struct({
        dimensions: Schema.Array(Schema.String),
        exactLookup: Schema.Boolean,
        fieldGrantsInexpressible: Schema.Boolean,
        legalEntityScope: Schema.Literals(['forbidden', 'optional', 'required']),
        searchable: Schema.Boolean,
      }),
      unit: CoreSearchStaffUnitSchema,
    }),
  ),
});
const provisioned: readonly CoreSearchStaffUnitRegistration[] = Schema.decodeUnknownSync(RegistrationsSchema)(
  projectsManifest.publicSurface,
).staffSearch;

/** One staff write or epoch change of a transaction, published with its commit. */
type StaffStep =
  | { readonly command: CoreSearchStaffEpochCommandInput; readonly kind: 'epoch'; readonly scope: OperationalScope }
  | { readonly input: CoreSearchStaffEntryWriteInput; readonly kind: 'write'; readonly scope: OperationalScope };

/** The committed state of the owner database: its Project rows and every committed staff step. */
interface OwnerDatabase {
  readonly projects: Map<string, ProjectStaffState>;
  readonly staff: StaffStep[];
  /** The units Core provisioned for the Tenant: none before the module is activated. */
  readonly units: readonly CoreSearchStaffUnitRegistration[];
}

const ownerDatabase = (
  units: readonly CoreSearchStaffUnitRegistration[],
  projects: readonly ProjectStaffState[] = [],
): OwnerDatabase => ({
  projects: new Map(projects.map((project) => [project.projectId, project])),
  staff: [],
  units,
});

const stateOf = (id: string, name: string, prefix: string, shortText: string | null = null): ProjectStaffState => ({
  name,
  prefix,
  projectId: id,
  revision: 1,
  shortText,
  tenantId,
});

/** Replays one committed staff step on Core's writer. */
const replay = (writer: CoreSearchStaffWriterService, step: StaffStep) =>
  step.kind === 'write'
    ? Effect.asVoid(writer.write(step.input, step.scope))
    : Effect.asVoid(writer.changeEpoch(step.command, step.scope));

/** The staff corpus as the committed staff steps left it; a corpus the harness cannot rebuild is a defect. */
const corpusOf = Effect.fn('ProjectStaffIndexTest.corpus')(function* corpusOf(database: OwnerDatabase) {
  const { binding, corpus: unit } = yield* Effect.orDie(ontosSearchCorpusDeployment(tenantId));
  const corpus = yield* Effect.orDie(
    makeInMemoryCoreSearchStaffCorpus({ binding, corpus: unit, units: database.units }),
  );
  const writer = corpus.writer(MODULE);
  yield* Effect.orDie(
    Effect.forEach(database.staff, (step) => replay(writer, step), { concurrency: 1, discard: true }),
  );
  return { binding, corpus };
});

/** The writer of one transaction: Core's writer, recording every step it applied. */
const recordingWriter = (writer: CoreSearchStaffWriterService, steps: StaffStep[]): CoreSearchStaffWriterService => ({
  changeEpoch: (command, scope) =>
    writer
      .changeEpoch(command, scope)
      .pipe(Effect.tap(() => Effect.sync(() => steps.push({ command, kind: 'epoch', scope })))),
  write: (input, scope) =>
    writer.write(input, scope).pipe(Effect.tap(() => Effect.sync(() => steps.push({ input, kind: 'write', scope })))),
});

const missing = () =>
  new ProjectPersistenceUnavailable({ code: 'project_persistence_unavailable', reason: 'Project is missing' });

/** The Project rows of one transaction, read as the owner's staff source reads them. */
const sourceOf = (rows: ReadonlyMap<string, ProjectStaffState>): ProjectStaffSource => ({
  page: (after, limit) =>
    Effect.succeed(
      [...rows.values()]
        .filter(({ projectId: id }) => after === undefined || compareCoreSearchText(id, after) > 0)
        .toSorted((left, right) => compareCoreSearchText(left.projectId, right.projectId))
        .slice(0, limit),
    ),
  state: (id) =>
    Option.match(Option.fromUndefinedOr(rows.get(id)), {
      onNone: () => Effect.fail(missing()),
      onSome: (row) => Effect.succeed(row),
    }),
});

/**
 * Runs `body` as one owner transaction: on a copy of the committed Projects, with the staff
 * writer of the same transaction. Only a successful body publishes its Projects and staff steps.
 */
const inTransaction = <Value, Failure, Requirements = never>(
  database: OwnerDatabase,
  body: (work: ProjectStaffWork, rows: Map<string, ProjectStaffState>) => Effect.Effect<Value, Failure, Requirements>,
): Effect.Effect<Value, Failure, Requirements> =>
  Effect.gen(function* ownerTransaction() {
    const rows = new Map(database.projects);
    const steps: StaffStep[] = [];
    const { corpus } = yield* corpusOf(database);
    const work: ProjectStaffWork = {
      source: sourceOf(rows),
      writer: Effect.succeed(recordingWriter(corpus.writer(MODULE), steps)),
    };
    const value = yield* body(work, rows);
    database.projects.clear();
    for (const [id, row] of rows) {
      database.projects.set(id, row);
    }
    database.staff.push(...steps);
    return value;
  });

const transactOf =
  (database: OwnerDatabase): ProjectStaffIndexTransact<never> =>
  (_scope, work) =>
    inTransaction(database, (staffWork) => work(staffWork));

const projectOf = (state: ProjectStaffState): Project =>
  Schema.decodeUnknownSync(ProjectSchema)({
    createdAt: '2026-09-03T12:00:00.000Z',
    createdByPrincipalId: creatorId,
    lifecycleState: 'active',
    name: state.name,
    ownerPrincipalId: ownerId,
    parentProjectId: null,
    prefix: state.prefix,
    projectId: state.projectId,
    shortText: state.shortText,
    tenantId: state.tenantId,
  });

/** Creates a Project through the Create handler, its entry written by the indexer of the same transaction. */
const createProject = (database: OwnerDatabase, created: ProjectStaffState) =>
  inTransaction(database, (work, rows) => {
    const indexer = projectStaffIndexer(work, tenantScope);
    return makeCreateProjectHandler(
      {
        create: () =>
          Effect.sync(() => {
            rows.set(created.projectId, created);
            return projectOf(created);
          }).pipe(Effect.tap((project) => indexer.index(project.projectId))),
        ownerEligibility: () => Effect.succeed('allowed'),
      },
      creatorId,
    )({ name: created.name, ownerPrincipalId: ownerId, prefix: created.prefix });
  });

/** Renames a Project through the Update handler at its next revision, its entry written in the same transaction. */
const renameProject = <Failure>(
  database: OwnerDatabase,
  id: string,
  name: string,
  after: Effect.Effect<void, Failure> = Effect.void,
) =>
  inTransaction(database, (work, rows) => {
    const indexer = projectStaffIndexer(work, tenantScope);
    return makeUpdateProjectHandler({
      findForLifecycleGuard: (lookup) =>
        Option.match(Option.fromUndefinedOr(rows.get(lookup)), {
          onNone: () => Effect.succeed({ _tag: 'not_found' } as const),
          onSome: (row) => Effect.succeed({ _tag: 'found', value: projectOf(row) } as const),
        }),
      update: (values) =>
        Option.match(Option.fromUndefinedOr(rows.get(values.projectId)), {
          onNone: () => Effect.fail(missing()),
          onSome: (row) => {
            const next = { ...row, name: values.name, revision: row.revision + 1, shortText: values.shortText };
            rows.set(row.projectId, next);
            return Effect.succeed(projectOf(next));
          },
        }).pipe(Effect.tap((project) => indexer.index(project.projectId))),
    })({ name, projectId: id }).pipe(Effect.tap(() => after));
  });

const tenantWideReader: CoreSearchStaffAuthorization = {
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [],
      predicate: { groups: [] },
      tenantWide: true,
      unit: projectStaffIndexUnit,
    },
  ],
};
/** A caller the Project read admits only in a company context, never tenant-wide. */
const companyOnlyReader: CoreSearchStaffAuthorization = {
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [companyA],
      predicate: { groups: [] },
      tenantWide: false,
      unit: projectStaffIndexUnit,
    },
  ],
};

const pageRequest = (
  fingerprint: string,
  overrides: Partial<CoreSearchStructuredPageRequestInput>,
): CoreSearchStructuredPageRequestInput => ({
  binding: 'project-staff-index-test',
  counts: [],
  filters: [],
  include: { matchedMembers: 0, total: true },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint: fingerprint,
  unit: ontosSearchCorpusUnit(tenantId),
  ...overrides,
});
const textQuery = (fingerprint: string, text: string) =>
  pageRequest(fingerprint, {
    lexical: {
      query: text,
      request: {
        policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
        rules: [],
        scope: ontosSearchLexicalScope(tenantId),
        slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
      },
    },
  });
const codeQuery = (fingerprint: string, code: string) =>
  pageRequest(fingerprint, { codes: { compatibility: 'strict', probes: [code] } });
const hitIds = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);

/** What a caller finds in the committed corpus for a text and for an exact code. */
const found = Effect.fn('ProjectStaffIndexTest.found')(function* found(
  database: OwnerDatabase,
  query: { readonly code?: string; readonly text?: string },
  authorization: CoreSearchStaffAuthorization = tenantWideReader,
  scope: OperationalScope = tenantScope,
) {
  const { binding, corpus } = yield* corpusOf(database);
  const request =
    query.code === undefined
      ? textQuery(binding.fingerprint, query.text ?? '')
      : codeQuery(binding.fingerprint, query.code);
  return hitIds(yield* corpus.queryPage(request, authorization, scope));
});

const isUnavailable = Schema.is(ProjectPersistenceUnavailable);

describe('Projects OntOS Search staff index', () => {
  it('writes a Tenant record: no legal entity, the record key, name, prefix and short text', () => {
    const upsert = projectStaffIndexUpsert(stateOf(APOLLO, 'Apollo', 'APL', 'Lunar landing'));
    expect(upsert.columns).toStrictEqual({
      listAccess: { recordKey: APOLLO, teamIds: [] },
      unit: projectStaffIndexUnit,
    });
    expect(upsert.version).toBe('1');
    expect(upsert.structured.codes.map(({ kind, target, value }) => ({ kind, target, value }))).toEqual([
      { kind: 'prefix', target: APOLLO, value: 'APL' },
    ]);
    expect(upsert.structured.fields.map(({ role, source, text }) => ({ fact: source?.fact, role, text }))).toEqual([
      { fact: 'name', role: 'title', text: 'Apollo' },
      { fact: 'short-text', role: 'secondary', text: 'Lunar landing' },
    ]);
  });

  it.effect('refuses a change in a Tenant Core has not provisioned and rolls the Project back', () =>
    Effect.gen(function* unprovisioned() {
      const database = ownerDatabase([]);
      const failure = yield* Effect.flip(createProject(database, stateOf(APOLLO, 'Apollo', 'APL')));
      expect(isUnavailable(failure) && failure.reason).toContain('has not provisioned');
      expect(database.projects.size).toBe(0);
      expect(database.staff).toEqual([]);
    }),
  );

  it.effect('finds a created Project in the commit that creates it, tenant-wide only', () =>
    Effect.gen(function* created() {
      const database = ownerDatabase(provisioned);
      yield* rebuildProjectStaffIndex({ scope: tenantScope, transact: transactOf(database) });
      yield* createProject(database, stateOf(APOLLO, 'Apollo', 'APL', 'Lunar'));
      expect(yield* found(database, { text: 'Apollo' })).toEqual([APOLLO]);
      expect(yield* found(database, { text: 'Lunar' })).toEqual([APOLLO]);
      expect(yield* found(database, { code: 'APL' })).toEqual([APOLLO]);
      // A company selection keeps the Tenant record visible under a tenant-wide decision.
      expect(yield* found(database, { text: 'Apollo' }, tenantWideReader, companyScope)).toEqual([APOLLO]);
      // A decision that admits the caller only per company never shows a record without a company.
      expect(yield* found(database, { text: 'Apollo' }, companyOnlyReader, companyScope)).toEqual([]);
    }),
  );

  it.effect('replaces the entry in the commit of an update; a failed change rolls both back', () =>
    Effect.gen(function* updated() {
      const database = ownerDatabase(provisioned);
      yield* rebuildProjectStaffIndex({ scope: tenantScope, transact: transactOf(database) });
      yield* createProject(database, stateOf(APOLLO, 'Apollo', 'APL'));
      yield* renameProject(database, APOLLO, 'Gemini');
      expect(yield* found(database, { text: 'Apollo' })).toEqual([]);
      expect(yield* found(database, { text: 'Gemini' })).toEqual([APOLLO]);
      const failure = yield* Effect.flip(renameProject(database, APOLLO, 'Mercury', Effect.fail(missing())));
      expect(isUnavailable(failure)).toBe(true);
      expect(database.projects.get(APOLLO)?.name).toBe('Gemini');
      expect(yield* found(database, { text: 'Mercury' })).toEqual([]);
      expect(yield* found(database, { text: 'Gemini' })).toEqual([APOLLO]);
    }),
  );

  it.effect('rebuilds every existing Project into a new epoch in short pages and serves it', () =>
    Effect.gen(function* rebuilt() {
      const database = ownerDatabase(provisioned, [
        stateOf(MERCURY, 'Mercury', 'MER'),
        stateOf(APOLLO, 'Apollo', 'APL'),
        stateOf(GEMINI, 'Gemini', 'GEM'),
      ]);
      // Before any epoch is served, the Projects that already exist are not searchable.
      expect(yield* found(database, { text: 'Apollo' })).toEqual([]);
      const served = yield* rebuildProjectStaffIndex({
        pageSize: 2,
        scope: tenantScope,
        transact: transactOf(database),
      });
      expect(served).toEqual({ servingEpoch: '1' });
      expect(yield* found(database, { code: 'APL' })).toEqual([APOLLO]);
      expect(yield* found(database, { code: 'GEM' })).toEqual([GEMINI]);
      expect(yield* found(database, { code: 'MER' })).toEqual([MERCURY]);
      // A rebuild runs tenant-wide only.
      const refused = yield* Effect.flip(
        rebuildProjectStaffIndex({ scope: companyScope, transact: transactOf(database) }),
      );
      expect(isUnavailable(refused)).toBe(true);
    }),
  );
});
