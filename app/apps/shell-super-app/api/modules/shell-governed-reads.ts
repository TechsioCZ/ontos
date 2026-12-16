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
import type {
  ReadCoreError,
  ReadHandlerResult,
  ReadServiceFactory,
  ShellSystemReadAccess,
  TrustedPrincipalContext,
  TenantModuleStateServiceContract,
  makeTenantModuleStateService,
} from '@app/core-runtime';
import { makeReleasedSearchPaths } from '@app/core-runtime/access/enforcement';
import type { NoAccessQuestions, NoReadCalls, ReadRunContext } from '@app/core-runtime/sdk/read';
import { Context, Effect, Layer, Schema, Struct } from 'effect';

import { ResourceRefSchema, ShellCompositionSchema, ShellResourceResponseSchema } from '../../shared/browser-api.ts';
import type {
  OntosSearchGovernedResult,
  OntosSearchReadInput,
  OntosSearchSuggestionsReadInput,
  ResourceRef,
  ResolvedModuleTarget,
  ShellComposition,
  ShellResourceResponse,
} from '../../shared/browser-api.ts';
import { capturedShellCatalog } from './captured-shell-catalog.ts';
import { ShellGovernedReadDefinitions } from './shell-governed-read-definitions.ts';
import { ShellCompositionFactory } from './shell-composition.ts';
import type { ShellModuleTargetSelector } from './shell-composition.ts';
import {
  GovernedResolvedModuleTargetSchema,
  GovernedResolveModuleTargetPayloadSchema,
} from './shell-governed-read-schemas.ts';
import { ShellResourceServicesFactory } from './shell-resources.ts';
import type {
  makeShellResourceOpener,
  ShellProviderAssertionIssuer,
  ShellResourceGateways,
} from './shell-resources.ts';
import type { OntosSearchRequestRejected } from '../ontos-search/contracts.ts';
import { defineOntosSearchRead } from '../ontos-search/module.ts';
import type { OntosSearchReadServices } from '../ontos-search/module.ts';
import type { OntosSearchFastRequest } from '../ontos-search/fast-path.ts';
import { OntosSearchFactory } from '../ontos-search/service.ts';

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
      readonly compositionRevision: string;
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
}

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
const resourceDetailEntrypoint = defineSystemModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'core.shell.resource-detail-timeline',
  moduleKey: 'core.shell',
  role: 'api',
});

const resourceUnavailable = () =>
  new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'The Shell resource provider is temporarily unavailable',
  });

/** The governed answer of an opened resource: the resolution as the read's result or its refusal. */
const resourceReadResult = (
  ref: ResourceRef,
  resolution: Effect.Success<ReturnType<ReturnType<typeof makeShellResourceOpener>['open']>>,
): Effect.Effect<
  ReadHandlerResult<ShellResourceResponse>,
  ReadHandlerNotFound | ReadHandlerUnavailable | ReadPermissionDenied
> => {
  if (resolution.outcome === 'not_found') {
    return Effect.fail(
      new ReadHandlerNotFound({
        code: 'read_handler_not_found',
        reason: 'The requested Shell resource was not found',
      }),
    );
  }
  if (resolution.outcome === 'forbidden') {
    return Effect.fail(
      new ReadPermissionDenied({
        code: 'read_permission_denied',
        reason: 'The requested Shell resource is forbidden',
      }),
    );
  }
  if (resolution.outcome !== 'resolved') {
    return Effect.fail(resourceUnavailable());
  }
  return Effect.succeed({
    evidence: { resultCount: 1 },
    result: {
      detail: resolution.detail,
      media: resolution.media,
      projectionLagging: resolution.projectionLagging,
      ref,
      timeline: resolution.timeline,
    },
  });
};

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
  const moduleStates = yield* TenantModuleStateService;
  const compositionFactory = yield* ShellCompositionFactory;
  const resourceServicesFactory = yield* ShellResourceServicesFactory;
  const searchFactory = yield* OntosSearchFactory;
  const dependencies = {
    ...assertionIssuer,
    catalog: capturedShellCatalog,
    moduleStates,
  };
  const serviceFactory = (
    ...[transaction, _scope, _compositionRevision, _listAccess, access]: Parameters<ReadServiceFactory<unknown>>
  ) =>
    shellAccessOf(access).pipe(
      Effect.map((bound) => {
        const scopedDependencies = {
          ...dependencies,
          access: bound,
          moduleStates: scopedModuleStateFactory(transaction),
        };
        return Object.freeze({
          composition: compositionFactory.create(scopedDependencies),
          resourceDetail: resourceServicesFactory.createResourceDetail(scopedDependencies, gateways.resource),
        });
      }),
    );
  // Built per governed transaction of the search read: only its admission phase holds these services.
  const searchServiceFactory: ReadServiceFactory<OntosSearchReadServices> = (
    ...[transaction, _scope, _compositionRevision, _listAccess, access]
  ) =>
    shellAccessOf(access).pipe(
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
  const composition = defineRead(
    {
      accessDeclaration: {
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
    (_input, context) =>
      context.services.composition.compose(context.scope).pipe(
        Effect.map((result) => ({
          evidence: { resultCount: result.navigation.length },
          result,
        })),
        Effect.catchTag('ShellCompositionUnavailableError', () =>
          Effect.fail(
            new ReadHandlerUnavailable({
              code: 'read_handler_unavailable',
              reason: 'Shell composition is temporarily unavailable',
            }),
          ),
        ),
      ),
    serviceFactory,
  );
  const search = defineOntosSearchRead(searchServiceFactory, searchFactory.pages, searchFactory.fastPath.sink);
  // Opening a resource runs the owner's transport only after the admission's transaction ended.
  const resourceOpener = resourceServicesFactory.createResourceOpener(assertionIssuer, gateways.resource);

  const moduleTarget = defineRead(
    {
      accessDeclaration: {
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
    (input, context) =>
      context.services.composition.resolveModuleTarget(context.scope, input).pipe(
        Effect.catchTag('ShellCompositionUnavailableError', () =>
          Effect.fail(
            new ReadHandlerUnavailable({
              code: 'read_handler_unavailable',
              reason: 'The Shell module target is temporarily unavailable',
            }),
          ),
        ),
        Effect.flatMap(
          (
            resolution,
          ): Effect.Effect<
            ReadHandlerResult<ResolvedModuleTarget>,
            ReadHandlerNotFound | ReadHandlerUnavailable | ReadPermissionDenied
          > => {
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
              routeParameters: resolution.routeParameters,
              writable: resolution.writable,
            }).pipe(
              Effect.map((result) => ({
                evidence: { resultCount: 1 },
                result,
              })),
              Effect.mapError((cause) => {
                const error = new ReadHandlerUnavailable({
                  code: 'read_handler_unavailable',
                  reason: 'The Shell module target is temporarily unavailable',
                });
                Object.defineProperty(error, 'cause', {
                  configurable: true,
                  value: cause,
                });
                return error;
              }),
            );
          },
        ),
      ),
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
      // Asked in the tenant context: the owner's own detail declaration decides in the company scope
      // it declares for the resource's records, so a tenant-scoped hit opens without a company.
      legalEntityScope: 'optional',
      owningModuleKey: 'core.shell',
      policies: [],
      readKey: 'core.shell.resource-detail-timeline',
      resultSchema: ShellResourceResponseSchema,
      schemaVersion: '1',
    },
    {
      run: Effect.fn('ShellResourceDetail.run')(function* openShellResource(
        ref: ResourceRef,
        context: Pick<
          ReadRunContext<Effect.Success<ReturnType<typeof serviceFactory>>, NoReadCalls, NoAccessQuestions>,
          'execution' | 'scope' | 'transaction'
        >,
      ) {
        // The admission in the read's one governed transaction; the owner's transport after it ended.
        const admission = yield* context.transaction((services) => services.resourceDetail.admit(context.scope, ref));
        if (
          admission.outcome === 'allowed' &&
          admission.compositionRevision !== context.execution.compositionRevision
        ) {
          return yield* resourceUnavailable();
        }
        return yield* resourceReadResult(ref, yield* resourceOpener.open(context.scope, ref, admission));
      }),
    },
    serviceFactory,
  );
  return { composition, moduleTarget, resourceDetail, search } as const;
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
            const input: MutableModuleTargetSelector = { compositionRevision: request.compositionRevision };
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
        };
      }),
    ),
  );
