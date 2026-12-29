import {
  OperationContextUnavailable,
  ReadHandlerNotFound,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  ReadRuntime,
  TenantModuleStateService,
  defineRead,
  defineSystemModuleEntrypoint,
} from '@app/core-runtime';
import { AccessDecisionGate, makeReleasedSearchPaths } from '@app/core-runtime/access/enforcement';
import type { GateCarrier, GateInput } from '@app/core-runtime/access/enforcement';
import type {
  ReadCoreError,
  ReadFinishContext,
  ReadHandlerResult,
  ReadServiceFactory,
  ShellSystemReadAccess,
  TenantModuleStateRecord,
  TrustedPrincipalContext,
  TenantModuleStateServiceContract,
  makeTenantModuleStateService,
} from '@app/core-runtime';
import { makeLegalEntityNavigationExclusions } from '@app/core-runtime/modules/legal-entity-navigation-exclusions';
import { makeLegalEntityWelcome } from '@app/core-runtime/modules/legal-entity-welcome';
import { Context, DateTime, Effect, Layer, Schema, Struct } from 'effect';

import { ResourceRefSchema, ShellCompositionSchema, ShellResourceResponseSchema } from '../../shared/browser-api.ts';
import type {
  ResourceRef,
  ResolvedModuleTarget,
  ShellComposition,
  ShellResourceResponse,
  OntosSearchGovernedResult,
  OntosSearchReadInput,
  OntosSearchSuggestionsReadInput,
} from '../../shared/browser-api.ts';
import type { OntosSearchRequestRejected } from '../ontos-search/contracts.ts';
import { defineOntosSearchRead } from '../ontos-search/module.ts';
import type { OntosSearchReadServices } from '../ontos-search/module.ts';
import { OntosSearchFactory } from '../ontos-search/service.ts';
import { capturedShellCatalog } from './captured-shell-catalog.ts';
import { ShellGovernedReadDefinitions } from './shell-governed-read-definitions.ts';
import { ShellCompositionFactory } from './shell-composition.ts';
import type { ShellModuleTargetResolution, ShellModuleTargetSelector } from './shell-composition.ts';
import {
  GovernedResolvedModuleTargetSchema,
  GovernedResolveModuleTargetPayloadSchema,
} from './shell-governed-read-schemas.ts';
import { ShellResourceServicesFactory } from './shell-resources.ts';
import { compileShellSearchPresentation } from './shell-search-presentation.ts';
import type { ShellProviderAssertionIssuer, ShellResourceGateways } from './shell-resources.ts';
import type { OntosSearchFastRequest } from '../ontos-search/fast-path.ts';

type MutableModuleTargetSelector = {
  -readonly [Key in keyof ShellModuleTargetSelector]: ShellModuleTargetSelector[Key];
};

interface ShellReadRequest {
  readonly correlationId: string;
  readonly principal: TrustedPrincipalContext;
}

export type ShellScopedModuleStateFactory = (
  transaction: Parameters<typeof makeTenantModuleStateService>[0]['executor'],
) => TenantModuleStateServiceContract;

/** A search request whose company selection is decided only when the fast path cannot answer from its memo. */
type ShellSearchRequest<E> = ShellReadRequest & {
  readonly decide: Effect.Effect<TrustedPrincipalContext, E>;
};

export interface ShellGovernedReadsService {
  readonly composition: (input: ShellReadRequest) => Effect.Effect<ShellComposition, ReadCoreError>;
  readonly moduleTarget: (
    input: ShellReadRequest & {
      readonly canonicalPath?: string;
      /** Absent: resolve against the current release; the caller compares the returned revision. */
      readonly compositionRevision?: string;
      readonly entrypointKey?: string;
      readonly moduleId?: string;
    },
  ) => Effect.Effect<ResolvedModuleTarget, ReadCoreError>;
  readonly resourceDetail: (
    input: ShellReadRequest & { readonly ref: ResourceRef },
  ) => Effect.Effect<ShellResourceResponse, ReadCoreError>;
  /**
   * One staff search through the fast path: `principal` is the caller in the company its session saved (the memo
   * key), and `decide` decides the session's company selection, which only the cold path runs before the governed
   * read (`ontos-search/fast-path.ts`).
   */
  readonly search: <E>(
    input: ShellSearchRequest<E> & OntosSearchReadInput,
  ) => Effect.Effect<OntosSearchGovernedResult, ReadCoreError | OntosSearchRequestRejected | E>;
  /** The typeahead form of the same search. */
  readonly suggestions: <E>(
    input: ShellSearchRequest<E> & OntosSearchSuggestionsReadInput,
  ) => Effect.Effect<OntosSearchGovernedResult, ReadCoreError | OntosSearchRequestRejected | E>;
  readonly tenantModuleTarget: (
    input: ShellReadRequest & {
      readonly canonicalPath?: string;
      /** Absent: resolve against the current release; the caller compares the returned revision. */
      readonly compositionRevision?: string;
      readonly entrypointKey?: string;
      readonly moduleId?: string;
    },
  ) => Effect.Effect<ShellTenantModuleTarget, ReadCoreError>;
  /**
   * The tenant-context page dispatch Read's own validated carrier (`core.shell.tenant-module-target.resolve`).
   * The session document's release hint asks the gate exactly this question, so it reaches exactly the people
   * dispatch admits (O28) and the declaration keeps one literal in the Read descriptor.
   */
  readonly tenantModuleTargetCarrier: GateCarrier;
}

/**
 * A tenant-only module target read either resolves the target or reports that this exact page still requires a
 * selected company. The selection outcome travels in the success channel so the Shell answers 409
 * `selection_required` for exactly the pages that did not opt in, never a blanket 403.
 */
export const ShellTenantModuleTargetSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal('selection_required') }),
  Schema.Struct({ state: Schema.Literal('resolved'), target: GovernedResolvedModuleTargetSchema }),
]);
export type ShellTenantModuleTarget = Schema.Schema.Type<typeof ShellTenantModuleTargetSchema>;

/** The typed failure contract shared by both module-target Read handlers. */
type ModuleTargetHandlerFailure = ReadHandlerNotFound | ReadHandlerUnavailable | ReadPermissionDenied;

/** The Read success contract of the company module target. */
type CompanyModuleTargetHandlerResult = ReadHandlerResult<ResolvedModuleTarget>;

/** The Read success contract of the tenant-only module target. */
type TenantModuleTargetHandlerResult = ReadHandlerResult<ShellTenantModuleTarget>;

/**
 * The shared outcome mapping of a finished company module target: an unknown target is not found, a definite
 * denial is forbidden, and anything indeterminate is unavailable. A resolved target decodes to the governed schema.
 */
const moduleTargetHandlerResult = (
  resolution: ShellModuleTargetResolution,
): Effect.Effect<CompanyModuleTargetHandlerResult, ModuleTargetHandlerFailure> => {
  if (resolution.outcome === 'not_found') {
    return Effect.fail(
      new ReadHandlerNotFound({
        code: 'read_handler_not_found',
        reason: 'The requested module target was not found',
      }),
    );
  }
  if (resolution.outcome === 'forbidden') {
    return Effect.fail(
      new ReadPermissionDenied({
        code: 'read_permission_denied',
        reason: 'The requested module target is forbidden',
      }),
    );
  }
  if (resolution.outcome !== 'resolved') {
    return Effect.fail(
      new ReadHandlerUnavailable({
        code: 'read_handler_unavailable',
        reason: 'The Shell module target is temporarily unavailable',
      }),
    );
  }
  return Schema.decodeEffect(GovernedResolvedModuleTargetSchema)({
    appId: resolution.appId,
    componentKey: resolution.page.componentKey,
    compositionRevision: resolution.compositionRevision,
    entrypointKey: resolution.page.entrypoint.entrypointKey,
    federation: resolution.federation,
    moduleId: resolution.moduleId,
    ...Struct.pick(resolution, ['redirectTo', 'routeParameters']),
    writable: resolution.writable,
  }).pipe(
    Effect.map((result) => ({ evidence: { resultCount: 1 }, result })),
    Effect.mapError((cause) => {
      const error = new ReadHandlerUnavailable({
        code: 'read_handler_unavailable',
        reason: 'The Shell module target is temporarily unavailable',
      });
      Object.defineProperty(error, 'cause', { configurable: true, value: cause });
      return error;
    }),
  );
};

/**
 * The tenant-only counterpart: a page that did not opt in reports `selection_required` in the success channel (the
 * Shell answers 409 for exactly that page), and every other outcome maps exactly as the company target does.
 */
const tenantModuleTargetHandlerResult = (
  resolution: ShellModuleTargetResolution,
): Effect.Effect<TenantModuleTargetHandlerResult, ModuleTargetHandlerFailure> =>
  resolution.outcome === 'selection_required'
    ? Effect.succeed({
        evidence: { resultCount: 0 },
        result: { state: 'selection_required' as const },
      })
    : moduleTargetHandlerResult(resolution).pipe(
        Effect.map(({ evidence, result }) => ({
          evidence,
          result: { state: 'resolved' as const, target: result },
        })),
      );

export class ShellGovernedReads extends Context.Service<ShellGovernedReads, ShellGovernedReadsService>()(
  '@app/shell-super-app/api/modules/shell-governed-reads/ShellGovernedReads',
) {}

const emptyInput = Schema.Struct({});
const compositionEntrypoint = defineSystemModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'core.shell.composition',
  moduleKey: 'core.shell',
  role: 'api',
});
const moduleTargetEntrypoint = defineSystemModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'core.shell.module-target',
  moduleKey: 'core.shell',
  role: 'api',
});
/**
 * Tenant-only counterpart of the module target. Its routine routing capability and the target page's own
 * declaration are checked through the canonical gate. `legalEntityScope: 'optional'` admits a tenant context
 * without a selected company; a company-scoped page still answers `selection_required`, never an implicit allow.
 */
const tenantModuleTargetEntrypoint = defineSystemModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'core.shell.tenant-module-target',
  moduleKey: 'core.shell',
  role: 'api',
});
const resourceDetailEntrypoint = defineSystemModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'core.shell.resource-detail-timeline',
  moduleKey: 'core.shell',
  role: 'api',
});

const unavailableBecause = (reason: string) => (cause: unknown) =>
  Object.defineProperty(new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason }), 'cause', {
    configurable: true,
    value: cause,
  });
const committedModuleStates = (
  records: Effect.Success<ReturnType<TenantModuleStateServiceContract['getTenantModuleStates']>>,
) => ({
  getTenantModuleStates: (_tenantId: string, moduleIds: readonly string[]) => {
    const requested = new Set(moduleIds);
    return Effect.succeed(records.filter((record) => requested.has(record.moduleKey)));
  },
});

/** A Shell system read runs only with the transaction-bound access gate the read runtime supplies it. */
const shellAccessOf = (
  access: ShellSystemReadAccess | undefined,
): Effect.Effect<ShellSystemReadAccess, OperationContextUnavailable> =>
  access === undefined
    ? Effect.fail(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'The transaction-bound Shell access gate is unavailable',
        }),
      )
    : Effect.succeed(access);

const makeRegistrations = Effect.fn('ShellGovernedReads.makeRegistrations')(function* makeShellRegistrations(
  ...[gateways, assertionIssuer, scopedModuleStateFactory]: readonly [
    ShellResourceGateways,
    ShellProviderAssertionIssuer,
    ShellScopedModuleStateFactory,
  ]
) {
  const access = yield* AccessDecisionGate;
  const moduleStates = yield* TenantModuleStateService;
  const compositionFactory = yield* ShellCompositionFactory;
  const resourceServicesFactory = yield* ShellResourceServicesFactory;
  const dependencies = {
    ...assertionIssuer,
    access,
    catalog: capturedShellCatalog,
    moduleStates,
  };
  const serviceFactory = (transaction: Parameters<typeof makeTenantModuleStateService>[0]['executor']) => {
    const moduleStatesInTransaction = scopedModuleStateFactory(transaction);
    return Effect.succeed(
      Object.freeze({
        composition: compositionFactory.data({
          moduleStates: moduleStatesInTransaction,
          navigationExclusions: makeLegalEntityNavigationExclusions({ executor: transaction }),
          welcome: makeLegalEntityWelcome({ executor: transaction }),
        }),
        moduleStates: moduleStatesInTransaction,
      }),
    );
  };
  /**
   * Search and resource detail read only module states in the transaction. Their provider calls and SpiceDB
   * checks run after commit against exactly the states that transaction read.
   */
  const loadModuleStates = (
    services: Effect.Success<ReturnType<typeof serviceFactory>>,
    tenantId: string,
    moduleIds: readonly string[],
  ) =>
    services.moduleStates
      .getTenantModuleStates(tenantId, moduleIds)
      .pipe(Effect.mapError(unavailableBecause('Shell module states are temporarily unavailable')));
  const compositionUnavailable = unavailableBecause('Shell composition is temporarily unavailable');
  const moduleTargetUnavailable = unavailableBecause('The Shell module target is temporarily unavailable');
  const searchFactory = yield* OntosSearchFactory;
  // Built per governed transaction of the search read: only its admission phase holds these services.
  const searchServiceFactory: ReadServiceFactory<OntosSearchReadServices> = (
    ...[transaction, _scope, _compositionRevision, _listAccess, shellAccess]
  ) =>
    shellAccessOf(shellAccess).pipe(
      Effect.map((bound) =>
        Object.freeze({
          admission: searchFactory.admission({
            access: bound,
            catalog: capturedShellCatalog,
            moduleStates: scopedModuleStateFactory(transaction),
            releasedFieldPaths: makeReleasedSearchPaths({ executor: transaction }),
          }),
          now: bound.now,
        }),
      ),
    );
  const search = defineOntosSearchRead(searchServiceFactory, searchFactory.pages, searchFactory.fastPath.sink);
  // Catalog and SpiceDB decisions run before and after the governed-read transaction; it holds tenant data only. The
  // frame's search box is decided with the search read's own carrier, so it is offered exactly to who may search.
  const compositionAccess = compositionFactory.access({ ...dependencies, search: search.descriptor });
  const composition = defineRead(
    {
      accessDeclaration: {
        // The frame (membership, no Role cell): the installed composition; each contribution is decided on its own.
        baseline: true,
        key: 'core.shell.composition.read',
        kind: 'read',
        modes: ['run'],
        placement: { group: 'shell', level: 'basic' },
        risk: 'routine',
        selectors: [],
      },
      accessKind: 'list',
      entrypoint: compositionEntrypoint,
      evidencePolicy: {
        captureMode: 'metadata_only',
        policyKey: 'core.shell.composition.evidence.v1',
      },
      inputSchema: emptyInput,
      legalEntityScope: 'required',
      owningModuleKey: 'core.shell',
      policies: [],
      readKey: 'core.shell.composition',
      resultSchema: ShellCompositionSchema,
      schemaVersion: '1',
    },
    {
      // oxlint-disable perfectionist/sort-objects -- Read steps stay in execution order; each step's types infer from the previous one.
      prepare: (_input, context) =>
        compositionAccess.authorizeComposition(context.scope).pipe(Effect.mapError(compositionUnavailable)),
      load: (_input, context) =>
        context.services.composition
          .loadComposition(context.scope, context.prepared)
          .pipe(Effect.mapError(compositionUnavailable)),
      finish: (_input, context) =>
        compositionAccess.finishComposition(context.prepared, context.loaded).pipe(
          Effect.map((result) => ({
            evidence: { resultCount: result.navigation.length },
            result,
          })),
          Effect.mapError(compositionUnavailable),
        ),
      // oxlint-enable perfectionist/sort-objects
    },
    serviceFactory,
  );
  const moduleTarget = defineRead(
    {
      accessDeclaration: {
        // The frame (membership, no Role cell): which module serves a page, never the page's data (its own right).
        baseline: true,
        key: 'core.shell.module-target.resolve',
        kind: 'read',
        modes: ['run'],
        placement: { group: 'shell', level: 'basic' },
        risk: 'routine',
        selectors: [],
      },
      accessKind: 'detail',
      entrypoint: moduleTargetEntrypoint,
      evidencePolicy: {
        captureMode: 'metadata_only',
        policyKey: 'core.shell.module-target.evidence.v1',
      },
      inputSchema: GovernedResolveModuleTargetPayloadSchema,
      legalEntityScope: 'required',
      owningModuleKey: 'core.shell',
      policies: [],
      readKey: 'core.shell.module-target',
      resultSchema: GovernedResolvedModuleTargetSchema,
      schemaVersion: '1',
    },
    {
      // oxlint-disable perfectionist/sort-objects -- Read steps stay in execution order; each step's types infer from the previous one.
      prepare: (input, context) =>
        compositionAccess.authorizeModuleTarget(context.scope, input).pipe(Effect.mapError(moduleTargetUnavailable)),
      load: (_input, context) =>
        context.services.composition
          .loadModuleTarget(context.scope, context.prepared)
          .pipe(Effect.mapError(moduleTargetUnavailable)),
      finish: (_input, context) =>
        moduleTargetHandlerResult(compositionAccess.finishModuleTarget(context.prepared, context.loaded)),
      // oxlint-enable perfectionist/sort-objects
    },
    serviceFactory,
  );
  const tenantModuleTarget = defineRead(
    {
      accessDeclaration: {
        // The frame (membership, no Role cell): a tenant-context page target, never its page's data (still its own
        // right). The session document's release hint asks this very declaration (`tenantModuleTargetCarrier`).
        baseline: true,
        key: 'core.shell.tenant-module-target.resolve',
        kind: 'read',
        modes: ['run'],
        placement: { group: 'shell', level: 'basic' },
        risk: 'routine',
        selectors: [],
      },
      accessKind: 'detail',
      entrypoint: tenantModuleTargetEntrypoint,
      evidencePolicy: {
        captureMode: 'metadata_only',
        policyKey: 'core.shell.tenant-module-target.evidence.v1',
      },
      inputSchema: GovernedResolveModuleTargetPayloadSchema,
      legalEntityScope: 'optional',
      owningModuleKey: 'core.shell',
      policies: [],
      readKey: 'core.shell.tenant-module-target',
      resultSchema: ShellTenantModuleTargetSchema,
      schemaVersion: '1',
    },
    {
      // oxlint-disable perfectionist/sort-objects -- Read steps stay in execution order; each step's types infer from the previous one.
      prepare: (input, context) =>
        compositionAccess
          .authorizeTenantModuleTarget(context.scope, input)
          .pipe(Effect.mapError(moduleTargetUnavailable)),
      load: (_input, context) =>
        context.services.composition
          .loadModuleTarget(context.scope, context.prepared)
          .pipe(Effect.mapError(moduleTargetUnavailable)),
      finish: (_input, context): Effect.Effect<TenantModuleTargetHandlerResult, ModuleTargetHandlerFailure> =>
        tenantModuleTargetHandlerResult(compositionAccess.finishModuleTarget(context.prepared, context.loaded)),
      // oxlint-enable perfectionist/sort-objects
    },
    serviceFactory,
  );
  const resourceDetail = defineRead(
    {
      accessDeclaration: {
        key: 'core.shell.resource-detail.read',
        kind: 'read',
        modes: ['run'],
        placement: { group: 'resources', level: 'extended' },
        risk: 'sensitive',
        selectors: [],
      },
      accessKind: 'detail',
      entrypoint: resourceDetailEntrypoint,
      evidencePolicy: {
        captureMode: 'metadata_only',
        policyKey: 'core.shell.resource-detail-timeline.evidence.v1',
      },
      inputSchema: ResourceRefSchema,
      legalEntityScope: 'required',
      owningModuleKey: 'core.shell',
      policies: [],
      readKey: 'core.shell.resource-detail-timeline',
      resultSchema: ShellResourceResponseSchema,
      schemaVersion: '1',
    },
    {
      // oxlint-disable perfectionist/sort-objects -- Read steps stay in execution order; each step's types infer from the previous one.
      load: (ref, context) => loadModuleStates(context.services, context.scope.tenantId, [ref.moduleId]),
      finish: Effect.fn('ShellResourceDetail.finish')(function* finishResourceDetail(
        ref: ResourceRef,
        context: ReadFinishContext<undefined, readonly TenantModuleStateRecord[]>,
      ) {
        const { legalEntityId } = context.scope;
        if (legalEntityId === undefined) {
          return yield* new ReadHandlerUnavailable({
            code: 'read_handler_unavailable',
            reason: 'Shell resource scope is unavailable',
          });
        }
        const catalog = yield* capturedShellCatalog.pipe(
          Effect.mapError(unavailableBecause('Shell resource presentation is temporarily unavailable')),
        );
        const resolution = yield* resourceServicesFactory
          .createResourceDetail(
            { ...dependencies, catalog: Effect.succeed(catalog), moduleStates: committedModuleStates(context.loaded) },
            gateways.resource,
          )
          .resolve({ ...context.scope, legalEntityId }, ref);
        if (resolution.outcome === 'not_found') {
          return yield* new ReadHandlerNotFound({
            code: 'read_handler_not_found',
            reason: 'The requested Shell resource was not found',
          });
        }
        if (resolution.outcome === 'forbidden') {
          return yield* new ReadPermissionDenied({
            code: 'read_permission_denied',
            reason: 'The requested Shell resource is forbidden',
          });
        }
        if (resolution.outcome !== 'resolved') {
          return yield* new ReadHandlerUnavailable({
            code: 'read_handler_unavailable',
            reason: 'The Shell resource provider is temporarily unavailable',
          });
        }
        // Presentation follows each published search carrier, independently of the admitted detail read.
        const ownerSurface = catalog.getByModuleId(ref.moduleId)?.manifest.publicSurface;
        const candidates = (ownerSurface?.shellContributions.search ?? []).flatMap((contribution) => {
          const descriptor = ownerSurface?.search.find(
            (entry) => entry.key === contribution.searchKey && entry.resourceType === ref.resourceType,
          );
          return descriptor === undefined ? [] : [{ contribution, descriptor }];
        });
        const now = yield* DateTime.nowAsDate;
        const admitted = yield* Effect.forEach(
          candidates,
          ({ contribution, descriptor }) => {
            const question: GateInput = {
              carrier: { accessDeclaration: contribution.accessDeclaration },
              legalEntityScope: descriptor.legalEntityScope ?? 'required',
              now,
              scope: context.scope,
            };
            const answer =
              (contribution.accessDeclaration?.selectors.length ?? 0) > 0
                ? access.list(question).pipe(Effect.map(({ decision }) => decision))
                : access.decide(question);
            return answer.pipe(
              Effect.flatMap((decision) => {
                if (decision.outcome === 'UNAVAILABLE') {
                  return Effect.fail(
                    new ReadHandlerUnavailable({
                      code: 'read_handler_unavailable',
                      reason: 'Shell resource presentation admission is unavailable',
                    }),
                  );
                }
                return Effect.succeed(
                  decision.outcome === 'ALLOWED'
                    ? [{ ownerModuleId: ref.moduleId, resourceType: ref.resourceType, searchKey: descriptor.key }]
                    : [],
                );
              }),
            );
          },
          { concurrency: 4 },
        );
        const presentation = yield* Effect.fromResult(
          compileShellSearchPresentation({
            admitted: admitted.flat(),
            catalog,
            compositionRevision: catalog.composition.revision,
          }),
        ).pipe(Effect.mapError(unavailableBecause('Shell resource presentation is temporarily unavailable')));
        return {
          evidence: { resultCount: 1 },
          result: {
            detail: resolution.detail,
            media: resolution.media,
            presentation,
            projectionLagging: resolution.projectionLagging,
            ref,
            timeline: resolution.timeline,
          },
        };
      }),
      // oxlint-enable perfectionist/sort-objects
    },
    serviceFactory,
  );
  return {
    composition,
    moduleTarget,
    resourceDetail,
    search,
    tenantModuleTarget,
  } as const;
});

export type ShellGovernedReadRegistrationSet = Effect.Success<ReturnType<typeof makeRegistrations>>;

export const createShellGovernedReadDefinitionsLayer = (
  ...[gateways, assertionIssuer, scopedModuleStateFactory]: readonly [
    ShellResourceGateways,
    ShellProviderAssertionIssuer,
    ShellScopedModuleStateFactory,
  ]
) => Layer.effect(ShellGovernedReadDefinitions, makeRegistrations(gateways, assertionIssuer, scopedModuleStateFactory));

/** The cold path of a staff search: decide the session's company selection, then run the governed read under it. */
const decidedSearch =
  <A, F, E>(
    governed: (request: OntosSearchFastRequest) => Effect.Effect<A, F>,
    decide: Effect.Effect<TrustedPrincipalContext, E>,
  ) =>
  (cold: OntosSearchFastRequest) =>
    decide.pipe(Effect.flatMap((principal) => governed({ ...cold, principal })));

export const createShellGovernedReadsLayer = (registrations: ShellGovernedReadRegistrationSet) =>
  Layer.effect(
    ShellGovernedReads,
    Effect.all([ReadRuntime, OntosSearchFactory], { concurrency: 1 }).pipe(
      Effect.map(([runtime, searchFactory]) => {
        // The governed search read: the staff fast path's cold path (`ontos-search/fast-path.ts`).
        const governedSearch = (request: OntosSearchFastRequest) =>
          runtime.runRead({
            input: Struct.omit(request, ['correlationId', 'principal']),
            principal: request.principal,
            registration: registrations.search,
            transport: { correlationId: request.correlationId },
          });
        // A caller's next searches are answered from its kept admission; the cold path decides the company
        // selection, then runs the governed read.
        const fastSearch = <E>({ decide, ...request }: ShellSearchRequest<E> & OntosSearchFastRequest) =>
          searchFactory.fastPath.search(request, decidedSearch(governedSearch, decide));
        return {
          composition: (request) =>
            runtime.runRead({
              input: {},
              principal: request.principal,
              registration: registrations.composition,
              transport: { correlationId: request.correlationId },
            }),
          moduleTarget: (request) => {
            const input: MutableModuleTargetSelector = {};
            if (request.compositionRevision !== undefined) {
              input.compositionRevision = request.compositionRevision;
            }
            if (request.canonicalPath !== undefined) {
              input.canonicalPath = request.canonicalPath;
            }
            if (request.entrypointKey !== undefined) {
              input.entrypointKey = request.entrypointKey;
            }
            if (request.moduleId !== undefined) {
              input.moduleId = request.moduleId;
            }
            const transport =
              request.moduleId === undefined
                ? { correlationId: request.correlationId }
                : { correlationId: request.correlationId, targetModuleKey: request.moduleId };
            return runtime.runRead({
              input,
              principal: request.principal,
              registration: registrations.moduleTarget,
              transport,
            });
          },
          resourceDetail: (request) =>
            runtime.runRead({
              input: request.ref,
              principal: request.principal,
              registration: registrations.resourceDetail,
              transport: {
                correlationId: request.correlationId,
                targetModuleKey: request.ref.moduleId,
                targetResourceId: request.ref.resourceId,
                targetResourceType: request.ref.resourceType,
              },
            }),
          search: fastSearch,
          suggestions: fastSearch,
          // A verified tenant session without a selected company uses the tenant-only registration, which admits only
          // an explicitly opted-in page and gates its module by a genuine tenant `module.access` permission.
          tenantModuleTarget: (request) => {
            const input: MutableModuleTargetSelector = {};
            if (request.compositionRevision !== undefined) {
              input.compositionRevision = request.compositionRevision;
            }
            if (request.canonicalPath !== undefined) {
              input.canonicalPath = request.canonicalPath;
            }
            if (request.entrypointKey !== undefined) {
              input.entrypointKey = request.entrypointKey;
            }
            if (request.moduleId !== undefined) {
              input.moduleId = request.moduleId;
            }
            const transport =
              request.moduleId === undefined
                ? { correlationId: request.correlationId }
                : { correlationId: request.correlationId, targetModuleKey: request.moduleId };
            return runtime.runRead({
              input,
              principal: request.principal,
              registration: registrations.tenantModuleTarget,
              transport,
            });
          },
          tenantModuleTargetCarrier: registrations.tenantModuleTarget.descriptor,
        };
      }),
    ),
  );
