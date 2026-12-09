import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  commandActionSlugOf,
  isProposableModuleCommand,
  OntosMcpToolCatalogJsonSchema,
  ONTOS_MODULE_MCP_TOOL_CATALOG_PATH,
} from '../../packages/core-runtime/src/modules/mcp-contribution.ts';
import { deriveOntosMcpContribution } from '../ontos-mcp-contribution.mts';
import { taggingManifest } from '../../verticals/tagging/vertical.manifest.ts';
import {
  cases as taggingCases,
  makeFixture as taggingFixture,
  registrations as taggingRegistrations,
} from '../../verticals/tagging/tests/unit/registered-action-http-fixture.ts';
import { workforceManifest } from '../../verticals/workforce/vertical.manifest.ts';
import {
  cases as workforceCases,
  makeFixture as workforceFixture,
  registrations as workforceRegistrations,
} from '../../verticals/workforce/tests/unit/registered-action-http-fixture.ts';
import { salesInsightsManifest } from '../../verticals/sales-insights/vertical.manifest.ts';
import {
  cases as salesInsightsCases,
  makeFixture as salesInsightsFixture,
  registrations as salesInsightsRegistrations,
} from '../../verticals/sales-insights/tests/unit/registered-action-http-fixture.ts';
import { merchandiseManifest } from '../../verticals/merchandise/vertical.manifest.ts';
import { ImportSourceCatalogPayloadSchema } from '../../verticals/merchandise/shared/actions/import-source-catalog.ts';
import { workTasksManifest } from '../../verticals/work-tasks/vertical.manifest.ts';
import {
  cases as merchandiseCases,
  makeFixture as merchandiseFixture,
  registrations as merchandiseRegistrations,
} from '../../verticals/merchandise/tests/unit/registered-action-http-fixture.ts';

const expectedContribution = 'Expected the real owner MCP contribution';
const catalogPath = '/.well-known/ontos-module-mcp-tools.json';
const expectedRegistration = 'MCP route must have the actual owner registration';
const createSlug = 'apply-command';
const salesInsightsAppId = 'sales-insights';
const sourceImportSlug = 'import-source-catalog';
const categoryCommandTag = 'CreateCategory';
const manageCatalogSlug = 'manage-catalog';
const sourceUpsertTag = 'UpsertSourceProduct';
const sourceUpsert = {
  _tag: sourceUpsertTag,
  catalogProductId: 'catalog-product',
  erpCode: 'ERP-01',
  lifecycle: 'ACTIVE',
  name: 'Imported product',
  sourceRecordId: 'source-product',
  variants: [{ catalogVariantId: 'catalog-variant', sku: 'ERP-01' }],
} satisfies (typeof ImportSourceCatalogPayloadSchema.Encoded)['command'];
const sourceImportCommands = ['ChangeProductImages', categoryCommandTag, 'CreateProduct', sourceUpsertTag];
const isSourceImportCommand = Schema.is(
  Schema.Struct({
    _tag: Schema.Union(ImportSourceCatalogPayloadSchema.fields.command.members.map((member) => member.fields._tag)),
  }),
);

it.effect(
  'tagging derives MCP commands from real closed registrations and executes their published HTTP audit identities',
  () =>
    Effect.scoped(
      Effect.gen(function* transportIdentity() {
        const manifest = taggingManifest;
        const derived = deriveOntosMcpContribution({
          actions: manifest.publicSurface.actions,
          api: manifest.publicSurface.api,
          appId: 'tagging',
          authored: manifest.publicSurface.mcp,
          moduleId: manifest.module.id,
        });
        if (derived === undefined) {
          expect.unreachable(expectedContribution);
        }
        expect(derived.contribution.toolCatalog.path).toBe(ONTOS_MODULE_MCP_TOOL_CATALOG_PATH);
        expect(derived.contribution.toolCatalog.path).toBe(catalogPath);
        expect(derived.contribution.toolCatalog.sha256).toBe(
          createHash('sha256').update(derived.toolCatalog).digest('hex'),
        );
        const catalog = yield* Schema.decodeEffect(OntosMcpToolCatalogJsonSchema)(derived.toolCatalog);
        let exercised = 0;
        for (const { command, slug } of taggingCases) {
          const tool = catalog.tools.find(
            (entry) => entry.invoke.commandTag !== undefined && Predicate.isTagged(command, entry.invoke.commandTag),
          );
          // Authored hidden tools stay hidden. The HTTP-only cleanup/image/review tests remain separate.
          if (tool === undefined) {
            expect(manifest.publicSurface.mcp?.commands?.[command._tag]).toBe('hidden');
            continue;
          }
          expect(tool.invoke.path).toBe(`/tagging/actions/${slug}`);
          expect(tool.access).toBe('write');
          const registration = taggingRegistrations.find(
            (action) => action.descriptor.actionKey === `demo.tagging.${slug}`,
          );
          if (registration === undefined) {
            expect.unreachable(expectedRegistration);
          }
          expect(manifest.publicSurface.actions).toContain(registration);
          yield* Schema.decodeUnknownEffect(registration.descriptor.payloadSchema)({ command, expectedRevision: 1 });
          const { harness, request, writes } = yield* taggingFixture();
          const response = yield* request(tool.invoke.path, command, `mcp-${slug}`);
          expect(response.status).toBe(200);
          expect(harness.snapshot().invocations[0]?.actionKey).toBe(registration.descriptor.actionKey);
          expect(harness.snapshot().committed[0]?.actionKey).toBe(registration.descriptor.actionKey);
          expect(writes).toEqual([command]);
          if (slug !== createSlug) {
            const retired = yield* request('/tagging/actions/apply-command', command, `old-mcp-${slug}`);
            expect(retired.status).toBe(400);
            expect(harness.snapshot().committed).toHaveLength(1);
          }
          exercised += 1;
        }
        expect(exercised).toBeGreaterThan(0);
      }),
    ),
);

it.effect(
  'workforce derives MCP commands from real closed registrations and executes their published HTTP audit identities',
  () =>
    Effect.scoped(
      Effect.gen(function* transportIdentity() {
        const manifest = workforceManifest;
        const derived = deriveOntosMcpContribution({
          actions: manifest.publicSurface.actions,
          api: manifest.publicSurface.api,
          appId: 'workforce',
          authored: manifest.publicSurface.mcp,
          moduleId: manifest.module.id,
        });
        if (derived === undefined) {
          expect.unreachable(expectedContribution);
        }
        expect(derived.contribution.toolCatalog.path).toBe(ONTOS_MODULE_MCP_TOOL_CATALOG_PATH);
        expect(derived.contribution.toolCatalog.path).toBe(catalogPath);
        expect(derived.contribution.toolCatalog.sha256).toBe(
          createHash('sha256').update(derived.toolCatalog).digest('hex'),
        );
        const catalog = yield* Schema.decodeEffect(OntosMcpToolCatalogJsonSchema)(derived.toolCatalog);
        let exercised = 0;
        for (const { command, slug } of workforceCases) {
          const tool = catalog.tools.find(
            (entry) => entry.invoke.commandTag !== undefined && Predicate.isTagged(command, entry.invoke.commandTag),
          );
          // Authored hidden tools stay hidden. The HTTP-only cleanup/image/review tests remain separate.
          if (tool === undefined) {
            expect(manifest.publicSurface.mcp?.commands?.[command._tag]).toBe('hidden');
            continue;
          }
          expect(tool.invoke.path).toBe(`/workforce/actions/${slug}`);
          expect(tool.access).toBe('write');
          const registration = workforceRegistrations.find(
            (action) => action.descriptor.actionKey === `demo.workforce.${slug}`,
          );
          if (registration === undefined) {
            expect.unreachable(expectedRegistration);
          }
          expect(manifest.publicSurface.actions).toContain(registration);
          yield* Schema.decodeUnknownEffect(registration.descriptor.payloadSchema)({ command, expectedRevision: 1 });
          const { harness, request, writes } = yield* workforceFixture();
          const response = yield* request(tool.invoke.path, command, `mcp-${slug}`);
          expect(response.status).toBe(200);
          expect(harness.snapshot().invocations[0]?.actionKey).toBe(registration.descriptor.actionKey);
          expect(harness.snapshot().committed[0]?.actionKey).toBe(registration.descriptor.actionKey);
          expect(writes).toEqual([command]);
          if (slug !== createSlug) {
            const retired = yield* request('/workforce/actions/apply-command', command, `old-mcp-${slug}`);
            expect(retired.status).toBe(400);
            expect(harness.snapshot().committed).toHaveLength(1);
          }
          exercised += 1;
        }
        expect(exercised).toBeGreaterThan(0);
      }),
    ),
);

it.effect(
  'sales-insights derives MCP commands from real closed registrations and executes their published HTTP audit identities',
  () =>
    Effect.scoped(
      Effect.gen(function* transportIdentity() {
        const manifest = salesInsightsManifest;
        const derived = deriveOntosMcpContribution({
          actions: manifest.publicSurface.actions,
          api: manifest.publicSurface.api,
          appId: salesInsightsAppId,
          authored: manifest.publicSurface.mcp,
          moduleId: manifest.module.id,
        });
        if (derived === undefined) {
          expect.unreachable(expectedContribution);
        }
        expect(derived.contribution.toolCatalog.path).toBe(ONTOS_MODULE_MCP_TOOL_CATALOG_PATH);
        expect(derived.contribution.toolCatalog.path).toBe(catalogPath);
        expect(derived.contribution.toolCatalog.sha256).toBe(
          createHash('sha256').update(derived.toolCatalog).digest('hex'),
        );
        const catalog = yield* Schema.decodeEffect(OntosMcpToolCatalogJsonSchema)(derived.toolCatalog);
        let exercised = 0;
        for (const { command, slug } of salesInsightsCases) {
          const tool = catalog.tools.find(
            (entry) => entry.invoke.commandTag !== undefined && Predicate.isTagged(command, entry.invoke.commandTag),
          );
          // Authored hidden tools stay hidden. The HTTP-only cleanup/image/review tests remain separate.
          if (tool === undefined) {
            expect(manifest.publicSurface.mcp?.commands?.[command._tag]).toBe('hidden');
            continue;
          }
          expect(tool.invoke.path).toBe(`/sales-insights/actions/${slug}`);
          expect(tool.access).toBe('write');
          const registration = salesInsightsRegistrations.find(
            (action) => action.descriptor.actionKey === `demo.sales-insights.${slug}`,
          );
          if (registration === undefined) {
            expect.unreachable(expectedRegistration);
          }
          expect(manifest.publicSurface.actions).toContain(registration);
          yield* Schema.decodeUnknownEffect(registration.descriptor.payloadSchema)({ command, expectedRevision: 1 });
          const { harness, request, writes } = yield* salesInsightsFixture();
          const response = yield* request(tool.invoke.path, command, `mcp-${slug}`);
          expect(response.status).toBe(200);
          expect(harness.snapshot().invocations[0]?.actionKey).toBe(registration.descriptor.actionKey);
          expect(harness.snapshot().committed[0]?.actionKey).toBe(registration.descriptor.actionKey);
          expect(writes).toEqual([command]);
          if (slug !== createSlug) {
            const retired = yield* request('/sales-insights/actions/apply-command', command, `old-mcp-${slug}`);
            expect(retired.status).toBe(400);
            expect(harness.snapshot().committed).toHaveLength(1);
          }
          exercised += 1;
        }
        expect(exercised).toBeGreaterThan(0);
      }),
    ),
);

it.effect(
  'merchandise derives MCP commands from real closed registrations and executes their published HTTP audit identities',
  () =>
    Effect.scoped(
      Effect.gen(function* transportIdentity() {
        const manifest = merchandiseManifest;
        const derived = deriveOntosMcpContribution({
          actions: manifest.publicSurface.actions,
          api: manifest.publicSurface.api,
          appId: 'merchandise',
          authored: manifest.publicSurface.mcp,
          moduleId: manifest.module.id,
        });
        if (derived === undefined) {
          expect.unreachable(expectedContribution);
        }
        expect(derived.contribution.toolCatalog.path).toBe(ONTOS_MODULE_MCP_TOOL_CATALOG_PATH);
        expect(derived.contribution.toolCatalog.path).toBe(catalogPath);
        expect(derived.contribution.toolCatalog.sha256).toBe(
          createHash('sha256').update(derived.toolCatalog).digest('hex'),
        );
        const catalog = yield* Schema.decodeEffect(OntosMcpToolCatalogJsonSchema)(derived.toolCatalog);
        let exercised = 0;
        for (const { command, slug } of merchandiseCases) {
          const tool = catalog.tools.find(
            (entry) => entry.invoke.commandTag !== undefined && Predicate.isTagged(command, entry.invoke.commandTag),
          );
          // Authored hidden tools stay hidden. The HTTP-only cleanup/image/review tests remain separate.
          if (tool === undefined) {
            expect(manifest.publicSurface.mcp?.commands?.[command._tag]).toBe('hidden');
            continue;
          }
          expect(tool.invoke.path).toBe(`/merchandise/actions/${slug}`);
          expect(tool.access).toBe('write');
          const registration = merchandiseRegistrations.find(
            (action) => action.descriptor.actionKey === `demo.merchandise.${slug}`,
          );
          if (registration === undefined) {
            expect.unreachable(expectedRegistration);
          }
          expect(manifest.publicSurface.actions).toContain(registration);
          yield* Schema.decodeUnknownEffect(registration.descriptor.payloadSchema)({ command, expectedRevision: 1 });
          const { harness, request, writes } = yield* merchandiseFixture();
          const response = yield* request(tool.invoke.path, command, `mcp-${slug}`);
          expect(response.status).toBe(200);
          expect(harness.snapshot().invocations[0]?.actionKey).toBe(registration.descriptor.actionKey);
          expect(harness.snapshot().committed[0]?.actionKey).toBe(registration.descriptor.actionKey);
          expect(writes).toEqual([command]);
          if (slug !== createSlug) {
            const retired = yield* request('/merchandise/actions/apply-command', command, `old-mcp-${slug}`);
            expect(retired.status).toBe(400);
            expect(harness.snapshot().committed).toHaveLength(1);
          }
          exercised += 1;
        }
        expect(exercised).toBeGreaterThan(0);
      }),
    ),
);

it('all five owners publish canonical clients and schema-only contracts, with no private-path or legacy dispatch alias', () => {
  const require = createRequire(new URL('../../package.json', import.meta.url));
  const resolvesTo = (specifier: string, file: string) =>
    expect(require.resolve(specifier)).toBe(fileURLToPath(new URL(`../../verticals/${file}`, import.meta.url)));
  const actionOwners = [
    { owner: 'crm-activities', slugs: [createSlug] },
    { owner: 'tagging', slugs: [createSlug, 'assign-tag', 'delete-tag', 'unassign-tag', 'update-tag'] },
    { owner: 'workforce', slugs: [createSlug, 'update-employee'] },
    { owner: salesInsightsAppId, slugs: [createSlug, 'assign-metric', 'change-metric-state', 'update-metric'] },
  ];
  for (const { owner, slugs } of actionOwners) {
    for (const slug of slugs) {
      resolvesTo(`@app/${owner}/clients/${slug}`, `${owner}/src/api/${slug}-action-client.ts`);
      resolvesTo(`@app/${owner}/contracts/${slug}`, `${owner}/shared/actions/${slug}.ts`);
    }
  }
  // Merchandise publishes main's generated per-operation clients beside their proven public contracts. Only the
  // storefront's checkout keeps its Action client and the two Action contracts it decodes.
  for (const api of ['manage-markets-action', 'records', 'review-order-changes-action']) {
    resolvesTo(`@app/merchandise/apis/${api}/client`, `merchandise/src/api/${api}-client.ts`);
    resolvesTo(`@app/merchandise/apis/${api}`, `merchandise/shared/apis/${api}.ts`);
  }
  resolvesTo(
    '@app/merchandise/clients/place-storefront-order',
    'merchandise/src/api/place-storefront-order-action-client.ts',
  );
  for (const slug of [createSlug, 'place-storefront-order']) {
    resolvesTo(`@app/merchandise/contracts/${slug}`, `merchandise/shared/actions/${slug}.ts`);
  }
});

const splitOwners = [
  { appId: 'tagging', cases: taggingCases, manifest: taggingManifest },
  { appId: 'workforce', cases: workforceCases, manifest: workforceManifest },
  { appId: salesInsightsAppId, cases: salesInsightsCases, manifest: salesInsightsManifest },
  { appId: 'merchandise', cases: merchandiseCases, manifest: merchandiseManifest },
] as const;

for (const { appId, cases, manifest } of splitOwners) {
  it(`${appId} publishes which Action owns each command, so proposals and approvals address that Action`, () => {
    const derived = deriveOntosMcpContribution({
      actions: manifest.publicSurface.actions,
      api: manifest.publicSurface.api,
      appId,
      authored: manifest.publicSurface.mcp,
      moduleId: manifest.module.id,
    });
    if (derived === undefined) {
      expect.unreachable(expectedContribution);
    }
    const { commandActions } = derived.contribution;
    if (appId === 'merchandise') {
      // The source contract shares three tags and exclusively owns the upsert; never order, price or AI decisions.
      expect(
        Object.entries(commandActions ?? {})
          .filter(([, slugs]) => slugs.includes(sourceImportSlug))
          .map(([tag]) => tag)
          .toSorted(),
      ).toEqual(sourceImportCommands);
      expect(commandActions?.['CreateCategory']).toEqual([sourceImportSlug, manageCatalogSlug]);
      expect(commandActionSlugOf(commandActions, categoryCommandTag)).toBeUndefined();
      expect(commandActionSlugOf(commandActions, categoryCommandTag, manageCatalogSlug)).toBe(manageCatalogSlug);
      expect(commandActionSlugOf(commandActions, categoryCommandTag, sourceImportSlug)).toBe(sourceImportSlug);
    }
    expect(cases.length).toBeGreaterThan(0);
    for (const { command, slug } of cases) {
      // Hidden commands are published too: approvals and the module's own AI engine run them.
      const slugs = appId === 'merchandise' && isSourceImportCommand(command) ? [slug, sourceImportSlug] : [slug];
      expect(commandActions?.[command._tag]).toEqual(slugs);
      // A tag shared by two closed unions must never silently choose the human or source-import capability.
      expect(commandActionSlugOf(commandActions, command._tag)).toBe(slugs.length === 1 ? slug : undefined);
      for (const selected of slugs) {
        expect(commandActionSlugOf(commandActions, command._tag, selected)).toBe(selected);
        expect(isProposableModuleCommand(commandActions, selected, command)).toBe(slug !== 'review-order-changes');
      }
      if (slugs.length > 1) {
        expect(commandActionSlugOf(commandActions, command._tag, 'not-an-owner')).toBeUndefined();
      }
      // Decisions on the module's own AI changes stay a person's; every other command is proposable on its Action.
      if (appId === 'merchandise' && !slugs.includes(sourceImportSlug)) {
        expect(isProposableModuleCommand(commandActions, sourceImportSlug, command)).toBe(false);
      }
      if (slug !== createSlug) {
        expect(isProposableModuleCommand(commandActions, createSlug, command)).toBe(false);
      }
    }
  });
}

it.effect('source upserts have one owner, no MCP tool, and no legacy or catalog HTTP authority', () =>
  Effect.scoped(
    Effect.gen(function* sourceUpsertAuthority() {
      const manifest = merchandiseManifest;
      const derived = deriveOntosMcpContribution({
        actions: manifest.publicSurface.actions,
        api: manifest.publicSurface.api,
        appId: 'merchandise',
        authored: manifest.publicSurface.mcp,
        moduleId: manifest.module.id,
      });
      if (derived === undefined) {
        expect.unreachable(expectedContribution);
      }
      const { commandActions } = derived.contribution;
      expect(commandActions?.[sourceUpsertTag]).toEqual([sourceImportSlug]);
      expect(commandActionSlugOf(commandActions, sourceUpsertTag)).toBe(sourceImportSlug);
      expect(isProposableModuleCommand(commandActions, createSlug, sourceUpsert)).toBe(false);
      expect(isProposableModuleCommand(commandActions, manageCatalogSlug, sourceUpsert)).toBe(false);
      const catalog = yield* Schema.decodeEffect(OntosMcpToolCatalogJsonSchema)(derived.toolCatalog);
      expect(catalog.tools.some(({ invoke }) => invoke.commandTag === sourceUpsertTag)).toBe(false);
      expect(catalog.tools.some(({ invoke }) => invoke.path === `/merchandise/actions/${sourceImportSlug}`)).toBe(
        false,
      );

      yield* Schema.decodeUnknownEffect(ImportSourceCatalogPayloadSchema)({
        command: sourceUpsert,
        expectedRevision: 1,
        sourceRequestDigest: 'a'.repeat(64),
      });
      const { harness, request, writes } = yield* merchandiseFixture();
      for (const slug of [createSlug, manageCatalogSlug]) {
        const response = yield* request(`/merchandise/actions/${slug}`, sourceUpsert, `source-upsert-via-${slug}`);
        expect(response.status).toBe(400);
      }
      expect(harness.snapshot().invocations).toEqual([]);
      expect(harness.snapshot().committed).toEqual([]);
      expect(writes).toEqual([]);
    }),
  ),
);

it('work tasks keeps every command on its unsplit apply-command', () => {
  const manifest = workTasksManifest;
  const derived = deriveOntosMcpContribution({
    actions: manifest.publicSurface.actions,
    api: manifest.publicSurface.api,
    appId: 'work-tasks',
    authored: manifest.publicSurface.mcp,
    moduleId: manifest.module.id,
  });
  if (derived === undefined) {
    expect.unreachable(expectedContribution);
  }
  const { commandActions } = derived.contribution;
  expect(commandActions?.['CreateTask']).toEqual([createSlug]);
  expect(isProposableModuleCommand(commandActions, createSlug, { _tag: 'CreateTask', title: 'Task' })).toBe(true);
});
