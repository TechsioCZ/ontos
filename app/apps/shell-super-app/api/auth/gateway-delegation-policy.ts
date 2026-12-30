import { OntosRegisteredWorkloadCallSchema } from '@app/core-runtime';
import type { ModuleEntrypointAccess } from '@app/core-runtime/module-entrypoint';
import type { FiniteGatewayOperationTarget } from '@app/core-runtime/auth/system-principal-context-provenance';
import type { ShellInstalledCatalog } from '../modules/installed-module-catalog.ts';
import type { ModuleCredentialEnrolment } from '@app/core-runtime/auth/module-credentials';
import { GatewayAudienceSchema } from '@app/shared-contracts';
import { Effect, Option, Schema } from 'effect';

import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import { delegationForbidden, delegationUnavailable } from './gateway-delegation-errors.ts';
import { GatewayDelegationPolicyUnavailable } from './gateway-delegation-policy-unavailable.ts';
import { withRegisteredWorkloadCalls } from './gateway-registered-workload-calls.ts';
import { ModuleCredentialEnrolmentSource } from './module-credential-enrolment.service.ts';
import type { AttestedModuleCredential } from './module-credential-enrolment.service.ts';

export { GatewayDelegationPolicyUnavailable } from './gateway-delegation-policy-unavailable.ts';
export {
  ModuleCredentialEnrolmentSource,
  ModuleCredentialEnrolmentSourceLive,
} from './module-credential-enrolment.service.ts';

const nonEmpty = Schema.String.check(Schema.isMinLength(1));

/**
 * One module credential's binding: the key's provider id, the module it belongs to, the build and release that
 * module runs, and the registered-workload calls that build declares in its manifest. The platform derives it from
 * its own enrolment and the installed release; nothing configures it.
 */
export const GatewayModuleBindingSchema = Schema.Struct({
  compositionRevision: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
  providerKeyId: nonEmpty.pipe(Schema.brand('GatewayModuleCredentialId')),
  registeredWorkloads: OntosRegisteredWorkloadCallSchema.pipe(Schema.Array, Schema.optionalKey),
  sourceAppId: GatewayAudienceSchema,
  sourceBuildMarker: nonEmpty,
});
export type GatewayModuleBinding = typeof GatewayModuleBindingSchema.Type;

const bindingsSchema = Schema.Array(GatewayModuleBindingSchema).check(
  Schema.makeFilter((bindings) =>
    new Set(bindings.map((binding) => binding.providerKeyId)).size === bindings.length
      ? undefined
      : 'Module credentials must have one deployment binding',
  ),
);

/*
 * Deriving every binding scans each attested caller's registered calls against every receiver's published operations,
 * which the issuer did twice on every mint. The derivation reads nothing but the enrolment it is handed and the
 * installed release, whose frozen `contracts` array is the same object for as long as the same approved text is
 * served. So it is kept per that array (a new release is a new array and is derived anew) and per the enrolment's
 * exact identity fields; the enrolment itself is still read from the platform store on every request, so a revoked
 * or re-attested key is never answered from here.
 */
type InstalledContracts = Parameters<typeof withRegisteredWorkloadCalls>[1]['contracts'];
type EnrolledCredential = Pick<AttestedModuleCredential, 'appId' | 'attestation' | 'providerKeyId'>;

// oxlint-disable-next-line effect-native/no-unmanaged-mutable-state -- Weakly keyed by the frozen installed contracts: an entry lives exactly as long as that release.
const derivedBindings = new WeakMap<InstalledContracts, Map<string, readonly GatewayModuleBinding[]>>();
const MAX_DERIVED_ENROLMENTS = 8;

/** Exactly the fields the derivation reads, in a fixed order: the release and each key's id, module and attestation. */
const EnrolmentKeySchema = Schema.fromJsonString(
  Schema.Tuple([
    Schema.String,
    // An unattested key states no attestation fields; an attested one states exactly three.
    Schema.Array(Schema.Tuple([Schema.String, Schema.String, Schema.Array(Schema.String)])),
  ]),
);
const encodeEnrolmentKey = Schema.encodeEffect(EnrolmentKeySchema);

const enrolmentKey = (enrolment: readonly EnrolledCredential[], revision: string) =>
  encodeEnrolmentKey([
    revision,
    enrolment.map(({ appId, attestation, providerKeyId }) => [
      providerKeyId,
      appId,
      Option.match(attestation, {
        onNone: () => [],
        onSome: (attested) => [attested.appId, attested.buildMarker, attested.compositionRevision],
      }),
    ]),
  ]).pipe(Effect.mapError((cause) => new GatewayDelegationPolicyUnavailable({ cause })));

const rememberDerivedBindings = (
  contracts: InstalledContracts,
  key: string,
  bindings: readonly GatewayModuleBinding[],
) => {
  const known = derivedBindings.get(contracts) ?? new Map<string, readonly GatewayModuleBinding[]>();
  if (known.size >= MAX_DERIVED_ENROLMENTS) {
    known.clear();
  }
  known.set(key, bindings);
  derivedBindings.set(contracts, known);
};

const decodeDerivedBindings = (
  enrolment: readonly EnrolledCredential[],
  installed: Parameters<typeof withRegisteredWorkloadCalls>[1],
) =>
  Schema.decodeUnknownEffect(bindingsSchema)(
    enrolment.flatMap((credential) => {
      if (Option.isNone(credential.attestation)) {
        return [];
      }
      const attested = credential.attestation.value;
      const contract = installed.contracts.find((candidate) => candidate.deployment.appId === credential.appId);
      if (
        contract === undefined ||
        attested.appId !== credential.appId ||
        attested.buildMarker !== contract.deployment.buildMarker ||
        attested.compositionRevision !== installed.composition.revision
      ) {
        return [];
      }
      const binding = {
        compositionRevision: attested.compositionRevision,
        providerKeyId: credential.providerKeyId,
        sourceAppId: credential.appId,
        sourceBuildMarker: attested.buildMarker,
      };
      return [withRegisteredWorkloadCalls(binding, installed)];
    }),
  ).pipe(Effect.mapError((cause) => new GatewayDelegationPolicyUnavailable({ cause })));

/**
 * The bindings of the installed release. A credential binds only what its issuing host attested with the key: its
 * module, that module's build marker and the composition revision of the issuing host's release. It binds while the
 * installed release has exactly that build of that module at exactly that revision, and nothing otherwise, so during a
 * deploy overlap only the keys issued for the release that holds the authority bind; an older or newer host's keys,
 * a key without an attestation and a key of a module this release does not install all bind nothing. A binding
 * carries the registered-workload calls of exactly that attested contract (demo divergence exception 8); no
 * configuration, table or request adds one.
 */
export const deriveGatewayModuleBindings = Effect.fn('GatewayDelegationPolicy.deriveBindings')(function* derive(
  enrolment: readonly EnrolledCredential[],
  installed: Parameters<typeof withRegisteredWorkloadCalls>[1],
) {
  const key = yield* enrolmentKey(enrolment, installed.composition.revision);
  const derived = derivedBindings.get(installed.contracts)?.get(key);
  if (derived !== undefined) {
    return derived;
  }
  const bindings = yield* decodeDerivedBindings(enrolment, installed);
  rememberDerivedBindings(installed.contracts, key, bindings);
  return bindings;
});

/**
 * The bindings for this request, derived from the platform's attested enrolment and the installed release, so they
 * always name the release that is live now. An unreadable enrolment or release fails the load; it is never "none".
 */
export const loadGatewayModuleBindings = Effect.gen(function* loadDerivedGatewayModuleBindings() {
  const enrolment = yield* (yield* ModuleCredentialEnrolmentSource).loadAttested;
  // An unreadable release keeps its own failure, so a refusal names which of the two it could not read.
  const installed = yield* (yield* ShellInstalledModuleCatalog).load;
  return yield* deriveGatewayModuleBindings(enrolment, installed);
});

/**
 * The binding of one verified key for this request, derived exactly as `loadGatewayModuleBindings` derives every
 * binding but from that key's own enrolment: none when the key is no active, attested module credential of the
 * installed release. A delegated mint needs only its caller's binding.
 */
export const loadGatewayModuleBindingOf = Effect.fn('GatewayDelegationPolicy.loadBindingOf')(function* loadBindingOf(
  providerKeyId: string,
) {
  const enrolment = yield* (yield* ModuleCredentialEnrolmentSource).loadAttestedOf(providerKeyId);
  const installed = yield* (yield* ShellInstalledModuleCatalog).load;
  const bindings = yield* deriveGatewayModuleBindings(enrolment, installed);
  return Option.fromUndefinedOr(bindings.find((binding) => binding.providerKeyId === providerKeyId));
});

/** Whether the verified credential is a module credential, which may never issue a subject's context. */
export const isGatewayModuleCredential = (
  enrolment: readonly Pick<ModuleCredentialEnrolment, 'providerKeyId'>[],
  providerKeyId: string,
): boolean => enrolment.some((credential) => credential.providerKeyId === providerKeyId);

/**
 * Refuses a verified key that is any enrolled module credential, installed module or not: it may only issue through
 * the delegated endpoint. An unreadable enrolment fails as unavailable; it is never read as "no module key". Every
 * API-key entry point other than the delegated endpoint admits its verified key through this check.
 */
export const admitIntegrationCredentialFrom = (source: typeof ModuleCredentialEnrolmentSource.Service) =>
  Effect.fn('GatewayDelegationPolicy.admitIntegrationCredential')(function* admitIntegrationCredential(
    providerKeyId: string,
  ) {
    const enrolment = yield* source
      .loadOf(providerKeyId)
      .pipe(Effect.mapError(delegationUnavailable('module_enrolment_unavailable')));
    if (isGatewayModuleCredential(enrolment, providerKeyId)) {
      return yield* delegationForbidden('module_credential_not_admitted')();
    }
    return yield* Effect.void;
  });

/** The same check against the enrolment source of the current context. */
export const admitIntegrationCredential = Effect.fn('GatewayDelegationPolicy.admitIntegrationCredentialInContext')(
  function* admitIntegrationCredentialInContext(providerKeyId: string) {
    return yield* admitIntegrationCredentialFrom(yield* ModuleCredentialEnrolmentSource)(providerKeyId);
  },
);

/** The module binding attests exactly the source token's app, build and release, and the request names the same release. */
export const bindingAttestsSource = (
  binding: GatewayModuleBinding,
  source: { readonly aud: string; readonly compositionRevision: string; readonly targetBuildMarker: string },
  requestedCompositionRevision: string,
): boolean =>
  binding.sourceAppId === source.aud &&
  binding.sourceBuildMarker === source.targetBuildMarker &&
  binding.compositionRevision === source.compositionRevision &&
  requestedCompositionRevision === source.compositionRevision;

export type GatewayRegisteredWorkloadRule = NonNullable<GatewayModuleBinding['registeredWorkloads']>[number];
type InstalledContract = ShellInstalledCatalog['contracts'][number];

/**
 * The job a call's executor must be enrolled for: the call's own, where an installed module declares it as a system
 * workload. Several jobs may hold one owner workload, and only the principal of this one runs the call. No enrollment
 * records any other job, so there the answer is null and the holders of the owner workload are not told apart.
 */
export const gatewayExecutorJobKey = (installed: Pick<ShellInstalledCatalog, 'contracts'>, jobKey: string) =>
  installed.contracts.some(({ manifest }) => manifest.systemWorkloads?.some((declared) => declared === jobKey) === true)
    ? jobKey
    : null;

/** Lifecycle authority comes from the exact advertised operation, never from a caller's mode. */
export const gatewayPublishedOperationAccess = (
  contract: InstalledContract,
  entrypointKey: string,
  schemaVersion: string,
): ModuleEntrypointAccess | undefined => {
  const action = contract.manifest.publicSurface.actions.find(
    (candidate) => candidate.entrypoint.entrypointKey === entrypointKey && candidate.schemaVersion === schemaVersion,
  );
  const operation = contract.manifest.publicSurface.operationContracts?.find(
    (candidate) => candidate.entrypoint.entrypointKey === entrypointKey && candidate.schemaVersion === schemaVersion,
  );
  if (action !== undefined && operation !== undefined && action.entrypoint.access !== operation.entrypoint.access) {
    return undefined;
  }
  return action?.entrypoint.access ?? operation?.entrypoint.access;
};

/** Select one deployed version for an already approved finite capability. */
export const resolvePublishedFiniteGatewayTarget = (
  destination: InstalledContract,
  approved: FiniteGatewayOperationTarget,
) => {
  if (destination.deployment.appId !== approved.appId || destination.manifest.module.id !== approved.moduleId) {
    return Option.none();
  }
  const { actions, operationContracts } = destination.manifest.publicSurface;
  const versions = new Set<string>();
  for (const operation of [...actions, ...(operationContracts ?? [])]) {
    if (operation.entrypoint.entrypointKey === approved.entrypointKey) {
      versions.add(operation.schemaVersion);
    }
  }
  const [schemaVersion] = versions;
  if (
    versions.size !== 1 ||
    schemaVersion === undefined ||
    gatewayPublishedOperationAccess(destination, approved.entrypointKey, schemaVersion) !== approved.access
  ) {
    return Option.none();
  }
  return Option.some(Object.freeze({ ...approved, schemaVersion }));
};

/** Derived only from the authenticated incoming operation and its one requested branch declaration. */
export interface GatewayConditionalOperationWitness {
  readonly requirementKey: string;
  readonly sourceEntrypointKey: string;
  readonly sourceSchemaVersion: string;
}

type ConditionalConsumer = Pick<GatewayConditionalOperationWitness, 'requirementKey' | 'sourceEntrypointKey'>;
const conditionalProviderAllows = (
  source: InstalledContract,
  destination: InstalledContract,
  rule: GatewayRegisteredWorkloadRule,
  witness: ConditionalConsumer,
): boolean => {
  const requirements =
    source.manifest.requirements?.operations.filter((requirement) => requirement.key === witness.requirementKey) ?? [];
  const [requirement] = requirements;
  return (
    requirements.length === 1 &&
    requirement !== undefined &&
    requirement.entrypointKey === witness.sourceEntrypointKey &&
    requirement.provider.moduleId === destination.manifest.module.id &&
    requirement.provider.entrypointKey === rule.entrypointKey &&
    requirement.provider.schemaVersion === rule.schemaVersion
  );
};
const conditionalOperationAllows = (
  source: InstalledContract,
  destination: InstalledContract,
  rule: GatewayRegisteredWorkloadRule,
  witness: GatewayConditionalOperationWitness,
): boolean =>
  gatewayPublishedOperationAccess(source, witness.sourceEntrypointKey, witness.sourceSchemaVersion) !== undefined &&
  conditionalProviderAllows(source, destination, rule, witness);

const receivingOperationContractAllows = (
  destination: InstalledContract,
  rule: GatewayRegisteredWorkloadRule,
  legalEntityId: string | undefined,
): boolean => {
  const target = destination.manifest.publicSurface.actions.find(
    (action) => action.entrypoint.entrypointKey === rule.entrypointKey && action.schemaVersion === rule.schemaVersion,
  );
  const read = destination.manifest.publicSurface.operationContracts?.find(
    (operation) =>
      operation.entrypoint.entrypointKey === rule.entrypointKey && operation.schemaVersion === rule.schemaVersion,
  );
  const receivingActionAllows =
    target === undefined ||
    (target.accessDeclaration?.key === rule.declarationKey &&
      target.legalEntityScope === rule.legalEntityScope &&
      target.accessWorkload?.workloads.some((key) => key === rule.workloadKey) === true);
  const scopeAllows =
    rule.legalEntityScope === 'optional' ||
    (rule.legalEntityScope === 'forbidden' ? legalEntityId === undefined : legalEntityId !== undefined);
  return (target !== undefined || read !== undefined) && receivingActionAllows && scopeAllows;
};

/** One exact intrinsic or authenticated conditional requirement must match the receiver's public operation. */
export const gatewayRegisteredOperationContractAllows = (
  source: InstalledContract,
  destination: InstalledContract,
  rule: GatewayRegisteredWorkloadRule,
  legalEntityId: string | undefined,
  conditionalWitness?: GatewayConditionalOperationWitness,
): boolean => {
  const intrinsic = source.manifest.requirements?.intrinsic.some(
    (requirement) =>
      requirement.moduleId === destination.manifest.module.id &&
      requirement.requiredOperations.some(
        (operation) => operation.entrypointKey === rule.entrypointKey && operation.schemaVersion === rule.schemaVersion,
      ),
  );
  const sourceAllows =
    conditionalWitness === undefined
      ? intrinsic === true
      : conditionalOperationAllows(source, destination, rule, conditionalWitness);
  return sourceAllows && receivingOperationContractAllows(destination, rule, legalEntityId);
};

/** Native delivery facts identify a registered worker; workers do not advertise a schema version. */
export interface GatewayConditionalWorkerWitness {
  readonly consumerModuleKey: string;
  readonly producerModuleKey: string;
  readonly requirementKey: string;
  readonly topic: string;
  readonly workerKey: string;
}
export const gatewayRegisteredWorkerOperationContractAllows = (
  source: InstalledContract,
  destination: InstalledContract,
  rule: GatewayRegisteredWorkloadRule,
  legalEntityId: string | undefined,
  witness: GatewayConditionalWorkerWitness,
): boolean => {
  if (
    rule.workerKey !== witness.workerKey ||
    rule.sourceActionKey !== undefined ||
    rule.sourceWorkloadKey !== undefined
  ) {
    return false;
  }
  const subscriptions = source.runtime.outboxSubscriptions.filter(
    (subscription) =>
      subscription.workerKey === witness.workerKey &&
      subscription.consumerModuleKey === witness.consumerModuleKey &&
      subscription.producerModuleKey === witness.producerModuleKey &&
      subscription.topic === witness.topic &&
      subscription.consumerModuleKey === source.manifest.module.id &&
      subscription.entrypoint.entrypointKey === subscription.workerKey &&
      subscription.entrypoint.moduleKey === subscription.consumerModuleKey,
  );
  const [subscription] = subscriptions;
  return (
    subscriptions.length === 1 &&
    subscription !== undefined &&
    conditionalProviderAllows(source, destination, rule, {
      requirementKey: witness.requirementKey,
      sourceEntrypointKey: subscription.entrypoint.entrypointKey,
    }) &&
    receivingOperationContractAllows(destination, rule, legalEntityId)
  );
};

/** The ledger records the Action key; this witness checks its current public contract, not a historical version. */
export interface GatewayConditionalAdmissionWitness {
  readonly admissionActionKey: string;
  readonly requirementKey: string;
}
export const gatewayRegisteredAdmissionOperationContractAllows = (
  source: InstalledContract,
  destination: InstalledContract,
  rule: GatewayRegisteredWorkloadRule,
  legalEntityId: string | undefined,
  witness: GatewayConditionalAdmissionWitness,
): boolean => {
  if (
    rule.sourceActionKey !== witness.admissionActionKey ||
    rule.workerKey !== undefined ||
    rule.sourceWorkloadKey !== undefined
  ) {
    return false;
  }
  const actions = source.manifest.publicSurface.actions.filter(
    (action) => action.actionKey === witness.admissionActionKey,
  );
  const [action] = actions;
  return (
    actions.length === 1 &&
    action !== undefined &&
    conditionalProviderAllows(source, destination, rule, {
      requirementKey: witness.requirementKey,
      sourceEntrypointKey: action.entrypoint.entrypointKey,
    }) &&
    receivingOperationContractAllows(destination, rule, legalEntityId)
  );
};
