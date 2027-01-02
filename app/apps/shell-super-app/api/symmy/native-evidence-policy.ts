import {
  SymmyRouteContextApi,
  SymmyRouteContextRequestSchema,
  SymmyRouteContextResponseSchema,
} from '@app/symmy-integration/api/symmy-route-context';
import {
  symmyCustomerExportHops,
  symmyCustomerExportOriginalWorkload,
  symmyRouteWorkloadPolicy,
} from '@app/symmy-integration/symmy-route-original-workloads';
import { symmySourceNameOwnership } from '@app/symmy-integration/symmy-source-name-ownership';
import { inSymmyBackgroundRun } from './admission-unit.ts';
import { resolveSymmyOwnerReleaseBase } from './owner-release-transport.ts';
import { withWholeReply } from './whole-reply.ts';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { SYMMY_FIXTURE_ROUTES, SYMMY_ROUTES } from '@app/shared-contracts/symmy';
import { Effect, Predicate, Redacted, Schema } from 'effect';
import {
  OutboxPayloadSchema,
  outboxProducerModuleKey,
  outboxTopic,
} from '@app/symmy-integration/outbox/integration-symmy-job-admitted-v1';
import type { ShellInstalledCatalog } from '../modules/installed-module-catalog.ts';
import { delegationForbidden, delegationUnavailable } from '../auth/gateway-delegation-errors.ts';
import {
  gatewayPublishedOperationAccess,
  gatewayRegisteredOperationContractAllows,
} from '../auth/gateway-delegation-policy.ts';
import type {
  NativeReadAdmissionInput,
  NativeReadRouteScope,
  NativeReadReceiver,
  VerifiedNativeReadSource,
  NativeRoutePolicy,
} from '../auth/gateway-native-route-policy.ts';
import type {
  HistoricalAdmissionPolicy,
  NativeWorkloadInput,
  RouteSourceWorkloads,
} from '../auth/gateway-native-evidence.ts';
import type { GatewayRegisteredWorkloadRule } from '../auth/gateway-delegation-policy.ts';

const intakeAction = 'integration.symmy.admit-symmy-job';
interface IntakePrivacyRead {
  readonly entrypointKey: string;
  readonly routeKeys: readonly string[];
  readonly schemaVersion: string;
}
/** Each intake requirement names its one Privacy Read. A set is admitted only on the route without a group selector. */
const intakePrivacyReads: ReadonlyMap<string, IntakePrivacyRead> = new Map([
  [
    'integration.symmy.requirement.customer-intake-privacy',
    {
      entrypointKey: 'privacy.core.api.source-processing-eligibility',
      routeKeys: ['customersBatch', 'customerGroupCustomersBatch'],
      schemaVersion: '2',
    },
  ],
  [
    'integration.symmy.requirement.customer-intake-privacy-set',
    {
      entrypointKey: 'privacy.core.api.source-processing-eligibility-set',
      routeKeys: ['customersBatch'],
      schemaVersion: '1',
    },
  ],
]);
const privacyModule = 'privacy.core';
export const symmyIntakeReadWorkload = 'privacy.core.source-processing-check';
const symmyAudience = 'symmy-integration';

const symmyModule = outboxProducerModuleKey;
const admissionWorkload = 'integration.symmy-admit';

/** A name-ownership request must match the published worker call, never a generic Party facts Read. */
export const symmySourceNameOwnershipCallAllows = ({
  binding,
  destination,
  rule,
  source,
  subject,
}: NativeWorkloadInput): boolean => {
  const { call, destinationModuleId, requirementKey } = symmySourceNameOwnership;
  if (source.manifest.module.id !== symmyModule || rule.entrypointKey !== call.entrypointKey) {
    return true;
  }
  return (
    binding.sourceAppId === symmyAudience &&
    destination.manifest.module.id === destinationModuleId &&
    rule.audience === call.audience &&
    rule.declarationKey === call.declarationKey &&
    rule.jobKey === call.jobKey &&
    rule.workerKey === call.workerKey &&
    rule.legalEntityScope === call.legalEntityScope &&
    rule.schemaVersion === call.schemaVersion &&
    rule.workloadKey === call.workloadKey &&
    Predicate.isTagged(subject, 'RegisteredWorkload') &&
    subject.declarationKey === call.declarationKey &&
    subject.workerKey === call.workerKey &&
    subject.operationRequirementKey === requirementKey &&
    subject.legalEntityId !== undefined
  );
};

export const symmyCustomerExportWorkload = symmyCustomerExportOriginalWorkload;
type InstalledContract = ShellInstalledCatalog['contracts'][number];

export type Route = typeof SymmyRouteContextResponseSchema.Type;
export type RouteRequest = typeof SymmyRouteContextRequestSchema.Encoded;
const SourcePurposeSchema = Schema.Literals(['admit', 'read']);
export type SourcePurpose = typeof SourcePurposeSchema.Type;
/** The job read polls: the owner's job status Read admits only the poll workload. */
export type WorkloadPurpose = SourcePurpose | 'poll';
const routeJsonSchema = Schema.fromJsonString(SymmyRouteContextResponseSchema);
const symmyRouteInventory = { ...SYMMY_ROUTES, ...SYMMY_FIXTURE_ROUTES };
const purposeByMode = {
  business_read: 'read',
  durable_job: 'admit',
  item_results: 'admit',
  job_read: 'poll',
} as const satisfies Record<(typeof symmyRouteInventory)[keyof typeof symmyRouteInventory]['mode'], WorkloadPurpose>;
/** Demo endpoints act under the enrolled route whose scoped owner assertion they acquire. */
const demoEndpointRoutes = {
  demoCatalogLookup: 'productsBatch',
  demoCatalogProducts: 'productsBatch',
  demoCatalogRevision: 'productsBatch',
  demoCatalogUpdates: 'productsBatch',
  demoCategories: 'productsBatch',
  demoMedia: 'productsBatch',
  demoOrder: 'adminProducts',
  // A report writes the order's ERP state, so it acts under the enrolled company writer, not the product read.
  demoOrderErpImport: 'productsBatch',
  // The ERP state report writes the order through the same owner operation, under the same company writer.
  demoOrderErpState: 'productsBatch',
  // A document's PDF is filed on the order through the same owner operation, under the same company writer.
  demoOrderErpDocument: 'productsBatch',
  demoOrders: 'adminProducts',
} as const satisfies Record<string, keyof typeof SYMMY_ROUTES>;
const routePurposes: ReadonlyMap<string, WorkloadPurpose> = new Map([
  ...Object.entries(symmyRouteInventory).map(([route, { mode }]) => [route, purposeByMode[mode]] as const),
  ...Object.entries(demoEndpointRoutes).map(
    ([endpoint, route]) => [endpoint, purposeByMode[SYMMY_ROUTES[route].mode]] as const,
  ),
]);
/**
 * What the named Symmy endpoint asks of its caller, read from the route inventories: a write admits, a business read
 * reads and the job read polls. An endpoint in no inventory is forbidden.
 */
export const symmyRouteWorkloadPurpose = (route: string) => {
  const purpose = routePurposes.get(route);
  return purpose === undefined
    ? Effect.fail(delegationForbidden('symmy_route_not_admitted')())
    : Effect.succeed(purpose);
};

export const validateSymmyRouteRequest = Effect.fn('SymmyEvidencePolicy.validateRouteRequest')(
  function* validate(input: { readonly routeRequest: RouteRequest }) {
    const routeRequest = yield* Schema.decodeUnknownEffect(SymmyRouteContextRequestSchema)(input.routeRequest).pipe(
      Effect.mapError(delegationForbidden('symmy_route_not_admitted')),
    );
    const sourcePurpose = yield* symmyRouteWorkloadPurpose(routeRequest.routeKey);
    if (sourcePurpose === 'poll') {
      return yield* delegationForbidden('symmy_route_not_admitted')();
    }
    return { routeRequest, sourcePurpose };
  },
);

export const resolveSymmyOwnerRoute = Effect.fn('SymmyEvidencePolicy.resolveOwnerRoute')(function* resolve(input: {
  readonly assertion: { readonly apiBaseUrl: string; readonly compositionRevision: string; readonly token: string };
  readonly requestCorrelation: string;
  readonly routeRequest: typeof SymmyRouteContextRequestSchema.Type;
}) {
  const { assertion, routeRequest } = input;
  const baseUrl = yield* resolveSymmyOwnerReleaseBase(assertion.apiBaseUrl, symmyAudience).pipe(
    Effect.mapError(delegationUnavailable('symmy_route_unavailable')),
  );
  const release = { baseUrl, compositionRevision: assertion.compositionRevision };
  return yield* makeGovernedEffectBffClient(
    {
      api: SymmyRouteContextApi,
      credential: Redacted.make(`Bearer ${assertion.token}`),
      defaultApiPrefix: '/symmy-integration-api',
      requestCorrelation: input.requestCorrelation,
    },
    // A request ends with its own budget. Nothing else ends a proof of the work that goes on without one.
    (yield* inSymmyBackgroundRun) ? { ...release, transformClient: withWholeReply } : release,
  ).pipe(
    Effect.flatMap((client) => client.symmyRouteContext.execute({ payload: routeRequest })),
    Effect.mapError((cause) =>
      Predicate.isTagged(cause, 'SymmyRouteContextForbiddenProblem') ||
      Predicate.isTagged(cause, 'SymmyRouteContextAuthenticationProblem')
        ? delegationForbidden('symmy_route_not_admitted')(cause)
        : delegationUnavailable('symmy_route_unavailable')(cause),
    ),
  );
});

export const encodeSymmyOwnerRoute = (route: Route) =>
  Schema.encodeEffect(routeJsonSchema)(route).pipe(Effect.mapError(delegationUnavailable('symmy_route_unavailable')));
export const decodeSymmyOwnerRoute = (json: string) =>
  Schema.decodeUnknownEffect(routeJsonSchema)(json).pipe(
    Effect.mapError(delegationUnavailable('symmy_route_unavailable')),
  );

const sourceEndpointRoutes: ReadonlyMap<string, string> = new Map(Object.entries(demoEndpointRoutes));
const originalWorkloads: ReadonlyMap<string, readonly [string, ...string[]]> = new Map(
  Object.entries(symmyRouteWorkloadPolicy).map(([routeKey, policy]) => [routeKey, policy.source]),
);
/** Resolve only a known route's exact original workload; there is no export admission/poll fallback. */
export const symmyRouteSourceWorkloads = (purpose: WorkloadPurpose, routeKey: string) => {
  const workloads = originalWorkloads.get(sourceEndpointRoutes.get(routeKey) ?? routeKey);
  if (workloads === undefined || routePurposes.get(routeKey) !== purpose) {
    return Effect.fail(delegationForbidden('symmy_route_not_admitted')());
  }
  const [preferred, secondary] = workloads;
  return Effect.succeed<RouteSourceWorkloads>(secondary === undefined ? { preferred } : { preferred, secondary });
};

const historicalEvidenceSchema = Schema.Struct({
  eventPayload: OutboxPayloadSchema,
  messagePayload: OutboxPayloadSchema,
  subjectResourceId: OutboxPayloadSchema.fields.jobId,
  subjectResourceType: Schema.Literal('integration.symmy.import-job'),
  topic: Schema.Literal(outboxTopic),
});

export const symmyHistoricalAdmission: HistoricalAdmissionPolicy = {
  agrees: (value) =>
    Schema.decodeUnknownEffect(historicalEvidenceSchema, { onExcessProperty: 'error' })(value).pipe(
      Effect.map(
        ({ eventPayload, messagePayload, subjectResourceId }) =>
          eventPayload.jobId === messagePayload.jobId && eventPayload.jobId === subjectResourceId,
      ),
      Effect.mapError(delegationUnavailable('source_evidence_unavailable')),
    ),
  moduleId: symmyModule,
  topic: outboxTopic,
};

const nativeRouteIdentityMatches = (
  source: VerifiedNativeReadSource,
  signedRoute: NativeReadRouteScope,
  native: NativeReadReceiver,
): boolean =>
  source.workload === undefined &&
  source.principal.authMethod === 'system' &&
  source.principal.legalEntityId === undefined &&
  (['adminCustomers', 'customersBatch', 'customerGroupCustomersBatch'].includes(signedRoute.routeKey)
    ? native.originalWorkloadKey !== symmyCustomerExportWorkload
    : signedRoute.routeKey === 'adminCustomerExport' && native.originalWorkloadKey === symmyCustomerExportWorkload) &&
  signedRoute.legalEntityId !== undefined &&
  native.enrollmentLegalEntityId === signedRoute.legalEntityId &&
  signedRoute.principalId === source.principal.principalId &&
  signedRoute.tenantId === source.principal.tenantId;

const nativeCallingReleaseMatches = (
  input: NativeReadAdmissionInput,
  source: VerifiedNativeReadSource,
  native: NativeReadReceiver,
  consumer: InstalledContract,
  priorActorContract: InstalledContract | undefined,
): boolean =>
  input.actor.appId === input.binding.sourceAppId &&
  input.actor.buildMarker === input.binding.sourceBuildMarker &&
  input.actor.principalId !== source.principal.principalId &&
  input.actor.principalId !== native.originalPrincipalId &&
  source.sourceAppId === input.binding.sourceAppId &&
  source.providerKeyId === input.binding.providerKeyId &&
  source.sourceBuildMarker === input.binding.sourceBuildMarker &&
  source.compositionRevision === input.binding.compositionRevision &&
  source.compositionRevision === input.installed.composition.revision &&
  consumer.deployment.buildMarker === input.binding.sourceBuildMarker &&
  (source.sourceActor === undefined || priorActorContract?.deployment.buildMarker === source.sourceActor.buildMarker);

const customerExportOnwardMatches = (
  input: NativeReadAdmissionInput,
  sourceOperation: NativeReadRouteScope['operations'][number],
  signedRoute: NativeReadRouteScope,
  native: NativeReadReceiver,
  consumer: InstalledContract,
  destination: InstalledContract,
  rule: GatewayRegisteredWorkloadRule,
): boolean =>
  signedRoute.routeKey !== 'adminCustomerExport' ||
  symmyCustomerExportHops.some(
    (hop) =>
      consumer.manifest.module.id === hop.consumer &&
      input.actor.appId === hop.actor &&
      native.workloadKey === hop.sourceWorkload &&
      signedRoute.operations.length === 1 &&
      sourceOperation.entrypointKey === hop.sourceOperation &&
      sourceOperation.schemaVersion === '1' &&
      input.operationRequirementKey === hop.requirement &&
      destination.manifest.module.id === hop.destination &&
      input.audience === hop.audience &&
      rule.entrypointKey === hop.operation &&
      rule.declarationKey === hop.declaration &&
      rule.legalEntityScope === 'required' &&
      rule.schemaVersion === hop.schemaVersion &&
      rule.workloadKey === hop.workload,
  );

const requireOnwardReadEligibility = Effect.fn('GatewayDelegation.requireOnwardReadEligibility')(function* eligibility(
  input: NativeReadAdmissionInput,
  source: VerifiedNativeReadSource,
  signedRoute: NativeReadRouteScope,
  native: NativeReadReceiver,
) {
  const consumer = input.installed.contracts.find(
    (contract) => contract.deployment.appId === input.binding.sourceAppId,
  );
  const destination = input.installed.contracts.find((contract) => contract.deployment.appId === input.audience);
  const requirements =
    consumer?.manifest.requirements?.operations.filter(
      (requirement) => requirement.key === input.operationRequirementKey,
    ) ?? [];
  const [requirement] = requirements;
  const sourceOperations = signedRoute.operations.filter(
    (operation) =>
      operation.entrypointKey === requirement?.entrypointKey &&
      consumer !== undefined &&
      gatewayPublishedOperationAccess(consumer, operation.entrypointKey, operation.schemaVersion) === 'read',
  );
  const [sourceOperation] = sourceOperations;
  // Native route reads carry current binding evidence, never signed V4 recovery/delivery authority.
  const rules = (input.binding.registeredWorkloads ?? []).filter(
    (rule) =>
      requirement !== undefined &&
      destination !== undefined &&
      rule.audience === input.audience &&
      rule.entrypointKey === requirement.provider.entrypointKey &&
      rule.schemaVersion === requirement.provider.schemaVersion &&
      rule.sourceWorkloadKey === native.workloadKey &&
      rule.jobKey === 'integration.symmy.execute-symmy-job' &&
      rule.sourceActionKey === undefined &&
      rule.workerKey === undefined &&
      rule.recoveryOf === undefined &&
      rule.allowRecoverySource !== true &&
      rule.allowHistoricalDeliveryRecovery !== true,
  );
  const [rule] = rules;
  const priorActor = source.sourceActor;
  const priorActorContract =
    priorActor === undefined
      ? undefined
      : input.installed.contracts.find((contract) => contract.deployment.appId === priorActor.appId);
  if (
    consumer === undefined ||
    destination === undefined ||
    requirements.length !== 1 ||
    requirement === undefined ||
    sourceOperations.length !== 1 ||
    sourceOperation === undefined ||
    rules.length !== 1 ||
    rule === undefined ||
    !customerExportOnwardMatches(input, sourceOperation, signedRoute, native, consumer, destination, rule) ||
    !nativeRouteIdentityMatches(source, signedRoute, native) ||
    !nativeCallingReleaseMatches(input, source, native, consumer, priorActorContract) ||
    requirement.provider.moduleId !== destination.manifest.module.id ||
    gatewayPublishedOperationAccess(destination, rule.entrypointKey, rule.schemaVersion) !== 'read' ||
    !gatewayRegisteredOperationContractAllows(consumer, destination, rule, signedRoute.legalEntityId, {
      requirementKey: input.operationRequirementKey,
      sourceEntrypointKey: sourceOperation.entrypointKey,
      sourceSchemaVersion: sourceOperation.schemaVersion,
    })
  ) {
    return yield* delegationForbidden('conditional_requirement_refused')();
  }
  return { consumer, destination, rule };
});

const intakeCallingReleaseMatches = (input: NativeReadAdmissionInput, source: VerifiedNativeReadSource): boolean =>
  input.actor.appId === input.binding.sourceAppId &&
  input.actor.buildMarker === input.binding.sourceBuildMarker &&
  source.sourceAppId === input.binding.sourceAppId &&
  source.providerKeyId === input.binding.providerKeyId &&
  source.sourceBuildMarker === input.binding.sourceBuildMarker &&
  source.compositionRevision === input.binding.compositionRevision &&
  source.compositionRevision === input.installed.composition.revision;

type OperationRequirement = NonNullable<InstalledContract['manifest']['requirements']>['operations'][number];
const intakeDestinationContractAllows = (
  input: NativeReadAdmissionInput,
  consumer: InstalledContract | undefined,
  destination: InstalledContract | undefined,
  requirements: readonly OperationRequirement[],
  privacyRead: IntakePrivacyRead,
): boolean => {
  const [requirement] = requirements;
  return (
    consumer?.deployment.buildMarker === input.binding.sourceBuildMarker &&
    consumer.manifest.module.id === symmyModule &&
    destination?.manifest.module.id === privacyModule &&
    input.audience === 'privacy' &&
    requirements.length === 1 &&
    requirement !== undefined &&
    requirement.entrypointKey === intakeAction &&
    requirement.provider.moduleId === privacyModule &&
    requirement.provider.entrypointKey === privacyRead.entrypointKey &&
    requirement.provider.schemaVersion === privacyRead.schemaVersion &&
    gatewayPublishedOperationAccess(consumer, intakeAction, '1') === 'write' &&
    gatewayPublishedOperationAccess(destination, privacyRead.entrypointKey, privacyRead.schemaVersion) === 'read'
  );
};

const membershipAdmission = 'privacy.core.admit-source-processing-subjects';
const profileRead = 'commerce.customer-context.api.source-profile-subject';
const profileWorkload = 'commerce.customer-context.source-profile-proof';

const isMembershipProfileRule = (rule: GatewayRegisteredWorkloadRule): boolean =>
  rule.audience === 'commerce-customer-context' &&
  rule.entrypointKey === profileRead &&
  rule.schemaVersion === '1' &&
  rule.declarationKey === 'commerce.customer-context.source-profile-subject.read' &&
  rule.legalEntityScope === 'required' &&
  rule.workloadKey === profileWorkload &&
  rule.sourceWorkloadKey === symmyIntakeReadWorkload &&
  rule.jobKey === 'integration.symmy.execute-symmy-job' &&
  rule.workerKey === undefined &&
  rule.sourceActionKey === undefined &&
  rule.recoveryOf === undefined &&
  rule.allowRecoverySource !== true &&
  rule.allowHistoricalDeliveryRecovery !== true;

const publishesMembershipAdmission = (
  symmy: InstalledContract | undefined,
  actor: VerifiedNativeReadSource['sourceActor'],
): boolean => {
  const admissions =
    symmy?.manifest.requirements?.operations.filter(
      (requirement) => requirement.key === 'integration.symmy.requirement.customer-intake-subject-admission',
    ) ?? [];
  const [admission] = admissions;
  return (
    actor?.appId === symmyAudience &&
    symmy?.manifest.module.id === symmyModule &&
    actor.buildMarker === symmy.deployment.buildMarker &&
    admissions.length === 1 &&
    admission?.entrypointKey === intakeAction &&
    admission.provider.moduleId === privacyModule &&
    admission.provider.entrypointKey === membershipAdmission &&
    admission.provider.schemaVersion === '1' &&
    gatewayPublishedOperationAccess(symmy, intakeAction, '1') === 'write'
  );
};

const isMembershipAdmissionRoute = (route: NativeReadRouteScope): boolean =>
  route.routeKey === 'customerGroupCustomersBatch' &&
  route.membershipWriteEnrolled === true &&
  route.routeCode !== undefined &&
  route.operations.length === 1 &&
  route.operations[0]?.entrypointKey === membershipAdmission &&
  route.operations[0].schemaVersion === '1';

/** The connector's delegated Privacy Action has exactly one native prerequisite, never a generic onward grant. */
const membershipProfileContractAllows = (
  input: NativeReadAdmissionInput,
  source: VerifiedNativeReadSource,
  route: NativeReadRouteScope,
  symmy: InstalledContract | undefined,
  destination: InstalledContract | undefined,
): boolean => {
  const privacy = input.installed.contracts.find((contract) => contract.deployment.appId === 'privacy');
  const rules = (input.binding.registeredWorkloads ?? []).filter(isMembershipProfileRule);
  const [rule] = rules;
  return (
    isMembershipAdmissionRoute(route) &&
    publishesMembershipAdmission(symmy, source.sourceActor) &&
    input.actor.appId === 'privacy' &&
    input.actor.principalId !== source.principal.principalId &&
    privacy?.manifest.module.id === privacyModule &&
    privacy.deployment.buildMarker === input.binding.sourceBuildMarker &&
    input.audience === 'commerce-customer-context' &&
    destination?.manifest.module.id === 'commerce.customer-context' &&
    input.operationRequirementKey === 'privacy.core.requirement.admit-profile-subject' &&
    gatewayPublishedOperationAccess(privacy, membershipAdmission, '1') === 'write' &&
    gatewayPublishedOperationAccess(destination, profileRead, '1') === 'read' &&
    rules.length === 1 &&
    rule !== undefined &&
    gatewayRegisteredOperationContractAllows(privacy, destination, rule, route.legalEntityId, {
      requirementKey: input.operationRequirementKey,
      sourceEntrypointKey: membershipAdmission,
      sourceSchemaVersion: '1',
    })
  );
};

const isIntakeRoute = ({ routeCode, routeKey }: NativeReadRouteScope) =>
  routeCode === undefined ? routeKey === 'customersBatch' : routeKey === 'customerGroupCustomersBatch';

const matchesIntakePrincipal = (source: VerifiedNativeReadSource, route: NativeReadRouteScope): boolean =>
  source.workload === undefined &&
  route.nativeReadReceiver === undefined &&
  isIntakeRoute(route) &&
  source.principal.authMethod === 'api_key' &&
  source.principal.authenticationNamespaceId !== undefined &&
  source.principal.legalEntityId !== undefined &&
  route.legalEntityId === source.principal.legalEntityId &&
  route.principalId === source.principal.principalId &&
  route.tenantId === source.principal.tenantId;

const requireIntakeReadEligibility = Effect.fn('GatewayDelegation.requireIntakeReadEligibility')(function* eligibility(
  input: NativeReadAdmissionInput,
  source: VerifiedNativeReadSource | undefined,
  signedRoute: NativeReadRouteScope | undefined,
) {
  const consumer = input.installed.contracts.find((contract) => contract.deployment.appId === symmyAudience);
  const destination = input.installed.contracts.find((contract) => contract.deployment.appId === input.audience);
  const requirements =
    consumer?.manifest.requirements?.operations.filter(
      (requirement) => requirement.key === input.operationRequirementKey,
    ) ?? [];
  if (
    source === undefined ||
    signedRoute === undefined ||
    !matchesIntakePrincipal(source, signedRoute) ||
    !intakeCallingReleaseMatches(input, source)
  ) {
    return yield* delegationForbidden('conditional_requirement_refused')();
  }
  const routeRequest: RouteRequest =
    signedRoute.routeCode === undefined
      ? { routeKey: 'customersBatch' }
      : { code: signedRoute.routeCode, routeKey: 'customerGroupCustomersBatch' };
  if (source.sourceActor !== undefined) {
    if (!membershipProfileContractAllows(input, source, signedRoute, consumer, destination)) {
      return yield* delegationForbidden('conditional_requirement_refused')();
    }
    return {
      destinationModuleId: 'commerce.customer-context',
      entrypointKey: profileRead,
      membershipProfile: true as const,
      originalWorkloadKey: admissionWorkload,
      routeRequest,
      schemaVersion: '1',
      signedRoute,
      source,
      sourceModuleId: privacyModule,
      workloadKey: profileWorkload,
    };
  }
  const privacyRead = intakePrivacyReads.get(input.operationRequirementKey);
  if (
    privacyRead === undefined ||
    !privacyRead.routeKeys.includes(signedRoute.routeKey) ||
    input.actor.appId !== symmyAudience ||
    !signedRoute.operations.some(
      (operation) => operation.entrypointKey === intakeAction && operation.schemaVersion === '1',
    ) ||
    !intakeDestinationContractAllows(input, consumer, destination, requirements, privacyRead)
  ) {
    return yield* delegationForbidden('conditional_requirement_refused')();
  }
  return {
    destinationModuleId: privacyModule,
    entrypointKey: privacyRead.entrypointKey,
    originalWorkloadKey: admissionWorkload,
    routeRequest,
    schemaVersion: privacyRead.schemaVersion,
    signedRoute,
    source,
    sourceModuleId: symmyModule,
    workloadKey: symmyIntakeReadWorkload,
  };
});

export const symmyNativeRoutePolicy: NativeRoutePolicy = {
  admitIntake: requireIntakeReadEligibility,
  admitOnward: requireOnwardReadEligibility,
  authContextJobKey: 'integration.symmy.route-read',
};
