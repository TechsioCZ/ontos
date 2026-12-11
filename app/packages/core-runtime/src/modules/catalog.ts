import { Context, Result, Schema } from 'effect';
import type { Cause, Effect } from 'effect';

import type {
  OntosDeploymentAppId,
  OntosModuleDeploymentContract,
  OntosModuleId,
  OntosOutboxSubscriptionContract,
} from './manifest.ts';
import { decodeOntosModuleDeploymentContract } from './manifest.ts';
import { coreSystemWorkloadKeys, isCoreSystemModule } from './core-system-workloads.ts';
import { ownerContractProjection } from './owner-contract-projection.ts';
import { validateShellContributions } from './shell-contribution.ts';
import type { TenantModuleStateValidationUnavailableError } from './tenant-module-state-errors.ts';

const OntosModuleCatalogValidationErrorContract = Schema.TaggedStruct('OntosModuleCatalogValidationError', {
  code: Schema.Literal('ontos_module_catalog_invalid'),
  reason: Schema.String,
});
type OntosModuleCatalogValidationErrorSelf = typeof OntosModuleCatalogValidationErrorContract.Type &
  Cause.YieldableError;
const OntosModuleCatalogValidationErrorValue = Schema.TaggedError<OntosModuleCatalogValidationErrorSelf>()(
  'OntosModuleCatalogValidationError',
  {
    code: Schema.Literal('ontos_module_catalog_invalid'),
    reason: Schema.String,
  },
);
export type OntosModuleCatalogValidationError = InstanceType<typeof OntosModuleCatalogValidationErrorValue>;
export { OntosModuleCatalogValidationErrorValue as OntosModuleCatalogValidationError };

export interface InstalledDeploymentContractInput {
  readonly contract: unknown;
  readonly expectedAppId: OntosDeploymentAppId;
}

const InstalledDeploymentFailureReasonSchema = Schema.Literals(['incompatible', 'timeout', 'unavailable']);
export type InstalledDeploymentFailureReason = typeof InstalledDeploymentFailureReasonSchema.Type;

export type InstalledDeploymentStatus =
  | {
      readonly appId: OntosDeploymentAppId;
      readonly moduleId: OntosModuleId;
      readonly status: 'available';
    }
  | {
      readonly appId: OntosDeploymentAppId;
      readonly reason: InstalledDeploymentFailureReason;
      readonly status: 'unavailable';
    }
  | {
      readonly appId: OntosDeploymentAppId;
      readonly status: 'disabled' | 'revoked';
    };

type AuthoritativeInstalledDeploymentStatus = Extract<
  InstalledDeploymentStatus,
  { readonly status: 'disabled' | 'revoked' }
>;

export type InstalledDeploymentResolutionInput =
  | ({ readonly outcome: 'fetched' } & InstalledDeploymentContractInput)
  | {
      readonly expectedAppId: OntosDeploymentAppId;
      readonly outcome: 'failed';
      readonly reason: InstalledDeploymentFailureReason;
    }
  | {
      readonly expectedAppId: OntosDeploymentAppId;
      readonly outcome: 'disabled' | 'revoked';
    };

export interface InstalledModuleCatalog {
  readonly contracts: readonly OntosModuleDeploymentContract[];
  readonly deploymentAppIds: readonly OntosDeploymentAppId[];
  readonly deploymentStatuses: readonly InstalledDeploymentStatus[];
  readonly getByDeploymentAppId: (appId: OntosDeploymentAppId) => OntosModuleDeploymentContract | undefined;
  readonly getByModuleId: (moduleId: OntosModuleId) => OntosModuleDeploymentContract | undefined;
  /** The `ownerContractProjection` of the installed module's manifest, projected once when the catalog is built. */
  readonly getContractProjection: (moduleId: OntosModuleId) => string | undefined;
  readonly moduleIds: readonly OntosModuleId[];
  readonly outboxSubscriptions: readonly OntosOutboxSubscriptionContract[];
}

export interface InstalledModuleCatalogServiceContract {
  readonly loadForRevision: (
    compositionRevision: string,
  ) => Effect.Effect<InstalledModuleCatalog, TenantModuleStateValidationUnavailableError>;
}

export class InstalledModuleCatalogService extends Context.Service<
  InstalledModuleCatalogService,
  InstalledModuleCatalogServiceContract
>()('@app/core-runtime/modules/catalog/InstalledModuleCatalogService') {}

const invalid = (reason: string): OntosModuleCatalogValidationError =>
  new OntosModuleCatalogValidationErrorValue({
    code: 'ontos_module_catalog_invalid',
    reason,
  });

const decodeContract = (input: InstalledDeploymentContractInput): OntosModuleDeploymentContract => {
  let contract: OntosModuleDeploymentContract;
  try {
    contract = decodeOntosModuleDeploymentContract(input.contract);
  } catch {
    throw invalid('an installed deployment returned an invalid or unsupported module contract');
  }
  if (contract.deployment.appId !== input.expectedAppId) {
    throw invalid('deployment contract app ID does not match its allowlisted topology app ID');
  }
  if (contract.manifest.module.kind !== 'business_module') {
    throw invalid('V0 deployments may claim only one business module');
  }
  // A core system module is declared by Core itself (`core-system-workloads.ts`) and is always active: no deployment
  // claims its id or a system workload key it declares, so one owner stands behind each.
  if (isCoreSystemModule(contract.manifest.module.id)) {
    throw invalid('a deployment may not claim the module ID of a core system module');
  }
  if ((contract.manifest.systemWorkloads ?? []).some((key) => coreSystemWorkloadKeys.has(key))) {
    throw invalid('a deployment may not declare a system workload key a core system module declares');
  }
  const { publicSurface } = contract.manifest;
  try {
    validateShellContributions(publicSurface.shellContributions, {
      actionKeys: new Set(publicSurface.actions.map(({ actionKey }) => actionKey)),
      apiKeys: new Set(publicSurface.api.map(({ key }) => key)),
      componentKeys: new Set(publicSurface.components.map(({ key }) => key)),
      moduleId: contract.manifest.module.id,
      reportKeys: new Set(publicSurface.reports.map(({ key }) => key)),
      resourceTypeKeys: new Set(publicSurface.resourceTypes.map(({ key }) => key)),
      searchKeys: new Set(publicSurface.search.map(({ key }) => key)),
    });
  } catch {
    throw invalid('deployment contract contains invalid Shell contribution references');
  }
  return contract;
};

const validateOwnedOutboxSubscriptions = (contract: OntosModuleDeploymentContract): void => {
  const moduleId = contract.manifest.module.id;
  const workerKeys = new Set<string>();
  for (const subscription of contract.runtime.outboxSubscriptions) {
    if (subscription.consumerModuleKey !== moduleId) {
      throw invalid('an Outbox subscription consumer must match its deployment module');
    }
    if (
      subscription.entrypoint.moduleKey !== moduleId ||
      subscription.entrypoint.entrypointKey !== subscription.workerKey
    ) {
      throw invalid('an Outbox subscription entrypoint must match its consumer and worker');
    }
    if (workerKeys.has(subscription.workerKey)) {
      throw invalid('an Outbox worker key may appear only once in the installed catalog');
    }
    workerKeys.add(subscription.workerKey);
  }
};

const borrowedSystemWorkloadReason =
  'a registered call may run under a system workload key only for that workload’s own job';

/**
 * Whether a contract's registered calls run under a system workload's key for another job. An enrollment binds the
 * workload of each call its job makes, so such a call would bind one system workload to another's Principal: the two
 * would share it, and ending one would end both. Core's own keys count beside the ones the deployments declare.
 */
const borrowsSystemWorkload = (
  contract: OntosModuleDeploymentContract,
  declaredKeys: { readonly has: (key: string) => boolean },
): boolean =>
  (contract.manifest.registeredWorkloadCalls ?? []).some(
    ({ jobKey, workloadKey }) =>
      jobKey !== workloadKey && (declaredKeys.has(workloadKey) || coreSystemWorkloadKeys.has(workloadKey)),
  );

const assembleInstalledModuleCatalog = (
  contractsInput: readonly OntosModuleDeploymentContract[],
  deploymentStatuses: readonly InstalledDeploymentStatus[],
): InstalledModuleCatalog => {
  const byAppId = new Map(contractsInput.map((contract) => [contract.deployment.appId, contract] as const));
  const byModuleId = new Map(contractsInput.map((contract) => [contract.manifest.module.id, contract] as const));
  const projections = new Map(
    contractsInput.map(({ manifest }) => {
      const projection = ownerContractProjection(
        manifest.requirements,
        manifest.publicSurface.operationContracts ?? [],
      );
      if (Result.isFailure(projection)) {
        throw invalid('an installed module contract has no canonical requirement and operation projection');
      }
      return [manifest.module.id, projection.success] as const;
    }),
  );
  const outboxSubscriptions = Object.freeze(
    contractsInput
      .flatMap(({ runtime }) =>
        runtime.outboxSubscriptions.map((subscription) =>
          Object.freeze({
            ...subscription,
            entrypoint: Object.freeze({
              ...subscription.entrypoint,
              authorization: Object.freeze({
                ...subscription.entrypoint.authorization,
              }),
            }),
          }),
        ),
      )
      .toSorted((left, right) => left.workerKey.localeCompare(right.workerKey)),
  );
  const contracts = Object.freeze(
    [...contractsInput].toSorted((left, right) => left.manifest.module.id.localeCompare(right.manifest.module.id)),
  );
  const deploymentAppIds = Object.freeze([...byAppId.keys()].toSorted((left, right) => left.localeCompare(right)));
  const moduleIds = Object.freeze([...byModuleId.keys()].toSorted((left, right) => left.localeCompare(right)));
  return Object.freeze({
    contracts,
    deploymentAppIds,
    deploymentStatuses: Object.freeze(
      deploymentStatuses
        .map((status) => Object.freeze({ ...status }))
        .toSorted((left, right) => left.appId.localeCompare(right.appId)),
    ),
    getByDeploymentAppId: (appId: OntosDeploymentAppId) => byAppId.get(appId),
    getByModuleId: (moduleId: OntosModuleId) => byModuleId.get(moduleId),
    getContractProjection: (moduleId: OntosModuleId) => projections.get(moduleId),
    moduleIds,
    outboxSubscriptions,
  });
};

const collectAuthoritativeDeploymentStatuses = (
  inputs: readonly InstalledDeploymentResolutionInput[],
): ReadonlyMap<OntosDeploymentAppId, AuthoritativeInstalledDeploymentStatus> => {
  const statuses = new Map<OntosDeploymentAppId, AuthoritativeInstalledDeploymentStatus>();
  for (const input of inputs) {
    if (input.outcome === 'revoked') {
      statuses.set(input.expectedAppId, {
        appId: input.expectedAppId,
        status: 'revoked',
      });
    } else if (input.outcome === 'disabled' && statuses.get(input.expectedAppId)?.status !== 'revoked') {
      statuses.set(input.expectedAppId, {
        appId: input.expectedAppId,
        status: 'disabled',
      });
    }
  }
  return statuses;
};

/** Pure, all-or-nothing aggregation of already fetched deployment documents. */
export const buildInstalledModuleCatalog = (
  inputs: readonly InstalledDeploymentContractInput[],
): InstalledModuleCatalog => {
  const byAppId = new Map<string, OntosModuleDeploymentContract>();
  const byModuleId = new Map<string, OntosModuleDeploymentContract>();
  for (const input of inputs) {
    const contract = decodeContract(input);
    validateOwnedOutboxSubscriptions(contract);
    const {
      deployment: { appId },
      manifest: {
        module: { id: moduleId },
      },
    } = contract;
    if (byAppId.has(appId)) {
      throw invalid('one deployment app ID may appear only once in the installed catalog');
    }
    if (byModuleId.has(moduleId)) {
      throw invalid('one OntOS module ID may be claimed by only one deployment');
    }
    byAppId.set(appId, contract);
    byModuleId.set(moduleId, contract);
  }
  const workerKeys = new Set<string>();
  for (const contract of byModuleId.values()) {
    for (const { workerKey } of contract.runtime.outboxSubscriptions) {
      if (workerKeys.has(workerKey)) {
        throw invalid('an Outbox worker key may appear only once in the installed catalog');
      }
      workerKeys.add(workerKey);
    }
  }
  // `core.identity.change-system-workload-enrollment` relies on one owning module per system workload key.
  const systemWorkloadKeys = new Set<string>();
  for (const contract of byModuleId.values()) {
    for (const workloadKey of contract.manifest.systemWorkloads ?? []) {
      if (systemWorkloadKeys.has(workloadKey)) {
        throw invalid('a system workload key may be declared by only one module in the installed catalog');
      }
      systemWorkloadKeys.add(workloadKey);
    }
  }
  if ([...byModuleId.values()].some((contract) => borrowsSystemWorkload(contract, systemWorkloadKeys))) {
    throw invalid(borrowedSystemWorkloadReason);
  }
  return assembleInstalledModuleCatalog(
    [...byModuleId.values()],
    [...byAppId.values()].map((contract) => ({
      appId: contract.deployment.appId,
      moduleId: contract.manifest.module.id,
      status: 'available',
    })),
  );
};

const findConflictingDeploymentAppIds = (
  candidates: readonly OntosModuleDeploymentContract[],
): ReadonlySet<OntosDeploymentAppId> => {
  const conflictingAppIds = new Set<OntosDeploymentAppId>();
  const byAppId = new Map<OntosDeploymentAppId, OntosModuleDeploymentContract[]>();
  const byModuleId = new Map<OntosModuleId, OntosModuleDeploymentContract[]>();
  const byWorkerKey = new Map<string, OntosModuleDeploymentContract[]>();
  const bySystemWorkloadKey = new Map<string, OntosModuleDeploymentContract[]>();
  for (const contract of candidates) {
    const {
      deployment: { appId },
      manifest: {
        module: { id: moduleId },
      },
    } = contract;
    byAppId.set(appId, [...(byAppId.get(appId) ?? []), contract]);
    byModuleId.set(moduleId, [...(byModuleId.get(moduleId) ?? []), contract]);
    for (const { workerKey } of contract.runtime.outboxSubscriptions) {
      byWorkerKey.set(workerKey, [...(byWorkerKey.get(workerKey) ?? []), contract]);
    }
    for (const workloadKey of contract.manifest.systemWorkloads ?? []) {
      bySystemWorkloadKey.set(workloadKey, [...(bySystemWorkloadKey.get(workloadKey) ?? []), contract]);
    }
  }
  for (const conflicts of [
    ...byAppId.values(),
    ...byModuleId.values(),
    ...byWorkerKey.values(),
    ...bySystemWorkloadKey.values(),
  ]) {
    if (conflicts.length > 1) {
      for (const contract of conflicts) {
        conflictingAppIds.add(contract.deployment.appId);
      }
    }
  }

  // Only the deployment whose call borrows a key is excluded, never the one that declares it.
  for (const contract of candidates) {
    if (borrowsSystemWorkload(contract, bySystemWorkloadKey)) {
      conflictingAppIds.add(contract.deployment.appId);
    }
  }

  return conflictingAppIds;
};

const collectDeploymentCandidates = (
  inputs: readonly InstalledDeploymentResolutionInput[],
  authoritativeStatuses: ReadonlyMap<OntosDeploymentAppId, AuthoritativeInstalledDeploymentStatus>,
  statuses: Map<OntosDeploymentAppId, InstalledDeploymentStatus>,
): OntosModuleDeploymentContract[] => {
  const candidates: OntosModuleDeploymentContract[] = [];
  for (const input of inputs) {
    const authoritative = authoritativeStatuses.get(input.expectedAppId);
    if (authoritative !== undefined) {
      statuses.set(input.expectedAppId, authoritative);
    } else if (input.outcome === 'fetched') {
      try {
        const contract = decodeContract(input);
        validateOwnedOutboxSubscriptions(contract);
        candidates.push(contract);
      } catch {
        statuses.set(input.expectedAppId, {
          appId: input.expectedAppId,
          reason: 'incompatible',
          status: 'unavailable',
        });
      }
    } else {
      statuses.set(
        input.expectedAppId,
        input.outcome === 'failed'
          ? {
              appId: input.expectedAppId,
              reason: input.reason,
              status: 'unavailable',
            }
          : { appId: input.expectedAppId, status: input.outcome },
      );
    }
  }

  return candidates;
};

/** Resolves each installed deployment independently while excluding contradictory candidates. */
export const resolveInstalledModuleCatalog = (
  inputs: readonly InstalledDeploymentResolutionInput[],
): InstalledModuleCatalog => {
  const authoritativeStatuses = collectAuthoritativeDeploymentStatuses(inputs);
  const statuses = new Map<OntosDeploymentAppId, InstalledDeploymentStatus>();
  const candidates = collectDeploymentCandidates(inputs, authoritativeStatuses, statuses);
  const conflictingAppIds = findConflictingDeploymentAppIds(candidates);

  const healthy = candidates.filter((contract) => !conflictingAppIds.has(contract.deployment.appId));
  for (const contract of candidates) {
    const {
      deployment: { appId },
    } = contract;
    statuses.set(
      appId,
      conflictingAppIds.has(appId)
        ? { appId, reason: 'incompatible', status: 'unavailable' }
        : { appId, moduleId: contract.manifest.module.id, status: 'available' },
    );
  }
  return assembleInstalledModuleCatalog(healthy, [...statuses.values()]);
};
