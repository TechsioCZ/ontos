import type {
  AccessDeclaration,
  LegalEntityScope,
  OperationalScope,
  ShellRecordView,
  TenantModuleState,
  TenantModuleStateServiceContract,
} from '@app/core-runtime';
import { decideModuleStateAccess } from '@app/core-runtime';
import type { GateInput } from '@app/core-runtime/access/enforcement';
import type { Redacted } from 'effect';
import { Context, DateTime, Effect, Exit, Layer, Option, Schema } from 'effect';

import {
  ResourceRefSchema as SharedResourceRefSchema,
  ShellTimelineEntrySchema as SharedShellTimelineEntrySchema,
} from '../../shared/browser-api.ts';
import { shellAccessOutcome } from './shell-access-decisions.ts';
import type { ShellAccessGate } from './shell-access-decisions.ts';
import type { InstalledModuleCatalogUnavailableError, ShellInstalledCatalog } from './installed-module-catalog.ts';
import { recordViewDetail } from './record-view.ts';
import { ShellProviderUnavailableError } from '../ontos-search/provider-contracts.ts';

export { ShellProviderUnavailableError } from '../ontos-search/provider-contracts.ts';

/** The owner's detail read refused the record to the caller, or has no such record. */
export class ShellRecordRefusedError extends Schema.TaggedError<ShellRecordRefusedError>()('ShellRecordRefusedError', {
  outcome: Schema.Literals(['forbidden', 'not_found']),
}) {}

export interface ShellProviderAssertionIssuer {
  readonly issueAssertion: (input: {
    readonly appId: string;
    readonly compositionRevision: string;
    readonly context: OperationalScope;
  }) => Effect.Effect<
    { readonly apiBaseUrl: string; readonly authorization: Redacted.Redacted },
    ShellProviderUnavailableError
  >;
}

/** What the governed admission of one resource opening reads, all bound to its one transaction. */
interface ShellResourceAdmissionDependencies {
  readonly access: ShellAccessGate;
  readonly catalog: Effect.Effect<ShellInstalledCatalog, InstalledModuleCatalogUnavailableError>;
  readonly moduleStates: Pick<TenantModuleStateServiceContract, 'getTenantModuleStates'>;
}

interface ShellResourceDependencies extends ShellProviderAssertionIssuer, ShellResourceAdmissionDependencies {}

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

export interface ShellResourceProviderRequest {
  readonly apiBaseUrl: string;
  readonly appId: string;
  readonly authorization: Redacted.Redacted;
  readonly compositionRevision: string;
  readonly correlationId: string;
  readonly operationKey: string;
  readonly ref: ResourceRef;
}

/** The detail request of a record view: the record in the trusted tenant of the request, asked as its view declares. */
export interface ShellResourceDetailRequest extends ShellResourceProviderRequest {
  /** The trusted tenant of the request, never the ref's own claim. */
  readonly tenantId: string;
  readonly view: ShellRecordView;
}

export interface ShellResourceProviderHandler {
  /** The owner's detail answer for the record, as the caller may read it. */
  readonly detail: (
    input: ShellResourceDetailRequest,
  ) => Effect.Effect<Schema.Json, ShellProviderUnavailableError | ShellRecordRefusedError>;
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
}

type LoadStateArguments = readonly [
  dependencies: ShellResourceAdmissionDependencies,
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

type InstalledContract = ShellInstalledCatalog['contracts'][number];

/**
 * The company scope of a resource's records, as its owner declares it: the company scope of the
 * owner's staff registration of the resource type (F-8). A tenant-scoped resource is decided in the
 * tenant context, so opening it never needs an unrelated company; a resource whose owner declares
 * no scope is company data, decided in the selected company.
 */
const resourceLegalEntityScope = (contract: InstalledContract, resourceType: string): LegalEntityScope =>
  contract.manifest.publicSurface.staffSearch?.find(({ unit }) => unit.resourceType === resourceType)?.declaration
    .legalEntityScope ?? 'required';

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

/**
 * The governed admission of one resource opening: immutable data only, never an executor, a gate or
 * a provider call. `allowed` names the owner release, its detail and (when its own declaration
 * allows) timeline API and the composition it was admitted under.
 */
export type ShellResourceAdmission =
  | { readonly outcome: 'forbidden' | 'not_found' | 'unavailable' }
  | {
      readonly appId: string;
      readonly compositionRevision: string;
      readonly detailApi: string;
      readonly label: string;
      readonly media: MediaAffordance;
      readonly outcome: 'allowed';
      readonly timelineApi: string | undefined;
      readonly timelineVisible: boolean;
      readonly view: ShellRecordView;
    };

/**
 * The admission of a resource opening, inside the governed read's transaction: the installed
 * catalog, the tenant module state and the owner's own detail (and timeline) declaration, decided in
 * the company scope the owner declares for the resource's records. Discovery never runs it: a hit
 * is a reference, and opening it is this separate, freshly authorized decision.
 */
export const makeShellResourceAdmission = (
  ...[dependencies]: readonly [dependencies: ShellResourceAdmissionDependencies]
) => ({
  admit: Effect.fn('ShellResourceDetail.admit')(function* shellResourceGate(
    context: ShellResourceContext,
    ref: ResourceRef,
  ): Effect.fn.Return<ShellResourceAdmission> {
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
    const legalEntityScope = resourceLegalEntityScope(contract, ref.resourceType);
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
          legalEntityScope,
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
      // `selection_required`: the owner declares the resource's records company-scoped, so a missing
      // company is an unavailable surface here rather than a new page outcome.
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
                legalEntityScope,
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
      detailApi: detailBinding.apiKey,
      label: resourceType.label,
      media,
      outcome: 'allowed',
      timelineApi: timelineOutcome === 'allowed' ? timelineBinding?.apiKey : undefined,
      timelineVisible: resourceType.capabilities.timelineVisible,
      view: detailBinding.view,
    } as const;
  }),
});

type ShellResourceOpenerArguments = readonly [
  dependencies: ShellProviderAssertionIssuer,
  gateway: ShellResourceProviderHandler,
];

/**
 * The opening of an admitted resource through the owner's governed transport, after the admission's
 * transaction ended: a fresh audience-scoped assertion for each provider attempt, never a SQL
 * connection held across the call.
 */
export const makeShellResourceOpener = (...[dependencies, gateway]: ShellResourceOpenerArguments) => ({
  open: Effect.fn('ShellResourceDetail.open')(function* shellResourceOpen(
    context: ShellResourceContext,
    ref: ResourceRef,
    gate: ShellResourceAdmission,
  ) {
    if (gate.outcome !== 'allowed') {
      return { outcome: gate.outcome } as const;
    }
    const answer = yield* capture(
      dependencies.issueAssertion({ appId: gate.appId, compositionRevision: gate.compositionRevision, context }).pipe(
        Effect.flatMap(({ apiBaseUrl, authorization }) =>
          gateway.detail({
            apiBaseUrl,
            appId: gate.appId,
            authorization,
            compositionRevision: gate.compositionRevision,
            correlationId: context.correlationId,
            operationKey: gate.detailApi,
            ref,
            tenantId: context.tenantId,
            view: gate.view,
          }),
        ),
        Effect.map((value) => ({ refused: false, value }) as const),
        Effect.catchTag('ShellRecordRefusedError', ({ outcome }) =>
          Effect.succeed({ outcome, refused: true } as const),
        ),
      ),
    );
    if (!answer.ok) {
      return { outcome: 'unavailable' } as const;
    }
    if (answer.value.refused) {
      return { outcome: answer.value.outcome } as const;
    }
    const record = recordViewDetail(answer.value.value, gate.view, gate.label);
    if (Option.isNone(record)) {
      return { outcome: 'not_found' } as const;
    }
    const decodedDetail = yield* capture(
      Schema.decodeUnknownEffect(ShellResourceDetailSchema, { onExcessProperty: 'error' })(record.value),
    );
    if (!decodedDetail.ok) {
      return { outcome: 'unavailable' } as const;
    }
    const { timelineApi } = gate;
    if (timelineApi === undefined || !gate.timelineVisible) {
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
        Effect.flatMap(({ apiBaseUrl, authorization }) =>
          gateway.timeline({
            apiBaseUrl,
            appId: gate.appId,
            authorization,
            compositionRevision: gate.compositionRevision,
            correlationId: context.correlationId,
            operationKey: timelineApi,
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
});

type ShellResourceDetailArguments = readonly [
  dependencies: ShellResourceDependencies,
  gateway: ShellResourceProviderHandler,
];

/** The whole opening of a resource: its admission and, once admitted, the owner's transport. */
export const makeShellResourceDetail = (...[dependencies, gateway]: ShellResourceDetailArguments) => {
  const { admit } = makeShellResourceAdmission(dependencies);
  const { open } = makeShellResourceOpener(dependencies, gateway);
  return {
    admit,
    open,
    resolve: (context: ShellResourceContext, ref: ResourceRef) =>
      admit(context, ref).pipe(Effect.flatMap((gate) => open(context, ref, gate))),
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
  readonly createResourceOpener: typeof makeShellResourceOpener;
}

const shellResourceServicesFactory = Object.freeze({
  createResourceDetail: makeShellResourceDetail,
  createResourceOpener: makeShellResourceOpener,
});

export const ShellResourceServicesFactory = Context.Reference<ShellResourceServicesFactoryService>(
  '@app/shell-super-app/api/modules/shell-resources/ShellResourceServicesFactory',
  { defaultValue: () => shellResourceServicesFactory },
);

export const ShellResourceServicesFactoryLive = Layer.succeed(
  ShellResourceServicesFactory,
  shellResourceServicesFactory,
);
