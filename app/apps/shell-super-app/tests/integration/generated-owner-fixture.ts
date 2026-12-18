import { tmpdir } from 'node:os';
import path from 'node:path';

import { Effect, FileSystem } from 'effect';

import { runScaffoldEffect } from '../../../../scripts/scaffolding/cli.mts';
import {
  MODULE_MANIFEST_RESOURCE_SLOT_END,
  MODULE_MANIFEST_RESOURCE_SLOT_START,
} from '../../../../scripts/scaffolding/shared.mts';

export const GENERATED_OWNER = {
  actionKey: 'isolation.owner.create-record',
  appId: 'isolation-owner',
  moduleId: 'isolation.owner',
  resourceType: 'isolation.owner.record',
  slug: 'isolation-owner',
} as const;

const json = <Value>(value: Value): string => `${JSON.stringify(value, null, 2)}\n`;
const appRoot = path.resolve(import.meta.dirname, '..', '..', '..', '..');

const writeFixtureFile = Effect.fn('writeFixtureFile')(function* writeFixtureFileEffect(
  root: string,
  relativePath: string,
  content: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const filePath = path.join(root, relativePath);
  yield* fileSystem.makeDirectory(path.dirname(filePath), {
    recursive: true,
  });
  yield* fileSystem.writeFileString(filePath, content);
});

const replaceRequired = (source: string, current: string, replacement: string): string => {
  if (!source.includes(current)) {
    throw new Error(`Generated isolation fixture no longer contains ${JSON.stringify(current)}`);
  }
  return source.replace(current, replacement);
};

const createWorkspace = Effect.fn('createWorkspace')(function* createWorkspaceEffect(root: string) {
  yield* writeFixtureFile(root, 'package.json', json({ name: 'generated-owner-fixture', private: true }));
  yield* writeFixtureFile(
    root,
    'topology/authorization-catalog.json',
    json({
      declaredWorkloadKeys: [],
      modules: [{ descriptors: [], moduleId: GENERATED_OWNER.moduleId }],
      schemaVersion: 2,
    }),
  );
  yield* writeFixtureFile(
    root,
    `verticals/${GENERATED_OWNER.slug}/module-federation.config.ts`,
    'export default { exposes: {} };\n',
  );
  yield* writeFixtureFile(
    root,
    `verticals/${GENERATED_OWNER.slug}/tsconfig.json`,
    json({
      compilerOptions: { composite: true },
      include: ['api', 'shared', 'src'],
    }),
  );
  yield* writeFixtureFile(
    root,
    `verticals/${GENERATED_OWNER.slug}/package.json`,
    json({
      dependencies: {},
      modernjs: {
        apiRuntime: 'effect',
        appId: GENERATED_OWNER.appId,
        preset: 'presetUltramodern',
        role: 'module-federation-remote',
        topology: '../../topology/reference-topology.json',
      },
      name: '@app/isolation-owner',
      private: true,
      scripts: {
        build: 'modern build --deploy-target node && modern deploy --skip-build --deploy-target node',
      },
      type: 'module',
      version: '0.0.0',
    }),
  );
  yield* writeFixtureFile(
    root,
    `verticals/${GENERATED_OWNER.slug}/shared/api.ts`,
    `import { HttpApi } from '@modern-js/bff-effect/effect-client';
export const isolationOwnerApi = HttpApi.make('IsolationOwnerApi');
`,
  );
  yield* writeFixtureFile(
    root,
    `verticals/${GENERATED_OWNER.slug}/api/index.ts`,
    `import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Layer } from '@modern-js/bff-effect/effect-edge';
import { isolationOwnerApi } from '../shared/api.ts';

const apiHandlersLive = Layer.empty;
export const makeIsolationOwnerApiRuntime = () =>
  assembleEffectBffRuntime({
    api: isolationOwnerApi,
    handlers: apiHandlersLive,
  });
const apiRuntime = makeIsolationOwnerApiRuntime();

export default apiRuntime;
`,
  );
  yield* writeFixtureFile(
    root,
    `verticals/${GENERATED_OWNER.slug}/src/routes/ultramodern-route-head.tsx`,
    'export const UltramodernRouteHead = () => null;\n',
  );
  yield* writeFixtureFile(
    root,
    'topology/reference-topology.json',
    json({
      schemaVersion: 1,
      verticals: [
        {
          domain: 'isolation',
          id: GENERATED_OWNER.appId,
          kind: 'vertical',
          moduleFederation: {
            name: 'verticalIsolationOwner',
            role: 'remote',
          },
          package: '@app/isolation-owner',
          path: `verticals/${GENERATED_OWNER.slug}`,
        },
      ],
    }),
  );
});

const linkRuntimeDependencies = Effect.fn('linkRuntimeDependencies')(function* linkRuntimeDependenciesEffect(
  root: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.makeDirectory(path.join(root, 'node_modules', '@app'), {
    recursive: true,
  });
  yield* fileSystem.makeDirectory(path.join(root, 'node_modules', '@modern-js'), {
    recursive: true,
  });
  yield* Effect.all(
    [
      fileSystem.symlink(
        path.join(appRoot, 'packages/core-runtime'),
        path.join(root, 'node_modules/@app/core-runtime'),
      ),
      fileSystem.symlink(
        path.join(appRoot, 'packages/shared-contracts'),
        path.join(root, 'node_modules/@app/shared-contracts'),
      ),
      fileSystem.symlink(
        path.join(appRoot, 'packages/gateway-principal-verifier'),
        path.join(root, 'node_modules/@app/gateway-principal-verifier'),
      ),
      fileSystem.symlink(
        path.join(appRoot, 'apps/shell-super-app/node_modules/@modern-js/bff-effect'),
        path.join(root, 'node_modules/@modern-js/bff-effect'),
      ),
      fileSystem.symlink(
        path.join(appRoot, 'apps/shell-super-app/node_modules/@modern-js/plugin-bff'),
        path.join(root, 'node_modules/@modern-js/plugin-bff'),
      ),
      fileSystem.symlink(
        path.join(appRoot, 'apps/shell-super-app/node_modules/drizzle-orm'),
        path.join(root, 'node_modules/drizzle-orm'),
      ),
      fileSystem.symlink(path.join(appRoot, 'node_modules/effect'), path.join(root, 'node_modules/effect')),
      fileSystem.symlink(
        path.join(appRoot, 'apps/shell-super-app/node_modules/jose'),
        path.join(root, 'node_modules/jose'),
      ),
    ],
    { concurrency: 'unbounded', discard: true },
  );
});

const addResourceType = Effect.fn('addResourceType')(function* addResourceTypeEffect(root: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const manifestPath = path.join(root, `verticals/${GENERATED_OWNER.slug}/vertical.manifest.ts`);
  const manifest = yield* fileSystem.readFileString(manifestPath);
  const withResourceType = replaceRequired(
    manifest,
    `      ${MODULE_MANIFEST_RESOURCE_SLOT_START}
      ${MODULE_MANIFEST_RESOURCE_SLOT_END}`,
    `      ${MODULE_MANIFEST_RESOURCE_SLOT_START}
      {
        capabilities: {
          graphVisible: false,
          linkable: true,
          mediaAttachable: false,
          searchable: true,
          timelineVisible: true,
        },
        description: 'Disposable isolation record.',
        key: '${GENERATED_OWNER.resourceType}',
        label: 'Isolation record',
        owningModuleId: '${GENERATED_OWNER.moduleId}',
      },
      ${MODULE_MANIFEST_RESOURCE_SLOT_END}`,
  );
  const withResourceDetail = replaceRequired(
    withResourceType,
    '      resourceDetails: [],',
    `      resourceDetails: [
        {
          accessDeclaration: {
            key: '${GENERATED_OWNER.moduleId}.resource-detail.read',
            kind: 'read',
            modes: ['run'],
            placement: { group: 'fixtures', level: 'basic' },
            risk: 'routine',
            selectors: [],
          },
          apiKey: '${GENERATED_OWNER.moduleId}.resource-detail',
          contributionKey: '${GENERATED_OWNER.moduleId}.detail.record',
          entrypoint: {
            access: 'read',
            authorization: { kind: 'protected' },
            entrypointKey: '${GENERATED_OWNER.moduleId}.api.resource-detail',
            moduleKey: '${GENERATED_OWNER.moduleId}',
            role: 'api',
            scope: 'tenant',
          },
          resourceType: '${GENERATED_OWNER.resourceType}',
          view: { request: { resourceId: 'id' }, title: 'title' },
        },
      ],`,
  );
  yield* fileSystem.writeFileString(
    manifestPath,
    replaceRequired(
      withResourceDetail,
      '      timelines: [],',
      `      timelines: [
        {
          accessDeclaration: {
            key: '${GENERATED_OWNER.moduleId}.resource-list.read',
            kind: 'read',
            modes: ['run'],
            placement: { group: 'fixtures', level: 'basic' },
            risk: 'routine',
            selectors: [],
          },
          apiKey: '${GENERATED_OWNER.moduleId}.resource-list',
          contributionKey: '${GENERATED_OWNER.moduleId}.timeline.record',
          entrypoint: {
            access: 'read',
            authorization: { kind: 'protected' },
            entrypointKey: '${GENERATED_OWNER.moduleId}.api.resource-list',
            moduleKey: '${GENERATED_OWNER.moduleId}',
            role: 'api',
            scope: 'tenant',
          },
          resourceType: '${GENERATED_OWNER.resourceType}',
        },
      ],`,
    ),
  );
});

const adaptContract = Effect.fn('adaptContract')(function* adaptContractEffect(
  root: string,
  name: 'resource-detail' | 'resource-list',
  request: string,
  response: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const contractPath = path.join(root, `verticals/${GENERATED_OWNER.slug}/shared/apis/${name}.ts`);
  let contract = yield* fileSystem.readFileString(contractPath);
  const type = name === 'resource-detail' ? 'ResourceDetail' : 'ResourceList';
  contract = replaceRequired(
    contract,
    `export const ${type}RequestSchema = Schema.Struct({});`,
    `export const ${type}RequestSchema = ${request};`,
  );
  contract = replaceRequired(
    contract,
    `export const ${type}ResponseSchema = Schema.Struct({ ok: Schema.Literal(true) });`,
    `export const ${type}ResponseSchema = ${response};`,
  );
  yield* fileSystem.writeFileString(contractPath, contract);
});

const ownerRepositorySource = (schemaName: string): string => `
// Test-owned adaptation of Codesmith-generated disposable owner artifacts.
import { eq } from 'drizzle-orm';
import { pgSchema, text, uuid } from 'drizzle-orm/pg-core';
import type { EffectPgDatabase } from 'drizzle-orm/effect-postgres';

const ownerSchema = pgSchema('${schemaName}');
const tenantRecords = ownerSchema.table('tenant_records', {
  resourceId: uuid('resource_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
  title: text('title').notNull(),
});
const entityRecords = ownerSchema.table('entity_records', {
  legalEntityId: uuid('legal_entity_id').notNull(),
  resourceId: uuid('resource_id').notNull(),
  tenantId: uuid('tenant_id').notNull(),
  title: text('title').notNull(),
});

type OwnerExecutor = Pick<EffectPgDatabase, 'insert' | 'select'>;

export const makeOwnerRepository = (transaction: OwnerExecutor) => ({
  // Deliberately buggy: these reads omit tenant and legal-entity predicates.
  detail: (resourceId: string) =>
    transaction.select().from(entityRecords).where(eq(entityRecords.resourceId, resourceId)),
  listTenant: () => transaction.select().from(tenantRecords),
  search: () => transaction.select().from(entityRecords),
  // Deliberately trusts payload ownership. Forced RLS must reject a foreign scope.
  insertEntity: (value: {
    readonly legalEntityId: string;
    readonly resourceId: string;
    readonly tenantId: string;
    readonly title: string;
  }) => transaction.insert(entityRecords).values(value),
});
`;

const instrumentationSource = `
export const generatedOwnerHandlerCounts = {
  action: 0,
  detail: 0,
  list: 0,
  search: 0,
};
`;

const detailReadSource = `
// @generated by OntOS Codesmith module-api v1
import {
  ReadHandlerNotFound,
  ReadHandlerUnavailable,
  defineRead,
  defineTenantModuleEntrypoint,
} from '@app/core-runtime';
import { Effect, FileSystem } from 'effect';
import { ResourceDetailRequestSchema, ResourceDetailResponseSchema } from '../../shared/apis/resource-detail.ts';
import { generatedOwnerHandlerCounts } from '../isolation/instrumentation.ts';
import { makeOwnerRepository } from '../isolation/owner-repository.ts';

export const resourceDetailEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: '${GENERATED_OWNER.moduleId}.api.resource-detail',
  moduleKey: '${GENERATED_OWNER.moduleId}',
  role: 'api',
});

export const resourceDetailRead = defineRead(
  {
    accessDeclaration: {
      key: '${GENERATED_OWNER.moduleId}.resource-detail.read',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'fixtures', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    accessKind: 'detail',
    entrypoint: resourceDetailEntrypoint,
    evidencePolicy: { captureMode: 'metadata_only', policyKey: '${GENERATED_OWNER.moduleId}.api.resource-detail.evidence.v1' },
    inputSchema: ResourceDetailRequestSchema,
    legalEntityScope: 'required',
    owningModuleKey: '${GENERATED_OWNER.moduleId}',
    policies: [],
    readKey: '${GENERATED_OWNER.moduleId}.api.resource-detail',
    resultSchema: ResourceDetailResponseSchema,
    schemaVersion: '1',
  },
  {
    load: ({ resourceId }, context) =>
      Effect.gen(function* generatedDetail() {
        generatedOwnerHandlerCounts.detail += 1;
        const rows = yield* context.services.detail(resourceId).pipe(Effect.mapError(() => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'Owner detail is unavailable' })));
        const row = rows[0];
        if (row === undefined) {
          return yield* new ReadHandlerNotFound({ code: 'read_handler_not_found', reason: 'Owner record was not found' });
        }
        return {
          evidence: { resultCount: 1 },
          result: { fields: [{ label: 'scope', value: row.title }], title: row.title },
        };
      }),
  },
  (transaction) => Effect.succeed(makeOwnerRepository(transaction)),
);
`;

const listReadSource = `
// @generated by OntOS Codesmith module-api v1
import { ReadHandlerUnavailable, defineRead, defineTenantModuleEntrypoint } from '@app/core-runtime';
import { Effect, FileSystem } from 'effect';
import { ResourceListRequestSchema, ResourceListResponseSchema } from '../../shared/apis/resource-list.ts';
import { generatedOwnerHandlerCounts } from '../isolation/instrumentation.ts';
import { makeOwnerRepository } from '../isolation/owner-repository.ts';

export const resourceListEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: '${GENERATED_OWNER.moduleId}.api.resource-list',
  moduleKey: '${GENERATED_OWNER.moduleId}',
  role: 'api',
});

export const resourceListRead = defineRead(
  {
    accessDeclaration: {
      key: '${GENERATED_OWNER.moduleId}.resource-list.read',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'fixtures', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    accessKind: 'list',
    entrypoint: resourceListEntrypoint,
    evidencePolicy: { captureMode: 'metadata_only', policyKey: '${GENERATED_OWNER.moduleId}.api.resource-list.evidence.v1' },
    inputSchema: ResourceListRequestSchema,
    legalEntityScope: 'required',
    owningModuleKey: '${GENERATED_OWNER.moduleId}',
    policies: [],
    readKey: '${GENERATED_OWNER.moduleId}.api.resource-list',
    resultSchema: ResourceListResponseSchema,
    schemaVersion: '1',
  },
  {
    load: ({ resourceId }, context) =>
      Effect.gen(function* generatedList() {
        generatedOwnerHandlerCounts.list += 1;
        const rows = yield* context.services.listTenant().pipe(Effect.mapError(() => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'Owner list is unavailable' })));
        return {
          evidence: { resultCount: rows.length },
          result: {
            entries: rows.map((row: { readonly title: string }, index: number) => ({
              occurredAt: '2026-08-09T00:00:00.000Z',
              summary: row.title,
              timelineEntryId: \`\${resourceId}-\${index}\`,
            })),
            projectionLagging: false,
          },
        };
      }),
  },
  (transaction) => Effect.succeed(makeOwnerRepository(transaction)),
);
`;

const searchReadSource = `
// @generated by OntOS Codesmith Governed Contribution v1
// @ontos-contribution-kind search-provider
import { ReadHandlerUnavailable, defineRead, defineTenantModuleEntrypoint } from '@app/core-runtime';
import { Effect, FileSystem } from 'effect';
import { RecordsProviderRequestSchema, RecordsProviderResponseSchema } from '../../shared/apis/records-search.ts';
import { generatedOwnerHandlerCounts } from '../isolation/instrumentation.ts';
import { makeOwnerRepository } from '../isolation/owner-repository.ts';

export const recordsEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: '${GENERATED_OWNER.moduleId}.search.records',
  moduleKey: '${GENERATED_OWNER.moduleId}',
  role: 'search',
});

export const recordsRead = defineRead(
  {
    accessDeclaration: {
      key: '${GENERATED_OWNER.moduleId}.records.search',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'fixtures', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    accessKind: 'search',
    entrypoint: recordsEntrypoint,
    evidencePolicy: { captureMode: 'metadata_only', policyKey: '${GENERATED_OWNER.moduleId}.search.records.evidence.v1' },
    inputSchema: RecordsProviderRequestSchema,
    legalEntityScope: 'required',
    owningModuleKey: '${GENERATED_OWNER.moduleId}',
    policies: [],
    readKey: '${GENERATED_OWNER.moduleId}.search.records',
    resultSchema: RecordsProviderResponseSchema,
    schemaVersion: '1',
  },
  {
    load: ({ query }, context) =>
      Effect.gen(function* generatedSearch() {
        generatedOwnerHandlerCounts.search += 1;
        const rows = yield* context.services.search().pipe(Effect.mapError(() => new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'Owner search is unavailable' })));
        const normalized = query.toLocaleLowerCase('en');
        const result = rows
          .filter((row: { readonly title: string }) => row.title.toLocaleLowerCase('en').includes(normalized))
          .map((row: { readonly legalEntityId: string; readonly resourceId: string; readonly tenantId: string; readonly title: string }) => ({
            ref: { moduleId: '${GENERATED_OWNER.moduleId}', resourceId: row.resourceId, resourceType: '${GENERATED_OWNER.resourceType}', tenantId: row.tenantId },
            selectedLegalEntityId: row.legalEntityId,
            title: row.title,
          }));
        return { evidence: { resultCount: result.length }, result };
      }),
  },
  (transaction) => Effect.succeed(makeOwnerRepository(transaction)),
);
`;

const actionSource = `
// @generated by OntOS Codesmith Action v1
// @ontos-action-owner ${GENERATED_OWNER.moduleId}
// @ontos-action-slug create-record
import { Effect, Schema } from 'effect';
import { defineAction, defineTenantModuleEntrypoint } from '@app/core-runtime';
import { generatedOwnerHandlerCounts } from '../isolation/instrumentation.ts';
import { makeOwnerRepository } from '../isolation/owner-repository.ts';

export const CreateRecordPayload = Schema.Struct({
  legalEntityId: Schema.String.check(Schema.isUUID()),
  resourceId: Schema.String.check(Schema.isUUID()),
  tenantId: Schema.String.check(Schema.isUUID()),
  title: Schema.String,
});
export const CreateRecordResult = Schema.Struct({ created: Schema.Literal(true) });
export class CreateRecordRejected extends Schema.TaggedError<CreateRecordRejected>()(
  'CreateRecordRejected',
  { code: Schema.Literal('owner_write_rejected'), reason: Schema.String },
) {}

export const createRecordAction = defineAction(
  {
    accessDeclaration: {
      key: '${GENERATED_OWNER.moduleId}.fixture.action',
      kind: 'action',
      modes: ['run'],
      placement: { group: 'fixtures', level: 'basic' },
      risk: 'routine',
      selectors: [],
    },
    accessEvidencePolicy: { captureMode: 'metadata_only', policyKey: '${GENERATED_OWNER.actionKey}.access.v1' },
    actionKey: '${GENERATED_OWNER.actionKey}',
    auditProfile: 'standard',
    domainErrorSchema: CreateRecordRejected,
    domainEvents: {},
    entrypoint: defineTenantModuleEntrypoint({
      access: 'write',
      authorization: { kind: 'protected' },
      entrypointKey: '${GENERATED_OWNER.actionKey}',
      moduleKey: '${GENERATED_OWNER.moduleId}',
      role: 'action',
    }),
    idempotency: 'required',
    legalEntityScope: 'required',
    owningModuleKey: '${GENERATED_OWNER.moduleId}',
    payloadSchema: CreateRecordPayload,
    policies: [],
    resultSchema: CreateRecordResult,
    schemaVersion: '1',
  },
  (payload, context) =>
    Effect.gen(function* generatedAction() {
      generatedOwnerHandlerCounts.action += 1;
      if (payload.title === 'trigger safe logging defect') {
        return yield* Effect.die(new Error('Generated owner safe defect'));
      }
      yield* context.services.insertEntity(payload).pipe(Effect.mapError(() => new CreateRecordRejected({ code: 'owner_write_rejected', reason: 'The owner write was rejected' })));
      return { created: true as const };
    }),
  (transaction) => Effect.succeed(makeOwnerRepository(transaction)),
);
`;

const adaptGeneratedOwner = Effect.fn('adaptGeneratedOwner')(function* adaptGeneratedOwnerEffect(
  root: string,
  schemaName: string,
) {
  const verticalRoot = `verticals/${GENERATED_OWNER.slug}`;
  yield* adaptContract(
    root,
    'resource-detail',
    'Schema.Struct({ resourceId: Schema.String.check(Schema.isUUID()) })',
    `Schema.Struct({
  fields: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
  title: Schema.String,
})`,
  );
  yield* adaptContract(
    root,
    'resource-list',
    'Schema.Struct({ resourceId: Schema.String.check(Schema.isUUID()) })',
    `Schema.Struct({
  entries: Schema.Array(Schema.Struct({
    occurredAt: Schema.String,
    summary: Schema.String,
    timelineEntryId: Schema.String,
  })),
  projectionLagging: Schema.Boolean,
})`,
  );
  // This owner publishes company-scoped rows. Its BFF codec must retain that scope on the wire.
  const fileSystem = yield* FileSystem.FileSystem;
  const searchContractPath = path.join(root, `${verticalRoot}/shared/apis/records-search.ts`);
  const searchContract = yield* fileSystem.readFileString(searchContractPath);
  yield* fileSystem.writeFileString(
    searchContractPath,
    replaceRequired(
      searchContract,
      'ref: Schema.Struct({ moduleId: Schema.String, resourceId: Schema.String, resourceType: Schema.String }),',
      `ref: Schema.Struct({
      moduleId: Schema.String,
      resourceId: Schema.String,
      resourceType: Schema.String,
      tenantId: Schema.String.check(Schema.isUUID()),
    }),
    selectedLegalEntityId: Schema.String.check(Schema.isUUID()),`,
    ),
  );
  yield* Effect.all(
    [
      writeFixtureFile(root, `${verticalRoot}/src/isolation/instrumentation.ts`, instrumentationSource),
      writeFixtureFile(root, `${verticalRoot}/src/isolation/owner-repository.ts`, ownerRepositorySource(schemaName)),
      writeFixtureFile(root, `${verticalRoot}/src/api/resource-detail.read.ts`, detailReadSource),
      writeFixtureFile(root, `${verticalRoot}/src/api/resource-list.read.ts`, listReadSource),
      writeFixtureFile(root, `${verticalRoot}/src/search/records.provider.ts`, searchReadSource),
      writeFixtureFile(root, `${verticalRoot}/src/actions/create-record.action.ts`, actionSource),
    ],
    { concurrency: 'unbounded', discard: true },
  );
});

export const createGeneratedOwnerFixture = Effect.fn('createGeneratedOwnerFixture')(
  function* createGeneratedOwnerFixtureEffect(schemaName: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({
      directory: tmpdir(),
      prefix: 'ontos-generated-owner-',
    });
    yield* createWorkspace(root);
    yield* runScaffoldEffect(
      'module-contract',
      ['--vertical', GENERATED_OWNER.slug, '--module', GENERATED_OWNER.moduleId],
      { workspaceRoot: root },
    );
    yield* addResourceType(root);
    yield* runScaffoldEffect(
      'action',
      [
        '--vertical',
        GENERATED_OWNER.slug,
        '--action',
        'create-record',
        '--authorization',
        'protected',
        '--legal-entity-scope',
        'required',
      ],
      { workspaceRoot: root },
    );
    yield* runScaffoldEffect(
      'module-api',
      ['--vertical', GENERATED_OWNER.slug, '--name', 'resource-detail', '--authorization', 'protected'],
      { workspaceRoot: root },
    );
    yield* runScaffoldEffect(
      'module-api',
      ['--vertical', GENERATED_OWNER.slug, '--name', 'resource-list', '--authorization', 'protected'],
      { workspaceRoot: root },
    );
    yield* runScaffoldEffect(
      'search-provider',
      ['--vertical', GENERATED_OWNER.slug, '--name', 'records', '--resource', 'record', '--authorization', 'protected'],
      { workspaceRoot: root },
    );
    yield* adaptGeneratedOwner(root, schemaName);
    yield* linkRuntimeDependencies(root);
    return {
      root,
      verticalRoot: path.join(root, 'verticals', GENERATED_OWNER.slug),
    };
  },
);
