import { readNativeOutboxClaim } from './native-claim.ts';
import type { OutboxClaim } from './repository.ts';
import { Context, Effect, Option, Schema } from 'effect';

import type { ActiveApplicationCompositionServiceContract } from '../modules/active-application-composition.ts';
import {
  loadActiveApplicationComposition,
  validateActiveApplicationCompositionSnapshot,
} from '../modules/active-application-composition.ts';
import { buildApplicationCompositionCatalog } from '../modules/application-composition-catalog.ts';
import type { OntosDeploymentIdentitySchema } from '../modules/manifest.ts';
import {
  operationCatalogLoader,
  operationIntrinsicDependencies,
  isGenuineCoreOutboxWorker,
  validateBoundOperationOwner,
  withModuleOperationExecution,
  withoutModuleOperationExecution,
} from '../modules/module-operation-execution.ts';
import { ModuleOperationRequirementError } from '../modules/module-operation-requirement-error.ts';
import type { VerticalRuntimeRegistration } from '../modules/runtime-registration.ts';
import { isVerifiedOutboxWorkerHandlerContext } from './definition.ts';
import type { AnyOutboxWorkerRegistration, OutboxWorkerHandlerContext } from './definition.ts';

interface WorkerBindingInput {
  readonly authority: ActiveApplicationCompositionServiceContract;
  readonly expectedDeployment: typeof OntosDeploymentIdentitySchema.Type;
  readonly ownerRegistration?: VerticalRuntimeRegistration | undefined;
  readonly registrations: readonly AnyOutboxWorkerRegistration[];
}
interface WorkerBindingMint {
  readonly purpose: 'worker-runtime-binding';
}
const mint: WorkerBindingMint = Object.freeze({ purpose: 'worker-runtime-binding' });
class WorkerBinding {
  #active: boolean;
  readonly input: WorkerBindingInput;
  constructor(input: WorkerBindingInput, token: WorkerBindingMint) {
    this.#active = token === mint;
    this.input = Object.freeze({
      ...input,
      expectedDeployment: Object.freeze({ ...input.expectedDeployment }),
      registrations: Object.freeze([...input.registrations]),
    });
    Object.freeze(this);
  }
  static owns(value: WorkerBinding): boolean {
    return #active in value;
  }
  get active(): boolean {
    return this.#active;
  }
  close(): void {
    this.#active = false;
  }
}
Object.freeze(WorkerBinding.prototype);
Object.freeze(WorkerBinding);
const BindingSchema = Schema.instanceOf(WorkerBinding).check(
  Schema.makeFilter((value) => (WorkerBinding.owns(value) ? undefined : 'Expected a genuine worker binding')),
);
const decodeCurrentBinding = Schema.decodeUnknownEffect(Schema.Option(BindingSchema));
const CurrentWorkerBinding = Context.Reference<Option.Option<WorkerBinding>>(
  '@app/core-runtime/outbox/WorkerRuntimeBinding',
  { defaultValue: () => Option.none() },
);
const unavailable = (cause?: unknown) => {
  const error = new ModuleOperationRequirementError({
    code: 'module_operation_requirement_unavailable',
    reason: 'The native worker claim has no current verified receiving authority',
  });
  if (cause !== undefined) {
    Object.defineProperty(error, 'cause', { configurable: true, value: cause });
  }
  return error;
};

/** Bound only by the existing genuine process constructor, never RunCycle caller fields. */
export const withWorkerRuntimeBinding = <Value, Failure, Requirements>(
  input: WorkerBindingInput,
  effect: Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.suspend(() => {
    const binding = new WorkerBinding(input, mint);
    return effect.pipe(
      Effect.updateService(CurrentWorkerBinding, () => Option.some(binding)),
      Effect.ensuring(Effect.sync(() => binding.close())),
    );
  });

export const prepareNativeOutboxClaimAdmission = Effect.fn('Outbox.prepareNativeClaimAdmission')(
  function* prepareNativeClaimAdmission(registrations: readonly AnyOutboxWorkerRegistration[], revision: string) {
    const selected = yield* decodeCurrentBinding(yield* CurrentWorkerBinding).pipe(Effect.mapError(unavailable));
    const registered = Option.isSome(selected)
      ? new Set(selected.value.input.registrations)
      : new Set<AnyOutboxWorkerRegistration>();
    if (
      Option.isNone(selected) ||
      !selected.value.active ||
      registrations.some((registration) => !registered.has(registration))
    ) {
      return yield* unavailable();
    }
    const binding = selected.value;
    const loadCatalog = operationCatalogLoader(binding.input.authority, revision);
    const snapshot = yield* loadActiveApplicationComposition(binding.input.authority).pipe(
      Effect.mapError(unavailable),
    );
    if (!binding.active || snapshot.composition.revision !== revision) {
      return yield* unavailable();
    }
    const catalog = yield* buildApplicationCompositionCatalog(snapshot.composition).pipe(Effect.mapError(unavailable));
    const intrinsic = new Map<string, readonly string[]>();
    yield* Effect.forEach(
      registrations,
      Effect.fn('Outbox.validateNativeRegistration')(function* validateNativeRegistration(registration) {
        const { consumerModuleKey } = registration.descriptor;
        const coreWorker = yield* isGenuineCoreOutboxWorker(registration);
        if (!coreWorker && registration.descriptor.entrypoint.scope === 'system') {
          return yield* unavailable();
        }
        const owner = coreWorker ? snapshot.composition.shell : catalog.getByModuleId(consumerModuleKey);
        if (
          owner === undefined ||
          owner.deployment.appId !== binding.input.expectedDeployment.appId ||
          owner.deployment.buildMarker !== binding.input.expectedDeployment.buildMarker
        ) {
          return yield* unavailable();
        }
        yield* validateBoundOperationOwner(registration, catalog, binding.input.ownerRegistration);
        // The closure belongs to the module, so every worker of one owner shares it.
        if (!intrinsic.has(consumerModuleKey)) {
          const dependencies = yield* operationIntrinsicDependencies(registration, catalog);
          intrinsic.set(consumerModuleKey, dependencies.get(consumerModuleKey) ?? []);
        }
        return yield* Effect.void;
      }),
      { concurrency: 1, discard: true },
    );
    yield* validateActiveApplicationCompositionSnapshot(snapshot).pipe(Effect.mapError(unavailable));
    if (!binding.active) {
      return yield* unavailable();
    }
    return Object.freeze({ binding, intrinsic, loadCatalog, revision });
  },
);
export type NativeAdmission = Effect.Success<ReturnType<typeof prepareNativeOutboxClaimAdmission>>;
export const nativeOutboxClaimRevision = (
  claim: OutboxClaim,
  registration: AnyOutboxWorkerRegistration,
): string | undefined => {
  const trusted = readNativeOutboxClaim(claim);
  return trusted?.registration === registration && trusted.admission.binding.active
    ? trusted.admission.revision
    : undefined;
};
const contextMatchesNativeClaim = (
  context: OutboxWorkerHandlerContext,
  claim: OutboxClaim,
  revision: string,
): boolean =>
  isVerifiedOutboxWorkerHandlerContext(context) &&
  context.compositionRevision === revision &&
  context.tenantId === claim.tenantId &&
  context.claimId === claim.claimId &&
  context.deliveryId === claim.deliveryId &&
  context.messageId === claim.messageId &&
  context.domainEventId === claim.domainEventId &&
  context.consumerModuleKey === claim.consumerModuleKey &&
  context.producerModuleKey === claim.producerModuleKey &&
  context.topic === claim.topic &&
  context.workerKey === claim.workerKey &&
  context.attemptNumber === claim.attemptNumber &&
  context.tenantSequenceNo === claim.tenantSequenceNo &&
  context.originatorInvocationId === claim.originatorInvocationId &&
  context.actorPrincipalId === claim.actorPrincipalId &&
  context.correlationId === claim.correlationId;

const contextMatchesRegistration = (
  context: OutboxWorkerHandlerContext,
  registration: AnyOutboxWorkerRegistration,
): boolean =>
  context.consumerModuleKey === registration.descriptor.consumerModuleKey &&
  context.producerModuleKey === registration.descriptor.producerModuleKey &&
  context.topic === registration.descriptor.topic &&
  context.workerKey === registration.descriptor.workerKey &&
  context.legalEntityScope === (registration.descriptor.legalEntityScope ?? 'required');

export const withNativeOutboxClaimExecution = <Value, Failure, Requirements>(
  claim: OutboxClaim,
  registration: AnyOutboxWorkerRegistration,
  context: OutboxWorkerHandlerContext,
  effect: Effect.Effect<Value, Failure, Requirements>,
) =>
  Effect.suspend(() => {
    const trusted = readNativeOutboxClaim(claim);
    if (trusted === undefined || trusted.registration !== registration || !trusted.admission.binding.active) {
      return withoutModuleOperationExecution(effect);
    }
    const isCurrent = () => {
      const current = readNativeOutboxClaim(claim);
      return (
        current === trusted &&
        current.registration === registration &&
        current.admission.binding.active &&
        contextMatchesNativeClaim(context, claim, current.admission.revision) &&
        contextMatchesRegistration(context, registration)
      );
    };
    if (!isCurrent()) {
      return withoutModuleOperationExecution(effect);
    }
    return withModuleOperationExecution(
      {
        loadCatalog: trusted.admission.loadCatalog,
        ownerRegistration: trusted.admission.binding.input.ownerRegistration,
        phase: 'execution',
        registration,
        revision: trusted.admission.revision,
        scope: { tenantId: claim.tenantId },
        workerExecution: { context, isCurrent },
      },
      effect,
    );
  });

export { attestNativeOutboxClaim } from './native-claim.ts';
