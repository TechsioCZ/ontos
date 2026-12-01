import type {
  AccessDeclaration,
  OperationalScope,
  TenantModuleState,
  TenantModuleStateServiceContract,
} from '@app/core-runtime';
import { decideModuleStateAccess } from '@app/core-runtime';
import type { GateInput } from '@app/core-runtime/access/enforcement';
import { Context, DateTime, Effect, Exit, Layer, Option, Schema } from 'effect';

import {
  ResourceRefSchema as SharedResourceRefSchema,
  ShellTimelineEntrySchema as SharedShellTimelineEntrySchema,
} from '../../shared/browser-api.ts';
import { shellAccessOutcome } from './shell-access-decisions.ts';
import type { ShellAccessGate } from './shell-access-decisions.ts';
import type { InstalledModuleCatalogUnavailableError, ShellInstalledCatalog } from './installed-module-catalog.ts';
import { ShellProviderUnavailableError } from '../ontos-search/provider-contracts.ts';
import type { ShellSearchProviderHandler } from '../ontos-search/provider-contracts.ts';

export { ShellProviderUnavailableError } from '../ontos-search/provider-contracts.ts';

export interface ShellProviderAssertionIssuer {
  readonly issueAssertion: (input: {
    readonly appId: string;
    readonly compositionRevision: string;
    readonly context: OperationalScope;
  }) => Effect.Effect<string, ShellProviderUnavailableError>;
}

interface ShellResourceDependencies extends ShellProviderAssertionIssuer {
  readonly access: ShellAccessGate;
  readonly catalog: Effect.Effect<ShellInstalledCatalog, InstalledModuleCatalogUnavailableError>;
  readonly moduleStates: Pick<TenantModuleStateServiceContract, 'getTenantModuleStates'>;
}

const stableKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

export const ResourceRefSchema = SharedResourceRefSchema;
export type ResourceRef = Schema.Schema.Type<typeof ResourceRefSchema>;

export const ShellTimelineEntrySchema = SharedShellTimelineEntrySchema;

const ShellResourceDetailSchema = Schema.Struct({
  fields: Schema.Array(
    Schema.Struct({
      label: stableKey,
      value: Schema.String.check(Schema.isMaxLength(2000)),
    }),
  ),
  title: stableKey,
});

/** Every Shell resource question is asked of the trusted request scope, never of loose ids (O66). */
export type ShellResourceContext = OperationalScope;

interface ShellResourceProviderRequest<ApiKey extends string = string, Authorization extends string = string> {
  readonly apiKey: ApiKey;
  readonly appId: string;
  readonly authorization: Authorization;
  readonly correlationId: string;
  readonly ref: ResourceRef;
}

interface ShellResourceProviderHandler {
  readonly detail: (input: ShellResourceProviderRequest) => Effect.Effect<unknown, ShellProviderUnavailableError>;
  readonly timeline: (input: ShellResourceProviderRequest) => Effect.Effect<
    {
      readonly entries: readonly unknown[];
      readonly projectionLagging: boolean;
    },
    ShellProviderUnavailableError
  >;
}

export interface ShellResourceGateways {
  readonly resource: ShellResourceProviderHandler;
  readonly search: ShellSearchProviderHandler;
}

type LoadStateArguments = readonly [
  dependencies: ShellResourceDependencies,
  context: ShellResourceContext,
  moduleId: string,
];

const unavailable = (cause?: unknown) => new ShellProviderUnavailableError(cause === undefined ? {} : { cause });
const capture = <Success, Failure, Requirements>(
  effect: Effect.Effect<Success, Failure, Requirements>,
): Effect.Effect<{ readonly ok: false } | { readonly ok: true; readonly value: Success }, never, Requirements> =>
  Effect.exit(effect).pipe(
    Effect.map((exit) =>
      Exit.isSuccess(exit) ? ({ ok: true, value: exit.value } as const) : ({ ok: false } as const),
    ),
  );

/**
 * One contribution's own declaration as the one gate question (one entrypoint, one capability).
 * Every answer stays the gate's: ALLOWED, NEEDS_APPROVAL, DENIED or UNAVAILABLE — the Shell never
 * turns a missing declaration into an allow (O62).
 */
const contributionGate = (input: {
  readonly contribution: { readonly accessDeclaration?: AccessDeclaration };
  readonly legalEntityScope: GateInput['legalEntityScope'];
  readonly now: Date;
  readonly scope: ShellResourceContext;
}): GateInput => ({
  carrier: { accessDeclaration: input.contribution.accessDeclaration },
  legalEntityScope: input.legalEntityScope,
  now: input.now,
  scope: input.scope,
});

/** A resource surface is company-owned data, so a company must be selected before it is decided. */
const RESOURCE_LEGAL_ENTITY_SCOPE = 'required' as const;

const loadState = (
  ...[dependencies, context, moduleId]: LoadStateArguments
): Effect.Effect<Option.Option<TenantModuleState>, ShellProviderUnavailableError> =>
  dependencies.moduleStates.getTenantModuleStates(context.tenantId, [moduleId]).pipe(
    Effect.mapError(unavailable),
    Effect.flatMap((records) => {
      const [record, ...unexpected] = records;
      if (record === undefined) {
        return Effect.succeed(Option.none<TenantModuleState>());
      }
      return unexpected.length === 0 && record.moduleKey === moduleId
        ? Effect.succeedSome(record.state)
        : Effect.fail(unavailable());
    }),
  );

export type MediaAffordance =
  | { readonly enabled: true; readonly reason: 'available' }
  | {
      readonly enabled: false;
      readonly reason: 'absent' | 'forbidden' | 'read_only' | 'unavailable';
    };

const mediaAffordance = (state: TenantModuleState, attachable: boolean): MediaAffordance => {
  if (attachable) {
    return state === 'active' ? { enabled: false, reason: 'unavailable' } : { enabled: false, reason: 'read_only' };
  }
  return { enabled: false, reason: 'absent' };
};

const hasMediaBinding = <Binding>(attachable: boolean, binding: Binding | undefined): boolean =>
  attachable && binding !== undefined;

type ShellResourceDetailArguments = readonly [
  dependencies: ShellResourceDependencies,
  gateway: ShellResourceProviderHandler,
];

export const makeShellResourceDetail = (...[dependencies, gateway]: ShellResourceDetailArguments) => {
  const resolveGate = Effect.fn('ShellResourceDetail.resolveGate')(function* shellResourceGate(
    context: ShellResourceContext,
    ref: ResourceRef,
  ) {
    const catalogResult = yield* capture(dependencies.catalog);
    if (!catalogResult.ok) {
      return { outcome: 'unavailable' } as const;
    }
    const contract = catalogResult.value.getByModuleId(ref.moduleId);
    if (contract === undefined) {
      return { outcome: 'forbidden' } as const;
    }
    const resourceType = contract.manifest.publicSurface.resourceTypes.find(({ key }) => key === ref.resourceType);
    if (resourceType === undefined) {
      return { outcome: 'not_found' } as const;
    }
    const contributions = contract.manifest.publicSurface.shellContributions;
    const detailBinding = contributions.resourceDetails.find(({ resourceType: key }) => key === ref.resourceType);
    if (detailBinding === undefined) {
      return { outcome: 'not_found' } as const;
    }
    const stateResult = yield* capture(loadState(dependencies, context, ref.moduleId));
    if (!stateResult.ok) {
      return { outcome: 'unavailable' } as const;
    }
    if (
      Option.isNone(stateResult.value) ||
      decideModuleStateAccess(stateResult.value.value, detailBinding.entrypoint.access) === 'deny'
    ) {
      return { outcome: 'not_found' } as const;
    }
    const now = yield* DateTime.nowAsDate;
    const outcome = shellAccessOutcome(
      yield* dependencies.access.decide(
        contributionGate({
          contribution: detailBinding,
          legalEntityScope: RESOURCE_LEGAL_ENTITY_SCOPE,
          now,
          scope: context,
        }),
      ),
    );
    if (outcome === 'forbidden') {
      return { outcome: 'forbidden' } as const;
    }
    if (outcome === 'unavailable') {
      return { outcome: 'unavailable' } as const;
    }
    if (outcome !== 'allowed') {
      // `selection_required`: the resource read is company-scoped, so a missing company is an
      // unavailable surface here rather than a new page outcome.
      return { outcome: 'unavailable' } as const;
    }
    const mediaBinding = contributions.mediaAttachments.find(({ resourceType: key }) => key === ref.resourceType);
    const timelineBinding = contributions.timelines.find(({ resourceType: key }) => key === ref.resourceType);
    const media = mediaAffordance(
      stateResult.value.value,
      hasMediaBinding(resourceType.capabilities.mediaAttachable, mediaBinding),
    );
    // The timeline is its own protected contribution (O62): its provider runs only when its own
    // declaration allows, so a module can govern the timeline separately from the record detail. An
    // unreadable timeline authority is retryable, never a silent omission (O48b).
    const timelineOutcome =
      timelineBinding === undefined || !resourceType.capabilities.timelineVisible
        ? ('absent' as const)
        : shellAccessOutcome(
            yield* dependencies.access.decide(
              contributionGate({
                contribution: timelineBinding,
                legalEntityScope: RESOURCE_LEGAL_ENTITY_SCOPE,
                now,
                scope: context,
              }),
            ),
          );
    if (timelineOutcome === 'unavailable') {
      return { outcome: 'unavailable' } as const;
    }
    return {
      appId: contract.deployment.appId,
      compositionRevision: catalogResult.value.composition.revision,
      detailApiKey: detailBinding.apiKey,
      media,
      outcome: 'allowed',
      timelineApiKey: timelineOutcome === 'allowed' ? timelineBinding?.apiKey : undefined,
      timelineVisible: resourceType.capabilities.timelineVisible,
    } as const;
  });

  return {
    resolve: Effect.fn('ShellResourceDetail.resolve')(function* shellResourceDetail(
      context: ShellResourceContext,
      ref: ResourceRef,
    ) {
      const gate = yield* resolveGate(context, ref);
      if (gate.outcome === 'forbidden') {
        return { outcome: 'forbidden' } as const;
      }
      if (gate.outcome === 'not_found') {
        return { outcome: 'not_found' } as const;
      }
      if (gate.outcome === 'unavailable') {
        return { outcome: 'unavailable' } as const;
      }
      const decodedDetail = yield* capture(
        dependencies.issueAssertion({ appId: gate.appId, compositionRevision: gate.compositionRevision, context }).pipe(
          Effect.flatMap((authorization) =>
            gateway.detail({
              apiKey: gate.detailApiKey,
              appId: gate.appId,
              authorization,
              correlationId: context.correlationId,
              ref,
            }),
          ),
          Effect.flatMap((detail) =>
            Schema.decodeUnknownEffect(ShellResourceDetailSchema, {
              onExcessProperty: 'error',
            })(detail).pipe(Effect.mapError(unavailable)),
          ),
        ),
      );
      if (!decodedDetail.ok) {
        return { outcome: 'unavailable' } as const;
      }
      const { timelineApiKey } = gate;
      if (timelineApiKey === undefined || !gate.timelineVisible) {
        return {
          detail: decodedDetail.value,
          media: gate.media,
          outcome: 'resolved',
          projectionLagging: false,
          timeline: [],
        } as const;
      }
      const timelineResult = yield* capture(
        dependencies.issueAssertion({ appId: gate.appId, compositionRevision: gate.compositionRevision, context }).pipe(
          Effect.flatMap((authorization) =>
            gateway.timeline({
              apiKey: timelineApiKey,
              appId: gate.appId,
              authorization,
              correlationId: context.correlationId,
              ref,
            }),
          ),
          Effect.flatMap(({ entries, projectionLagging }) =>
            Schema.decodeUnknownEffect(Schema.Array(ShellTimelineEntrySchema), {
              onExcessProperty: 'error',
            })(entries).pipe(
              Effect.map((timeline) => ({
                projectionLagging,
                timeline: timeline.toSorted((left, right) => {
                  const occurredAtOrder =
                    DateTime.toEpochMillis(right.occurredAt) - DateTime.toEpochMillis(left.occurredAt);
                  return occurredAtOrder === 0
                    ? left.timelineEntryId.localeCompare(right.timelineEntryId)
                    : occurredAtOrder;
                }),
              })),
              Effect.mapError(unavailable),
            ),
          ),
        ),
      );
      return timelineResult.ok
        ? ({
            detail: decodedDetail.value,
            media: gate.media,
            outcome: 'resolved',
            projectionLagging: timelineResult.value.projectionLagging,
            timeline: timelineResult.value.timeline,
          } as const)
        : ({ outcome: 'unavailable' } as const);
    }),
  };
};

export type ShellMediaAttachmentResolution =
  | { readonly outcome: 'forbidden' | 'not_found' | 'unavailable' }
  | {
      readonly outcome: 'resolved';
      readonly result: { readonly attached: true };
    };

export const attachShellMedia = (
  _context: ShellResourceContext,
  _ref: ResourceRef,
): Effect.Effect<ShellMediaAttachmentResolution> => Effect.succeed({ outcome: 'unavailable' as const });

export interface ShellResourceServicesFactoryService {
  readonly createResourceDetail: typeof makeShellResourceDetail;
}

const shellResourceServicesFactory = Object.freeze({
  createResourceDetail: makeShellResourceDetail,
});

export const ShellResourceServicesFactory = Context.Reference<ShellResourceServicesFactoryService>(
  '@app/shell-super-app/api/modules/shell-resources/ShellResourceServicesFactory',
  { defaultValue: () => shellResourceServicesFactory },
);

export const ShellResourceServicesFactoryLive = Layer.succeed(
  ShellResourceServicesFactory,
  shellResourceServicesFactory,
);
