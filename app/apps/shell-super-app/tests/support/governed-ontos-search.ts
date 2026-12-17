import {
  ContextAccess,
  ActiveApplicationCompositionService,
  ReadRuntime,
  TenantModuleStateService,
  makeActiveApplicationCompositionService,
  AccessDeclarationSchema,
} from '@app/core-runtime';
import type { ActiveApplicationCompositionSnapshot, BoundAccessGate, TrustedPrincipalContext } from '@app/core-runtime';
import { AccessDecisionGate, makeTestAccessDecision } from '@app/core-runtime/access/enforcement';
import { staffAuthenticationNamespaceRegistryLayer } from '@app/core-runtime/auth/staff-authentication-namespace';
import type { CoreSearchStaffUnitRegistration } from '@app/core-runtime/search/foundation/contracts';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import type { ReadTestHarnessOptions } from '@app/core-runtime/testing/reads';
import { testAccessSpecOf } from '@app/core-runtime/testing/access-gate';
import { Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { CapturedShellCompositionCatalog } from '../../api/modules/captured-shell-catalog.ts';
import {
  ShellInstalledModuleCatalogLive,
  ShellInstalledModuleCatalog,
} from '../../api/modules/installed-module-catalog.ts';
import { ShellCompositionFactoryLive } from '../../api/modules/shell-composition.ts';
import { ShellGovernedReadDefinitions } from '../../api/modules/shell-governed-read-definitions.ts';
import {
  createShellGovernedReadDefinitionsLayer,
  createShellGovernedReadsLayer,
  ShellGovernedReads,
} from '../../api/modules/shell-governed-reads.ts';
import type { ShellGovernedReadsService } from '../../api/modules/shell-governed-reads.ts';
import { ShellResourceServicesFactoryLive } from '../../api/modules/shell-resources.ts';
import { OntosSearchFactory } from '../../api/ontos-search/service.ts';
import { ontosSearchRelease, prepareOntosSearch } from '../../api/ontos-search/discovery.ts';
import type { OntosSearchPages } from '../../api/ontos-search/service.ts';

const unexpected = () => Effect.die('OntOS Search must not dispatch a legacy provider or private owner SQL');

/** Public staff LIST registration, independently of the retired provider/family presentation contract. */
export const staffSearchRegistration = (
  moduleId: string,
  resourceType: string,
  readKey: string,
): CoreSearchStaffUnitRegistration => ({
  declaration: {
    dimensions: ['legal-entity', 'record-key'],
    exactLookup: false,
    fieldGrantsInexpressible: false,
    legalEntityScope: 'required',
    searchable: true,
  },
  fields: { body: [], identifiers: [], secondary: [], title: 'name' },
  listRead: {
    accessDeclaration: Schema.decodeUnknownSync(AccessDeclarationSchema)({
      key: `${resourceType}.list.read`,
      kind: 'read',
      modes: ['run'],
      placement: { group: 'staff-search', level: 'basic' },
      risk: 'routine',
      selectors: ['all'],
    }),
    accessFieldGroups: [],
    fieldGates: [{ field: 'name', gates: [] }],
    readKey,
  },
  unit: { moduleId, resourceType, writerModuleKey: moduleId },
});

/**
 * Actual Shell closed read bag and Core ReadRuntime, with scripted SQL/access and a page port.
 * The native admission runs unmocked. Corpus evaluation is covered separately by ontos-search-module.test.ts.
 */
export const makeGovernedOntosSearchTest = Effect.fn('test.makeGovernedOntosSearch')(
  function* makeGovernedOntosSearchTest(input: {
    readonly access: NonNullable<ReadTestHarnessOptions['access']>;
    readonly listMany?: NonNullable<BoundAccessGate['listMany']> | undefined;
    readonly page: OntosSearchPages['page'];
    readonly principal: TrustedPrincipalContext;
    readonly snapshot: ActiveApplicationCompositionSnapshot;
    readonly states?: Readonly<Record<string, 'active' | 'inactive'>>;
  }) {
    const catalog = yield* ShellInstalledModuleCatalog.pipe(
      Effect.flatMap(({ load }) => load),
      Effect.provide(
        ShellInstalledModuleCatalogLive.pipe(
          Layer.provide(
            Layer.succeed(
              ActiveApplicationCompositionService,
              makeActiveApplicationCompositionService(Effect.succeed(input.snapshot)),
            ),
          ),
        ),
      ),
      Effect.orDie,
    );
    const gate = makeTestAccessDecision({
      get answers() {
        return testAccessSpecOf(input.access).answers ?? {};
      },
    });
    const states = {
      getTenantModuleStates: (_tenant: string, moduleIds: readonly string[]) =>
        Effect.succeed(
          moduleIds.map((moduleKey) => ({ moduleKey, state: input.states?.[moduleKey] ?? ('active' as const) })),
        ),
      listActiveTenantModules: unexpected,
      listTenantModuleStates: unexpected,
    };
    const searchFactoryLive = Layer.succeed(OntosSearchFactory, {
      admission: (dependencies) => ({
        prepare: (operation, request) =>
          prepareOntosSearch({ ...dependencies, release: ontosSearchRelease }, operation, request),
      }),
      // These admission tests run the governed cold path on every call, so revocation is never cached.
      fastPath: { search: (request, cold) => cold(request), sink: { admitted: () => Effect.void } },
      pages: { page: input.page, suggest: unexpected },
    });
    const definitions = createShellGovernedReadDefinitionsLayer(
      { resource: { detail: unexpected, timeline: unexpected }, search: { search: unexpected } },
      { issueAssertion: unexpected },
      () => states,
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(AccessDecisionGate, gate),
          Layer.succeed(ContextAccess, {
            legalEntities: unexpected,
            modules: unexpected,
            resources: unexpected,
            tenants: unexpected,
          }),
          Layer.succeed(TenantModuleStateService, states),
          ShellCompositionFactoryLive,
          ShellResourceServicesFactoryLive,
          searchFactoryLive,
        ),
      ),
    );
    const registrations = yield* ShellGovernedReadDefinitions.pipe(Effect.provide(definitions));
    const harness = yield* makeReadTestHarness({
      accessDecision: input.listMany === undefined ? gate : { ...gate, listMany: input.listMany },
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(input.snapshot)),
      compositionRevision: catalog.composition.revision,
      executeOwnerQuery: unexpected,
      expectedDeployment: catalog.composition.shell.deployment,
      operationTime: new Date('2026-12-10T12:00:00Z'),
      ownerAuthorizationDecision: 'allowed',
      scope: { ...input.principal, correlationId: 'native-ontos-search' },
      shellSystemReads: registrations,
    }).pipe(Effect.provide(SecureRandom.layerWebCrypto));
    const reads = yield* ShellGovernedReads.pipe(
      Effect.provide(
        createShellGovernedReadsLayer(registrations).pipe(
          Layer.provide(Layer.mergeAll(Layer.succeed(ReadRuntime, harness.runtime), searchFactoryLive)),
        ),
      ),
    );
    const run = (request: Omit<Parameters<ShellGovernedReadsService['search']>[0], 'decide'>) =>
      reads
        .search({ ...request, decide: Effect.succeed(request.principal) })
        .pipe(
          Effect.provideService(CapturedShellCompositionCatalog, catalog),
          Effect.provide(
            staffAuthenticationNamespaceRegistryLayer([catalog.composition.shell.deployment.appId]).pipe(Layer.orDie),
          ),
        );
    return { catalog, harness, run };
  },
);
