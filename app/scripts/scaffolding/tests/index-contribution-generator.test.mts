import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Effect, Exit, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ListAccessConditionSchema } from '../../../packages/core-runtime/src/access/decision/list-access.ts';
import type { ListAccessPredicate } from '../../../packages/core-runtime/src/access/decision/list-access.ts';
import type { HolderSchema } from '../../../packages/core-runtime/src/access/model.ts';
import { TrustedPrincipalContextSchema } from '../../../packages/core-runtime/src/actions/principal-context.ts';
import type { OperationalScope } from '../../../packages/core-runtime/src/operations/context.ts';
import { AccessDeclarationSchema } from '../../../packages/core-runtime/src/authorization/access-declaration.ts';
import {
  admitCoreSearchStaffUnit,
  CoreSearchStaffLegalEntityScopeSchema,
  coreSearchStaffRegistrationFingerprint,
  CoreSearchStaffUnitSchema,
} from '../../../packages/core-runtime/src/search/foundation/contracts.ts';
import type {
  CoreSearchStaffAuthorization,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffUnitDeclaration,
  CoreSearchStaffUnitInput,
  CoreSearchStaffUnitRegistration,
} from '../../../packages/core-runtime/src/search/foundation/contracts.ts';
import { CoreSearchStaffWriter } from '../../../packages/core-runtime/src/search/foundation/staff-writer.ts';
import type { CoreSearchStaffWriterService } from '../../../packages/core-runtime/src/search/foundation/staff-writer.ts';
import { LexicalScopeSchema } from '../../../packages/core-runtime/src/search/lexical/contracts.ts';
import type { LexicalRequestInput } from '../../../packages/core-runtime/src/search/lexical/contracts.ts';
import type { CoreSearchStructuredBinding } from '../../../packages/core-runtime/src/search/projection.ts';
import {
  CoreSearchProjectionUnitSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredProfileSchema,
} from '../../../packages/core-runtime/src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredPage,
  CoreSearchStructuredPageRequestInput,
} from '../../../packages/core-runtime/src/search/structured/contracts.ts';
import { makeInMemoryCoreSearchStaffCorpus } from '../../../packages/core-runtime/src/search/structured/in-memory.ts';
import type { IndexContributionScaffoldConfig } from '../governed-contribution/index-contribution.mts';
import { normalizeGeneratedSlotEntry, readGeneratedSlotEntries, toCamelCase } from '../shared.mts';
import type { Mutation } from '../shared.mts';

/*
 * The generator, the CLI and the contract derivation load the owner modules natively, so they are loaded natively
 * here too: one module graph holds both the Core Runtime registrations the owners create and the Core Runtime that
 * checks them.
 */
const { deriveOntosModuleDeploymentContract } = await import(
  /* webpackIgnore: true */
  '../../generate-ontos-module-contract.mts'
);
const {
  patchStaffSearchRegistration,
  planIndexContributionScaffold,
  STAFF_INDEX_GENERATED_HEADER,
  STAFF_INDEX_LIST_ACCESS_COLUMNS,
  STAFF_INDEX_ROLES,
  STAFF_SEARCH_REGISTRATION_SLOT_END,
  STAFF_SEARCH_REGISTRATION_SLOT_START,
  STAFF_SEARCH_REGISTRATIONS_FILE,
} = await import(
  /* webpackIgnore: true */
  '../governed-contribution/index-contribution.mts'
);
const { getHelpText, runScaffoldEffect } = await import(
  /* webpackIgnore: true */
  '../cli.mts'
);

/*
 * The staff index contribution generator, planned against the real Party Registry module that also declares one new
 * resource, `nickname`, in a disposable workspace: the generated writer compiles and loads against the real Core
 * Runtime package, writes its entries through the Core staff writer port (here the in-memory staff corpus, the oracle
 * of the Core routine), and the unit is registered in the module's UI-free registrations module, which the manifest
 * spreads into its deployment contract.
 */

const appRoot = fileURLToPath(new URL('../../../', import.meta.url));
const vertical = 'party-registry';
const moduleId = 'party.registry';
const manifestFile = `verticals/${vertical}/vertical.manifest.ts`;
const registrationsFile = `verticals/${vertical}/${STAFF_SEARCH_REGISTRATIONS_FILE}`;
const contributionFile = `verticals/${vertical}/src/search/party-nicknames.staff-index.ts`;
const coreRuntimePackage = path.join(appRoot, 'packages', 'core-runtime');

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const otherLegalEntityId = '30000000-0000-4000-8000-000000000002';
const me = '40000000-0000-4000-8000-000000000008';
const colleague = '40000000-0000-4000-8000-000000000009';
const teamA = '50000000-0000-4000-8000-00000000000a';
const teamB = '50000000-0000-4000-8000-00000000000b';
const NOVAK = 'Jan Novák';
const NOVAK_ID = 'party-novak';
const KRATKA = 'Eva Krátká';
const KRATKA_ID = 'party-kratka';
const TO_STRING_FACT = 'to-string';
const SECRET_ID = 'party-secret';
const REGISTRATION = 'CZ27082440';
const SECRET_NAME = 'Tajný Klient';
const SECRET_CODE = 'CZ99999999';
const SECRET_TITLE = 'Klient bez jména';
const STAFF_CONSUMER = 'ontos-search';
const MAX_KEY_LENGTH = 200;
const TITLE_FIELD = 'display-name';
const IDENTIFIER_FIELD = 'registration-number';
const TRADE_NAME_FIELD = 'trade-name';
const LEGAL_ENTITY_DIMENSION = 'legal-entity';
const RECORD_KEY_DIMENSION = 'record-key';
/** A resource the fixture module declares only in a disposable workspace; the module registers no unit of it. */
const NICKNAME = 'nickname';
const resourceFile = (resource: string): string => `verticals/${vertical}/shared/resources/${resource}.ts`;

const config: IndexContributionScaffoldConfig = {
  body: ['note'],
  exactLookup: false,
  fieldGrantsInexpressible: false,
  identifiers: [IDENTIFIER_FIELD],
  legalEntityScope: 'required',
  listAccess: ['team', 'assigned'],
  name: 'party-nicknames',
  otherDimensions: [],
  repeated: [],
  resource: NICKNAME,
  // `to-string` is a valid field whose property name an ordinary object also inherits.
  secondary: [TRADE_NAME_FIELD, TO_STRING_FACT],
  title: TITLE_FIELD,
  vertical,
};
const declaration: CoreSearchStaffUnitDeclaration = {
  dimensions: ['assigned', 'legal-entity', 'record-key', 'team'],
  exactLookup: false,
  fieldGrantsInexpressible: false,
  legalEntityScope: 'required',
  searchable: true,
};
const unit: CoreSearchStaffUnitInput = {
  moduleId,
  resourceType: `${moduleId}.${NICKNAME}`,
  writerModuleKey: moduleId,
};

/** The fixture module of the governed staff LIST reads of `resource`, one per company scope (see `listReadSource`). */
const listReadModule = (resource: string): string => `./src/api/list-${resource}.read.ts`;

/** The configuration bound to the fixture LIST read of its resource and company scope, every mapped field ungated. */
const withListRead = (unbound: IndexContributionScaffoldConfig): IndexContributionScaffoldConfig => ({
  ...unbound,
  listRead: {
    fieldGates: [unbound.title, ...unbound.identifiers, ...unbound.secondary, ...unbound.body].map((field) => ({
      field,
      gates: [],
    })),
    module: listReadModule(unbound.resource),
    read: `${unbound.legalEntityScope}ListRead`,
  },
});

/** The normalized staff search registrations of a registrations module. */
const staffSearchEntries = (registrations: string): readonly string[] =>
  readGeneratedSlotEntries(registrations, STAFF_SEARCH_REGISTRATION_SLOT_START, STAFF_SEARCH_REGISTRATION_SLOT_END).map(
    normalizeGeneratedSlotEntry,
  );

/** The staff search registrations the Party Registry module already holds. */
const actualRegistrations = Effect.promise(
  async () => await readFile(path.join(appRoot, registrationsFile), 'utf-8'),
).pipe(Effect.map(staffSearchEntries));

/**
 * Mirrors `source` into `target`: every entry links to the original except the given files, which
 * are written there (with the directories leading to them), so a disposable workspace changes
 * nothing in the application.
 */
const overlayDirectory = (source: string, target: string, files: ReadonlyMap<string, string>): Effect.Effect<void> =>
  Effect.gen(function* overlayDirectoryProgram() {
    yield* Effect.promise(async () => await mkdir(target, { recursive: true }));
    const entries = yield* Effect.promise(async () => await readdir(source));
    const existing = new Set(entries);
    const nestedFiles = (name: string): ReadonlyMap<string, string> =>
      new Map(
        [...files].flatMap(([file, content]) =>
          file.startsWith(`${name}/`) ? [[file.slice(name.length + 1), content] as const] : [],
        ),
      );
    const overlayEntry = (name: string): Effect.Effect<void> => {
      const content = files.get(name);
      const nested = nestedFiles(name);
      if (content !== undefined) {
        return Effect.promise(async () => await writeFile(path.join(target, name), content));
      }
      return nested.size > 0
        ? overlayDirectory(path.join(source, name), path.join(target, name), nested)
        : Effect.promise(async () => await symlink(path.join(source, name), path.join(target, name)));
    };
    const added = [...files]
      .filter(([file]) => !existing.has(file.split('/')[0] ?? file))
      .map(([file, content]) =>
        Effect.promise(async () => {
          await mkdir(path.dirname(path.join(target, file)), { recursive: true });
          await writeFile(path.join(target, file), content);
        }),
      );
    yield* Effect.all([...entries.map(overlayEntry), ...added], { concurrency: 'unbounded', discard: true });
  });

/** A disposable application workspace with the given files changed, removed with its scope. */
const overlayWorkspace = (files: ReadonlyMap<string, string>) =>
  Effect.acquireRelease(
    Effect.promise(async () => await mkdtemp(path.join(tmpdir(), 'ontos-staff-index-app-'))).pipe(
      Effect.tap((root) => overlayDirectory(appRoot.replace(/\/$/u, ''), root, files)),
    ),
    (root) => Effect.promise(async () => await rm(root, { force: true, recursive: true })),
  );

/** A resource descriptor of the fixture module, as the resource generator declares one. */
const fixtureDescriptor = (resource: string): string => `// @generated by OntOS Codesmith Resource v1
// @ontos-resource-owner ${moduleId}
// @ontos-resource-slug ${resource}
import type { OntosResourceType } from '@app/core-runtime';

export const ${resource}ResourceDescriptor = {
  capabilities: { graphVisible: false, linkable: true, mediaAttachable: false, searchable: true, timelineVisible: false },
  description: 'Fixture resource.',
  key: '${moduleId}.${resource}',
  label: 'Fixture',
  owningModuleId: '${moduleId}',
} as const satisfies OntosResourceType;
`;

/**
 * The governed staff LIST reads of `resource` the fixture module serves, one per company scope: each lists no record
 * and declares no field read group, so it gates no mapped field.
 */
const listReadSource = (
  resource: string,
): string => `import { defineRead, defineTenantModuleEntrypoint } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

const listRead = (scope: 'forbidden' | 'optional' | 'required') =>
  defineRead(
    {
      accessDeclaration: {
        key: \`${moduleId}.${resource}.list-\${scope}\`,
        kind: 'read',
        modes: ['run'],
        placement: { group: 'fixture', level: 'basic' },
        risk: 'routine',
        selectors: [],
      },
      accessKind: 'list',
      entrypoint: defineTenantModuleEntrypoint({
        access: 'read',
        authorization: { kind: 'protected' },
        entrypointKey: \`${moduleId}.api.list-fixture-\${scope}\`,
        moduleKey: '${moduleId}',
        role: 'api',
      }),
      evidencePolicy: { captureMode: 'metadata_only', policyKey: \`${moduleId}.api.list-fixture-\${scope}.evidence.v1\` },
      inputSchema: Schema.Struct({}),
      legalEntityScope: scope,
      owningModuleKey: '${moduleId}',
      policies: [],
      readKey: \`${moduleId}.api.list-fixture-\${scope}\`,
      resultSchema: Schema.Struct({}),
      schemaVersion: '1',
    },
    { load: () => Effect.succeed({ evidence: { resultCount: 0 }, result: {} }) },
    () => Effect.succeed({}),
  );

export const forbiddenListRead = listRead('forbidden');
export const optionalListRead = listRead('optional');
export const requiredListRead = listRead('required');
`;

/**
 * The files of a Party Registry module that also declares the given resources and serves their LIST reads; its registrations module is a real
 * copy, so a generator run in the workspace never writes through to the application.
 */
const declaringFiles = (extraResources: readonly string[], registrations?: string) =>
  Effect.promise(
    async () =>
      await Promise.all([
        readFile(path.join(appRoot, manifestFile), 'utf-8'),
        readFile(path.join(appRoot, registrationsFile), 'utf-8'),
      ]),
  ).pipe(
    Effect.map(([manifest, current]): ReadonlyMap<string, string> => {
      const imports = extraResources
        .map((resource) => `import { ${resource}ResourceDescriptor } from './shared/resources/${resource}.ts';\n`)
        .join('');
      const descriptors = extraResources.map((resource) => `\n      ${resource}ResourceDescriptor,`).join('');
      const declaring = manifest
        .replace('// <generated-module-manifest-imports>', `${imports}// <generated-module-manifest-imports>`)
        .replace('// <generated-module-manifest-resources>', `// <generated-module-manifest-resources>${descriptors}`);
      return new Map([
        [manifestFile, declaring],
        [registrationsFile, registrations ?? current],
        ...extraResources.map((resource) => [resourceFile(resource), fixtureDescriptor(resource)] as const),
        ...extraResources.map(
          (resource) =>
            [`verticals/${vertical}/${listReadModule(resource).slice('./'.length)}`, listReadSource(resource)] as const,
        ),
      ]);
    }),
  );

/** A disposable workspace whose Party Registry module also declares the given resources. */
const declaringWorkspace = (extraResources: readonly string[], registrations?: string) =>
  declaringFiles(extraResources, registrations).pipe(Effect.flatMap(overlayWorkspace));

/**
 * Plans the declaration in a disposable workspace where the Party Registry module also declares `nickname`, a
 * genuinely new unit: every unit the real module declares is already registered.
 */
const plan = (overrides: Partial<IndexContributionScaffoldConfig> = {}) =>
  Effect.scoped(
    declaringWorkspace([NICKNAME]).pipe(
      Effect.flatMap((root) => planIndexContributionScaffold(root, withListRead({ ...config, ...overrides }))),
    ),
  );

/** Whether planning refuses the declaration; a refused plan has no mutation to apply. */
const refusal = (overrides: Partial<IndexContributionScaffoldConfig>) =>
  plan(overrides).pipe(
    Effect.exit,
    Effect.map((exit) => Exit.isFailure(exit)),
  );

/** A canonical slug key of exactly `length` characters. */
const keyOfLength = (length: number): string => `k${'a'.repeat(length - 1)}`;

/** A planned file relative to its workspace root, which is the application root or a disposable copy of it. */
const workspaceFile = (file: string): string => file.slice(file.lastIndexOf('/verticals/') + 1);

const written = (mutations: readonly Mutation[], file: string): string => {
  const mutation = mutations.find((candidate) => workspaceFile(candidate.path) === file);
  return mutation === undefined || mutation.kind === 'delete' ? '' : mutation.content;
};

/* The generated module, loaded from where an owner would import it ---------------------------- */

interface StaffIndexValueInput {
  readonly grants: { readonly display: boolean; readonly match: boolean };
  readonly value: string;
}
interface StaffIndexEntryInput {
  readonly fields: {
    /** The optional `to-string` field: its camel-case name is inherited, so the member is `$toString`. */
    readonly $toString?: StaffIndexValueInput;
    readonly displayName: StaffIndexValueInput;
    readonly note?: StaffIndexValueInput;
    readonly registrationNumber: readonly StaffIndexValueInput[];
    readonly tradeName?: StaffIndexValueInput;
  };
  readonly legalEntityId: string;
  readonly listAccess: {
    readonly assigned?: typeof HolderSchema.Encoded;
    readonly recordKey: string;
    readonly teamIds: readonly string[];
  };
  readonly resourceId: string;
  readonly title: string;
  readonly version: string;
}
/** The generated refusal of a record listing one identifier value with contradictory grants. */
class ContradictoryGrants extends Schema.TaggedError<ContradictoryGrants>()(
  'PartyNicknamesStaffIndexContradictoryGrants',
  {
    kind: Schema.String,
  },
) {}
/** What a generated operation answers: the Core writer port's outcome, needing that port. */
type WriterOutcome<Operation extends 'changeEpoch' | 'write'> = Effect.Effect<
  Effect.Success<ReturnType<CoreSearchStaffWriterService[Operation]>>,
  ContradictoryGrants | Effect.Error<ReturnType<CoreSearchStaffWriterService[Operation]>>,
  CoreSearchStaffWriter
>;
/** The generated operations as an owner calls them. */
interface GeneratedStaffIndex {
  readonly backfillPartyNicknamesStaffIndexEntry: (
    entry: StaffIndexEntryInput,
    rebuildEpoch: string,
    scope: OperationalScope,
  ) => WriterOutcome<'write'>;
  readonly beginPartyNicknamesStaffIndexRebuild: (scope: OperationalScope) => WriterOutcome<'changeEpoch'>;
  readonly flipPartyNicknamesStaffIndexRebuild: (
    expectedEpoch: string,
    nextEpoch: string,
    scope: OperationalScope,
  ) => WriterOutcome<'changeEpoch'>;
  readonly tombstonePartyNicknamesStaffIndexEntry: (
    resourceId: string,
    version: string,
    legalEntityId: string,
    scope: OperationalScope,
  ) => WriterOutcome<'write'>;
  readonly upsertPartyNicknamesStaffIndexEntry: (
    entry: StaffIndexEntryInput,
    scope: OperationalScope,
  ) => WriterOutcome<'write'>;
}

/** The record of an `optional` unit without a legal entity. */
type TenantRecordEntryInput = Omit<StaffIndexEntryInput, 'legalEntityId'>;
/** The generated writer of an `optional` unit as an owner calls it: an entry may name no legal entity. */
interface GeneratedOptionalStaffIndex {
  readonly beginPartyNicknamesStaffIndexRebuild: GeneratedStaffIndex['beginPartyNicknamesStaffIndexRebuild'];
  readonly flipPartyNicknamesStaffIndexRebuild: GeneratedStaffIndex['flipPartyNicknamesStaffIndexRebuild'];
  readonly upsertPartyNicknamesStaffIndexEntry: (
    entry: StaffIndexEntryInput | TenantRecordEntryInput,
    scope: OperationalScope,
  ) => WriterOutcome<'write'>;
}

const generatedOperation = <Operation,>() =>
  Schema.declare<Operation>((value): value is Operation => Predicate.isFunction(value));
const GeneratedStaffIndexSchema = Schema.Struct({
  backfillPartyNicknamesStaffIndexEntry:
    generatedOperation<GeneratedStaffIndex['backfillPartyNicknamesStaffIndexEntry']>(),
  beginPartyNicknamesStaffIndexRebuild:
    generatedOperation<GeneratedStaffIndex['beginPartyNicknamesStaffIndexRebuild']>(),
  flipPartyNicknamesStaffIndexRebuild: generatedOperation<GeneratedStaffIndex['flipPartyNicknamesStaffIndexRebuild']>(),
  partyNicknamesStaffIndexUnit: Schema.Struct({
    moduleId: Schema.Literal(moduleId),
    resourceType: Schema.Literal(unit.resourceType),
    writerModuleKey: Schema.Literal(moduleId),
  }),
  tombstonePartyNicknamesStaffIndexEntry:
    generatedOperation<GeneratedStaffIndex['tombstonePartyNicknamesStaffIndexEntry']>(),
  upsertPartyNicknamesStaffIndexEntry: generatedOperation<GeneratedStaffIndex['upsertPartyNicknamesStaffIndexEntry']>(),
});

/** The record of an owner caller without its fields; the caller writes the fields as a literal. */
type OwnerRecordInput = Omit<StaffIndexEntryInput, 'fields'>;
/** The owner caller's operations, compiled against the generated types. */
interface OwnerCaller {
  readonly upsertOmitting: (record: OwnerRecordInput, scope: OperationalScope) => WriterOutcome<'write'>;
  readonly upsertSupplying: (
    record: OwnerRecordInput,
    supplied: StaffIndexValueInput,
    scope: OperationalScope,
  ) => WriterOutcome<'write'>;
}
const OwnerCallerSchema = Schema.Struct({
  upsertOmitting: generatedOperation<OwnerCaller['upsertOmitting']>(),
  upsertSupplying: generatedOperation<OwnerCaller['upsertSupplying']>(),
});

/**
 * An owner module calling the generated writer as owner code does: an ordinary `fields` literal
 * omits the optional `to-string` field, and another supplies it as `$toString` with the generated
 * value type. No cast and no function union: the compiler checks both calls.
 */
const OWNER_CALLER = `import type { OperationalScope } from '@app/core-runtime/operations/context';

import { upsertPartyNicknamesStaffIndexEntry } from './party-nicknames.staff-index.ts';
import type { PartyNicknamesStaffIndexEntry, PartyNicknamesStaffIndexValue } from './party-nicknames.staff-index.ts';

type PartyNicknamesRecord = Omit<PartyNicknamesStaffIndexEntry, 'fields'>;

const displayName = (record: PartyNicknamesRecord): PartyNicknamesStaffIndexValue => ({
  grants: { display: true, match: true },
  value: record.title,
});

export const upsertOmitting = (record: PartyNicknamesRecord, scope: OperationalScope) =>
  upsertPartyNicknamesStaffIndexEntry(
    { ...record, fields: { displayName: displayName(record), registrationNumber: [] } },
    scope,
  );

export const upsertSupplying = (record: PartyNicknamesRecord, supplied: PartyNicknamesStaffIndexValue, scope: OperationalScope) =>
  upsertPartyNicknamesStaffIndexEntry(
    { ...record, fields: { $toString: supplied, displayName: displayName(record), registrationNumber: [] } },
    scope,
  );
`;

/**
 * A workspace beside the app where the generated file and an owner caller of it resolve `effect`
 * and `@app/core-runtime` as an owner does: the Core Runtime package is the real package
 * directory, so only its own export map makes `operations/context`, `search/foundation/contracts`,
 * `search/foundation/staff-writer` and `search/structured/contracts` importable.
 */
/** The writers generated for an `optional` and a tenant-scoped (`forbidden`) unit, compiled beside the `required` one. */
const OPTIONAL_FILE = 'optional.staff-index.ts';
const TENANT_SCOPED_FILE = 'tenant-scoped.staff-index.ts';

const generatedWorkspace = (source: string, optional: string, tenantScoped: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => await mkdtemp(path.join(tmpdir(), 'ontos-staff-index-'))),
    (root) => Effect.promise(async () => await rm(root, { force: true, recursive: true })),
  ).pipe(
    Effect.tap((root) =>
      Effect.promise(async () => {
        await mkdir(path.join(root, 'node_modules', '@app'), { recursive: true });
        await mkdir(path.join(root, 'node_modules', '@types'), { recursive: true });
        await mkdir(path.join(root, 'src'), { recursive: true });
        await symlink(path.join(appRoot, 'node_modules', 'effect'), path.join(root, 'node_modules', 'effect'), 'dir');
        await symlink(
          path.join(appRoot, 'node_modules', '@types', 'node'),
          path.join(root, 'node_modules', '@types', 'node'),
          'dir',
        );
        await symlink(coreRuntimePackage, path.join(root, 'node_modules', '@app', 'core-runtime'), 'dir');
        await writeFile(path.join(root, 'package.json'), `${coreSearchStableJson({ type: 'module' })}\n`);
        await writeFile(path.join(root, 'src', 'party-nicknames.staff-index.ts'), source);
        await writeFile(path.join(root, 'src', OPTIONAL_FILE), optional);
        await writeFile(path.join(root, 'src', TENANT_SCOPED_FILE), tenantScoped);
        await writeFile(path.join(root, 'src', 'owner-caller.ts'), OWNER_CALLER);
        await cp(path.join(appRoot, 'tsconfig.base.json'), path.join(root, 'tsconfig.base.json'));
        await writeFile(
          path.join(root, 'tsconfig.json'),
          `${coreSearchStableJson({
            compilerOptions: { noEmit: true, skipLibCheck: true },
            extends: './tsconfig.base.json',
            include: ['src/**/*.ts'],
          })}\n`,
        );
      }),
    ),
  );

/**
 * The diagnostics the TypeScript compiler reports inside the generated file and for the compilation
 * as a whole; diagnostics inside Core Runtime sources belong to their owners.
 */
const generatedDiagnostics = (root: string): readonly string[] => {
  const compilation = spawnSync(path.join(appRoot, 'node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.json'], {
    cwd: root,
    encoding: 'utf-8',
  });
  return [
    ...(compilation.error === undefined ? [] : [compilation.error.message]),
    ...`${compilation.stdout}${compilation.stderr}`
      .split('\n')
      .filter((line) => line.startsWith('src/') || line.startsWith('error TS')),
  ];
};

const loadSource = (root: string, file: string) =>
  Effect.promise(
    () =>
      import(
        /* webpackIgnore: true */
        pathToFileURL(path.join(root, 'src', file)).href
      ),
  );
const loadGenerated = (root: string) =>
  loadSource(root, 'party-nicknames.staff-index.ts').pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(GeneratedStaffIndexSchema)),
  );
const GeneratedOptionalStaffIndexSchema = Schema.Struct({
  beginPartyNicknamesStaffIndexRebuild:
    generatedOperation<GeneratedOptionalStaffIndex['beginPartyNicknamesStaffIndexRebuild']>(),
  flipPartyNicknamesStaffIndexRebuild:
    generatedOperation<GeneratedOptionalStaffIndex['flipPartyNicknamesStaffIndexRebuild']>(),
  upsertPartyNicknamesStaffIndexEntry:
    generatedOperation<GeneratedOptionalStaffIndex['upsertPartyNicknamesStaffIndexEntry']>(),
});
const loadOptional = (root: string) =>
  loadSource(root, OPTIONAL_FILE).pipe(Effect.flatMap(Schema.decodeUnknownEffect(GeneratedOptionalStaffIndexSchema)));
const loadOwnerCaller = (root: string) =>
  loadSource(root, 'owner-caller.ts').pipe(Effect.flatMap(Schema.decodeUnknownEffect(OwnerCallerSchema)));

/* The Core staff corpus the generated writer writes to --------------------------------------- */

const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000001',
    authContextRef: 'better-auth-session:staff-index-generator-test',
    authMethod: 'session',
    principalId: me,
    tenantId,
  }),
  correlationId: 'staff-index-generator-test',
};
const profile = Schema.decodeSync(CoreSearchStructuredProfileSchema)({
  analyzer: { kind: 'none' },
  exactTitle: true,
  formatVersion: 2,
  language: 'cs',
  metrics: [],
  roles: [
    { key: STAFF_INDEX_ROLES.title, typo: true, weightClass: 'A' },
    { key: STAFF_INDEX_ROLES.secondary, typo: true, weightClass: 'B' },
    { key: STAFF_INDEX_ROLES.body, typo: false, weightClass: 'C' },
  ],
});
const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
const lexicalScope = {
  actualLanguage: 'cs',
  consumer: STAFF_CONSUMER,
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
  moduleId: STAFF_CONSUMER,
  projection: { projectionKey: 'ontos-search.staff', sliceKey: 'corpus-1', writerModuleKey: STAFF_CONSUMER },
  resourceType: 'ontos-search.entry',
  tenantId,
};

const condition = Schema.decodeSync(ListAccessConditionSchema);
const assignedToMe: ListAccessPredicate = {
  groups: [
    { clauses: [{ conditions: [condition({ _tag: 'AssignedTo', holder: { _tag: 'Principal', principalId: me } })] }] },
  ],
};
/** The governed list read the fixture unit is bound to: every mapped field ungated, by explicit attestation. */
const fixtureListRead = {
  accessDeclaration: Schema.decodeSync(AccessDeclarationSchema)({
    key: `${moduleId}.staff.list`,
    kind: 'read',
    modes: ['run'],
    placement: { group: 'party-nicknames', level: 'basic' },
    risk: 'routine',
    selectors: [],
  }),
  accessFieldGroups: [],
  fieldGates: [config.title, ...config.secondary, ...config.body, ...config.identifiers].map((field) => ({
    field,
    gates: [],
  })),
  readKey: `${moduleId}.staff.list`,
};
/** The registration Core provisions the fixture unit under, with the given declaration. */
const fixtureRegistration = (unitDeclaration: CoreSearchStaffUnitDeclaration): CoreSearchStaffUnitRegistration => ({
  declaration: unitDeclaration,
  fields: { body: config.body, identifiers: config.identifiers, secondary: config.secondary, title: config.title },
  listRead: fixtureListRead,
  unit,
});
const companyAuthorization = (
  tenantWide: boolean,
  unitDeclaration: CoreSearchStaffUnitDeclaration = declaration,
): CoreSearchStaffAuthorization => ({
  units: [
    {
      hiddenTitle: false,
      hiddenWeightClasses: [],
      legalEntityIds: [legalEntityId],
      predicate: assignedToMe,
      registrationFingerprint: coreSearchStaffRegistrationFingerprint(
        fixtureRegistration(unitDeclaration),
        binding.fingerprint,
      ),
      tenantWide,
      unit,
    },
  ],
});
/** A caller admitted in one company only: an entry without a legal entity is not covered. */
const authorization = companyAuthorization(false);

const lexical = (text: string) => ({
  query: text,
  request: {
    policy: { morphology: { kind: 'disabled' }, prefix: false, synonyms: false, typo: { kind: 'disabled' } },
    rules: [],
    scope: lexicalScope,
    slots: [{ alternatives: [{ kind: 'token', text }], id: 'slot-0' }],
  } satisfies LexicalRequestInput,
});
const request = (overrides: Partial<CoreSearchStructuredPageRequestInput>): CoreSearchStructuredPageRequestInput => ({
  binding: 'staff-index',
  counts: [],
  filters: [],
  include: { matchedMembers: 50, total: true },
  order: { kind: 'name' },
  pageSize: 10,
  profileFingerprint,
  unit: corpusUnit,
  ...overrides,
});
const resources = (page: CoreSearchStructuredPage): readonly string[] =>
  page.hits.map(({ document }) => document.ref.resourceId);

const shown = { display: true, match: true } as const;
const matchOnly = { display: false, match: true } as const;
const denied = { display: false, match: false } as const;
const granted = (value: string, grants: StaffIndexValueInput['grants'] = shown): StaffIndexValueInput => ({
  grants,
  value,
});

const entry = (
  resourceId: string,
  version: string,
  overrides: Partial<StaffIndexEntryInput> = {},
): StaffIndexEntryInput => ({
  fields: {
    displayName: granted(NOVAK),
    note: granted('Dlouholetý odběratel kancelářských potřeb'),
    registrationNumber: [granted(REGISTRATION), granted(REGISTRATION), granted('')],
    tradeName: granted('Papírnictví U Nováka'),
  },
  legalEntityId,
  listAccess: { assigned: { _tag: 'Principal', principalId: me }, recordKey: resourceId, teamIds: [teamA] },
  resourceId,
  title: NOVAK,
  version,
  ...overrides,
});

/** The entry of a record without a legal entity. */
const tenantEntry = (resourceId: string, title: string): TenantRecordEntryInput => {
  const { listAccess, version } = entry(resourceId, '1');
  return { fields: { displayName: granted(title), registrationNumber: [] }, listAccess, resourceId, title, version };
};

/**
 * A fresh staff corpus of a unit declared as `unitDeclaration`, with the generated writer bound to
 * the owner module; `received` is every entry write the Core writer port was called with, in order.
 */
const staffCorpus = Effect.fn('staffCorpus')(function* staffCorpus(
  unitDeclaration: CoreSearchStaffUnitDeclaration = declaration,
) {
  const corpus = yield* makeInMemoryCoreSearchStaffCorpus({
    binding,
    corpus: yield* Schema.decodeEffect(CoreSearchProjectionUnitSchema)(corpusUnit),
    units: [fixtureRegistration(unitDeclaration)],
  });
  const writer = corpus.writer(moduleId);
  const received: CoreSearchStaffEntryWriteInput[] = [];
  const port: CoreSearchStaffWriterService = {
    alias: writer.alias,
    changeEpoch: writer.changeEpoch,
    write: (input, writeScope) =>
      Effect.suspend(() => {
        received.push(input);
        return writer.write(input, writeScope);
      }),
  };
  const run = <Value, Failure>(effect: Effect.Effect<Value, Failure, CoreSearchStaffWriter>) =>
    effect.pipe(Effect.provideService(CoreSearchStaffWriter, port));
  const read = (overrides: Partial<CoreSearchStructuredPageRequestInput>) =>
    corpus.queryPage(request(overrides), authorization, scope);
  const readAs = (caller: CoreSearchStaffAuthorization) => corpus.queryPage(request({}), caller, scope);
  /** Opens a rebuild over the serving epoch `0` and answers the building epoch the corpus issued from its sequence. */
  const begin = (generated: Pick<GeneratedStaffIndex, 'beginPartyNicknamesStaffIndexRebuild'>) =>
    run(generated.beginPartyNicknamesStaffIndexRebuild(scope)).pipe(
      Effect.map(({ buildingEpoch, servingEpoch }) => {
        expect(servingEpoch).toBe('0');
        return buildingEpoch ?? '';
      }),
    );
  return { begin, read, readAs, received, run };
});

/** Every field and code value of the upserts the port received, with its grants. */
const receivedValues = (received: readonly CoreSearchStaffEntryWriteInput[]) =>
  received.flatMap((input) =>
    input.kind === 'upsert'
      ? [
          ...input.structured.fields.map(({ source, text }) => ({ grants: source?.grants, value: text })),
          ...input.structured.codes.map(({ source, value }) => ({ grants: source?.grants, value })),
        ]
      : [],
  );

const byCode = (code: string) => ({ codes: { compatibility: 'strict', prefix: false, probes: [code] } }) as const;

/* Scenarios over the loaded generated module ------------------------------------------------ */

/** A rebuild, live writes, a reassignment and a tombstone, each visible in the same step. */
const writesThroughThePort = Effect.fn('writesThroughThePort')(function* writesThroughThePort(
  generated: GeneratedStaffIndex,
) {
  const { begin, read, run } = yield* staffCorpus();
  // A rebuild: the backfill lands in the rebuild epoch, which serves after the flip.
  const building = yield* begin(generated);
  yield* run(generated.backfillPartyNicknamesStaffIndexEntry(entry(NOVAK_ID, '1'), building, scope));
  expect(resources(yield* read({}))).toStrictEqual([]);
  yield* run(generated.flipPartyNicknamesStaffIndexRebuild('0', building, scope));

  const byTitle = { lexical: lexical('novák') };
  const bySecondary = { lexical: lexical('papírnictví') };
  const byBody = { lexical: lexical('kancelářských') };
  const pages = yield* Effect.forEach([byTitle, byCode(REGISTRATION), bySecondary, byBody], read);
  expect(pages.map(resources)).toStrictEqual([[NOVAK_ID], [NOVAK_ID], [NOVAK_ID], [NOVAK_ID]]);
  const [hit] = (yield* read(byTitle)).hits;
  expect(hit?.document.title).toBe(NOVAK);

  // A live write is visible in the same step; the visibility columns decide who sees it.
  yield* run(
    generated.upsertPartyNicknamesStaffIndexEntry(
      entry(KRATKA_ID, '1', { fields: { displayName: granted(KRATKA), registrationNumber: [] }, title: KRATKA }),
      scope,
    ),
  );
  yield* run(
    generated.upsertPartyNicknamesStaffIndexEntry(
      entry('party-elsewhere', '1', { legalEntityId: otherLegalEntityId }),
      scope,
    ),
  );
  expect(resources(yield* read({}))).toStrictEqual([KRATKA_ID, NOVAK_ID]);

  // A reassignment and a tombstone remove the entries from this caller in the same write.
  yield* run(
    generated.upsertPartyNicknamesStaffIndexEntry(
      entry(NOVAK_ID, '2', {
        listAccess: { assigned: { _tag: 'Principal', principalId: colleague }, recordKey: NOVAK_ID, teamIds: [] },
      }),
      scope,
    ),
  );
  yield* run(generated.tombstonePartyNicknamesStaffIndexEntry(KRATKA_ID, '2', legalEntityId, scope));
  expect(resources(yield* read({}))).toStrictEqual([]);
  expect(resources(yield* read(byCode(REGISTRATION)))).toStrictEqual([]);
});

/**
 * The owner's grants travel with every value: a match-only identifier answers its exact probe
 * with an undisplayable reason, a denied identifier or text is not indexed, and the hit title is
 * the owner-authorized title, never a denied value.
 */
const carriesTheOwnerGrants = Effect.fn('carriesTheOwnerGrants')(function* carriesTheOwnerGrants(
  generated: GeneratedStaffIndex,
) {
  const { begin, read, received, run } = yield* staffCorpus();
  const building = yield* begin(generated);
  yield* run(
    generated.upsertPartyNicknamesStaffIndexEntry(
      entry(NOVAK_ID, '1', {
        fields: { displayName: granted(NOVAK), registrationNumber: [granted(REGISTRATION, matchOnly)] },
      }),
      scope,
    ),
  );
  yield* run(
    generated.upsertPartyNicknamesStaffIndexEntry(
      entry(SECRET_ID, '1', {
        fields: {
          displayName: granted(SECRET_NAME, denied),
          note: granted('Diskrétní poznámka', { display: true, match: false }),
          registrationNumber: [granted(SECRET_CODE, { display: true, match: false })],
        },
        title: SECRET_TITLE,
      }),
      scope,
    ),
  );
  yield* run(generated.flipPartyNicknamesStaffIndexRebuild('0', building, scope));

  // The port receives no denied value: every value it is sent is granted MATCH, and the denied
  // name, note and code are absent.
  const sent = receivedValues(received);
  expect(sent.every(({ grants }) => grants?.match === true)).toBe(true);
  expect(sent.map(({ value }) => value)).not.toContain(SECRET_NAME);
  expect(sent.map(({ value }) => value)).not.toContain(SECRET_CODE);
  expect(sent.map(({ value }) => value)).not.toContain('Diskrétní poznámka');
  expect(sent).toContainEqual({ grants: matchOnly, value: REGISTRATION });

  const matchOnlyPage = yield* read(byCode(REGISTRATION));
  expect(resources(matchOnlyPage)).toStrictEqual([NOVAK_ID]);
  const [exact] = matchOnlyPage.hits;
  expect(exact?.codeOccurrence?.kind).toBe('unique');
  expect(exact?.codeOccurrence?.kind === 'unique' ? exact.codeOccurrence.occurrence.grants : undefined).toStrictEqual(
    matchOnly,
  );

  const deniedPages = yield* Effect.forEach(
    [byCode(SECRET_CODE), { lexical: lexical('tajný') }, { lexical: lexical('diskrétní') }],
    read,
  );
  expect(deniedPages.map(resources)).toStrictEqual([[], [], []]);
  const browse = yield* read({});
  expect(browse.hits.map(({ document }) => [document.ref.resourceId, document.title])).toStrictEqual([
    [NOVAK_ID, NOVAK],
    [SECRET_ID, SECRET_TITLE],
  ]);
});

/**
 * An equal-version replay of the same record is the same content whatever the order or repetition
 * of its codes and teams; a different value or grant at the same version is refused.
 */
const replaysAnEqualVersion = Effect.fn('replaysAnEqualVersion')(function* replaysAnEqualVersion(
  generated: GeneratedStaffIndex,
) {
  const { begin, read, received, run } = yield* staffCorpus();
  const codeA = 'CZ00000001';
  const codeB = 'CZ00000002';
  const versioned = (codes: readonly StaffIndexValueInput[], teamIds: readonly string[], version = '7') =>
    entry(NOVAK_ID, version, {
      fields: { displayName: granted(NOVAK), registrationNumber: codes },
      listAccess: { assigned: { _tag: 'Principal', principalId: me }, recordKey: NOVAK_ID, teamIds },
    });
  const building = yield* begin(generated);
  expect(
    yield* run(
      generated.upsertPartyNicknamesStaffIndexEntry(versioned([granted(codeA), granted(codeB)], [teamA, teamB]), scope),
    ),
  ).toStrictEqual({ applied: true });
  const reordered = versioned([granted(codeB), granted(codeA), granted(codeB)], [teamB, teamA, teamB]);
  expect(yield* run(generated.backfillPartyNicknamesStaffIndexEntry(reordered, building, scope))).toStrictEqual({
    applied: false,
  });
  expect(yield* run(generated.upsertPartyNicknamesStaffIndexEntry(reordered, scope))).toStrictEqual({ applied: false });

  const refused = (candidate: StaffIndexEntryInput) =>
    run(generated.backfillPartyNicknamesStaffIndexEntry(candidate, building, scope)).pipe(
      Effect.exit,
      Effect.map((exit) => Exit.isFailure(exit)),
    );
  expect(yield* refused(versioned([granted(codeA), granted('CZ00000003')], [teamA, teamB]))).toBe(true);
  expect(yield* refused(versioned([granted(codeA, matchOnly), granted(codeB)], [teamA, teamB]))).toBe(true);
  expect(yield* refused(versioned([granted(codeA), granted(codeB)], [teamA]))).toBe(true);
  // The same value with contradictory grants is refused before the port is called, not resolved
  // by choosing one of them; a variant denying MATCH never reaches Core.
  const writesBefore = received.length;
  const contradictions = [
    versioned([granted(codeA), granted(codeA, matchOnly), granted(codeB)], [teamA, teamB], '8'),
    versioned([granted(codeA), granted(codeA, denied), granted(codeB)], [teamA, teamB], '8'),
  ];
  const outcomes = yield* Effect.all(
    contradictions.map((contradictory) =>
      run(generated.upsertPartyNicknamesStaffIndexEntry(contradictory, scope)).pipe(
        Effect.flip,
        Effect.map((failure) => failure._tag),
      ),
    ),
  );
  expect(outcomes).toStrictEqual([
    'PartyNicknamesStaffIndexContradictoryGrants',
    'PartyNicknamesStaffIndexContradictoryGrants',
  ]);
  expect(received.length).toBe(writesBefore);

  yield* run(generated.flipPartyNicknamesStaffIndexRebuild('0', building, scope));
  const pages = yield* Effect.forEach([byCode(codeA), byCode(codeB), byCode('CZ00000003')], read);
  expect(pages.map(resources)).toStrictEqual([[NOVAK_ID], [NOVAK_ID], []]);
  const [hit] = pages[0]?.hits ?? [];
  expect(hit?.codeOccurrence?.kind === 'unique' ? hit.codeOccurrence.occurrence.grants : undefined).toStrictEqual(
    shown,
  );
});

/**
 * An `optional` unit's entry names the record's legal entity when it has one: a caller admitted in
 * that company sees it, and only a caller admitted tenant-wide sees the entry naming none (F-8).
 */
const namesTheLegalEntityItHas = Effect.fn('namesTheLegalEntityItHas')(function* namesTheLegalEntityItHas(
  generated: GeneratedOptionalStaffIndex,
) {
  const { begin, readAs, run } = yield* staffCorpus({ ...declaration, legalEntityScope: 'optional' });
  yield* run(generated.flipPartyNicknamesStaffIndexRebuild('0', yield* begin(generated), scope));
  expect(yield* run(generated.upsertPartyNicknamesStaffIndexEntry(entry(NOVAK_ID, '1'), scope))).toStrictEqual({
    applied: true,
  });
  expect(
    yield* run(generated.upsertPartyNicknamesStaffIndexEntry(tenantEntry(KRATKA_ID, KRATKA), scope)),
  ).toStrictEqual({
    applied: true,
  });
  const optional: CoreSearchStaffUnitDeclaration = { ...declaration, legalEntityScope: 'optional' };
  expect(resources(yield* readAs(companyAuthorization(false, optional)))).toStrictEqual([NOVAK_ID]);
  expect(resources(yield* readAs(companyAuthorization(true, optional)))).toStrictEqual([KRATKA_ID, NOVAK_ID]);
});

/** The record an owner caller writes, without the fields it writes as a literal. */
const ownerRecord = (resourceId: string, title: string): OwnerRecordInput => {
  const { legalEntityId: entity, listAccess, version } = entry(resourceId, '1');
  return { legalEntityId: entity, listAccess, resourceId, title, version };
};

/** The text fields of the last upsert the port received. */
const lastFields = (received: readonly CoreSearchStaffEntryWriteInput[]) => {
  const last = received.at(-1);
  return last?.kind === 'upsert' ? last.structured.fields : [];
};

/**
 * The optional `to-string` field through a compiled owner caller: an ordinary literal omitting
 * `$toString` writes no `to-string` occurrence, and a supplied own value is indexed under the
 * owner's fact slug with the owner's grants.
 */
const writesTheOptionalMember = Effect.fn('writesTheOptionalMember')(function* writesTheOptionalMember(
  generated: GeneratedStaffIndex,
  caller: OwnerCaller,
) {
  const { begin, read, received, run } = yield* staffCorpus();
  const special = 'Zvláštní pole';
  const bySpecial = { lexical: lexical('zvláštní') };
  yield* run(generated.flipPartyNicknamesStaffIndexRebuild('0', yield* begin(generated), scope));

  expect(yield* run(caller.upsertOmitting(ownerRecord(NOVAK_ID, NOVAK), scope))).toStrictEqual({ applied: true });
  expect(lastFields(received)).toStrictEqual([
    { role: STAFF_INDEX_ROLES.title, source: { fact: TITLE_FIELD, grants: shown, revision: '1' }, text: NOVAK },
  ]);
  expect(resources(yield* read(bySpecial))).toStrictEqual([]);

  expect(
    yield* run(caller.upsertSupplying(ownerRecord(KRATKA_ID, KRATKA), granted(special, matchOnly), scope)),
  ).toStrictEqual({ applied: true });
  expect(lastFields(received)).toStrictEqual([
    { role: STAFF_INDEX_ROLES.title, source: { fact: TITLE_FIELD, grants: shown, revision: '1' }, text: KRATKA },
    {
      role: STAFF_INDEX_ROLES.secondary,
      source: { fact: TO_STRING_FACT, grants: matchOnly, revision: '1' },
      text: special,
    },
  ]);
  const page = yield* read(bySpecial);
  expect(resources(page)).toStrictEqual([KRATKA_ID]);
  const [slot] = page.hits[0]?.slots ?? [];
  expect(slot?.roles).toStrictEqual([STAFF_INDEX_ROLES.secondary]);
  // One occurrence decision per matched role, in the order of `roles`.
  const [decision] = slot?.occurrences ?? [];
  const occurrence = decision?.kind === 'unique' ? decision.occurrence : undefined;
  expect([occurrence?.fact, occurrence?.grants]).toStrictEqual([TO_STRING_FACT, matchOnly]);
  expect(resources(yield* read({}))).toStrictEqual([KRATKA_ID, NOVAK_ID]);
});

/* The registration in the module and its deployment contract ------------------------------- */

/**
 * The deployment contract of the Party Registry module, which also declares `nickname`, with the given registrations
 * module, in a disposable workspace.
 */
const deriveWith = (registrations: string) =>
  Effect.scoped(
    declaringWorkspace([NICKNAME], registrations).pipe(
      Effect.flatMap((workspaceRoot) => deriveOntosModuleDeploymentContract({ vertical, workspaceRoot })),
    ),
  );

/** The serialized staff search registrations of a module contract. */
const SerializedStaffSearchSchema = Schema.Struct({
  staffSearch: Schema.Array(
    Schema.Struct({
      declaration: Schema.Struct({
        dimensions: Schema.Array(Schema.String),
        exactLookup: Schema.Boolean,
        fieldGrantsInexpressible: Schema.Boolean,
        legalEntityScope: CoreSearchStaffLegalEntityScopeSchema,
        searchable: Schema.Boolean,
      }),
      fields: Schema.Struct({
        body: Schema.Array(Schema.String),
        identifiers: Schema.Array(Schema.String),
        secondary: Schema.Array(Schema.String),
        title: Schema.String,
      }),
      listRead: Schema.optionalKey(
        Schema.Struct({
          fieldGates: Schema.Array(Schema.Struct({ field: Schema.String, gates: Schema.Array(Schema.String) })),
        }),
      ),
      unit: CoreSearchStaffUnitSchema,
    }),
  ),
});

/** The staff search registrations a derived module contract serializes. */
const serializedStaffSearch = (derived: { readonly manifest: { readonly publicSurface: unknown } }) =>
  Schema.decodeUnknownSync(SerializedStaffSearchSchema)(derived.manifest.publicSurface).staffSearch;

/** Orders serialized registrations by their resource type. */
const byResourceType = <Registration extends { readonly unit: { readonly resourceType: string } }>(
  left: Registration,
  right: Registration,
): number => left.unit.resourceType.localeCompare(right.unit.resourceType);

describe('staff index contribution generator', () => {
  it.layer(NodeServices.layer)((suite) => {
    suite.effect('registers an indexed unit in the UI-free registrations module and generates its writer', () =>
      Effect.gen(function* registers() {
        const { mutations, result } = yield* plan();
        expect(result.adoption).toBe('indexed');
        // The manifest already spreads the module's registrations: only the registrations module changes.
        expect(mutations.map(({ kind, path: file }) => [kind, workspaceFile(file)])).toStrictEqual([
          ['update', registrationsFile],
          ['create', contributionFile],
        ]);
        const registrations = written(mutations, registrationsFile);
        // The unit joins the module's actual Party registration, which stays as it is.
        const actual = yield* actualRegistrations;
        expect(staffSearchEntries(registrations).toSorted()).toStrictEqual(
          [
            ...actual,
            normalizeGeneratedSlotEntry(
              `{ declaration: { dimensions: [assignedDimension, legalEntityDimension, recordKeyDimension, teamDimension], exactLookup: false, fieldGrantsInexpressible: false, legalEntityScope: 'required', searchable: true }, fields: { body: ['note'], identifiers: ['registration-number'], secondary: ['trade-name', 'to-string'], title: '${TITLE_FIELD}' }, listRead: { fieldGates: [{ field: '${TITLE_FIELD}', gates: [] }, { field: 'registration-number', gates: [] }, { field: 'trade-name', gates: [] }, { field: 'to-string', gates: [] }, { field: 'note', gates: [] }], read: requiredListRead }, unit: { moduleId, resourceType: '${unit.resourceType}', writerModuleKey: moduleId } },`,
            ),
          ].toSorted(),
        );
        // The hosts import this module instead of the manifest: it imports Core Runtime and the owner's reads, no UI.
        const imported = [...registrations.matchAll(/^import .* from '(?<specifier>[^']+)';$/gmu)].map(
          (match) => match.groups?.['specifier'],
        );
        expect(imported).toStrictEqual([
          '@app/core-runtime/modules/manifest',
          '@app/core-runtime/modules/manifest',
          './search/parties.provider.ts',
          `./api/list-${NICKNAME}.read.ts`,
        ]);
        expect(registrations).toContain("const assignedDimension = 'assigned';");
        expect(admitCoreSearchStaffUnit(declaration)).toStrictEqual({ kind: 'indexed' });
        const contribution = written(mutations, contributionFile);
        expect(contribution.startsWith(`${STAFF_INDEX_GENERATED_HEADER}\n`)).toBe(true);
        expect(contribution).not.toMatch(/Effect\.succeed\(\[\]|TODO|FIXME/u);
        // The optional `to-string` member is `$toString`; the stored fact stays the owner slug.
        expect(contribution).toContain('readonly $toString?: PartyNicknamesStaffIndexValue | undefined;');
        expect(contribution).toContain(`['${TO_STRING_FACT}', staffIndexField(fields, '$toString')]`);
        expect(contribution).not.toMatch(/readonly toString\??:/u);
      }),
    );

    suite.effect('registers a unit Core cannot index without generating a writer', () =>
      Effect.gen(function* blocked() {
        const { mutations, result } = yield* plan({ exactLookup: true, otherDimensions: ['project-membership'] });
        expect(result.adoption).toBe('exact-lookup-only');
        expect(mutations.map(({ path: file }) => workspaceFile(file))).toStrictEqual([registrationsFile]);
        expect(written(mutations, registrationsFile)).toContain(
          'dimensions: [assignedDimension, legalEntityDimension, projectMembershipDimension, recordKeyDimension, teamDimension], exactLookup: true',
        );
      }),
    );

    suite.effect('declares a repeated text field as one occurrence per value and refuses what it cannot repeat', () =>
      Effect.gen(function* repeats() {
        const { mutations } = yield* plan({ repeated: [TRADE_NAME_FIELD, 'note'] });
        const contribution = written(mutations, contributionFile);
        expect(contribution).toContain('export interface PartyNicknamesStaffIndexOccurrence');
        expect(contribution).toContain(
          'readonly tradeName?: readonly PartyNicknamesStaffIndexOccurrence[] | undefined;',
        );
        expect(contribution).toContain('readonly note?: readonly PartyNicknamesStaffIndexOccurrence[] | undefined;');
        // The title and an unrepeated field keep one value.
        expect(contribution).toContain(`readonly displayName: PartyNicknamesStaffIndexValue;`);
        // An identifier is a code, not text, an unknown field is not the unit's, and a field repeats once.
        expect(yield* refusal({ repeated: [IDENTIFIER_FIELD] })).toBe(true);
        expect(yield* refusal({ repeated: ['unknown-field'] })).toBe(true);
        expect(yield* refusal({ repeated: [TRADE_NAME_FIELD, TRADE_NAME_FIELD] })).toBe(true);
      }),
    );

    suite.effect('keeps the governed path on each fact and gate while binding its unique leaf on the writer', () =>
      Effect.gen(function* governedPaths() {
        const fieldPath = 'address.origin.postalAddress';
        const { mutations } = yield* plan({ repeated: [fieldPath], secondary: [fieldPath], title: 'address.label' });
        const writer = written(mutations, contributionFile);
        expect(writer).toContain("['address.label', staffIndexField(fields, 'label')]");
        expect(writer).toContain(`['${fieldPath}', staffIndexField(fields, 'postalAddress')]`);
        expect(writer).toContain('readonly postalAddress?: readonly PartyNicknamesStaffIndexOccurrence[]');
        expect(written(mutations, registrationsFile)).toContain(`field: '${fieldPath}', gates: []`);
        expect(yield* refusal({ secondary: [fieldPath, 'billing.postal-address'] })).toBe(true);
        expect(yield* refusal({ title: 'address..label' })).toBe(true);
        expect(yield* refusal({ title: 'address./label' })).toBe(true);
        expect(yield* refusal({ title: 'address.src.label' })).toBe(true);
      }),
    );

    suite.effect('refuses an undeclarable mapping', () =>
      Effect.gen(function* refuses() {
        expect(yield* refusal({ secondary: [TITLE_FIELD] })).toBe(true);
        expect(yield* refusal({ identifiers: ['id'] })).toBe(true);
        expect(yield* refusal({ otherDimensions: ['team'] })).toBe(true);
        // The legal entity dimension follows from the company scope; it is never declared beside it.
        expect(yield* refusal({ otherDimensions: [LEGAL_ENTITY_DIMENSION] })).toBe(true);
        // A resource type the module does not declare yields no registration.
        expect(yield* refusal({ resource: 'undeclared-thing' })).toBe(true);
      }),
    );
  });

  it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
    suite.effect('plans exactly within the Core bounds of the unit, a field fact and a code kind', () =>
      Effect.gen(function* bounds() {
        // The complete resource type `party.registry.<resource>` is the bounded stable key; both
        // resources are declared by the fixture module, so only the bound decides. No LIST read key of a
        // resource that long fits its own bound, so the unit is registered unbound and never indexed.
        const resourceAtBound = keyOfLength(MAX_KEY_LENGTH - moduleId.length - 1);
        const resourceOverBound = keyOfLength(MAX_KEY_LENGTH - moduleId.length);
        const fixture = yield* declaringWorkspace([resourceAtBound, resourceOverBound]);
        const inFixture = (overrides: Partial<IndexContributionScaffoldConfig>) =>
          planIndexContributionScaffold(fixture, { ...config, ...overrides });
        const accepted = yield* inFixture({ resource: resourceAtBound });
        expect(accepted.result.adoption).toBe('blocked');
        expect(written(accepted.mutations, registrationsFile)).toContain(
          `resourceType: '${moduleId}.${resourceAtBound}'`,
        );
        const overBound = yield* inFixture({ resource: resourceOverBound }).pipe(Effect.exit);
        expect(Exit.isFailure(overBound)).toBe(true);

        const kindAtBound = keyOfLength(MAX_KEY_LENGTH);
        const kindPlan = yield* plan({ identifiers: [kindAtBound] });
        expect(written(kindPlan.mutations, contributionFile)).toContain(`'${kindAtBound}'`);
        expect(yield* refusal({ identifiers: [keyOfLength(MAX_KEY_LENGTH + 1)] })).toBe(true);

        const factAtBound = keyOfLength(MAX_KEY_LENGTH);
        const factPlan = yield* plan({ secondary: [factAtBound] });
        expect(written(factPlan.mutations, contributionFile)).toContain(`'${factAtBound}'`);
        expect(yield* refusal({ secondary: [keyOfLength(MAX_KEY_LENGTH + 1)] })).toBe(true);
        expect(yield* refusal({ title: keyOfLength(MAX_KEY_LENGTH + 1) })).toBe(true);
      }),
    );
  });

  it.layer(NodeServices.layer)((suite) => {
    suite.effect('declares the company scope of the unit and names the legal entity of an entry as it admits', () =>
      Effect.gen(function* companyScope() {
        const tenantScoped = yield* plan({ legalEntityScope: 'forbidden' });
        expect(written(tenantScoped.mutations, registrationsFile)).toContain(
          "dimensions: [assignedDimension, recordKeyDimension, teamDimension], exactLookup: false, fieldGrantsInexpressible: false, legalEntityScope: 'forbidden'",
        );
        // A tenant-scoped unit's entry names no legal entity: the writer has no such member or column.
        expect(written(tenantScoped.mutations, contributionFile)).not.toContain('legalEntityId');

        const optional = yield* plan({ legalEntityScope: 'optional' });
        expect(written(optional.mutations, registrationsFile)).toContain(
          "dimensions: [assignedDimension, legalEntityDimension, recordKeyDimension, teamDimension], exactLookup: false, fieldGrantsInexpressible: false, legalEntityScope: 'optional'",
        );
        expect(written(optional.mutations, contributionFile)).toContain('readonly legalEntityId?: string | undefined;');
        // An optional member is added only when present, never as a conditional spread of an empty object.
        const required = yield* plan();
        for (const generated of [required, optional, tenantScoped]) {
          expect(written(generated.mutations, contributionFile)).not.toContain('? {} :');
        }
      }),
    );
  });

  it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
    suite.effect(
      're-running over the registered unit is no drift, and its dimension constants follow its registrations',
      () =>
        Effect.gen(function* rerunsWithoutDrift() {
          const nicknameConfig = withListRead({ ...config, listAccess: [] });
          const first = yield* plan(nicknameConfig);
          const registrations = written(first.mutations, registrationsFile);
          // Re-running over the registered unit changes no registration: the registration is the generated one.
          const registered = yield* declaringWorkspace([NICKNAME], registrations);
          const rerun = yield* planIndexContributionScaffold(registered, nicknameConfig);
          expect(rerun.mutations.map(({ kind, path: file }) => [kind, workspaceFile(file)])).toStrictEqual([
            ['create', contributionFile],
          ]);
          // Another declaration of the unit regenerates its own entry in place and declares the dimension it names.
          const team = yield* planIndexContributionScaffold(registered, { ...nicknameConfig, listAccess: ['team'] });
          const withTeam = written(team.mutations, registrationsFile);
          expect(staffSearchEntries(withTeam)).toHaveLength(staffSearchEntries(registrations).length);
          expect(withTeam).toContain('dimensions: [legalEntityDimension, recordKeyDimension, teamDimension]');
          expect(withTeam).toContain("const teamDimension = 'team';");
          expect(registrations).not.toContain('teamDimension');
        }),
    );
  });

  it.layer(NodeServices.layer)((suite) => {
    suite.effect('plans a unit with more than 64 text fields: a logical value is one owner value', () =>
      Effect.gen(function* manyFields() {
        const body = Array.from({ length: 65 }, (_, index) => `note-${String(index)}`);
        const { mutations, result } = yield* plan({ body });
        expect(result.adoption).toBe('indexed');
        expect(written(mutations, contributionFile)).toContain("['note-64', staffIndexField(fields, 'note64')]");
      }),
    );
  });

  it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
    suite.effect(
      'the registration round-trips through the deployment contract of the real Party Registry module',
      () =>
        Effect.gen(function* roundTrips() {
          const current = yield* Effect.promise(
            async () => await readFile(path.join(appRoot, registrationsFile), 'utf-8'),
          );
          const { mutations } = yield* plan();
          const registrations = written(mutations, registrationsFile);
          // The module's actual registrations, the indexed Party among them, round-trip unchanged beside the unit.
          const actual = serializedStaffSearch(yield* deriveWith(current));
          const actualTypes = actual.map((registered) => registered.unit.resourceType);
          expect(actualTypes).toContain(`${moduleId}.party`);
          expect(actualTypes).not.toContain(unit.resourceType);
          const contract = yield* deriveWith(registrations);
          expect(serializedStaffSearch(contract).toSorted(byResourceType)).toStrictEqual(
            [
              ...actual,
              {
                declaration,
                fields: {
                  body: ['note'],
                  identifiers: ['registration-number'],
                  secondary: ['trade-name', TO_STRING_FACT],
                  title: TITLE_FIELD,
                },
                listRead: {
                  fieldGates: [TITLE_FIELD, IDENTIFIER_FIELD, TRADE_NAME_FIELD, TO_STRING_FACT, 'note'].map(
                    (field) => ({
                      field,
                      gates: [],
                    }),
                  ),
                },
                unit,
              },
            ].toSorted(byResourceType),
          );

          // A registration for another owner, a duplicate unit, an undeclared resource type and a
          // legal entity dimension against a tenant company scope are refused when the manifest is loaded.
          const registration =
            readGeneratedSlotEntries(
              registrations,
              STAFF_SEARCH_REGISTRATION_SLOT_START,
              STAFF_SEARCH_REGISTRATION_SLOT_END,
            ).find((candidate) => candidate.includes(`resourceType: '${unit.resourceType}'`)) ?? '';
          const replaced = (next: string) => registrations.replace(registration, next);
          const refusedRegistrations = [
            replaced(registration.replace('writerModuleKey: moduleId', "writerModuleKey: 'catalog.products'")),
            replaced(registration.replace('moduleId, resourceType', "moduleId: 'catalog.products', resourceType")),
            replaced(`${registration}\n${registration}`),
            replaced(
              registration.replace(`resourceType: '${unit.resourceType}'`, `resourceType: '${moduleId}.undeclared'`),
            ),
            replaced(registration.replace("legalEntityScope: 'required'", "legalEntityScope: 'forbidden'")),
          ];
          expect(new Set(refusedRegistrations).size).toBe(refusedRegistrations.length);
          expect(refusedRegistrations).not.toContain(registrations);
          const refused = yield* Effect.all(
            refusedRegistrations.map((candidate) =>
              deriveWith(candidate).pipe(
                Effect.exit,
                Effect.map((exit) => Exit.isFailure(exit)),
              ),
            ),
          );
          expect(refused).toStrictEqual([true, true, true, true, true]);
        }),
      { timeout: 240_000 },
    );

    suite.effect(
      'the generated writer compiles and writes through the Core staff writer port',
      () =>
        Effect.gen(function* writes() {
          const [required, optional, tenantScoped] = yield* Effect.all([
            plan(),
            plan({ legalEntityScope: 'optional' }),
            plan({ legalEntityScope: 'forbidden' }),
          ]);
          const root = yield* generatedWorkspace(
            written(required.mutations, contributionFile),
            written(optional.mutations, contributionFile),
            written(tenantScoped.mutations, contributionFile),
          );
          expect(generatedDiagnostics(root)).toStrictEqual([]);
          const generated = yield* loadGenerated(root);
          const caller = yield* loadOwnerCaller(root);

          yield* writesThroughThePort(generated);
          yield* carriesTheOwnerGrants(generated);
          yield* replaysAnEqualVersion(generated);
          yield* writesTheOptionalMember(generated, caller);
          yield* namesTheLegalEntityItHas(yield* loadOptional(root));
        }),
      { timeout: 240_000 },
    );
  });
});

/* The scaffold command ------------------------------------------------------------------------ */

const STAFF_INDEX_COMMAND = 'staff-index';
/** The source with its layout removed: the command formats what it writes. */
const withoutLayout = (source: string): string => source.replaceAll(/[\s,()]+/gu, '');
const cliFlags = [
  ['--vertical', vertical],
  ['--name', config.name],
  ['--resource', config.resource],
  ['--title', TITLE_FIELD],
  ['--identifiers', IDENTIFIER_FIELD],
  ['--secondary', `${TRADE_NAME_FIELD},${TO_STRING_FACT}`],
  ['--body', 'note'],
  ['--list-access', 'assigned,team'],
  ['--legal-entity-scope', config.legalEntityScope],
  ['--exact-lookup', 'false'],
  ['--field-grants-inexpressible', 'false'],
  ['--list-read', `${listReadModule(NICKNAME)}#requiredListRead`],
  ['--field-gates', `${TITLE_FIELD}=,${IDENTIFIER_FIELD}=,${TRADE_NAME_FIELD}=,${TO_STRING_FACT}=,note=`],
] as const;
const cliArguments = (replace: Readonly<Record<string, string>> = {}): readonly string[] =>
  cliFlags.flatMap(([flag, value]) => [flag, replace[flag] ?? value]);
const cliRefusal = (argumentsList: readonly string[]) =>
  runScaffoldEffect(STAFF_INDEX_COMMAND, argumentsList, { workspaceRoot: appRoot }).pipe(
    Effect.exit,
    Effect.map((exit) => Exit.isFailure(exit)),
  );

/** A registrations module source whose generated staff search slot holds `entries`. */
const slotSource = (...entries: readonly string[]): string =>
  [
    'export const registrations = [',
    `  ${STAFF_SEARCH_REGISTRATION_SLOT_START}`,
    ...entries.map((slotEntry) => `  ${slotEntry}`),
    `  ${STAFF_SEARCH_REGISTRATION_SLOT_END}`,
    '];',
    '',
  ].join('\n');
const unitEntry = (resourceType: string, listRead: string): string =>
  `{ declaration: { dimensions: ['record-key'], exactLookup: true, fieldGrantsInexpressible: false, legalEntityScope: 'forbidden', searchable: true }, fields: { body: [], identifiers: [], secondary: [], title: 'name' },${listRead} unit: { moduleId: 'm.x', resourceType: '${resourceType}', writerModuleKey: 'm.x' } },`;

describe('staff search registration slot', () => {
  it('regenerates its own earlier entry of the unit in place, binding the list read', () => {
    const unbound = unitEntry('m.x.thing', '');
    const bound = unitEntry(
      'm.x.thing',
      " listRead: { fieldGates: [{ field: 'name', gates: [] }], read: listThingsRead },",
    );
    const other = unitEntry('m.x.other', '');
    const patched = patchStaffSearchRegistration(slotSource(other, unbound), bound, true);
    expect(
      readGeneratedSlotEntries(patched, STAFF_SEARCH_REGISTRATION_SLOT_START, STAFF_SEARCH_REGISTRATION_SLOT_END).map(
        normalizeGeneratedSlotEntry,
      ),
    ).toStrictEqual([normalizeGeneratedSlotEntry(other), normalizeGeneratedSlotEntry(bound)]);
    expect(patchStaffSearchRegistration(patched, bound, true)).toBe(patched);
    // A registration built outside the slot stays the owner's: it is never replaced or shadowed.
    expect(() => patchStaffSearchRegistration(slotSource(other), bound, true)).toThrow(/refusing to replace/u);
  });
});

describe('staff index scaffold command', () => {
  it('documents every flag of the declaration', () => {
    const help = getHelpText(STAFF_INDEX_COMMAND);
    for (const [flag] of cliFlags) {
      expect(help).toContain(flag);
    }
    expect(help).toContain('--repeated');
    expect(help).toContain('--other-dimensions');
  });

  it.layer(NodeServices.layer)((suite) => {
    suite.effect('refuses a declaration the flags cannot express before anything is planned', () =>
      Effect.gen(function* refuses() {
        expect(yield* cliRefusal(cliArguments({ '--legal-entity-scope': 'sideways' }))).toBe(true);
        expect(yield* cliRefusal(cliArguments({ '--exact-lookup': 'maybe' }))).toBe(true);
        expect(yield* cliRefusal(cliArguments({ '--field-grants-inexpressible': 'yes' }))).toBe(true);
        expect(yield* cliRefusal(cliArguments({ '--list-access': 'team,everything' }))).toBe(true);
        expect(yield* cliRefusal(cliArguments().slice(2))).toBe(true);
      }),
    );
  });

  it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
    suite.effect(
      'generates exactly what the planned contribution is, through the same declaration',
      () =>
        Effect.gen(function* generates() {
          const files = yield* declaringFiles([NICKNAME]);
          // The generator writes into the disposable workspace: its owner files and search directory are real copies.
          const root = yield* overlayWorkspace(new Map([...files, [`verticals/${vertical}/src/search/.overlay`, '']]));
          const result = yield* runScaffoldEffect(STAFF_INDEX_COMMAND, cliArguments(), { workspaceRoot: root });
          expect(result.kind).toBe('generated');
          const planned = yield* plan();
          const [cliRegistrations, cliContribution] = yield* Effect.promise(
            async () =>
              await Promise.all([
                readFile(path.join(root, registrationsFile), 'utf-8'),
                readFile(path.join(root, contributionFile), 'utf-8'),
              ]),
          );
          // The command formats what it writes: the same registrations and the same code, whatever its layout.
          expect(staffSearchEntries(cliRegistrations)).toStrictEqual(
            staffSearchEntries(written(planned.mutations, registrationsFile)),
          );
          expect(withoutLayout(cliContribution)).toBe(withoutLayout(written(planned.mutations, contributionFile)));
        }),
      { timeout: 240_000 },
    );
  });
});

/* Every committed staff writer is reproducible from its owner's configuration --------------- */

const STAFF_WRITER_SUFFIX = '.staff-index.ts';
const isListAccessColumn = Schema.is(Schema.Literals(STAFF_INDEX_LIST_ACCESS_COLUMNS));
/** The owner visibility function of an owner-checked unit, as its registration slot entry names it. */
const ownerVisibilityOf = (slotEntry: string | undefined): IndexContributionScaffoldConfig['ownerVisibility'] => {
  const sqlFunction =
    slotEntry === undefined
      ? undefined
      : /\bownerVisibility: \{\s*sqlFunction: '(?<sqlFunction>[^']+)'\s*\}/u.exec(
          normalizeGeneratedSlotEntry(slotEntry),
        )?.groups?.['sqlFunction'];
  return sqlFunction === undefined ? undefined : { sqlFunction };
};

/** The related units of a writer, by relation name, as its generated `<name>StaffIndexRelated` constant names them. */
const relationsOf = (writer: string): IndexContributionScaffoldConfig['relations'] =>
  [
    ...writer.matchAll(
      // A relation the formatter wraps over several lines is the same relation.
      /^ {2}(?<name>\w+): \{\s*moduleId: '(?<moduleId>[^']+)',\s*resourceType: '(?<resourceType>[^']+)',\s*writerModuleKey: '[^']+',?\s*\},$/gmu,
    ),
  ].map(({ groups }) => ({
    moduleId: groups?.['moduleId'] ?? '',
    name: (groups?.['name'] ?? '').replaceAll(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`),
    resourceType: groups?.['resourceType'] ?? '',
  }));

const DERIVED_DIMENSIONS: ReadonlySet<string> = new Set([
  LEGAL_ENTITY_DIMENSION,
  RECORD_KEY_DIMENSION,
  ...STAFF_INDEX_LIST_ACCESS_COLUMNS,
]);

/** Every committed `verticals/<vertical>/src/search/<name>.staff-index.ts`, none skipped. */
const committedStaffWriters = Effect.promise(async () => {
  const verticals = await readdir(path.join(appRoot, 'verticals'), { withFileTypes: true });
  const writers = await Promise.all(
    verticals
      .filter((directory) => directory.isDirectory())
      .map(async ({ name: owner }) => {
        const files = await readdir(path.join(appRoot, 'verticals', owner, 'src', 'search')).catch(() => []);
        return files
          .filter((file) => file.endsWith(STAFF_WRITER_SUFFIX))
          .map((file) => ({ name: file.slice(0, -STAFF_WRITER_SUFFIX.length), owner }));
      }),
  );
  return writers
    .flat()
    .toSorted((left, right) => `${left.owner}/${left.name}`.localeCompare(`${right.owner}/${right.name}`));
});

/**
 * The configuration an owner generated its writer with, read back from what the generator itself derives from
 * it: the unit's registration in the owner's evaluated deployment contract (fields, company scope, lookup and
 * dimensions) and the writer's repeated text members. Normal module discovery then plans it again.
 */
const ownerConfig = (owner: string, name: string) =>
  Effect.gen(function* ownerConfigProgram() {
    const writer = yield* Effect.promise(
      async () =>
        await readFile(
          path.join(appRoot, 'verticals', owner, 'src', 'search', `${name}${STAFF_WRITER_SUFFIX}`),
          'utf-8',
        ),
    );
    const resourceType = /resourceType: '(?<type>[^']+)'/u.exec(writer)?.groups?.['type'] ?? '';
    const contract = yield* deriveOntosModuleDeploymentContract({ vertical: owner, workspaceRoot: appRoot });
    const registration = serializedStaffSearch(contract).find(
      ({ unit: candidate }) => candidate.resourceType === resourceType,
    );
    if (registration === undefined) {
      return yield* Effect.fail(`${owner}/${name} writes ${resourceType}, which its manifest does not register`);
    }
    const { declaration: registered, fields, listRead } = registration;
    const registrations = yield* Effect.promise(
      async () => await readFile(path.join(appRoot, 'verticals', owner, STAFF_SEARCH_REGISTRATIONS_FILE), 'utf-8'),
    );
    // The bound list read as the owner names it: the Read export its registration names and the module it imports.
    const slotEntry = readGeneratedSlotEntries(
      registrations,
      STAFF_SEARCH_REGISTRATION_SLOT_START,
      STAFF_SEARCH_REGISTRATION_SLOT_END,
    ).find((candidate) => candidate.includes(`resourceType: '${resourceType}'`));
    const read =
      slotEntry === undefined
        ? undefined
        : /\bread: (?<read>[\w$]+)\}/u.exec(normalizeGeneratedSlotEntry(slotEntry))?.groups?.['read'];
    // The registrations module lives in `src/`; the configuration names the read's module relative to the vertical.
    const specifier =
      read === undefined
        ? undefined
        : new RegExp(`^import \\{ ${read} \\} from '(?<module>[^']+)';$`, 'mu').exec(registrations)?.groups?.['module'];
    const module =
      specifier === undefined
        ? undefined
        : `./${path.posix.join(path.posix.dirname(STAFF_SEARCH_REGISTRATIONS_FILE), specifier)}`;
    const repeated = [fields.title, ...fields.secondary, ...fields.body].filter((field) =>
      new RegExp(
        `readonly \\$?${toCamelCase(field.slice(field.lastIndexOf('.') + 1))}\\??: readonly \\w+Occurrence\\[\\]`,
        'u',
      ).test(writer),
    );
    const resolved: IndexContributionScaffoldConfig = {
      body: fields.body,
      exactLookup: registered.exactLookup,
      fieldGrantsInexpressible: registered.fieldGrantsInexpressible,
      identifiers: fields.identifiers,
      legalEntityScope: registered.legalEntityScope,
      listAccess: registered.dimensions.filter(isListAccessColumn),
      name,
      otherDimensions: registered.dimensions.filter((dimension) => !DERIVED_DIMENSIONS.has(dimension)),
      relations: relationsOf(writer),
      repeated,
      // A resource slug has no dot: the unit's resource type ends with it.
      resource: resourceType.slice(resourceType.lastIndexOf('.') + 1),
      secondary: fields.secondary,
      title: fields.title,
      vertical: owner,
    };
    if (listRead === undefined || read === undefined || module === undefined) {
      return resolved;
    }
    const bound: IndexContributionScaffoldConfig = {
      ...resolved,
      listRead: { fieldGates: listRead.fieldGates, module, read },
    };
    const ownerVisibility = ownerVisibilityOf(slotEntry);
    return ownerVisibility === undefined ? bound : { ...bound, ownerVisibility };
  });

const reproducibleWritersCase = Effect.gen(function* reproducibleWriters() {
  const writers = yield* committedStaffWriters;
  expect(writers.map(({ owner }) => owner)).toContain('catalog');
  expect(writers.map(({ owner }) => owner)).toContain('projects');
  const outcomes = yield* Effect.forEach(
    writers,
    ({ name, owner }) =>
      ownerConfig(owner, name).pipe(
        Effect.flatMap((resolved) => planIndexContributionScaffold(appRoot, resolved)),
        Effect.map(({ mutations }) =>
          mutations.length === 0
            ? 'reproduced'
            : `drift: ${mutations.map(({ path: file }) => path.relative(appRoot, file)).join(', ')}`,
        ),
        Effect.catch((error) =>
          Effect.succeed(`refused: ${Predicate.hasProperty(error, 'message') ? error.message : error}`),
        ),
        Effect.map((outcome) => `${owner}/${name}: ${outcome}`),
      ),
    { concurrency: 1 },
  );
  expect(outcomes).toStrictEqual(writers.map(({ name, owner }) => `${owner}/${name}: reproduced`));
});

it.layer(NodeServices.layer, { excludeTestServices: true })('committed staff writers', (suite) => {
  suite.effect(
    'every committed staff writer and its registration regenerate from the owner configuration with no mutation',
    () => reproducibleWritersCase,
    { timeout: 600_000 },
  );
});
