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
import { Context, Effect, Layer, Schema, Struct } from 'effect';

import { ResourceRefSchema, ShellCompositionSchema, ShellResourceResponseSchema } from '../../shared/browser-api.ts';
import type {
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
import type { ShellProviderAssertionIssuer, ShellResourceGateways } from './shell-resources.ts';
import type { OntosSearchRequest, OntosSearchRequestRejected, OntosSearchResponse } from '../ontos-search/contracts.ts';
import { defineOntosSearchRead } from '../ontos-search/module.ts';
import type { OntosSearchReadServices } from '../ontos-search/module.ts';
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
  readonly search: (
    input: ShellReadRequest & OntosSearchRequest & { readonly compositionRevision: string },
  ) => Effect.Effect<OntosSearchResponse, ReadCoreError | OntosSearchRequestRejected>;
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
  const searchServiceFactory: ReadServiceFactory<OntosSearchReadServices> = (
    ...[transaction, _scope, _compositionRevision, _listAccess, access]
  ) =>
    shellAccessOf(access).pipe(
      Effect.map((bound) =>
        Object.freeze({
          now: bound.now,
          search: searchFactory.create({
            access: bound,
            catalog: capturedShellCatalog,
            moduleStates: scopedModuleStateFactory(transaction),
          }),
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
  const search = defineOntosSearchRead(searchServiceFactory);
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
      legalEntityScope: 'required',
      owningModuleKey: 'core.shell',
      policies: [],
      readKey: 'core.shell.resource-detail-timeline',
      resultSchema: ShellResourceResponseSchema,
      schemaVersion: '1',
    },
    (ref, context) => {
      const { legalEntityId } = context.scope;
      if (legalEntityId === undefined) {
        return Effect.fail(
          new ReadHandlerUnavailable({
            code: 'read_handler_unavailable',
            reason: 'Shell resource scope is unavailable',
          }),
        );
      }
      return context.services.resourceDetail.resolve({ ...context.scope, legalEntityId }, ref).pipe(
        Effect.flatMap(
          (
            resolution,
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
              return Effect.fail(
                new ReadHandlerUnavailable({
                  code: 'read_handler_unavailable',
                  reason: 'The Shell resource provider is temporarily unavailable',
                }),
              );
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
          },
        ),
      );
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

export const createShellGovernedReadsLayer = (registrations: ShellGovernedReadRegistrationSet) =>
  Layer.effect(
    ShellGovernedReads,
    ReadRuntime.pipe(
      Effect.map((runtime) => ({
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
        search: (request) =>
          runtime.runRead({
            input: Struct.omit(request, ['correlationId', 'principal']),
            principal: request.principal,
            registration: registrations.search,
            transport: { correlationId: request.correlationId },
          }),
      })),
    ),
  );
