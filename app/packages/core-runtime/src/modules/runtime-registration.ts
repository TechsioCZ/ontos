import { Predicate, Result, Schema } from 'effect';
import type { Effect } from 'effect';

import type {
  AccessActorInput,
  AccessDeclarationInput,
  AccessFieldGroupInput,
  AccessWorkloadInput,
} from '../authorization/access-declaration.ts';
import type { AnyActionRegistration } from '../actions/definition.ts';
import type { AnyOutboxWorkerRegistration } from '../outbox/definition.ts';
import { validateOutboxWorkerRegistrations } from '../outbox/definition.ts';
import { outboxDeliveryContractOf } from '../outbox/delivery-contract.ts';
import type { AnyReadRegistration } from '../reads/definition.ts';
import { getReadCalls, isReadRegistration } from '../reads/definition.ts';
import { declaredCallsIssues } from './module-dependency-contracts.ts';
import { OntosRegisteredWorkloadCallsSchema } from './registered-workload-calls.ts';
import type { OntosRegisteredWorkloadCall } from './registered-workload-calls.ts';
import type {
  OntosActionContract,
  OntosManifestActionValue,
  OntosModuleId,
  OntosRuntimeManifestInput,
  OntosOutboxSubscriptionContract,
  OntosOperationContract,
  OntosModuleRequirements,
  OutboxDeliveryContract,
} from './manifest.ts';
import {
  OntosActionContractSchema,
  OntosOutboxSubscriptionContractSchema,
  copyOntosModuleRequirements,
  projectOntosModuleOperationContracts,
} from './manifest.ts';
import { ownerContractProjection } from './owner-contract-projection.ts';
import type { OntosShellContributions } from './shell-contribution.ts';

const runtimeRegistrationBrand: unique symbol = Symbol('@app/core-runtime/modules/runtime-registration');

interface PrivateVerticalRuntimeParts {
  readonly actions: readonly OntosManifestActionValue[];
  readonly entrypoints: VerticalRuntimeEntrypointBindings;
  readonly operationContracts: readonly OntosOperationContract[];
  readonly outboxWorkers: readonly AnyOutboxWorkerRegistration[];
  readonly reads: readonly AnyReadRegistration[];
  readonly requirements?: OntosModuleRequirements;
  readonly shellContributions: OntosShellContributions;
}

interface PrivateVerticalRuntime extends PrivateVerticalRuntimeParts {
  /** Projected once when the registration is defined: a registration never changes, and every owner call compares it. */
  readonly contractProjection: string;
  /** Copied once when the registration is defined: a registration never changes, and every owner call reads them. */
  readonly safeDescriptors: VerticalRuntimeSafeDescriptors;
}

export interface VerticalRuntimeRegistration<ModuleId extends string = string> {
  readonly moduleId: ModuleId;
  readonly [runtimeRegistrationBrand]: true;
}

class VerticalRuntimeRegistrationValue<ModuleId extends string> implements VerticalRuntimeRegistration<ModuleId> {
  readonly #runtime: PrivateVerticalRuntime;
  readonly [runtimeRegistrationBrand] = true as const;
  readonly moduleId: ModuleId;

  constructor(moduleId: ModuleId, runtime: PrivateVerticalRuntime) {
    this.#runtime = runtime;
    this.moduleId = moduleId;
    Object.freeze(this);
  }

  static runtimeOf(registration: VerticalRuntimeRegistration): PrivateVerticalRuntime | undefined {
    return #runtime in registration ? registration.#runtime : undefined;
  }
}

const VerticalRuntimeRegistrationInvariantError = Schema.TaggedError<Error>()(
  'VerticalRuntimeRegistrationInvariantError',
  { message: Schema.String },
);

const failRuntimeRegistration = (message: string): never => {
  throw new VerticalRuntimeRegistrationInvariantError({ message });
};

export interface VerticalRuntimeRegistrationInput<
  Manifest extends OntosRuntimeManifestInput = OntosRuntimeManifestInput,
> {
  readonly actions: readonly OntosManifestActionValue[];
  readonly entrypoints?: VerticalRuntimeEntrypointBindings;
  readonly manifest: Manifest;
  readonly outboxWorkers: readonly AnyOutboxWorkerRegistration[];
  readonly reads?: readonly AnyReadRegistration[];
}

type EntrypointImportBoundary = Parameters<typeof Effect.promise<object>>[0];
export type VerticalRuntimeEntrypointThunk = () => ReturnType<EntrypointImportBoundary>;

export interface VerticalRuntimeEntrypointBindings {
  readonly api: Readonly<Record<string, VerticalRuntimeEntrypointThunk>>;
  readonly components: Readonly<Record<string, VerticalRuntimeEntrypointThunk>>;
  readonly pages: Readonly<Record<string, VerticalRuntimeEntrypointThunk>>;
  readonly reports: Readonly<Record<string, VerticalRuntimeEntrypointThunk>>;
  readonly search: Readonly<Record<string, VerticalRuntimeEntrypointThunk>>;
}

const emptyEntrypoints = (): VerticalRuntimeEntrypointBindings => ({
  api: {},
  components: {},
  pages: {},
  reports: {},
  search: {},
});

const assertUnique = (values: readonly string[], label: string): void => {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      failRuntimeRegistration(`duplicate ${label} ${value}`);
    }
    seen.add(value);
  }
};

const validateRuntimeActions = (input: VerticalRuntimeRegistrationInput): void => {
  const allowed = new Set(['actions', 'entrypoints', 'manifest', 'outboxWorkers', 'reads']);
  for (const key of Reflect.ownKeys(input)) {
    if (!Predicate.isString(key) || !allowed.has(key)) {
      failRuntimeRegistration(`runtime registration contains unsupported field ${String(key)}`);
    }
  }
  const manifestActions = new Set(input.manifest.publicSurface.actions);
  assertUnique(
    input.actions.map(({ descriptor }) => descriptor.actionKey),
    'runtime Action',
  );
  for (const action of input.actions) {
    if (action.descriptor.owningModuleKey !== input.manifest.module.id) {
      failRuntimeRegistration('runtime Action owner must match the manifest module ID');
    }
    if (!manifestActions.has(action)) {
      failRuntimeRegistration('runtime Action must be the same value published by the manifest');
    }
  }
};

/** Registered-workload calls are backend authority metadata, decoded before declared Reads are validated. */
const registeredWorkloadCallsOf = (manifest: OntosRuntimeManifestInput): readonly OntosRegisteredWorkloadCall[] => {
  const declared = manifest.registeredWorkloadCalls;
  if (declared === undefined) {
    return [];
  }
  const decoded = Schema.decodeUnknownResult(OntosRegisteredWorkloadCallsSchema, { onExcessProperty: 'error' })(
    declared,
  );
  return Result.isSuccess(decoded)
    ? decoded.success
    : failRuntimeRegistration('manifest registeredWorkloadCalls must be valid registered-workload calls');
};

/** Every call a `{ run }` read declares must be covered by this module's manifest (`declaredCallsIssues`). */
const validateRuntimeReadCalls = (input: VerticalRuntimeRegistrationInput, reads: readonly AnyReadRegistration[]) => {
  const registeredWorkloadCalls = registeredWorkloadCallsOf(input.manifest);
  for (const read of reads) {
    const calls = getReadCalls(read);
    if (Object.keys(calls).length > 0) {
      const [issue] = declaredCallsIssues({
        calls,
        consumerEntrypointKey: read.descriptor.entrypoint.entrypointKey,
        consumerKind: 'read',
        registeredWorkloadCalls,
        requirements: input.manifest.requirements,
      });
      if (issue !== undefined) {
        failRuntimeRegistration(`runtime Read ${read.descriptor.readKey}: ${issue}`);
      }
    }
  }
};

const validateRuntimeOperationContracts = (
  input: VerticalRuntimeRegistrationInput,
  workers: readonly AnyOutboxWorkerRegistration[],
): readonly OntosOperationContract[] => {
  const reads = input.reads ?? [];
  for (const read of reads) {
    if (!isReadRegistration(read) || read.descriptor.owningModuleKey !== input.manifest.module.id) {
      failRuntimeRegistration('runtime Reads must be genuine owner-local defineRead values');
    }
  }
  const registrations = [...input.actions, ...reads, ...workers];
  const entrypointKeys = registrations.map((registration) => registration.descriptor.entrypoint.entrypointKey);
  assertUnique(entrypointKeys, 'runtime operation entrypoint');
  const entrypoints = new Set(entrypointKeys);
  for (const requirement of input.manifest.requirements?.operations ?? []) {
    if (!entrypoints.has(requirement.entrypointKey)) {
      failRuntimeRegistration('operation requirement must bind an actual registered Action, Read, or Worker');
    }
  }
  validateRuntimeReadCalls(input, reads);
  const operationRegistrations = new Set([...input.actions, ...reads]);
  for (const binding of input.manifest.publicSurface.operationContracts ?? []) {
    if (!operationRegistrations.has(binding.registration)) {
      failRuntimeRegistration('public operation contract must bind the same private runtime registration value');
    }
  }
  return projectOntosModuleOperationContracts(input.manifest);
};

const validateRuntimeEntrypoints = (entrypoints: VerticalRuntimeEntrypointBindings): void => {
  const entrypointCategories = new Set(['api', 'components', 'pages', 'reports', 'search']);
  for (const key of Reflect.ownKeys(entrypoints)) {
    if (!Predicate.isString(key) || !entrypointCategories.has(key)) {
      failRuntimeRegistration(`runtime entrypoints contain unsupported field ${String(key)}`);
    }
  }
  for (const [category, bindings] of Object.entries(entrypoints)) {
    if (Object.values(bindings).some((value) => !Predicate.isFunction(value))) {
      failRuntimeRegistration(`runtime ${category} entrypoints must be lazy thunks`);
    }
  }
};

export interface VerticalRuntimeSafeDescriptors {
  readonly actions: readonly OntosActionContract[];
  readonly moduleId: OntosModuleId;
  readonly operationContracts: readonly OntosOperationContract[];
  readonly outboxSubscriptions: readonly OntosOutboxSubscriptionContract[];
  readonly requirements?: OntosModuleRequirements;
  readonly shellContributions: OntosShellContributions;
}

/**
 * The three access carriers an Action descriptor may hold. They are not exclusive: a dual protected
 * Action carries `accessDeclaration` beside `accessWorkload` (O67-Q4, O72), and field groups ride the
 * record a declaration already decides (O58), so `accessFieldGroups` requires a declaration and
 * `accessWorkload` alone is the workload-only carrier (O59, O73).
 */
interface ActionAccessCarriers {
  readonly accessActor?: AccessActorInput;
  readonly accessDeclaration?: AccessDeclarationInput;
  readonly accessFieldGroups?: readonly AccessFieldGroupInput[];
  readonly accessWorkload?: AccessWorkloadInput;
}

/** Only the carriers the descriptor really declares are copied; a protected Action always has one (O62). */
const withAccessCarriers = <Contract extends object>(
  descriptor: AnyActionRegistration['descriptor'],
  contract: Contract,
): Contract & ActionAccessCarriers => {
  const declared: {
    -readonly [Key in keyof ActionAccessCarriers]: ActionAccessCarriers[Key];
  } = {};
  if (descriptor.accessDeclaration !== undefined) {
    declared.accessDeclaration = descriptor.accessDeclaration;
  }
  if (descriptor.accessFieldGroups !== undefined) {
    declared.accessFieldGroups = descriptor.accessFieldGroups;
  }
  if (descriptor.accessWorkload !== undefined) {
    declared.accessWorkload = descriptor.accessWorkload;
  }
  if (descriptor.accessActor !== undefined) {
    declared.accessActor = descriptor.accessActor;
  }
  return { ...contract, ...declared };
};

const copyVerticalRuntimeSafeDescriptors = (
  moduleId: OntosModuleId,
  runtime: PrivateVerticalRuntimeParts,
): VerticalRuntimeSafeDescriptors => {
  const descriptors: VerticalRuntimeSafeDescriptors = {
    actions: Object.freeze(
      runtime.actions
        .map(({ descriptor }) => {
          const contract = {
            actionKey: descriptor.actionKey,
            auditProfile: descriptor.auditProfile,
            entrypoint: descriptor.entrypoint,
            idempotency: descriptor.idempotency,
            legalEntityScope: descriptor.legalEntityScope,
            owningModuleId: descriptor.owningModuleKey,
            schemaVersion: descriptor.schemaVersion,
          };
          return Object.freeze(
            Result.getOrThrow(Schema.decodeResult(OntosActionContractSchema)(withAccessCarriers(descriptor, contract))),
          );
        })
        .toSorted((left, right) => left.actionKey.localeCompare(right.actionKey)),
    ),
    moduleId,
    operationContracts: runtime.operationContracts,
    outboxSubscriptions: Object.freeze(
      runtime.outboxWorkers
        .map(({ descriptor }) => {
          const decoded = Result.getOrThrow(
            Schema.decodeUnknownResult(OntosOutboxSubscriptionContractSchema)({
              consumerModuleKey: descriptor.consumerModuleKey,
              entrypoint: descriptor.entrypoint,
              producerModuleKey: descriptor.producerModuleKey,
              topic: descriptor.topic,
              workerKey: descriptor.workerKey,
            }),
          );
          return Object.freeze({
            ...decoded,
            entrypoint: Object.freeze({
              ...decoded.entrypoint,
              authorization: Object.freeze(decoded.entrypoint.authorization),
            }),
          });
        })
        .toSorted((left, right) => left.workerKey.localeCompare(right.workerKey)),
    ),
    shellContributions: runtime.shellContributions,
  };
  if (runtime.requirements !== undefined) {
    Object.assign(descriptors, { requirements: runtime.requirements });
  }
  return Object.freeze(descriptors);
};

export const defineVerticalRuntimeRegistration = <const Manifest extends OntosRuntimeManifestInput>(
  input: VerticalRuntimeRegistrationInput<Manifest>,
): VerticalRuntimeRegistration<Manifest['module']['id']> => {
  validateRuntimeActions(input);
  const workers = validateOutboxWorkerRegistrations(input.outboxWorkers);
  for (const worker of workers) {
    if (
      worker.descriptor.consumerModuleKey !== input.manifest.module.id ||
      worker.descriptor.entrypoint.scope !== 'tenant'
    ) {
      failRuntimeRegistration('runtime Outbox Workers must be tenant-scoped and owned by the manifest module ID');
    }
  }
  const entrypoints = input.entrypoints ?? emptyEntrypoints();
  validateRuntimeEntrypoints(entrypoints);
  const operationContracts = validateRuntimeOperationContracts(input, workers);
  const runtime: PrivateVerticalRuntimeParts = {
    actions: Object.freeze([...input.actions]),
    entrypoints: Object.freeze({
      api: Object.freeze({ ...entrypoints.api }),
      components: Object.freeze({ ...entrypoints.components }),
      pages: Object.freeze({ ...entrypoints.pages }),
      reports: Object.freeze({ ...entrypoints.reports }),
      search: Object.freeze({ ...entrypoints.search }),
    }),
    operationContracts,
    outboxWorkers: workers,
    reads: Object.freeze([...(input.reads ?? [])]),
    shellContributions: input.manifest.publicSurface.shellContributions,
  };
  if (input.manifest.requirements !== undefined) {
    Object.assign(runtime, { requirements: copyOntosModuleRequirements(input.manifest.requirements) });
  }
  return new VerticalRuntimeRegistrationValue(
    input.manifest.module.id,
    Object.freeze({
      ...runtime,
      contractProjection: Result.getOrThrow(ownerContractProjection(runtime.requirements, runtime.operationContracts)),
      safeDescriptors: copyVerticalRuntimeSafeDescriptors(input.manifest.module.id, runtime),
    }),
  );
};

const requirePrivateRuntime = (registration: VerticalRuntimeRegistration): PrivateVerticalRuntime => {
  const value = VerticalRuntimeRegistrationValue.runtimeOf(registration);
  if (value === undefined || !registration[runtimeRegistrationBrand]) {
    return failRuntimeRegistration('invalid Vertical Runtime Registration');
  }
  return value;
};

/** Owner-local runtime seam; executable values never appear on the registration object. */
export const getVerticalRuntimeActions = (
  registration: VerticalRuntimeRegistration,
): readonly OntosManifestActionValue[] => requirePrivateRuntime(registration).actions;

/** Owner-local runtime seam; executable values never appear on the registration object. */
export const getVerticalRuntimeOutboxWorkers = (
  registration: VerticalRuntimeRegistration,
): readonly AnyOutboxWorkerRegistration[] => requirePrivateRuntime(registration).outboxWorkers;

/** Core-private runtime membership check; never published through the package index. */
export const getVerticalRuntimeReads = (registration: VerticalRuntimeRegistration): readonly AnyReadRegistration[] =>
  requirePrivateRuntime(registration).reads;

/** The canonical projection of the contract this registration declares (`ownerContractProjection`). */
export const getVerticalRuntimeContractProjection = (registration: VerticalRuntimeRegistration): string =>
  requirePrivateRuntime(registration).contractProjection;

/** Owner-local runtime seam; lazy executable values never appear on the registration object. */
export const getVerticalRuntimeEntrypoints = (
  registration: VerticalRuntimeRegistration,
): VerticalRuntimeEntrypointBindings => requirePrivateRuntime(registration).entrypoints;

/**
 * Build-tool seam: each worker's delivery contract (payload schema fingerprint and attempt budget), computed on
 * demand so that loading a module never derives JSON Schemas.
 */
export const extractOutboxDeliveryContracts = (
  registration: VerticalRuntimeRegistration,
): readonly OutboxDeliveryContract[] =>
  Object.freeze(
    requirePrivateRuntime(registration)
      .outboxWorkers.map(({ descriptor }) => outboxDeliveryContractOf(descriptor))
      .toSorted((left, right) => left.workerKey.localeCompare(right.workerKey)),
  );

/**
 * Build-tool seam. Returns copied, frozen data and never returns a handler or Schema value: the descriptors the
 * registration copied when it was defined, the same frozen value for every call.
 */
export const extractVerticalRuntimeSafeDescriptors = (
  registration: VerticalRuntimeRegistration,
): VerticalRuntimeSafeDescriptors => requirePrivateRuntime(registration).safeDescriptors;
