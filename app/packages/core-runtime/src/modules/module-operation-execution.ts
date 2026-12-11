import {
  companyManagedPrincipalsRead,
  selfApiKeyBindingsRead,
  managedPrincipalsRead,
} from '../auth/principal-administration-reads.ts';
import { agentProposalQueueRead } from '../auth/agent-proposal-queue-read.ts';
import { agentActivityRead } from '../auth/agent-activity-read.ts';
import { agentActivityActorsRead } from '../auth/agent-activity-actors-read.ts';
import { agentProfilesRead } from '../auth/agent-profiles-read.ts';
import { peopleDirectoryRead } from '../auth/people-directory-read.ts';
import { companyAgentDirectoryRead } from '../auth/company-agent-directory-read.ts';
import { identityAdministrationAuditRead } from '../auth/identity-administration-audit-read.ts';
import { staffRoleTemplateBindingsRead } from '../auth/staff-role-template-bindings-read.ts';
import { oauthConnectionRevocationNotesRead } from '../auth/oauth-connection-revocation-notes-read.ts';
import { oauthConnectionAdministrationRead } from '../auth/oauth-connection-administration-read.ts';
import { peopleSearchRead } from '../people/people-search.ts';
import {
  bindingSubjectRead,
  readPrincipalBinding,
  resolveExternalSubjectRead,
} from '../auth/external-identity/read.ts';
import { assetCurrentRead } from '../generated-reads/asset-current.ts';
import { assetByteSourceRead } from '../generated-reads/asset-byte-source.ts';
import { assetDownloadRead } from '../generated-reads/asset-download.ts';
import { assetMetadataRead } from '../generated-reads/asset-metadata.ts';
import { deliveryStateRead } from '../generated-reads/delivery-state.ts';
import { legalEntityDetailRead } from '../generated-reads/legal-entity-detail.ts';
import { tenantThemeRead } from '../generated-reads/tenant-theme.ts';
import { SHELL_HOST_APP_ID, coreOperations } from '../sdk/core-operations.ts';
import type { AnyReadOperationRef, RequirementCaller } from '../sdk/index.ts';
import type { TrustedPrincipalContext } from '../actions/context.ts';
import {
  isVerifiedGatewayPrincipalContext,
  readVerifiedGatewayPrivacyDispatch,
  readVerifiedGatewayOrganizationGovernanceRead,
  readVerifiedGatewayCompositionRevision,
  readVerifiedGatewayRouteScope,
  readVerifiedGatewayWorkload,
} from '../auth/system-principal-context-provenance.ts';
import { coreActionCatalog } from './actions/catalog.ts';
import {
  loadCheckedActiveApplicationComposition,
  loadInstalledModuleCatalogForRevision,
} from './active-application-composition.ts';
import type { ActiveApplicationCompositionServiceContract } from './active-application-composition.ts';
import { copyOntosModuleRequirements } from './manifest.ts';
import type { OntosDeploymentIdentitySchema } from './manifest.ts';
import {
  isCoreOperationProvider,
  isShellHostedCoreProvider,
  sameOperationProvider,
  OntosModuleRequirementsSchema,
  OntosOperationContractSchema,
  tenantModuleIntrinsicDependencyClosure,
  providesRequiredOperationContracts,
} from './module-dependency-contracts.ts';
import { Context, Effect, Function as Fn, Option, Schema } from 'effect';

import { isActionRegistration } from '../actions/definition.ts';
import type { AnyActionRegistration } from '../actions/definition.ts';
import { isReadRegistration } from '../reads/definition.ts';
import type { AnyReadRegistration } from '../reads/definition.ts';
import { isOutboxWorkerRegistration, isVerifiedOutboxWorkerHandlerContext } from '../outbox/definition.ts';
import type { AnyOutboxWorkerRegistration, OutboxWorkerHandlerContext } from '../outbox/definition.ts';
import type { InstalledModuleCatalog } from './catalog.ts';
import {
  extractVerticalRuntimeSafeDescriptors,
  getVerticalRuntimeActions,
  getVerticalRuntimeOutboxWorkers,
  getVerticalRuntimeReads,
} from './runtime-registration.ts';
import type { VerticalRuntimeRegistration } from './runtime-registration.ts';
import { ModuleOperationRequirementError } from './module-operation-requirement-error.ts';

interface ModuleOperationExecutionInput {
  readonly loadCatalog: Effect.Effect<InstalledModuleCatalog, ModuleOperationRequirementError>;
  readonly ownerRegistration?: VerticalRuntimeRegistration | undefined;
  readonly phase: 'execution' | 'recovery' | 'settlement';
  readonly registration: AnyActionRegistration | AnyReadRegistration | AnyOutboxWorkerRegistration;
  readonly revision: string;
  readonly scope: Readonly<{
    readonly legalEntityId?: string;
    readonly principalId?: string;
    readonly tenantId: string;
  }>;
  readonly workerExecution?: Readonly<{
    readonly context: OutboxWorkerHandlerContext;
    readonly isCurrent: () => boolean;
  }>;
}

interface ExecutionLeaseMint {
  readonly purpose: 'module-operation-execution';
}
const executionLeaseToken: ExecutionLeaseMint = Object.freeze({ purpose: 'module-operation-execution' });

/** Core-private, execution-local authority. No public export exposes its tag or constructor. */
class ModuleOperationExecutionLease {
  #active = false;
  readonly #originalScope: ModuleOperationExecutionInput['scope'];
  readonly #workerContext: OutboxWorkerHandlerContext | undefined;
  readonly #workerCurrent: (() => boolean) | undefined;
  readonly input: ModuleOperationExecutionInput;

  constructor(input: ModuleOperationExecutionInput, token: ExecutionLeaseMint) {
    this.#active = token === executionLeaseToken;
    this.#originalScope = input.scope;
    this.#workerContext = input.workerExecution?.context;
    this.#workerCurrent = input.workerExecution?.isCurrent;
    this.input = Object.freeze({ ...input, scope: Object.freeze({ ...input.scope }) });
    Object.freeze(this);
  }

  static owns(value: ModuleOperationExecutionLease): boolean {
    return #active in value;
  }

  matchesWorker(context: OutboxWorkerHandlerContext): boolean {
    return (
      this.#active &&
      this.#workerContext === context &&
      this.#workerCurrent?.() === true &&
      context.tenantId === this.input.scope.tenantId &&
      context.compositionRevision === this.input.revision
    );
  }

  matchesScope(scope: TrustedPrincipalContext): boolean {
    return (
      this.#originalScope === scope &&
      this.input.scope.tenantId === scope.tenantId &&
      this.input.scope.principalId === scope.principalId &&
      this.input.scope.legalEntityId === scope.legalEntityId
    );
  }

  get active(): boolean {
    return this.#active;
  }

  close(): void {
    this.#active = false;
  }
}

Object.freeze(ModuleOperationExecutionLease.prototype);
Object.freeze(ModuleOperationExecutionLease);
const ModuleOperationExecutionLeaseSchema = Schema.instanceOf(ModuleOperationExecutionLease).check(
  Schema.makeFilter((value) =>
    ModuleOperationExecutionLease.owns(value) ? undefined : 'Expected a genuine execution lease',
  ),
);
const ModuleOperationExecution = Context.Reference<Option.Option<ModuleOperationExecutionLease>>(
  '@app/core-runtime/modules/module-operation-execution/ModuleOperationExecution',
  { defaultValue: () => Option.none() },
);

const unavailable = (cause?: unknown) => {
  const error = new ModuleOperationRequirementError({
    code: 'module_operation_requirement_unavailable',
    reason: 'The required module operation could not be checked safely',
  });
  if (cause !== undefined) {
    Object.defineProperty(error, 'cause', { configurable: true, value: cause });
  }
  return error;
};

const unsatisfied = () =>
  new ModuleOperationRequirementError({
    code: 'module_operation_requirement_unsatisfied',
    reason: 'The required module operation is not supported by the admitted composition',
  });

/** Only genuine Core runtime boundaries import this private wrapper. Nested contexts shadow naturally. */
export const withModuleOperationExecution = <Value, Failure, Requirements>(
  input: ModuleOperationExecutionInput,
  effect: Effect.Effect<Value, Failure, Requirements>,
): Effect.Effect<Value, Failure, Requirements> =>
  Effect.suspend(() => {
    const lease = new ModuleOperationExecutionLease(input, executionLeaseToken);
    return effect.pipe(
      Effect.updateService(ModuleOperationExecution, () => Option.some(lease)),
      Effect.ensuring(Effect.sync(() => lease.close())),
    );
  });

const readActiveExecutionLease = Effect.fn('ModuleOperation.readActiveLease')(function* readActiveExecutionLease() {
  const selected = yield* Schema.decodeUnknownEffect(Schema.Option(ModuleOperationExecutionLeaseSchema))(
    yield* ModuleOperationExecution,
  ).pipe(Effect.mapError(unavailable));
  if (Option.isNone(selected)) {
    return yield* unavailable();
  }
  const lease = selected.value;
  if (!lease.active || lease.input.scope.tenantId.length === 0 || !/^[a-f0-9]{64}$/u.test(lease.input.revision)) {
    return yield* unavailable();
  }
  return lease;
});

/** One Core operation a module may `call`: its public reference and the governed Core read that answers it. */
export interface CoreOperationRegistration {
  /**
   * The `bindsCaller` route kind is an approved platform extension (AD-8, docs/pr-2211-d22-audit-decisions.md): only the outbox
   * delivery-state Read declares it, and `execution-core-route.test.ts` fails if any other registration does.
   *
   * True for a read whose answer is the caller's own data: Core runs it with `{ consumerModuleKey, request }`, the
   * calling operation's own owning module from the execution facts and the encoded request, so no caller can name
   * another module. Such a read is tenant-wide: Core runs it without the caller's company.
   */
  readonly bindsCaller?: true;
  readonly operation: AnyReadOperationRef;
  readonly registration: AnyReadRegistration;
}

/**
 * The Core operations a module may `call`. A Core requirement is satisfied only by one of them, and
 * Core's in-process route (`execution/core-route.ts`) answers each through its read.
 */
export const coreOperationRegistrations: readonly CoreOperationRegistration[] = Object.freeze([
  Object.freeze({ operation: coreOperations.legalEntityDetail, registration: legalEntityDetailRead }),
  Object.freeze({
    bindsCaller: true,
    operation: coreOperations.outboxDeliveryState,
    registration: deliveryStateRead,
  }),
]);

/**
 * The Core operations the Shell host serves to modules over the module route, each with the governed Core read that
 * answers it there. They are NOT in `coreOperationRegistrations`: no module host runs them in-process.
 */
const shellHostedCoreOperationRegistrations: readonly CoreOperationRegistration[] = Object.freeze([
  Object.freeze({ operation: coreOperations.assetCurrent, registration: assetCurrentRead }),
]);

const resolveExecutingRequirement = Effect.fn('ModuleOperation.resolveRequirement')(
  function* resolveExecutingRequirement(lease: ModuleOperationExecutionLease, requirementKey: string) {
    const { registration } = lease.input;
    if (
      !isActionRegistration(registration) &&
      !isReadRegistration(registration) &&
      !isOutboxWorkerRegistration(registration)
    ) {
      return yield* unavailable();
    }
    const catalog = yield* lease.input.loadCatalog;
    if (!lease.active) {
      return yield* unavailable();
    }
    const consumer = catalog.getByModuleId(lease.input.registration.descriptor.entrypoint.moduleKey);
    const requirement = consumer?.manifest.requirements?.operations.find(({ key }) => key === requirementKey);
    if (
      consumer === undefined ||
      requirement === undefined ||
      requirement.entrypointKey !== lease.input.registration.descriptor.entrypoint.entrypointKey
    ) {
      return yield* unsatisfied();
    }
    const owner = lease.input.ownerRegistration;
    if (owner === undefined || owner.moduleId !== lease.input.registration.descriptor.entrypoint.moduleKey) {
      return yield* unavailable();
    }
    const registered = yield* Effect.try({
      catch: unavailable,
      try: () =>
        getVerticalRuntimeActions(owner).some((candidate) => candidate === registration) ||
        getVerticalRuntimeReads(owner).some((candidate) => candidate === registration) ||
        getVerticalRuntimeOutboxWorkers(owner).some((candidate) => candidate === registration),
    });
    if (!registered) {
      return yield* unavailable();
    }
    // A Core provider is satisfied by Core itself, never by the composition: it must be one of Core's own
    // registered operations at the exact required version.
    if (isCoreOperationProvider(requirement.provider)) {
      const core = coreOperationRegistrations.find(
        ({ operation }) =>
          operation.provider.moduleId === requirement.provider.moduleId &&
          operation.provider.entrypointKey === requirement.provider.entrypointKey &&
          operation.provider.schemaVersion === requirement.provider.schemaVersion,
      );
      if (core === undefined) {
        return yield* unsatisfied();
      }
      return {
        catalog,
        consumer,
        consumerAppId: consumer.deployment.appId,
        ownerRegistration: owner,
        providerAppId: core.operation.provider.moduleId,
        requirement,
      };
    }
    // A Core operation the Shell host serves is satisfied by that closed registry and answered by the Shell
    // deployment, never by a module of the composition.
    if (isShellHostedCoreProvider(requirement.provider)) {
      const hosted = shellHostedCoreOperationRegistrations.find(({ operation }) =>
        sameOperationProvider(operation.provider, requirement.provider),
      );
      if (hosted === undefined) {
        return yield* unsatisfied();
      }
      return {
        catalog,
        consumer,
        consumerAppId: consumer.deployment.appId,
        ownerRegistration: owner,
        providerAppId: SHELL_HOST_APP_ID,
        requirement,
      };
    }
    const provider = catalog.getByModuleId(requirement.provider.moduleId);
    if (
      provider === undefined ||
      !providesRequiredOperationContracts(provider.manifest.publicSurface.operationContracts, [requirement.provider])
    ) {
      return yield* unsatisfied();
    }
    return {
      catalog,
      consumer,
      consumerAppId: consumer.deployment.appId,
      ownerRegistration: owner,
      providerAppId: provider.deployment.appId,
      requirement,
    };
  },
);

/** Private implementation of the public key-only facade; it grants no provider authority. */
export const requireExecutingModuleOperation = Effect.fn('ModuleOperation.require')(function* requireOperation(
  requirementKey: string,
) {
  const lease = yield* readActiveExecutionLease();
  yield* resolveExecutingRequirement(lease, requirementKey);
  return yield* Effect.void;
});

export type ModuleOperationRegistration = AnyActionRegistration | AnyReadRegistration | AnyOutboxWorkerRegistration;

/** This is the existing immutable Core catalog's identity check, never a module-prefix exemption. */
export const isGenuineCoreAction = (registration: ModuleOperationRegistration): boolean =>
  isActionRegistration(registration) && coreActionCatalog.some((descriptor) => descriptor === registration.descriptor);

/** Load the original workers lazily: their public entry also exports the native runtime. */
export const isGenuineCoreOutboxWorker = (registration: ModuleOperationRegistration) =>
  isOutboxWorkerRegistration(registration)
    ? Effect.suspend(() => {
        const workers = import('../outbox/core-system-worker-entry.ts');
        return Effect.tryPromise({ catch: unavailable, try: Fn.constant(workers) }).pipe(
          Effect.timeoutOrElse({
            duration: '30 seconds',
            orElse: () => Effect.fail(unavailable()),
          }),
          Effect.map(
            ({ corePeopleSearchOutboxWorkers, coreSystemOutboxWorkers }) =>
              coreSystemOutboxWorkers.some((worker) => worker === registration) ||
              corePeopleSearchOutboxWorkers.some((worker) => worker === registration),
          ),
        );
      })
    : Effect.succeed(false);

export const readBoundOperationOwner = Effect.fn('ModuleOperation.readBoundOwner')(function* readBoundOwner(
  registration: ModuleOperationRegistration,
  ownerRegistration?: VerticalRuntimeRegistration,
) {
  if (ownerRegistration === undefined) {
    return yield* Effect.void;
  }
  const owner = yield* Effect.try({
    catch: unavailable,
    try: () => extractVerticalRuntimeSafeDescriptors(ownerRegistration),
  });
  if (owner.moduleId !== registration.descriptor.entrypoint.moduleKey) {
    return yield* unavailable();
  }
  return owner;
});

const coreReads = Object.freeze([
  selfApiKeyBindingsRead,
  managedPrincipalsRead,
  companyManagedPrincipalsRead,
  agentProposalQueueRead,
  agentActivityRead,
  agentActivityActorsRead,
  agentProfilesRead,
  peopleDirectoryRead,
  companyAgentDirectoryRead,
  identityAdministrationAuditRead,
  staffRoleTemplateBindingsRead,
  oauthConnectionRevocationNotesRead,
  oauthConnectionAdministrationRead,
  peopleSearchRead,
  legalEntityDetailRead,
  deliveryStateRead,
  assetMetadataRead,
  assetByteSourceRead,
  tenantThemeRead,
  assetDownloadRead,
  assetCurrentRead,
  readPrincipalBinding,
  bindingSubjectRead,
  resolveExternalSubjectRead,
]);
/** Exact existing Core registration identities, independent of caller-chosen strings. */
export const isGenuineCoreOperation = (registration: ModuleOperationRegistration): boolean =>
  isGenuineCoreAction(registration) ||
  (isReadRegistration(registration) && coreReads.some((read) => read === registration));

const canonicalEmptyRequirements = { coreCapabilities: [], intrinsic: [], operations: [], schemaVersion: '1' } as const;
const requirementsJson = Schema.fromJsonString(OntosModuleRequirementsSchema);
const operationsJson = Schema.fromJsonString(Schema.Array(OntosOperationContractSchema));

type OwnerDescriptors = ReturnType<typeof extractVerticalRuntimeSafeDescriptors>;
type ObservedOwnerManifest = NonNullable<ReturnType<InstalledModuleCatalog['getByModuleId']>>['manifest'];

const compareOwnerContractProjection = Effect.fn('ModuleOperation.compareOwnerContractProjection')(
  function* compareOwnerProjection(owner: OwnerDescriptors, observedManifest: ObservedOwnerManifest) {
    const authoredRequirements = yield* Schema.encodeEffect(requirementsJson)(
      copyOntosModuleRequirements(owner.requirements ?? canonicalEmptyRequirements),
    ).pipe(Effect.mapError(unavailable));
    const observedRequirements = yield* Schema.encodeEffect(requirementsJson)(
      copyOntosModuleRequirements(observedManifest.requirements ?? canonicalEmptyRequirements),
    ).pipe(Effect.mapError(unavailable));
    const authoredOperations = yield* Schema.encodeEffect(operationsJson)(
      owner.operationContracts.toSorted((a, b) => a.entrypoint.entrypointKey.localeCompare(b.entrypoint.entrypointKey)),
    ).pipe(Effect.mapError(unavailable));
    const observedOperations = yield* Schema.encodeEffect(operationsJson)(
      (observedManifest.publicSurface.operationContracts ?? []).toSorted((a, b) =>
        a.entrypoint.entrypointKey.localeCompare(b.entrypoint.entrypointKey),
      ),
    ).pipe(Effect.mapError(unavailable));
    if (authoredRequirements !== observedRequirements || authoredOperations !== observedOperations) {
      return yield* unavailable();
    }
    return yield* Effect.void;
  },
);

/*
 * The installed manifest each owner's projection last matched. Both are frozen and never change: the owner's
 * descriptors are one value per registration and a new release is a new manifest object, so a match proven once holds
 * for every later owner call of that pair. Only a match is kept; a mismatch is compared again every time.
 */
// oxlint-disable-next-line effect-native/no-unmanaged-mutable-state -- Weakly keyed by the owner's frozen descriptors: an entry lives exactly as long as that registration.
const matchedOwnerManifest = new WeakMap<OwnerDescriptors, ObservedOwnerManifest>();

const validateOwnerContractProjection = Effect.fn('ModuleOperation.validateOwnerContractProjection')(
  function* validateOwnerProjection(owner: OwnerDescriptors, catalog: InstalledModuleCatalog) {
    const observed = catalog.getByModuleId(owner.moduleId);
    if (observed === undefined) {
      return yield* unavailable();
    }
    if (matchedOwnerManifest.get(owner) === observed.manifest) {
      return yield* Effect.void;
    }
    yield* compareOwnerContractProjection(owner, observed.manifest);
    matchedOwnerManifest.set(owner, observed.manifest);
    return yield* Effect.void;
  },
);

export interface ModuleOperationRequirementFact {
  /** The caller identities the requirement permits for a call; present exactly when it declares them. */
  readonly callers?: readonly RequirementCaller[];
  readonly compositionRevision: string;
  /** The calling deployment's app id: whose own module credential a delegated call authenticates with. */
  readonly consumerAppId: string;
  readonly consumerEntrypointKey: string;
  readonly consumerSchemaVersion: string;
  readonly providerAppId: string;
  readonly providerEntrypointKey: string;
  readonly providerModuleId: string;
  readonly providerSchemaVersion: string;
  readonly requirementKey: string;
  readonly tenantId: string;
}

const matchesSignedOperation = (lease: ModuleOperationExecutionLease, scope: TrustedPrincipalContext): boolean => {
  const { registration } = lease.input;
  if (!isActionRegistration(registration) && !isReadRegistration(registration)) {
    return false;
  }
  const { entrypoint, schemaVersion } = registration.descriptor;
  const governanceRead = readVerifiedGatewayOrganizationGovernanceRead(scope);
  if (governanceRead !== undefined) {
    const operation = governanceRead.target;
    if (operation.entrypointKey !== entrypoint.entrypointKey || operation.schemaVersion !== schemaVersion) {
      return false;
    }
  }
  const privacy = readVerifiedGatewayPrivacyDispatch(scope);
  if (privacy !== undefined) {
    const operation = privacy.target;
    if (operation.entrypointKey !== entrypoint.entrypointKey || operation.schemaVersion !== schemaVersion) {
      return false;
    }
  }
  const workload = readVerifiedGatewayWorkload(scope);
  if (
    workload !== undefined &&
    (workload.entrypointKey !== entrypoint.entrypointKey || workload.schemaVersion !== schemaVersion)
  ) {
    return false;
  }
  const route = readVerifiedGatewayRouteScope(scope);
  if (
    route?.nativeReadReceiver !== undefined &&
    entrypoint.access !== 'read' &&
    entrypoint.access !== 'historical_read'
  ) {
    return false;
  }
  return (
    route === undefined ||
    (route.tenantId === scope.tenantId &&
      route.principalId === scope.principalId &&
      route.legalEntityId === scope.legalEntityId &&
      route.operations.some(
        (operation) =>
          operation.entrypointKey === entrypoint.entrypointKey && operation.schemaVersion === schemaVersion,
      ))
  );
};

const matchesGatewayExecutionScope = (lease: ModuleOperationExecutionLease, scope: TrustedPrincipalContext): boolean =>
  lease.active &&
  lease.matchesScope(scope) &&
  isVerifiedGatewayPrincipalContext(scope) &&
  readVerifiedGatewayCompositionRevision(scope) === lease.input.revision &&
  matchesSignedOperation(lease, scope);

/** Factual owner contract projection only; this supplies neither provider credentials nor invocation authority. */
export const readModuleOperationRequirement = Effect.fn('ModuleOperation.readRequirement')(
  function* readModuleOperationRequirement(
    requirementKey: string,
    scope: TrustedPrincipalContext,
  ): Effect.fn.Return<Readonly<ModuleOperationRequirementFact>, ModuleOperationRequirementError> {
    const lease = yield* readActiveExecutionLease();
    const { registration } = lease.input;
    if (
      !matchesGatewayExecutionScope(lease, scope) ||
      (!isActionRegistration(registration) && !isReadRegistration(registration))
    ) {
      return yield* unavailable();
    }
    const resolved = yield* resolveExecutingRequirement(lease, requirementKey);
    const owner = yield* readBoundOperationOwner(registration, resolved.ownerRegistration);
    if (owner === undefined) {
      return yield* unavailable();
    }
    yield* validateOwnerContractProjection(owner, resolved.catalog);
    if (!matchesGatewayExecutionScope(lease, scope)) {
      return yield* unavailable();
    }
    const { callers } = resolved.requirement;
    const fact = {
      compositionRevision: lease.input.revision,
      consumerAppId: resolved.consumerAppId,
      consumerEntrypointKey: registration.descriptor.entrypoint.entrypointKey,
      consumerSchemaVersion: registration.descriptor.schemaVersion,
      providerAppId: resolved.providerAppId,
      providerEntrypointKey: resolved.requirement.provider.entrypointKey,
      providerModuleId: resolved.requirement.provider.moduleId,
      providerSchemaVersion: resolved.requirement.provider.schemaVersion,
      requirementKey: resolved.requirement.key,
      tenantId: scope.tenantId,
    };
    return Object.freeze(callers === undefined ? fact : { ...fact, callers: Object.freeze([...callers]) });
  },
);

export interface WorkerExecutionContextFact {
  readonly compositionRevision: string;
  readonly consumerEntrypointKey: string;
  readonly consumerModuleKey: string;
  readonly producerModuleKey: string;
  readonly tenantId: string;
  readonly topic: string;
  readonly workerKey: string;
}
/** Factual native handler identity only, never a provider grant or a caller-minted context. */
export const readWorkerExecutionContext = Effect.fn('ModuleOperation.readWorkerExecutionContext')(
  function* readWorkerExecutionContext(
    context: OutboxWorkerHandlerContext,
  ): Effect.fn.Return<Readonly<WorkerExecutionContextFact>, ModuleOperationRequirementError> {
    const lease = yield* readActiveExecutionLease();
    const { ownerRegistration, registration } = lease.input;
    if (
      !isOutboxWorkerRegistration(registration) ||
      !isVerifiedOutboxWorkerHandlerContext(context) ||
      !lease.matchesWorker(context) ||
      ownerRegistration === undefined
    ) {
      return yield* unavailable();
    }
    const registered = yield* Effect.try({
      catch: unavailable,
      try: () => getVerticalRuntimeOutboxWorkers(ownerRegistration).some((candidate) => candidate === registration),
    });
    if (!registered) {
      return yield* unavailable();
    }
    const catalog = yield* lease.input.loadCatalog;
    const owner = yield* readBoundOperationOwner(registration, ownerRegistration);
    if (owner === undefined) {
      return yield* unavailable();
    }
    yield* validateOwnerContractProjection(owner, catalog);
    if (!lease.matchesWorker(context)) {
      return yield* unavailable();
    }
    return Object.freeze({
      compositionRevision: lease.input.revision,
      consumerEntrypointKey: registration.descriptor.entrypoint.entrypointKey,
      consumerModuleKey: registration.descriptor.consumerModuleKey,
      producerModuleKey: registration.descriptor.producerModuleKey,
      tenantId: context.tenantId,
      topic: registration.descriptor.topic,
      workerKey: registration.descriptor.workerKey,
    });
  },
);

export interface WorkerModuleOperationRequirementFact {
  readonly compositionRevision: string;
  readonly consumerEntrypointKey: string;
  readonly kind: 'worker';
  readonly providerAppId: string;
  readonly providerEntrypointKey: string;
  readonly providerModuleId: string;
  readonly providerSchemaVersion: string;
  readonly requirementKey: string;
  readonly tenantId: string;
  readonly workerKey: string;
}

/** Native claim execution fact only; no worker receiving schema version or provider authority is invented. */
export const readWorkerModuleOperationRequirement = Effect.fn('ModuleOperation.readWorkerRequirement')(
  function* readWorkerModuleOperationRequirement(
    requirementKey: string,
    context: OutboxWorkerHandlerContext,
  ): Effect.fn.Return<Readonly<WorkerModuleOperationRequirementFact>, ModuleOperationRequirementError> {
    const lease = yield* readActiveExecutionLease();
    const { registration } = lease.input;
    if (
      !isOutboxWorkerRegistration(registration) ||
      !isVerifiedOutboxWorkerHandlerContext(context) ||
      !lease.matchesWorker(context)
    ) {
      return yield* unavailable();
    }
    const resolved = yield* resolveExecutingRequirement(lease, requirementKey);
    const owner = yield* readBoundOperationOwner(registration, resolved.ownerRegistration);
    if (owner === undefined) {
      return yield* unavailable();
    }
    yield* validateOwnerContractProjection(owner, resolved.catalog);
    if (!lease.matchesWorker(context)) {
      return yield* unavailable();
    }
    return Object.freeze({
      compositionRevision: lease.input.revision,
      consumerEntrypointKey: registration.descriptor.entrypoint.entrypointKey,
      kind: 'worker' as const,
      providerAppId: resolved.providerAppId,
      providerEntrypointKey: resolved.requirement.provider.entrypointKey,
      providerModuleId: resolved.requirement.provider.moduleId,
      providerSchemaVersion: resolved.requirement.provider.schemaVersion,
      requirementKey: resolved.requirement.key,
      tenantId: context.tenantId,
      workerKey: registration.descriptor.workerKey,
    });
  },
);

/** Only the five actual Shell definitions may be bound by its trusted runtime constructor. */
export interface ShellSystemReadRegistrations {
  readonly composition: AnyReadRegistration;
  readonly moduleTarget: AnyReadRegistration;
  readonly resourceDetail: AnyReadRegistration;
  readonly search: AnyReadRegistration;
  readonly tenantModuleTarget: AnyReadRegistration;
}

export const captureShellSystemReadRegistrations = (
  registrations: ShellSystemReadRegistrations | undefined,
): Readonly<ShellSystemReadRegistrations> | undefined => {
  if (registrations === undefined || Object.keys(registrations).length !== 5) {
    return undefined;
  }
  const { composition, moduleTarget, resourceDetail, search, tenantModuleTarget } = registrations;
  // OntOS Search is the `{ run }` read of schema version 2; the other system reads are version 1.
  const definitions = [
    [composition, 'core.shell.composition', 'api', '1'],
    [moduleTarget, 'core.shell.module-target', 'api', '1'],
    [resourceDetail, 'core.shell.resource-detail-timeline', 'api', '1'],
    [search, 'core.shell.search', 'search', '2'],
    [tenantModuleTarget, 'core.shell.tenant-module-target', 'api', '1'],
  ] as const;
  if (
    definitions.some(
      ([read, key, role, schemaVersion]) =>
        !isReadRegistration(read) ||
        read.descriptor.owningModuleKey !== 'core.shell' ||
        read.descriptor.readKey !== key ||
        read.descriptor.schemaVersion !== schemaVersion ||
        read.descriptor.entrypoint.moduleKey !== 'core.shell' ||
        read.descriptor.entrypoint.entrypointKey !== key ||
        read.descriptor.entrypoint.scope !== 'system' ||
        read.descriptor.entrypoint.access !== 'read' ||
        read.descriptor.entrypoint.role !== role,
    )
  ) {
    return undefined;
  }
  return Object.freeze({ composition, moduleTarget, resourceDetail, search, tenantModuleTarget });
};

export const isBoundShellSystemRead = (
  registration: ModuleOperationRegistration,
  definitions: Readonly<ShellSystemReadRegistrations> | undefined,
): boolean =>
  definitions !== undefined &&
  isReadRegistration(registration) &&
  (registration === definitions.composition ||
    registration === definitions.moduleTarget ||
    registration === definitions.resourceDetail ||
    registration === definitions.search ||
    registration === definitions.tenantModuleTarget);

interface ModuleOperationAdmission {
  readonly catalog?: InstalledModuleCatalog;
  readonly revision: string;
}
/** Reads the existing authority itself; callers never supply a supposedly trusted {R,catalog} pair. */
export const loadModuleOperationAdmission = Effect.fn('ModuleOperation.loadAdmission')(function* loadAdmission(
  authority: ActiveApplicationCompositionServiceContract,
  expectedDeployment: typeof OntosDeploymentIdentitySchema.Type,
  registration: ModuleOperationRegistration,
  principal: TrustedPrincipalContext,
  hostRegistration?: VerticalRuntimeRegistration,
  shellSystemReads?: Readonly<ShellSystemReadRegistrations>,
): Effect.fn.Return<ModuleOperationAdmission, ModuleOperationRequirementError> {
  const { catalog: checkedCatalog, snapshot } = yield* loadCheckedActiveApplicationComposition(authority).pipe(
    Effect.mapError(unavailable),
  );
  const shellSystemRead = isBoundShellSystemRead(registration, shellSystemReads);
  if (shellSystemRead && hostRegistration !== undefined) {
    return yield* unavailable();
  }
  const genuineCore = isGenuineCoreOperation(registration) || shellSystemRead;
  const host =
    genuineCore && hostRegistration !== undefined
      ? yield* Effect.try({ catch: unavailable, try: () => extractVerticalRuntimeSafeDescriptors(hostRegistration) })
      : undefined;
  const hostModuleId = host?.moduleId ?? registration.descriptor.entrypoint.moduleKey;
  const selected = snapshot.composition.modules.find(
    ({ deployment, moduleId }) =>
      moduleId === hostModuleId &&
      deployment.appId === expectedDeployment.appId &&
      deployment.buildMarker === expectedDeployment.buildMarker,
  );
  const shell = snapshot.composition.shell.deployment;
  const selectedCore =
    genuineCore &&
    host === undefined &&
    shell.appId === expectedDeployment.appId &&
    shell.buildMarker === expectedDeployment.buildMarker;
  const requestedRevision = readVerifiedGatewayCompositionRevision(principal);
  if (
    (selected === undefined && !selectedCore) ||
    (shellSystemRead && !selectedCore) ||
    (requestedRevision !== undefined && requestedRevision !== snapshot.composition.revision)
  ) {
    return yield* unavailable();
  }
  if (selectedCore) {
    return Object.freeze({ revision: snapshot.composition.revision });
  }
  const catalog = checkedCatalog;
  if (genuineCore) {
    if (host === undefined) {
      return yield* unavailable();
    }
    yield* validateOwnerContractProjection(host, catalog);
    return Object.freeze({ revision: snapshot.composition.revision });
  }
  return Object.freeze({ catalog, revision: snapshot.composition.revision });
});

export const validateBoundOperationOwner = Effect.fn('ModuleOperation.validateBoundOwner')(function* validateBoundOwner(
  registration: ModuleOperationRegistration,
  catalog: InstalledModuleCatalog,
  ownerRegistration?: VerticalRuntimeRegistration,
) {
  if (yield* isGenuineCoreOutboxWorker(registration)) {
    return ownerRegistration === undefined ? yield* Effect.void : yield* unavailable();
  }
  const owner = yield* readBoundOperationOwner(registration, ownerRegistration);
  return owner === undefined ? yield* Effect.void : yield* validateOwnerContractProjection(owner, catalog);
});

export const operationIntrinsicDependencies = Effect.fn('ModuleOperation.intrinsicDependencies')(
  function* intrinsicDependencies(registration: ModuleOperationRegistration, catalog: InstalledModuleCatalog) {
    const { moduleKey } = registration.descriptor.entrypoint;
    if (yield* isGenuineCoreOutboxWorker(registration)) {
      return new Map([[moduleKey, []]]);
    }
    const keys = yield* tenantModuleIntrinsicDependencyClosure(catalog, moduleKey).pipe(Effect.mapError(unavailable));
    return new Map([[moduleKey, keys]]);
  },
);

export const operationCatalogLoader = (
  authority: ActiveApplicationCompositionServiceContract | undefined,
  revision: string,
) =>
  authority === undefined
    ? Effect.fail(unavailable())
    : loadInstalledModuleCatalogForRevision(authority, revision).pipe(Effect.mapError(unavailable));

/** Unattested nested infrastructure cannot borrow an ancestor business operation. */
export const withoutModuleOperationExecution = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
) => effect.pipe(Effect.updateService(ModuleOperationExecution, () => Option.none()));

interface OperationRuntimeBinding {
  readonly applicationComposition?: ActiveApplicationCompositionServiceContract | undefined;
  readonly expectedDeployment?: typeof OntosDeploymentIdentitySchema.Type | undefined;
  readonly ownerRegistration?: VerticalRuntimeRegistration | undefined;
  readonly shellSystemReads?: Readonly<ShellSystemReadRegistrations> | undefined;
}
interface OperationIntrinsicState {
  readonly earlyCompositionRevision?: string;
  readonly intrinsicDependencies: ReadonlyMap<string, readonly string[]>;
}
/** One intrinsic expansion before the existing state batch; unknown metadata never means empty. */
export const prepareOperationIntrinsicState = Effect.fn('ModuleOperation.prepareIntrinsicState')(
  function* prepareIntrinsicState(
    registration: ModuleOperationRegistration,
    principal: TrustedPrincipalContext,
    binding: OperationRuntimeBinding,
  ): Effect.fn.Return<OperationIntrinsicState, ModuleOperationRequirementError> {
    const empty = { intrinsicDependencies: new Map<string, readonly string[]>() };
    if (isGenuineCoreOperation(registration)) {
      return empty;
    }
    if (isBoundShellSystemRead(registration, binding.shellSystemReads)) {
      if (
        binding.applicationComposition === undefined ||
        binding.expectedDeployment === undefined ||
        binding.ownerRegistration !== undefined
      ) {
        return yield* unavailable();
      }
      return empty;
    }
    const owner = yield* readBoundOperationOwner(registration, binding.ownerRegistration);
    if (owner !== undefined && (owner.requirements?.intrinsic.length ?? 0) === 0) {
      return empty;
    }
    if (binding.applicationComposition === undefined || binding.expectedDeployment === undefined) {
      return yield* unavailable();
    }
    const admission = yield* loadModuleOperationAdmission(
      binding.applicationComposition,
      binding.expectedDeployment,
      registration,
      principal,
    );
    if (admission.catalog === undefined) {
      return yield* unavailable();
    }
    yield* validateBoundOperationOwner(registration, admission.catalog, binding.ownerRegistration);
    const intrinsicDependencies = yield* operationIntrinsicDependencies(registration, admission.catalog);
    return { earlyCompositionRevision: admission.revision, intrinsicDependencies };
  },
);
