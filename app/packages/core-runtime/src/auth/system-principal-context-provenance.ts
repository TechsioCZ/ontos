import { Data, Effect, Schema, SchemaIssue } from 'effect';
import type { DateTime, Redacted } from 'effect';

import { decodedStringBrand } from '../actions/string-schemas.ts';
import {
  DeclarationKeySchema,
  EntrypointKeySchema,
  JobKeySchema,
  WorkloadKeySchema,
} from './registered-gateway-workload-keys.ts';
import type { GatewayAssertionRedemptionError } from './gateway-assertion-redemption.ts';
import { TrustedPrincipalContextSchema } from '../actions/principal-context.ts';
import {
  readPrincipalContextProvenanceSeal,
  sealPrincipalContextProvenance,
} from './principal-context-provenance-seal.ts';
import type { TrustedPrincipalContext } from '../actions/principal-context.ts';

const SystemPrincipalContextSchema = Schema.Struct({
  authMethod: Schema.Literal('system'),
});
const SessionPrincipalContextSchema = Schema.Struct({
  authMethod: Schema.Literal('session'),
});
const CompositionRevisionSchema = Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u));
const systemProvenance = Object.freeze({ kind: 'system' });
const supportRecoveryProvenance = Object.freeze({ kind: 'support_recovery' });
const redeemedGatewayProvenance = Object.freeze({ kind: 'redeemed_gateway' });

/**
 * The redeemed gateway assertion a trusted database scope can be established from. It lives only in
 * the module-private provenance store, so it is never a property of, or serialized with, the context.
 */
export interface GatewayScopeAssertion {
  readonly assertion: Redacted.Redacted;
  readonly audience: string;
  /** Signed source for a nested evidence Read only. Never substitutes for the caller's own company authority. */
  readonly prerequisiteRoute?: RegisteredGatewayRouteScope | undefined;
}

/**
 * The calling module of a delegated (version 3) gateway assertion. Only the Shell signs it, so a receiver can
 * trust it as the module that made the call, separately from the subject the call is done for.
 */
export interface VerifiedGatewayActor {
  readonly appId: string;
  readonly buildMarker: string;
  readonly principalId: string;
}

const uuid = Schema.String.check(Schema.isUUID());
const AdmissionInvocationIdSchema = decodedStringBrand(uuid, 'AdmissionInvocationId');
const ClaimIdSchema = decodedStringBrand(Schema.NonEmptyString, 'OutboxClaimId');
const LegalEntityIdSchema = decodedStringBrand(uuid, 'LegalEntityId');
const PrincipalIdSchema = decodedStringBrand(uuid, 'PrincipalId');
const SourceAppIdSchema = decodedStringBrand(Schema.NonEmptyString, 'GatewayWorkloadSourceAppId');
const TenantIdSchema = decodedStringBrand(uuid, 'TenantId');
const WorkerKeySchema = decodedStringBrand(Schema.NonEmptyString, 'OutboxWorkerKey');
const WorkerModuleKeySchema = decodedStringBrand(Schema.NonEmptyString, 'OutboxWorkerModuleKey');
const PrincipalContextProvenanceCarrierSchema = Schema.Struct({
  authMethod: TrustedPrincipalContextSchema.fields.authMethod,
  principalId: PrincipalIdSchema,
  tenantId: TenantIdSchema,
});
const OperationalLegalEntityCarrierSchema = Schema.Struct({ legalEntityId: LegalEntityIdSchema });

const ActionIdempotencyKeySchema = decodedStringBrand(Schema.NonEmptyString, 'ActionIdempotencyKey');
const ActionKeySchema = decodedStringBrand(Schema.NonEmptyString, 'ActionKey');
const RequestHashSchema = Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u));

/** Historical owner evidence authorizes only the exact independently authorized receipt Read. */
export const RegisteredGatewayRecoverySchema = Schema.Struct({
  originalActionInvocationId: AdmissionInvocationIdSchema,
  originalActionKey: ActionKeySchema,
  originalAuthContextRef: Schema.NonEmptyString,
  originalIdempotencyKey: ActionIdempotencyKeySchema,
  originalPrincipalId: PrincipalIdSchema,
  originalRequestHash: RequestHashSchema,
  requestHash: RequestHashSchema,
});
export type RegisteredGatewayRecovery = typeof RegisteredGatewayRecoverySchema.Type;

export const RegisteredGatewayOrganizationProcessingReadSchema = Schema.Struct({ requestHash: RequestHashSchema });
export type RegisteredGatewayOrganizationProcessingRead = typeof RegisteredGatewayOrganizationProcessingReadSchema.Type;

/**
 * The one invitation proof the intent of a current handoff delivery was accepted for (#2380): what the Shell traced from
 * Core's own records of that delivery, never what the caller names. It names references only. The invitation owner
 * releases no other proof under a workload that carries it; a workload without it states nothing.
 */
const RegisteredGatewayInvitationHandoffSchema = Schema.Struct({
  intentId: decodedStringBrand(Schema.NonEmptyString, 'InvitationHandoffIntentId'),
  issueActionInvocationId: AdmissionInvocationIdSchema,
  proofReference: Schema.NonEmptyString,
});
export type RegisteredGatewayInvitationHandoff = typeof RegisteredGatewayInvitationHandoffSchema.Type;

/** Signed by Shell only after native delivery and registered binding admission. */
export const RegisteredGatewayWorkloadSchema = Schema.Struct({
  admissionInvocationId: AdmissionInvocationIdSchema,
  bindingIncarnation: Schema.String.check(Schema.isUUID()),
  claimId: Schema.optionalKey(ClaimIdSchema),
  declarationKey: DeclarationKeySchema,
  entrypointKey: EntrypointKeySchema,
  invitationHandoff: Schema.optionalKey(RegisteredGatewayInvitationHandoffSchema),
  jobKey: JobKeySchema,
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  legalEntityScope: Schema.Literals(['forbidden', 'optional', 'required']),
  organizationProcessingRead: Schema.optionalKey(RegisteredGatewayOrganizationProcessingReadSchema),
  originalOwnerBindingIncarnation: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
  originalPrincipalId: PrincipalIdSchema,
  originalWorkloadBindingIncarnation: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
  originalWorkloadKey: Schema.optionalKey(WorkloadKeySchema),
  recovery: Schema.optionalKey(RegisteredGatewayRecoverySchema),
  runReference: Schema.String.check(Schema.isUUID()),
  schemaVersion: Schema.NonEmptyString,
  sourceAppId: SourceAppIdSchema,
  sourceBuildMarker: Schema.NonEmptyString,
  sourceMode: Schema.Literals(['worker', 'admission', 'historical_delivery']),
  workerKey: Schema.optionalKey(WorkerKeySchema),
  workerModuleKey: Schema.optionalKey(WorkerModuleKeySchema),
  workloadKey: WorkloadKeySchema,
}).check(
  Schema.makeFilter((workload) =>
    workload.organizationProcessingRead === undefined ||
    (workload.recovery === undefined &&
      workload.legalEntityScope === 'required' &&
      workload.legalEntityId !== undefined)
      ? undefined
      : 'Organization processing authority permits only its exact scoped Read without recovery',
  ),
  Schema.makeFilter((workload) =>
    workload.invitationHandoff === undefined ||
    (workload.sourceMode === 'worker' &&
      workload.claimId !== undefined &&
      workload.legalEntityId !== undefined &&
      workload.recovery === undefined)
      ? undefined
      : 'An invitation handoff belongs only to the current claim of one company-scoped worker delivery',
  ),
  Schema.makeFilter((workload) =>
    workload.sourceMode !== 'historical_delivery' ||
    (workload.recovery !== undefined &&
      workload.claimId === undefined &&
      workload.workerKey !== undefined &&
      workload.workerModuleKey !== undefined)
      ? undefined
      : 'Historical deliveries authorize only exact recovery reads without a current claim',
  ),
  Schema.makeFilter((workload) =>
    workload.recovery !== undefined ||
    (workload.originalWorkloadKey !== undefined &&
      workload.originalWorkloadBindingIncarnation !== undefined &&
      workload.originalOwnerBindingIncarnation !== undefined)
      ? undefined
      : 'Fresh workload authority requires the current original admission and owner bindings',
  ),
);
export type RegisteredGatewayWorkload = typeof RegisteredGatewayWorkloadSchema.Type;

const routeIdentity = Schema.NonEmptyString.check(Schema.isMaxLength(200), Schema.isTrimmed());
const routeOperation = Schema.Struct({
  entrypointKey: decodedStringBrand(routeIdentity, 'GatewayRouteEntrypointKey'),
  schemaVersion: Schema.NonEmptyString.check(Schema.isMaxLength(40), Schema.isTrimmed()),
});

/** A synchronous source Read has a live integration admission and native receiver, not an invented Action receipt. */
export const NativeRouteReadReceiverSchema = Schema.Struct({
  bindingIncarnation: uuid,
  enrollmentLegalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  originalPrincipalId: PrincipalIdSchema,
  originalWorkloadBindingIncarnation: uuid,
  originalWorkloadKey: WorkloadKeySchema,
  requestHash: Schema.optionalKey(RequestHashSchema),
  workloadKey: WorkloadKeySchema,
});

/** Shell-attested finite operations for one admitted private route in its exact receiver scope (Tenant or company). */
export const RegisteredGatewayRouteScopeSchema = Schema.Struct({
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  mappingVersion: Schema.optionalKey(routeIdentity),
  /** Enrolled Membership write on the selected source route, attested by Shell, never a request flag. */
  membershipWriteEnrolled: Schema.optionalKey(Schema.Literal(true)),
  nativeReadReceiver: Schema.optionalKey(NativeRouteReadReceiverSchema),
  operations: Schema.Array(routeOperation).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(32),
    Schema.makeFilter((operations) =>
      new Set(operations.map((operation) => operation.entrypointKey)).size === operations.length
        ? undefined
        : 'A registered route scope must name distinct operation entrypoints',
    ),
  ),
  principalId: PrincipalIdSchema,
  replayIdempotencyDigest: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)).pipe(Schema.brand('GatewayRouteReplayDigest')),
  ),
  routeCode: Schema.optionalKey(
    Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300)),
  ),
  routeId: decodedStringBrand(uuid, 'GatewayRouteId'),
  routeKey: decodedStringBrand(routeIdentity, 'GatewayRouteKey'),
  routeRevision: decodedStringBrand(routeIdentity, 'GatewayRouteRevision'),
  sourceMappingVersion: Schema.optionalKey(routeIdentity),
  sourceRouteId: decodedStringBrand(uuid, 'GatewaySourceRouteId'),
  sourceRouteRevision: decodedStringBrand(routeIdentity, 'GatewaySourceRouteRevision'),
  tenantId: TenantIdSchema,
});
export type RegisteredGatewayRouteScope = typeof RegisteredGatewayRouteScopeSchema.Type;

export const PrivacyDispatchOperationSchema = Schema.Literals([
  'SymmyRetention',
  'SymmyReceipt',
  'CommunicationsReceipt',
  'PrivacyEligibility',
  'PrivacyOutcome',
]);
export type PrivacyDispatchOperation = typeof PrivacyDispatchOperationSchema.Type;
const FiniteGatewayOperationTargetSchema = Schema.Struct({
  access: Schema.Literals(['read', 'write']),
  appId: decodedStringBrand(routeIdentity, 'FiniteGatewayTargetAppId'),
  declarationKey: DeclarationKeySchema,
  entrypointKey: EntrypointKeySchema,
  legalEntityScope: Schema.Literals(['optional', 'required']),
  moduleId: decodedStringBrand(routeIdentity, 'FiniteGatewayTargetModuleId'),
  schemaVersion: Schema.NonEmptyString.check(Schema.isMaxLength(40), Schema.isTrimmed()),
});
export type FiniteGatewayOperationTarget = typeof FiniteGatewayOperationTargetSchema.Type;
/**
 * The consumer's own follow-up of a reported outcome: an Action of the consumer that a human ran later, the consumer's own
 * message of that Action and the consumer's own worker that carries it. Derived from the composition, never from the wire.
 */
const FiniteDispatchContinuationAuthoritySchema = Schema.Struct({
  actionKey: ActionKeySchema,
  topic: routeIdentity,
  workerKey: WorkerKeySchema,
});
const FiniteDispatchAuthoritySchema = Schema.Struct({
  consumerModuleKey: WorkerModuleKeySchema,
  continuation: Schema.optionalKey(FiniteDispatchContinuationAuthoritySchema),
  originActionKey: ActionKeySchema,
  originCapabilityKey: DeclarationKeySchema,
  producerModuleKey: WorkerModuleKeySchema,
  subjectResourceType: routeIdentity,
  targetAccess: Schema.Literals(['tenant-scope', 'tenant-unrestricted-list', 'delegated-actor']),
  topic: routeIdentity,
  workerKey: WorkerKeySchema,
});
type FiniteDispatchAuthority = typeof FiniteDispatchAuthoritySchema.Type;
const SealedFiniteGatewayTargetSchema = Schema.Struct({ target: FiniteGatewayOperationTargetSchema });
const SealedFiniteDispatchAuthoritySchema = Schema.Struct({
  authority: FiniteDispatchAuthoritySchema,
  target: FiniteGatewayOperationTargetSchema,
});
export const RegisteredGatewayPrivacyDispatchSchema = Schema.Struct({
  authority: Schema.optionalKey(FiniteDispatchAuthoritySchema),
  claimId: Schema.optionalKey(ClaimIdSchema),
  /** Only a continuation: the consumer's own claimed delivery that carries the later human-recorded outcome. */
  continuationDeliveryId: Schema.optionalKey(decodedStringBrand(uuid, 'PrivacyDispatchContinuationDeliveryId')),
  deliveryId: decodedStringBrand(uuid, 'PrivacyDispatchDeliveryId'),
  dispatchInvocationId: AdmissionInvocationIdSchema,
  domainEventId: decodedStringBrand(uuid, 'PrivacyDispatchDomainEventId'),
  governanceLegalEntityId: LegalEntityIdSchema,
  handoffHash: RequestHashSchema,
  measureId: decodedStringBrand(Schema.NonEmptyString, 'PrivacyMeasureId'),
  messageId: decodedStringBrand(uuid, 'PrivacyDispatchMessageId'),
  operation: PrivacyDispatchOperationSchema,
  principalId: PrincipalIdSchema,
  requestHash: RequestHashSchema,
  sourceMode: Schema.Literals(['worker', 'dispatch', 'continuation']),
  target: Schema.optionalKey(FiniteGatewayOperationTargetSchema),
  taskId: decodedStringBrand(Schema.NonEmptyString, 'PrivacyTaskId'),
  tenantId: TenantIdSchema,
  workerKey: Schema.optionalKey(WorkerKeySchema),
  workerModuleKey: Schema.optionalKey(WorkerModuleKeySchema),
}).check(
  Schema.makeFilter((value) => {
    if (value.sourceMode === 'continuation') {
      return value.claimId !== undefined &&
        value.workerKey !== undefined &&
        value.workerModuleKey !== undefined &&
        value.continuationDeliveryId !== undefined &&
        value.operation === 'PrivacyOutcome'
        ? undefined
        : 'A Privacy dispatch continuation reports exactly one outcome under its current native claim';
    }
    if (value.continuationDeliveryId !== undefined) {
      return 'Only a Privacy dispatch continuation names a continuation delivery';
    }
    if (value.sourceMode === 'worker') {
      return value.claimId !== undefined && value.workerKey !== undefined && value.workerModuleKey !== undefined
        ? undefined
        : 'A worker Privacy dispatch requires its current native claim';
    }
    return value.claimId === undefined && value.workerKey === undefined && value.workerModuleKey === undefined
      ? undefined
      : 'Durable dispatch authority permits only its exact receipt read';
  }),
);
export type RegisteredGatewayPrivacyDispatch = typeof RegisteredGatewayPrivacyDispatchSchema.Type;
export const RegisteredGatewayOrganizationGovernanceReadSchema = Schema.Struct({
  governanceLegalEntityId: LegalEntityIdSchema,
  principalId: PrincipalIdSchema,
  requestHash: RequestHashSchema,
  target: Schema.optionalKey(FiniteGatewayOperationTargetSchema),
  tenantId: TenantIdSchema,
});
export type RegisteredGatewayOrganizationGovernanceRead = typeof RegisteredGatewayOrganizationGovernanceReadSchema.Type;
/** Receiver policy derived from verified claims, not a field carried by the signed or public wire. */
export const GatewayOriginalAdmissionCustodySchema = Schema.Literals([
  'registered_workload',
  'native_tenant',
  'native_company',
]);
export type GatewayOriginalAdmissionCustody = typeof GatewayOriginalAdmissionCustodySchema.Type;

interface RedeemedGatewayProvenance {
  readonly actor?: VerifiedGatewayActor | undefined;
  readonly compositionRevision: string;
  readonly organizationGovernanceRead?: RegisteredGatewayOrganizationGovernanceRead | undefined;
  readonly originalAdmissionCustody?: GatewayOriginalAdmissionCustody | undefined;
  readonly privacyDispatch?: RegisteredGatewayPrivacyDispatch | undefined;
  /** Present on a context an assertion accepted more than once admitted; Core has its time judged (`GatewayReadLease`). */
  readonly readLease?: GatewayReadLease | undefined;
  readonly repeatableRead?: true;
  readonly routeScope?: RegisteredGatewayRouteScope | undefined;
  readonly scopeAssertion?: GatewayScopeAssertion | undefined;
  readonly storefrontSearchRead?: VerifiedStorefrontSearchRead | undefined;
  readonly workload?: RegisteredGatewayWorkload | undefined;
}

/**
 * The time of one presentation of an assertion a receiver accepts more than once. Nothing redeems such an assertion, so
 * no ledger statement judges its time; Core has it judged at the database's own instant before the read it admits runs,
 * once per presentation. The verifier writes the rule, Core only states the instant. Until then the context is nobody's
 * authority: no operational scope resolves from it, so an operation that has no read to judge it for cannot run on it.
 */
export interface GatewayReadLease {
  readonly admit: (databaseNow: DateTime.Utc) => Effect.Effect<void, GatewayAssertionRedemptionError>;
  /** Whether this presentation was judged and accepted. */
  readonly admitted: Effect.Effect<boolean>;
}

/**
 * A storefront search read assertion (`STOREFRONT_SEARCH_READ_USE` of `@app/shared-contracts`): the one assertion a
 * receiver accepts more than once, until `expiresAtEpochSeconds`. `jti` names it for the receiver's reuse of its admission.
 */
export interface VerifiedStorefrontSearchRead {
  readonly expiresAtEpochSeconds: number;
  readonly jti: string;
}

const GatewayScopeAssertionSchema = Schema.Struct({
  assertion: Schema.Redacted(Schema.String),
  audience: Schema.String.check(Schema.isMinLength(1)),
  prerequisiteRoute: Schema.optionalKey(RegisteredGatewayRouteScopeSchema),
});
const VerifiedGatewayActorSchema = Schema.Struct({
  appId: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('GatewayActorAppId')),
  buildMarker: Schema.String.check(Schema.isMinLength(1)),
  principalId: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('GatewayActorPrincipalId')),
});

const PrincipalContextProvenanceInvariant = Schema.TaggedError<Error>()('PrincipalContextProvenanceInvariant', {
  reason: Schema.String,
});

export class TrustedPrincipalContextDecodeError extends Data.TaggedError('TrustedPrincipalContextDecodeError')<{
  readonly cause?: unknown;
}> {}

type PrincipalContextProvenanceToken =
  | typeof supportRecoveryProvenance
  | typeof systemProvenance
  | typeof redeemedGatewayProvenance;

export interface PrincipalContextProvenance {
  readonly actionRegistration?: object;
  readonly redeemedGateway?: RedeemedGatewayProvenance;
  readonly token: PrincipalContextProvenanceToken;
}

const attachPrincipalContextProvenance = <Context extends TrustedPrincipalContext>(
  context: Context,
  provenance: PrincipalContextProvenance,
): Context => {
  const carrier = { ...context };
  sealPrincipalContextProvenance(carrier, provenance);
  return Object.freeze(carrier);
};

const isProvenanceCarrier = Schema.is(PrincipalContextProvenanceCarrierSchema);
const isTrustedPrincipalContext = Schema.is(TrustedPrincipalContextSchema);
const isOperationalLegalEntityCarrier = Schema.is(OperationalLegalEntityCarrierSchema);
const omitLegalEntity = (context: { readonly legalEntityId: string }) =>
  Object.fromEntries(Object.entries(context).filter(([key]) => key !== 'legalEntityId'));

const readPrincipalContextProvenance = <Context>(
  context: Context,
  token: PrincipalContextProvenanceToken,
): PrincipalContextProvenance | undefined => {
  if (!isProvenanceCarrier(context)) {
    return undefined;
  }
  // Most reads ask for a provenance the context does not carry: the seal answers that before the shape is checked.
  const provenance = readPrincipalContextProvenanceSeal(context);
  if (provenance?.token !== token) {
    return undefined;
  }
  if (!isTrustedPrincipalContext(context)) {
    // A derived operational scope carries the signed company separately from the tenant-local system Principal.
    const gateway = provenance.redeemedGateway;
    const registeredCompany =
      gateway?.workload?.legalEntityId ??
      (gateway?.routeScope?.nativeReadReceiver === undefined ? undefined : gateway.routeScope.legalEntityId);
    // A resolved system Principal of an enrolled workload may be bound to one Legal Entity of its Tenant by the
    // resolver alone (`resolveEnrolled` with a Legal Entity); the seal then carries system provenance, and the carrier
    // is that Principal plus only the company.
    const boundSystemPrincipal =
      token === systemProvenance &&
      isOperationalLegalEntityCarrier(context) &&
      isTrustedPrincipalContext(omitLegalEntity(context));
    const gatewayWorkloadScope =
      registeredCompany !== undefined &&
      isOperationalLegalEntityCarrier(context) &&
      context.legalEntityId === registeredCompany &&
      isTrustedPrincipalContext(omitLegalEntity(context));
    if (!(boundSystemPrincipal || gatewayWorkloadScope)) {
      return undefined;
    }
  }
  return provenance;
};

const hasSystemProvenance = <Context>(context: Context): boolean =>
  readPrincipalContextProvenance(context, systemProvenance) !== undefined;

const readSupportRecoveryAction = <Context>(context: Context): object | null =>
  readPrincipalContextProvenance(context, supportRecoveryProvenance)?.actionRegistration ?? null;

const readRedeemedGatewayProvenance = <Context>(context: Context): RedeemedGatewayProvenance | undefined =>
  readPrincipalContextProvenance(context, redeemedGatewayProvenance)?.redeemedGateway;

const hasRedeemedGatewayProvenance = <Context>(context: Context): boolean =>
  readRedeemedGatewayProvenance(context) !== undefined;

const failProvenanceInvariant = (reason: string): never => {
  throw new PrincipalContextProvenanceInvariant({ reason });
};

export const trustResolvedSystemPrincipalContext = <Context extends TrustedPrincipalContext>(
  context: Context,
): Context => {
  if (!Schema.is(SystemPrincipalContextSchema)(context)) {
    return failProvenanceInvariant('Only resolved system contexts can carry system provenance');
  }
  return attachPrincipalContextProvenance(context, { token: systemProvenance });
};

export const isTrustedSystemPrincipalContext = <Context>(context: Context): boolean =>
  (hasSystemProvenance(context) ||
    readRedeemedGatewayProvenance(context)?.workload !== undefined ||
    readRedeemedGatewayProvenance(context)?.routeScope?.nativeReadReceiver !== undefined) &&
  Schema.is(SystemPrincipalContextSchema)(context);

const routeScopeMatchesPrincipal = (
  routeScope: RegisteredGatewayRouteScope,
  context: TrustedPrincipalContext,
  actor: VerifiedGatewayActor | undefined,
  workload: RegisteredGatewayWorkload | undefined,
): boolean =>
  Schema.is(RegisteredGatewayRouteScopeSchema)(routeScope) &&
  (actor === undefined ||
    (routeScope.nativeReadReceiver !== undefined &&
      actor.principalId !== context.principalId &&
      actor.principalId !== routeScope.nativeReadReceiver.originalPrincipalId)) &&
  workload === undefined &&
  (routeScope.nativeReadReceiver === undefined
    ? context.authMethod === 'api_key' &&
      context.authenticationNamespaceId !== undefined &&
      context.legalEntityId === routeScope.legalEntityId
    : context.authMethod === 'system' &&
      context.authenticationNamespaceId === undefined &&
      (context.legalEntityId === undefined || context.legalEntityId === routeScope.legalEntityId)) &&
  context.principalId === routeScope.principalId &&
  context.tenantId === routeScope.tenantId;

/** Copies and freezes a workload with every nested restriction it carries, so no caller keeps a mutable part of it. */
export const freezeRegisteredGatewayWorkload = (workload: RegisteredGatewayWorkload): RegisteredGatewayWorkload => {
  const snapshot = { ...workload };
  if (workload.invitationHandoff !== undefined) {
    snapshot.invitationHandoff = Object.freeze({ ...workload.invitationHandoff });
  }
  if (workload.organizationProcessingRead !== undefined) {
    snapshot.organizationProcessingRead = Object.freeze({ ...workload.organizationProcessingRead });
  }
  if (workload.recovery !== undefined) {
    snapshot.recovery = Object.freeze({ ...workload.recovery });
  }
  return Object.freeze(snapshot);
};

/** The worker a dispatch names is exactly the one its derived authority approves for its source mode. */
const privacyDispatchWorkerMatchesAuthority = (
  dispatch: RegisteredGatewayPrivacyDispatch,
  authority: FiniteDispatchAuthority,
): boolean => {
  if (dispatch.sourceMode === 'dispatch') {
    return true;
  }
  const workerKey = dispatch.sourceMode === 'continuation' ? authority.continuation?.workerKey : authority.workerKey;
  return (
    workerKey !== undefined &&
    dispatch.workerKey === workerKey &&
    dispatch.workerModuleKey === authority.consumerModuleKey
  );
};

const privacyDispatchMatchesPrincipal = (
  dispatch: RegisteredGatewayPrivacyDispatch,
  context: TrustedPrincipalContext,
  actor: VerifiedGatewayActor | undefined,
  workload: RegisteredGatewayWorkload | undefined,
  route: RegisteredGatewayRouteScope | undefined,
): boolean =>
  Schema.is(RegisteredGatewayPrivacyDispatchSchema)(dispatch) &&
  dispatch.target !== undefined &&
  dispatch.authority !== undefined &&
  privacyDispatchWorkerMatchesAuthority(dispatch, dispatch.authority) &&
  actor !== undefined &&
  workload === undefined &&
  route === undefined &&
  (context.authMethod === 'session' || context.authMethod === 'api_key') &&
  context.impersonatedByPrincipalId === undefined &&
  context.principalId === dispatch.principalId &&
  context.tenantId === dispatch.tenantId &&
  context.legalEntityId === dispatch.governanceLegalEntityId;

const organizationGovernanceReadMatchesPrincipal = (
  read: RegisteredGatewayOrganizationGovernanceRead,
  context: TrustedPrincipalContext,
  actor: VerifiedGatewayActor | undefined,
  workload: RegisteredGatewayWorkload | undefined,
  route: RegisteredGatewayRouteScope | undefined,
  dispatch: RegisteredGatewayPrivacyDispatch | undefined,
): boolean =>
  workload === undefined &&
  route === undefined &&
  dispatch === undefined &&
  Schema.is(RegisteredGatewayOrganizationGovernanceReadSchema)(read) &&
  read.target?.access === 'read' &&
  read.target.legalEntityScope === 'required' &&
  actor !== undefined &&
  (context.authMethod === 'session' || context.authMethod === 'api_key') &&
  context.authenticationNamespaceId !== undefined &&
  context.impersonatedByPrincipalId === undefined &&
  context.principalId === read.principalId &&
  context.tenantId === read.tenantId &&
  context.legalEntityId === read.governanceLegalEntityId;

const freezeFiniteGatewayMetadata = <
  Metadata extends { readonly authority?: FiniteDispatchAuthority; readonly target?: FiniteGatewayOperationTarget },
>(
  metadata: Metadata | undefined,
) => {
  if (metadata === undefined) {
    return metadata;
  }
  const snapshot = { ...metadata };
  if (metadata.target !== undefined) {
    Object.assign(snapshot, { target: Object.freeze({ ...metadata.target }) });
  }
  if (metadata.authority !== undefined) {
    const { continuation } = metadata.authority;
    Object.assign(snapshot, {
      authority: Object.freeze(
        continuation === undefined
          ? { ...metadata.authority }
          : { ...metadata.authority, continuation: Object.freeze({ ...continuation }) },
      ),
    });
  }
  return Object.freeze(snapshot);
};

const freezeRegisteredGatewayRouteScope = (routeScope: RegisteredGatewayRouteScope | undefined) => {
  if (routeScope === undefined) {
    return routeScope;
  }
  const snapshot = {
    ...routeScope,
    operations: Object.freeze(routeScope.operations.map((operation) => Object.freeze({ ...operation }))),
  };
  if (routeScope.nativeReadReceiver !== undefined) {
    snapshot.nativeReadReceiver = Object.freeze({ ...routeScope.nativeReadReceiver });
  }
  return Object.freeze(snapshot);
};

const freezeGatewayScopeAssertion = (
  scopeAssertion: GatewayScopeAssertion | undefined,
  context: TrustedPrincipalContext,
  actor: VerifiedGatewayActor | undefined,
  workload: RegisteredGatewayWorkload | undefined,
  routeScope: RegisteredGatewayRouteScope | undefined,
): GatewayScopeAssertion | undefined => {
  if (scopeAssertion === undefined) {
    return undefined;
  }
  const { assertion, audience, prerequisiteRoute: prerequisite } = scopeAssertion;
  if (prerequisite === undefined) {
    return Object.freeze({ assertion, audience });
  }
  if (
    actor === undefined ||
    actor.principalId === context.principalId ||
    routeScope !== undefined ||
    prerequisite.nativeReadReceiver !== undefined ||
    prerequisite.legalEntityId === undefined ||
    prerequisite.operations.length !== 1 ||
    !routeScopeMatchesPrincipal(prerequisite, context, undefined, workload)
  ) {
    return failProvenanceInvariant('An evidence prerequisite requires the exact delegated API principal and company');
  }
  return Object.freeze({ assertion, audience, prerequisiteRoute: freezeRegisteredGatewayRouteScope(prerequisite) });
};

/**
 * Marks a context only after an audience-bound gateway assertion has been verified and redeemed. The
 * optional scope assertion is the redeemed token a trusted database scope is established from.
 */
export const trustVerifiedGatewayPrincipalContext = <Context extends TrustedPrincipalContext>(
  context: Context,
  compositionRevision: string,
  scopeAssertion?: GatewayScopeAssertion,
  actor?: VerifiedGatewayActor,
  workload?: RegisteredGatewayWorkload,
  routeScope?: RegisteredGatewayRouteScope,
  privacyDispatch?: RegisteredGatewayPrivacyDispatch,
  organizationGovernanceRead?: RegisteredGatewayOrganizationGovernanceRead,
  originalAdmissionCustody?: GatewayOriginalAdmissionCustody,
): Context => {
  if (!Schema.is(CompositionRevisionSchema)(compositionRevision)) {
    return failProvenanceInvariant('Verified gateway provenance requires its signed composition revision');
  }
  if (scopeAssertion !== undefined && !Schema.is(GatewayScopeAssertionSchema)(scopeAssertion)) {
    return failProvenanceInvariant('A gateway scope assertion requires its audience and redacted assertion');
  }
  if (actor !== undefined && !Schema.is(VerifiedGatewayActorSchema)(actor)) {
    return failProvenanceInvariant('A gateway actor requires its app identifier, build marker and principal');
  }
  if (
    workload !== undefined &&
    (!Schema.is(RegisteredGatewayWorkloadSchema)(workload) ||
      actor !== undefined ||
      !Schema.is(SystemPrincipalContextSchema)(context))
  ) {
    return failProvenanceInvariant('A workload gateway context requires a registered system workload');
  }
  if (routeScope !== undefined && !routeScopeMatchesPrincipal(routeScope, context, actor, workload)) {
    return failProvenanceInvariant(
      'A registered route scope requires its exact authenticated principal and receiver scope',
    );
  }
  if (
    privacyDispatch !== undefined &&
    !privacyDispatchMatchesPrincipal(privacyDispatch, context, actor, workload, routeScope)
  ) {
    return failProvenanceInvariant('A Privacy dispatch requires its exact human and governance context');
  }
  if (
    organizationGovernanceRead !== undefined &&
    !organizationGovernanceReadMatchesPrincipal(
      organizationGovernanceRead,
      context,
      actor,
      workload,
      routeScope,
      privacyDispatch,
    )
  ) {
    return failProvenanceInvariant(
      'An Organization governance read requires its exact original human and governance scope',
    );
  }
  const redeemedGateway: RedeemedGatewayProvenance = Object.freeze({
    actor:
      actor === undefined
        ? undefined
        : Object.freeze({ appId: actor.appId, buildMarker: actor.buildMarker, principalId: actor.principalId }),
    compositionRevision,
    organizationGovernanceRead: freezeFiniteGatewayMetadata(organizationGovernanceRead),
    originalAdmissionCustody,
    privacyDispatch: freezeFiniteGatewayMetadata(privacyDispatch),
    routeScope: freezeRegisteredGatewayRouteScope(routeScope),
    scopeAssertion: freezeGatewayScopeAssertion(scopeAssertion, context, actor, workload, routeScope),
    workload: workload === undefined ? undefined : freezeRegisteredGatewayWorkload(workload),
  });
  return Object.freeze(
    attachPrincipalContextProvenance(context, { redeemedGateway, token: redeemedGatewayProvenance }),
  );
};

/** Returns only the revision carried by this exact verified and redeemed context. */
export const readVerifiedGatewayCompositionRevision = <Context>(context: Context): string | undefined =>
  readRedeemedGatewayProvenance(context)?.compositionRevision;

/** Returns the finite read marker only for this exact verified and redeemed human context. */
export const readVerifiedGatewayOrganizationGovernanceRead = <Context>(
  context: Context,
): (RegisteredGatewayOrganizationGovernanceRead & typeof SealedFiniteGatewayTargetSchema.Type) | undefined => {
  const read = readRedeemedGatewayProvenance(context)?.organizationGovernanceRead;
  return Schema.is(SealedFiniteGatewayTargetSchema)(read) ? read : undefined;
};

/** Only the verifier's classification sealed on this exact redeemed context can select original-binding checks. */
export const readVerifiedOriginalAdmissionCustody = <Context>(
  context: Context,
): GatewayOriginalAdmissionCustody | undefined => readRedeemedGatewayProvenance(context)?.originalAdmissionCustody;

/** Returns the redeemed gateway assertion carried by this exact verified context, if any. */
export const readVerifiedGatewayScopeAssertion = <Context>(context: Context): GatewayScopeAssertion | undefined =>
  readRedeemedGatewayProvenance(context)?.scopeAssertion;

/** Returns the calling module that a delegated gateway assertion names, if this context carries one. */
export const readVerifiedGatewayActor = <Context>(context: Context): VerifiedGatewayActor | undefined =>
  readRedeemedGatewayProvenance(context)?.actor;

export const readVerifiedGatewayWorkload = <Context>(context: Context): RegisteredGatewayWorkload | undefined =>
  readRedeemedGatewayProvenance(context)?.workload;

/** Returns only the signed finite native Privacy dispatch bound to this exact redeemed carrier. */
export const readVerifiedGatewayPrivacyDispatch = <Context>(
  context: Context,
): (RegisteredGatewayPrivacyDispatch & typeof SealedFiniteDispatchAuthoritySchema.Type) | undefined => {
  const dispatch = readRedeemedGatewayProvenance(context)?.privacyDispatch;
  return Schema.is(SealedFiniteDispatchAuthoritySchema)(dispatch) ? dispatch : undefined;
};

/** Returns only the Shell-attested private route scope sealed on this exact redeemed carrier. */
export const readVerifiedGatewayRouteScope = <Context>(context: Context): RegisteredGatewayRouteScope | undefined =>
  readRedeemedGatewayProvenance(context)?.routeScope;

export const readVerifiedGatewayRecovery = <Context>(context: Context): RegisteredGatewayRecovery | undefined =>
  readRedeemedGatewayProvenance(context)?.workload?.recovery;

/**
 * Marks a verified gateway context as a storefront search read. Only the gateway verifier calls it, for an assertion
 * whose signed claims state that use; it never stands in for the verification itself.
 */
export const trustStorefrontSearchReadPrincipalContext = <Context extends TrustedPrincipalContext>(
  context: Context,
  read: VerifiedStorefrontSearchRead,
  lease: GatewayReadLease,
): Context => {
  const redeemedGateway = readRedeemedGatewayProvenance(context);
  if (redeemedGateway === undefined || redeemedGateway.actor === undefined) {
    return failProvenanceInvariant('A storefront search read requires a verified delegated gateway context');
  }
  return Object.freeze(
    attachPrincipalContextProvenance(context, {
      redeemedGateway: Object.freeze({
        ...redeemedGateway,
        readLease: lease,
        storefrontSearchRead: Object.freeze({ expiresAtEpochSeconds: read.expiresAtEpochSeconds, jti: read.jti }),
      }),
      token: redeemedGatewayProvenance,
    }),
  );
};

/** The storefront search read this exact verified context was admitted with, if it is one. */
export const readVerifiedStorefrontSearchRead = <Context>(context: Context): VerifiedStorefrontSearchRead | undefined =>
  readRedeemedGatewayProvenance(context)?.storefrontSearchRead;

/**
 * Marks a verified gateway context as admitted by a repeatable read assertion (`REPEATABLE_READ_SECONDS` of
 * `@app/shared-contracts`). Only the gateway verifier calls it. Core admits such a context to reads alone.
 */
export const trustRepeatableReadPrincipalContext = <Context extends TrustedPrincipalContext>(
  context: Context,
  lease: GatewayReadLease,
): Context => {
  const redeemedGateway = readRedeemedGatewayProvenance(context);
  if (redeemedGateway === undefined || redeemedGateway.actor === undefined) {
    return failProvenanceInvariant('A repeatable read requires a verified delegated gateway context');
  }
  return Object.freeze(
    attachPrincipalContextProvenance(context, {
      redeemedGateway: Object.freeze({ ...redeemedGateway, readLease: lease, repeatableRead: true }),
      token: redeemedGatewayProvenance,
    }),
  );
};

/** The time judgement this exact verified context still needs before a read runs, if its assertion was not redeemed. */
export const readGatewayReadLease = <Context>(context: Context): GatewayReadLease | undefined =>
  readRedeemedGatewayProvenance(context)?.readLease;

/** Whether this exact verified context was admitted by a repeatable read assertion. */
export const isRepeatableReadPrincipalContext = <Context>(context: Context): boolean =>
  readRedeemedGatewayProvenance(context)?.repeatableRead === true;

export const isVerifiedGatewayPrincipalContext = <Context>(context: Context): boolean =>
  hasRedeemedGatewayProvenance(context);

const GatewayPrincipalContextFieldsSchema = Schema.Struct(TrustedPrincipalContextSchema.fields);

/** Returns only the finite processing Read restriction sealed into this exact workload scope. */
export const readVerifiedGatewayOrganizationProcessingRead = <Context>(
  context: Context,
): RegisteredGatewayOrganizationProcessingRead | undefined =>
  readRedeemedGatewayProvenance(context)?.workload?.organizationProcessingRead;

/** Exact Core-sealed gateway context, including its signed derived operational company. */
export const VerifiedGatewayPrincipalContextSchema = Schema.declareConstructor<TrustedPrincipalContext>()(
  [],
  () => (input, ast, options) =>
    hasRedeemedGatewayProvenance(input) && Schema.is(GatewayPrincipalContextFieldsSchema)(input)
      ? Effect.succeed(input)
      : Effect.fail(new SchemaIssue.InvalidType(ast, input, options)),
);

/**
 * A verified context whose assertion the ledger spent, so its time was judged and nobody presents it again. A context
 * an assertion accepted more than once admitted is never one, judged or not. What is no read takes this type.
 */
export const SpentGatewayPrincipalContextSchema = VerifiedGatewayPrincipalContextSchema.check(
  Schema.makeFilter((context) =>
    readGatewayReadLease(context) === undefined ? undefined : 'Only a read may present an assertion nothing redeemed',
  ),
).pipe(Schema.brand('SpentGatewayPrincipalContext'));
export type SpentGatewayPrincipalContext = typeof SpentGatewayPrincipalContextSchema.Type;

export const trustSupportRecoveryPrincipalContext = <
  Context extends TrustedPrincipalContext,
  Registration extends object,
>(
  context: Context,
  actionRegistration: Registration,
): Context => {
  if (!Schema.is(SessionPrincipalContextSchema)(context)) {
    return failProvenanceInvariant('Only resolved session contexts can carry support recovery provenance');
  }
  return attachPrincipalContextProvenance(context, { actionRegistration, token: supportRecoveryProvenance });
};

export const isTrustedSupportRecoveryPrincipalContext = <Context, Registration extends object = object>(
  context: Context,
  actionRegistration?: Registration,
): boolean => {
  const trustedActionRegistration = readSupportRecoveryAction(context);
  return (
    trustedActionRegistration !== null &&
    (actionRegistration === undefined || trustedActionRegistration === actionRegistration) &&
    Schema.is(SessionPrincipalContextSchema)(context)
  );
};

export const preserveSystemPrincipalContextTrust = <Source, Context extends TrustedPrincipalContext>(
  source: Source,
  context: Context,
): Context => {
  if (hasSystemProvenance(source)) {
    return trustResolvedSystemPrincipalContext(context);
  }
  const redeemedGateway = readRedeemedGatewayProvenance(source);
  if (redeemedGateway !== undefined) {
    const trusted = trustVerifiedGatewayPrincipalContext(
      context,
      redeemedGateway.compositionRevision,
      redeemedGateway.scopeAssertion,
      redeemedGateway.actor,
      redeemedGateway.workload,
      redeemedGateway.routeScope,
      redeemedGateway.privacyDispatch,
      redeemedGateway.organizationGovernanceRead,
      redeemedGateway.originalAdmissionCustody,
    );
    const { readLease, repeatableRead, storefrontSearchRead } = redeemedGateway;
    if (readLease === undefined) {
      return trusted;
    }
    if (repeatableRead === true) {
      return trustRepeatableReadPrincipalContext(trusted, readLease);
    }
    return storefrontSearchRead === undefined
      ? trusted
      : trustStorefrontSearchReadPrincipalContext(trusted, storefrontSearchRead, readLease);
  }
  const recoveryActionRegistration = readSupportRecoveryAction(source);
  if (recoveryActionRegistration !== null) {
    return trustSupportRecoveryPrincipalContext(context, recoveryActionRegistration);
  }
  return context;
};

/**
 * Binds a resolved, trusted system Principal to one Legal Entity of its Tenant, keeping its system trust. The company is
 * only a claim here: Core's persisted-scope validation still has to find it active in the Tenant before any operation
 * runs under it.
 */
export const bindSystemPrincipalContextToLegalEntity = (
  context: TrustedPrincipalContext,
  legalEntityId: string,
): TrustedPrincipalContext => {
  if (!hasSystemProvenance(context) || context.legalEntityId !== undefined) {
    return failProvenanceInvariant('Only a Tenant-wide resolved system context can be bound to a Legal Entity');
  }
  return preserveSystemPrincipalContextTrust(context, Object.freeze({ ...context, legalEntityId }));
};

/**
 * The trust of a caller for a copy of it that has left its company, as a read that forbids a company runs it. A route scope
 * and what is derived from it (a Privacy dispatch, an organization governance read) attest the receiver scope of that
 * company, so none of them can be attached to a principal that no longer holds it: the copy keeps the verified
 * composition revision, scope assertion, actor and workload, and claims nothing about the company it left.
 */
export const preserveTenantWidePrincipalContextTrust = <Source, Context extends TrustedPrincipalContext>(
  source: Source,
  context: Context,
): Context => {
  const redeemedGateway = readRedeemedGatewayProvenance(source);
  if (redeemedGateway?.routeScope?.legalEntityId === undefined) {
    return preserveSystemPrincipalContextTrust(source, context);
  }
  return trustVerifiedGatewayPrincipalContext(
    context,
    redeemedGateway.compositionRevision,
    redeemedGateway.scopeAssertion,
    redeemedGateway.actor,
    redeemedGateway.workload,
  );
};

export const decodeTrustedPrincipalContext = <Input>(
  input: Input,
): Effect.Effect<TrustedPrincipalContext, TrustedPrincipalContextDecodeError> => {
  if (Schema.is(SystemPrincipalContextSchema)(input) && !isTrustedSystemPrincipalContext(input)) {
    return Effect.fail(new TrustedPrincipalContextDecodeError({}));
  }
  if (
    Schema.is(TrustedPrincipalContextSchema)(input) &&
    input.trustedStorefrontId !== undefined &&
    !isVerifiedGatewayPrincipalContext(input)
  ) {
    return Effect.fail(new TrustedPrincipalContextDecodeError({}));
  }
  if (Schema.is(VerifiedGatewayPrincipalContextSchema)(input)) {
    return Effect.succeed(input);
  }
  if (hasSystemProvenance(input) && Schema.is(OperationalLegalEntityCarrierSchema)(input)) {
    // A resolver-bound system Principal: the rest of it decodes as the Tenant-wide system context it was resolved as.
    const { legalEntityId } = input;
    return Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(omitLegalEntity(input)).pipe(
      Effect.mapError((cause) => new TrustedPrincipalContextDecodeError({ cause })),
      Effect.map((context) => preserveSystemPrincipalContextTrust(input, { ...context, legalEntityId })),
    );
  }
  return Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(input).pipe(
    Effect.mapError((cause) => new TrustedPrincipalContextDecodeError({ cause })),
    Effect.map((context) => preserveSystemPrincipalContextTrust(input, context)),
  );
};
