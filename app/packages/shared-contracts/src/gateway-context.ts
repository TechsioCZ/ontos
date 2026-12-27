import type {
  FiniteGatewayOperationTarget,
  PrivacyDispatchOperation,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  RegisteredGatewayRecoverySchema,
  RegisteredGatewayRouteScopeSchema,
  RegisteredGatewayWorkloadSchema,
  RegisteredGatewayPrivacyDispatchSchema,
  RegisteredGatewayOrganizationGovernanceReadSchema,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import {
  Effect,
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  Schema,
  makeEffectHttpApiClient,
} from '@modern-js/bff-effect/effect-client';
import type { HttpClientError } from '@modern-js/bff-effect/effect-client';
import { Context, Option } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { withCallerPropagation } from './browser-propagation.ts';
import {
  privacyDispatchConsumerOf,
  privacyDispatchConsumerOfOperation,
  privacyDispatchConsumerOfWorker,
  privacyDispatchOperationFitsConsumer,
} from './privacy-dispatch-consumers.ts';
import { problemDetailsContentType, problemDetailsFields } from './problem-details.ts';

export const GATEWAY_ASSERTION_VERSION = 1 as const;
export const EXTERNAL_GATEWAY_ASSERTION_VERSION = 2 as const;
export const DELEGATED_GATEWAY_ASSERTION_VERSION = 3 as const;
export const WORKLOAD_GATEWAY_ASSERTION_VERSION = 4 as const;
export const PRIVACY_DISPATCH_GATEWAY_ASSERTION_VERSION = 5 as const;
export const ORGANIZATION_GOVERNANCE_GATEWAY_ASSERTION_VERSION = 6 as const;
export const VERSIONED_PRIVACY_DISPATCH_GATEWAY_ASSERTION_VERSION = 7 as const;
export const VERSIONED_ORGANIZATION_GOVERNANCE_GATEWAY_ASSERTION_VERSION = 8 as const;
export const GATEWAY_ASSERTION_TTL_SECONDS = 300 as const;
export const GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS = 30 as const;

const nonEmptyString = Schema.String.check(Schema.isMinLength(1));
const uuid = Schema.String.check(Schema.isUUID());
const LegalEntityIdSchema = uuid.pipe(Schema.brand('LegalEntityId'));
const epochSeconds = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const compositionRevision = Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u));
const targetBuildMarker = nonEmptyString.check(Schema.isMaxLength(200), Schema.isTrimmed());
const PrincipalIdSchema = uuid.pipe(Schema.brand('PrincipalId'));
const TenantIdSchema = uuid.pipe(Schema.brand('TenantId'));
const ActionInvocationIdSchema = uuid.pipe(Schema.brand('ActionInvocationId'));
const EXACT_LIFETIME_ISSUE = 'exp must be exactly 300 seconds after iat';
export const GatewayCapabilityKeySchema = nonEmptyString.pipe(
  Schema.brand('GatewayCapabilityKey'),
  Schema.decodeTo(Schema.String),
);
export const GatewaySourceActionKeySchema = nonEmptyString.pipe(
  Schema.brand('GatewaySourceActionKey'),
  Schema.decodeTo(Schema.String),
);
const GatewayClaimIdSchema = nonEmptyString.pipe(Schema.brand('GatewayClaimId'), Schema.decodeTo(Schema.String));
const GatewayDeliveryIdSchema = uuid.pipe(Schema.brand('GatewayDeliveryId'), Schema.decodeTo(Schema.String));
const GatewayWorkerKeySchema = nonEmptyString.pipe(Schema.brand('GatewayWorkerKey'), Schema.decodeTo(Schema.String));
const SUBJECT_IS_PRINCIPAL_ISSUE = 'sub must equal principal.principalId';
export const GatewayAudienceSchema = nonEmptyString.check(
  Schema.makeFilter((value) =>
    /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u.test(value) ? undefined : 'audience must be a stable topology app ID',
  ),
);

/** The Commerce Storefront API edge. Only Shell's OAuth 2.0 token endpoint issues an assertion for this audience. */
export const STOREFRONT_API_AUDIENCE = 'commerce-storefront-api' as const;
/** The Core workload binding that makes a service Principal a Storefront Client, and its API key token-only. */
export const STOREFRONT_CLIENT_WORKLOAD_KEY = 'commerce.storefront-client' as const;
/** The Core workload binding with which a Storefront Client reads its own binding at Storefront Registry. */
export const STOREFRONT_CLIENT_BINDING_LOOKUP_WORKLOAD_KEY = 'commerce.storefront-registry.storefront-client' as const;
/** Marks the version 2 assertion Shell's token endpoint issued to a Storefront Client; nothing else sets it. */
export const STOREFRONT_ACCESS_TOKEN_USE = 'storefront_client_access' as const;

/**
 * Marks the version 3 assertion with which the storefront edge reads Commerce Search for one Storefront Client and
 * selling company (owner decision of 11 December 2026, ADR-0034 and ADR-0039 decision 2). It is the one assertion a
 * receiver may accept more than once: for at most `STOREFRONT_SEARCH_READ_TTL_SECONDS`, only at Commerce Search, and
 * only by a read that serves the storefront edge for its client. Every Action and every other read refuses it.
 */
export const STOREFRONT_SEARCH_READ_USE = 'storefront_search_read' as const;
/** The only audience a storefront search read assertion names. */
export const STOREFRONT_SEARCH_READ_AUDIENCE = 'commerce-search' as const;
/** The longest life of a storefront search read assertion, and so the longest a revoked client keeps searching. */
export const STOREFRONT_SEARCH_READ_TTL_SECONDS = 5 as const;

/**
 * The one owner operation a customer assertion may be restricted to (ADR-0034 amendment of 8 December 2026): a signed-in
 * Commerce portal customer accepting a Counterparty access invitation, who may hold no portal role in the inviting
 * company yet. Shell issues such an assertion without asking whether the customer may select the company, and only for
 * Customer Context; every receiving route refuses it unless it names this operation.
 */
export const INVITATION_ACCEPTANCE_GATEWAY_OPERATION =
  'commerce.customer-context.accept-counterparty-access-invitation';
export const INVITATION_ACCEPTANCE_GATEWAY_AUDIENCE = 'commerce-customer-context';
export const GatewayOperationSchema = Schema.Literal(INVITATION_ACCEPTANCE_GATEWAY_OPERATION);
export type GatewayOperation = typeof GatewayOperationSchema.Type;

export const GatewayTrustedPrincipalContextSchema = TrustedPrincipalContextSchema;

export type GatewayTrustedPrincipalContext = TrustedPrincipalContext;

export const GatewayContextProtectedHeaderSchema = Schema.Struct({
  alg: Schema.Literal('EdDSA'),
  kid: nonEmptyString,
  typ: Schema.Literal('JWT'),
});

export type GatewayContextProtectedHeader = Schema.Schema.Type<typeof GatewayContextProtectedHeaderSchema>;

export const GatewayContextClaimsSchema = Schema.Struct({
  aud: GatewayAudienceSchema,
  compositionRevision,
  exp: epochSeconds,
  iat: epochSeconds,
  iss: nonEmptyString,
  jti: uuid,
  principal: GatewayTrustedPrincipalContextSchema,
  sub: uuid,
  targetBuildMarker,
  ver: Schema.Literal(GATEWAY_ASSERTION_VERSION),
}).check(
  Schema.makeFilter((claims) => {
    const issues: Schema.FilterIssue[] = [];
    if (claims.exp <= claims.iat) {
      issues.push({ issue: 'exp must be greater than iat', path: ['exp'] });
    }
    if (claims.exp - claims.iat !== GATEWAY_ASSERTION_TTL_SECONDS) {
      issues.push({
        issue: EXACT_LIFETIME_ISSUE,
        path: ['exp'],
      });
    }
    if (claims.sub !== claims.principal.principalId) {
      issues.push({
        issue: SUBJECT_IS_PRINCIPAL_ISSUE,
        path: ['sub'],
      });
    }
    if (claims.principal.authenticationNamespaceId !== undefined) {
      issues.push({ issue: 'version 1 cannot carry external identity evidence', path: ['principal'] });
    }
    return issues;
  }),
);

/** An operation-restricted assertion is a customer session of one Storefront, for that operation's audience only. */
const operationRestrictionHolds = (claims: {
  readonly aud: string;
  readonly operation?: GatewayOperation;
  readonly principal: typeof GatewayTrustedPrincipalContextSchema.Type;
  readonly routeScope?: unknown;
  readonly tokenUse?: unknown;
}): boolean =>
  claims.operation === undefined ||
  (claims.aud === INVITATION_ACCEPTANCE_GATEWAY_AUDIENCE &&
    claims.routeScope === undefined &&
    claims.tokenUse === undefined &&
    claims.principal.authMethod === 'session' &&
    claims.principal.impersonatedByPrincipalId === undefined &&
    claims.principal.legalEntityId !== undefined &&
    claims.principal.trustedStorefrontId !== undefined);

/** Version 2 retains the signing and lifetime contract; admission remains a receiving-runtime duty. */
export const GatewayContextV2ClaimsSchema = Schema.Struct({
  aud: GatewayAudienceSchema,
  compositionRevision,
  exp: epochSeconds,
  iat: epochSeconds,
  iss: nonEmptyString,
  jti: uuid,
  /** Restricts the assertion to this one owner operation; see `INVITATION_ACCEPTANCE_GATEWAY_OPERATION`. */
  operation: Schema.optionalKey(GatewayOperationSchema),
  principal: GatewayTrustedPrincipalContextSchema,
  routeScope: Schema.optionalKey(RegisteredGatewayRouteScopeSchema),
  sub: uuid,
  targetBuildMarker,
  tokenUse: Schema.optionalKey(Schema.Literal(STOREFRONT_ACCESS_TOKEN_USE)),
  ver: Schema.Literal(EXTERNAL_GATEWAY_ASSERTION_VERSION),
}).check(
  Schema.makeFilter((claims) => [
    ...(operationRestrictionHolds(claims)
      ? []
      : [
          {
            issue: 'An operation-restricted assertion requires its audience and a customer session of one Storefront',
            path: ['operation'],
          },
        ]),
    ...(claims.exp - claims.iat === GATEWAY_ASSERTION_TTL_SECONDS
      ? []
      : [{ issue: EXACT_LIFETIME_ISSUE, path: ['exp'] }]),
    ...(claims.sub === claims.principal.principalId ? [] : [{ issue: SUBJECT_IS_PRINCIPAL_ISSUE, path: ['sub'] }]),
    ...(claims.routeScope === undefined ||
    (claims.principal.authMethod === 'api_key' &&
      claims.principal.principalId === claims.routeScope.principalId &&
      claims.principal.tenantId === claims.routeScope.tenantId &&
      claims.principal.legalEntityId === claims.routeScope.legalEntityId)
      ? []
      : [{ issue: 'A route scope requires its exact API-key principal, tenant, and company', path: ['routeScope'] }]),
    ...(claims.tokenUse === undefined ||
    (claims.aud === STOREFRONT_API_AUDIENCE &&
      claims.routeScope === undefined &&
      claims.principal.authMethod === 'api_key' &&
      claims.principal.legalEntityId !== undefined &&
      claims.principal.trustedStorefrontId !== undefined &&
      claims.principal.trustedStorefrontResourceId !== undefined)
      ? []
      : [
          {
            issue: 'A storefront access token requires its audience, API-key principal, company, and Storefront',
            path: ['tokenUse'],
          },
        ]),
    ...(claims.principal.authenticationNamespaceId === undefined
      ? [{ issue: 'version 2 requires an explicit authentication namespace', path: ['principal'] }]
      : []),
  ]),
);
export type GatewayContextV2Claims = typeof GatewayContextV2ClaimsSchema.Type;

/** The calling module that presented the delegated request; only Shell signs this claim. */
export const GatewayActorClaimSchema = Schema.Struct({
  appId: GatewayAudienceSchema.pipe(Schema.brand('AppId')),
  buildMarker: targetBuildMarker,
  principalId: PrincipalIdSchema,
});
export type GatewayActorClaim = typeof GatewayActorClaimSchema.Type;

/**
 * A delegated assertion lives `GATEWAY_ASSERTION_TTL_SECONDS`, or at most `STOREFRONT_SEARCH_READ_TTL_SECONDS`: a
 * storefront search read assertion, and any assertion delegated from one, which keeps its requester's interval.
 */
const delegatedLifetimeHolds = ({ exp, iat }: { readonly exp: number; readonly iat: number }): boolean =>
  exp - iat === GATEWAY_ASSERTION_TTL_SECONDS || (exp > iat && exp - iat <= STOREFRONT_SEARCH_READ_TTL_SECONDS);

/** A storefront search read is a Storefront Client of one company and Storefront, for Commerce Search, briefly. */
const storefrontSearchReadHolds = (claims: {
  readonly aud: string;
  readonly exp: number;
  readonly iat: number;
  readonly principal: typeof GatewayTrustedPrincipalContextSchema.Type;
  readonly readUse?: typeof STOREFRONT_SEARCH_READ_USE;
}): boolean =>
  claims.readUse === undefined ||
  (claims.aud === STOREFRONT_SEARCH_READ_AUDIENCE &&
    claims.exp - claims.iat <= STOREFRONT_SEARCH_READ_TTL_SECONDS &&
    claims.principal.authMethod === 'api_key' &&
    claims.principal.legalEntityId !== undefined &&
    claims.principal.trustedStorefrontId !== undefined);

/** Version 3 names the subject in `sub`/`principal` and the calling module in `act`. */
export const GatewayContextV3ClaimsSchema = Schema.Struct({
  act: GatewayActorClaimSchema,
  aud: GatewayAudienceSchema,
  compositionRevision,
  exp: epochSeconds,
  iat: epochSeconds,
  iss: nonEmptyString,
  jti: uuid,
  principal: GatewayTrustedPrincipalContextSchema,
  /** A storefront search read assertion (`STOREFRONT_SEARCH_READ_USE`); only Shell's delegation of one sets it. */
  readUse: Schema.optionalKey(Schema.Literal(STOREFRONT_SEARCH_READ_USE)),
  sub: uuid,
  targetBuildMarker,
  ver: Schema.Literal(DELEGATED_GATEWAY_ASSERTION_VERSION),
}).check(
  Schema.makeFilter((claims) => [
    ...(delegatedLifetimeHolds(claims) ? [] : [{ issue: EXACT_LIFETIME_ISSUE, path: ['exp'] }]),
    ...(storefrontSearchReadHolds(claims)
      ? []
      : [
          {
            issue:
              'A storefront search read requires Commerce Search, a Storefront Client of one company, and 5 seconds',
            path: ['readUse'],
          },
        ]),
    ...(claims.sub === claims.principal.principalId ? [] : [{ issue: SUBJECT_IS_PRINCIPAL_ISSUE, path: ['sub'] }]),
    ...(claims.principal.authenticationNamespaceId === undefined
      ? [{ issue: 'version 3 requires an explicit authentication namespace', path: ['principal'] }]
      : []),
    ...(claims.act.principalId === claims.sub
      ? [{ issue: 'act.principalId must differ from sub', path: ['act', 'principalId'] }]
      : []),
  ]),
);
export type GatewayContextV3Claims = typeof GatewayContextV3ClaimsSchema.Type;

/** A tenant-local registered system workload, restricted to one owner capability and binding incarnation. */
export const GatewayContextV4ClaimsSchema = Schema.Struct({
  aud: GatewayAudienceSchema,
  compositionRevision,
  exp: epochSeconds,
  iat: epochSeconds,
  iss: nonEmptyString,
  jti: uuid,
  principal: GatewayTrustedPrincipalContextSchema,
  sub: uuid,
  targetBuildMarker,
  ver: Schema.Literal(WORKLOAD_GATEWAY_ASSERTION_VERSION),
  workload: RegisteredGatewayWorkloadSchema,
}).check(
  Schema.makeFilter((claims) => [
    ...(claims.exp - claims.iat === GATEWAY_ASSERTION_TTL_SECONDS
      ? []
      : [{ issue: EXACT_LIFETIME_ISSUE, path: ['exp'] }]),
    ...(claims.sub === claims.principal.principalId ? [] : [{ issue: SUBJECT_IS_PRINCIPAL_ISSUE, path: ['sub'] }]),
    ...(claims.principal.authMethod === 'system' &&
    claims.principal.authContextRef === `job:${claims.workload.jobKey}:run:${claims.workload.runReference}`
      ? []
      : [{ issue: 'version 4 requires the registered delivery system context', path: ['principal'] }]),
  ]),
);

const privacyModuleKey = 'privacy.core';
const symmyAppId = 'symmy-integration';
const symmyModuleKey = 'integration.symmy';
const privacyDispatchContracts: Readonly<Record<PrivacyDispatchOperation, FiniteGatewayOperationTarget>> =
  Object.freeze({
    CommunicationsReceipt: Object.freeze({
      access: 'read',
      appId: 'communications',
      declarationKey: 'communications.core.privacy-owner-execution-outcome.read',
      entrypointKey: 'communications.core.api.privacy-owner-execution-outcome',
      legalEntityScope: 'optional',
      moduleId: 'communications.core',
      schemaVersion: '1',
    }),
    PrivacyEligibility: Object.freeze({
      access: 'read',
      appId: 'privacy',
      declarationKey: 'privacy.core.measure-execution-eligibility.read',
      entrypointKey: 'privacy.core.api.measure-execution-eligibility',
      legalEntityScope: 'required',
      moduleId: privacyModuleKey,
      schemaVersion: '1',
    }),
    PrivacyOutcome: Object.freeze({
      access: 'write',
      appId: 'privacy',
      declarationKey: 'privacy.core.owner-execution-outcome.record',
      entrypointKey: 'privacy.core.record-owner-execution-outcome',
      legalEntityScope: 'required',
      moduleId: privacyModuleKey,
      schemaVersion: '1',
    }),
    SymmyReceipt: Object.freeze({
      access: 'read',
      appId: symmyAppId,
      declarationKey: 'integration.symmy.privacy-measure.read-receipt',
      entrypointKey: 'integration.symmy.api.symmy-job-privacy-execution',
      legalEntityScope: 'optional',
      moduleId: symmyModuleKey,
      schemaVersion: '1',
    }),
    SymmyRetention: Object.freeze({
      access: 'write',
      appId: symmyAppId,
      declarationKey: 'integration.symmy.symmy-retention.execute',
      entrypointKey: 'integration.symmy.execute-symmy-retention',
      legalEntityScope: 'optional',
      moduleId: symmyModuleKey,
      schemaVersion: '1',
    }),
  });
/** Exact finite receiver contracts, not a permission grant. */
export const privacyDispatchOperationContract = (
  operation: PrivacyDispatchOperation,
  target?: FiniteGatewayOperationTarget,
): FiniteGatewayOperationTarget => target ?? privacyDispatchContracts[operation];

/**
 * Derive receiver authority from the verified finite operation and its approved consumer. Never accept it from wire
 * metadata. A dispatch no approved consumer owns has no authority.
 */
export interface PrivacyDispatchAuthorityPolicy {
  readonly consumerModuleKey: string;
  readonly continuation?: { readonly actionKey: string; readonly topic: string; readonly workerKey: string };
  readonly originActionKey: string;
  readonly originCapabilityKey: string;
  readonly producerModuleKey: string;
  readonly subjectResourceType: string;
  readonly targetAccess: 'delegated-actor' | 'tenant-scope' | 'tenant-unrestricted-list';
  readonly topic: string;
  readonly workerKey: string;
}
export const privacyDispatchAuthorityPolicy = (dispatch: {
  readonly operation: PrivacyDispatchOperation;
  readonly sourceMode?: 'continuation' | 'dispatch' | 'worker' | undefined;
  readonly workerKey?: string | undefined;
}): Option.Option<PrivacyDispatchAuthorityPolicy> =>
  Option.map(Option.fromNullishOr(privacyDispatchConsumerOf(dispatch)), (consumer) => {
    const targetAccess = {
      CommunicationsReceipt: 'tenant-scope',
      PrivacyEligibility: 'delegated-actor',
      PrivacyOutcome: 'delegated-actor',
      SymmyReceipt: 'tenant-unrestricted-list',
      SymmyRetention: 'tenant-scope',
    } as const;
    const authority = {
      consumerModuleKey: consumer.moduleKey,
      originActionKey: 'privacy.core.dispatch-privacy-measure',
      originCapabilityKey: 'privacy.core.privacy-measure.dispatch',
      producerModuleKey: privacyModuleKey,
      subjectResourceType: 'privacy.core.privacy-measure',
      targetAccess: targetAccess[dispatch.operation],
      topic: 'privacy.measure.dispatched',
      workerKey: consumer.workerKey,
    };
    const { continuation } = consumer;
    return dispatch.sourceMode === 'continuation' && continuation !== undefined
      ? {
          ...authority,
          continuation: {
            actionKey: continuation.actionKey,
            topic: continuation.topic,
            workerKey: continuation.workerKey,
          },
        }
      : authority;
  });

const organizationGovernanceReadContract = Object.freeze({
  access: 'read',
  appId: symmyAppId,
  declarationKey: 'integration.symmy.symmy-source-organization-facts.read',
  entrypointKey: 'integration.symmy.api.symmy-source-organization-facts',
  legalEntityScope: 'required',
  moduleId: symmyModuleKey,
  schemaVersion: '1',
} as const);
/** A fixed read contract only; this supplies neither source facts nor permission to obtain them. */
export const organizationGovernanceReadOperationContract = (
  target?: FiniteGatewayOperationTarget,
): FiniteGatewayOperationTarget => target ?? organizationGovernanceReadContract;

const matchesFiniteOperationIdentity = (
  target: FiniteGatewayOperationTarget,
  approved: FiniteGatewayOperationTarget,
): boolean =>
  target.access === approved.access &&
  target.appId === approved.appId &&
  target.declarationKey === approved.declarationKey &&
  target.entrypointKey === approved.entrypointKey &&
  target.legalEntityScope === approved.legalEntityScope &&
  target.moduleId === approved.moduleId;
/** The worker of an approved consumer carrying an operation that fits it, or a durable read of an approved receipt. */
const approvedNativeSource = (dispatch: {
  readonly operation: PrivacyDispatchOperation;
  readonly sourceMode: 'continuation' | 'dispatch' | 'worker';
  readonly workerKey?: string | undefined;
  readonly workerModuleKey?: string | undefined;
}): boolean => {
  if (dispatch.sourceMode === 'continuation') {
    const consumer = privacyDispatchConsumerOf(dispatch);
    return consumer !== undefined && dispatch.workerModuleKey === consumer.moduleKey;
  }
  if (dispatch.sourceMode === 'worker') {
    const consumer = privacyDispatchConsumerOfWorker(dispatch.workerKey);
    return (
      consumer !== undefined &&
      dispatch.workerModuleKey === consumer.moduleKey &&
      privacyDispatchOperationFitsConsumer(consumer, dispatch.operation)
    );
  }
  return privacyDispatchConsumerOfOperation(dispatch.operation)?.receiptOperation === dispatch.operation;
};
/** Finite native Privacy dispatch authority retains its original human and governance company. */
const privacyDispatchClaims = <Version extends 5 | 7>(version: Version) =>
  Schema.Struct({
    act: GatewayActorClaimSchema,
    aud: GatewayAudienceSchema,
    compositionRevision,
    exp: epochSeconds,
    iat: epochSeconds,
    iss: nonEmptyString,
    jti: uuid,
    principal: GatewayTrustedPrincipalContextSchema,
    privacyDispatch: RegisteredGatewayPrivacyDispatchSchema,
    sub: uuid,
    targetBuildMarker,
    ver: Schema.Literal(version),
  }).check(
    Schema.makeFilter((claims) => [
      ...(claims.exp - claims.iat === GATEWAY_ASSERTION_TTL_SECONDS
        ? []
        : [{ issue: EXACT_LIFETIME_ISSUE, path: ['exp'] }]),
      ...(claims.sub === claims.principal.principalId ? [] : [{ issue: SUBJECT_IS_PRINCIPAL_ISSUE, path: ['sub'] }]),
      ...((claims.principal.authMethod === 'session' || claims.principal.authMethod === 'api_key') &&
      claims.principal.impersonatedByPrincipalId === undefined &&
      claims.principal.principalId === claims.privacyDispatch.principalId &&
      claims.principal.tenantId === claims.privacyDispatch.tenantId &&
      claims.principal.legalEntityId === claims.privacyDispatch.governanceLegalEntityId
        ? []
        : [{ issue: 'Version 5 requires the exact original human and governance company', path: ['principal'] }]),
      ...(claims.act.principalId === claims.sub
        ? [{ issue: 'act.principalId must differ from sub', path: ['act', 'principalId'] }]
        : []),
      ...((claims.privacyDispatch.target !== undefined) ===
      (claims.ver === VERSIONED_PRIVACY_DISPATCH_GATEWAY_ASSERTION_VERSION)
        ? []
        : [{ issue: 'Only versioned Privacy dispatch requires a signed target', path: ['privacyDispatch', 'target'] }]),
      ...(claims.privacyDispatch.authority === undefined && approvedNativeSource(claims.privacyDispatch)
        ? []
        : [{ issue: 'The dispatch authority must derive from its approved native source', path: ['privacyDispatch'] }]),
      ...(claims.privacyDispatch.target === undefined ||
      matchesFiniteOperationIdentity(
        claims.privacyDispatch.target,
        privacyDispatchContracts[claims.privacyDispatch.operation],
      )
        ? []
        : [
            {
              issue: 'The finite Privacy dispatch requires its approved operation identity',
              path: ['privacyDispatch', 'target'],
            },
          ]),
      ...(claims.aud ===
      privacyDispatchOperationContract(claims.privacyDispatch.operation, claims.privacyDispatch.target).appId
        ? []
        : [{ issue: 'The finite Privacy dispatch operation requires its exact audience', path: ['aud'] }]),
    ]),
  );
export const GatewayContextV5ClaimsSchema = privacyDispatchClaims(PRIVACY_DISPATCH_GATEWAY_ASSERTION_VERSION);
const GatewayContextV7ClaimsSchema = privacyDispatchClaims(VERSIONED_PRIVACY_DISPATCH_GATEWAY_ASSERTION_VERSION);
export type GatewayContextV5Claims = typeof GatewayContextV5ClaimsSchema.Type;

/** One governed organization source-facts Read under the original live human Privacy context. */
const organizationGovernanceClaims = <Version extends 6 | 8>(version: Version) =>
  Schema.Struct({
    act: GatewayActorClaimSchema,
    aud: GatewayAudienceSchema,
    compositionRevision,
    exp: epochSeconds,
    iat: epochSeconds,
    iss: nonEmptyString,
    jti: uuid,
    organizationGovernanceRead: RegisteredGatewayOrganizationGovernanceReadSchema,
    principal: GatewayTrustedPrincipalContextSchema,
    sub: uuid,
    targetBuildMarker,
    ver: Schema.Literal(version),
  }).check(
    Schema.makeFilter((claims) => [
      ...(claims.exp - claims.iat === GATEWAY_ASSERTION_TTL_SECONDS
        ? []
        : [{ issue: EXACT_LIFETIME_ISSUE, path: ['exp'] }]),
      ...(claims.sub === claims.principal.principalId ? [] : [{ issue: SUBJECT_IS_PRINCIPAL_ISSUE, path: ['sub'] }]),
      ...(claims.act.appId === 'privacy' && claims.act.principalId !== claims.sub
        ? []
        : [{ issue: 'Only the distinct Privacy module actor may carry this human Read', path: ['act'] }]),
      ...((claims.principal.authMethod === 'session' || claims.principal.authMethod === 'api_key') &&
      claims.principal.authenticationNamespaceId !== undefined &&
      claims.principal.impersonatedByPrincipalId === undefined &&
      claims.principal.principalId === claims.organizationGovernanceRead.principalId &&
      claims.principal.tenantId === claims.organizationGovernanceRead.tenantId &&
      claims.principal.legalEntityId === claims.organizationGovernanceRead.governanceLegalEntityId
        ? []
        : [{ issue: 'Version 6 requires the exact original human and governance company', path: ['principal'] }]),
      ...((claims.organizationGovernanceRead.target !== undefined) ===
      (claims.ver === VERSIONED_ORGANIZATION_GOVERNANCE_GATEWAY_ASSERTION_VERSION)
        ? []
        : [
            {
              issue: 'Only versioned organization governance requires a signed target',
              path: ['organizationGovernanceRead', 'target'],
            },
          ]),
      ...(claims.organizationGovernanceRead.target === undefined ||
      matchesFiniteOperationIdentity(claims.organizationGovernanceRead.target, organizationGovernanceReadContract)
        ? []
        : [
            {
              issue: 'Organization governance requires its approved Read identity',
              path: ['organizationGovernanceRead', 'target'],
            },
          ]),
      ...(claims.aud === organizationGovernanceReadOperationContract(claims.organizationGovernanceRead.target).appId
        ? []
        : [{ issue: 'The organization governance Read requires its exact audience', path: ['aud'] }]),
    ]),
  );
export const GatewayContextV6ClaimsSchema = organizationGovernanceClaims(
  ORGANIZATION_GOVERNANCE_GATEWAY_ASSERTION_VERSION,
);
const GatewayContextV8ClaimsSchema = organizationGovernanceClaims(
  VERSIONED_ORGANIZATION_GOVERNANCE_GATEWAY_ASSERTION_VERSION,
);
export type GatewayContextV6Claims = typeof GatewayContextV6ClaimsSchema.Type;

export const SupportedGatewayContextClaimsSchema = Schema.Union([
  GatewayContextClaimsSchema,
  GatewayContextV2ClaimsSchema,
  GatewayContextV3ClaimsSchema,
  GatewayContextV4ClaimsSchema,
  GatewayContextV5ClaimsSchema,
  GatewayContextV6ClaimsSchema,
  GatewayContextV7ClaimsSchema,
  GatewayContextV8ClaimsSchema,
]);
export type SupportedGatewayContextClaims = typeof SupportedGatewayContextClaimsSchema.Type;
export const decodeSupportedGatewayContextClaims = Schema.decodeUnknownEffect(SupportedGatewayContextClaimsSchema, {
  onExcessProperty: 'error',
});

export type GatewayContextClaims = Schema.Schema.Type<typeof GatewayContextClaimsSchema>;

export const decodeGatewayContextClaims = Schema.decodeUnknownEffect(GatewayContextClaimsSchema, {
  onExcessProperty: 'error',
});

export const decodeGatewayContextProtectedHeader = Schema.decodeUnknownEffect(GatewayContextProtectedHeaderSchema, {
  onExcessProperty: 'error',
});

export const GatewayContextRequestSchema = Schema.Struct({
  audience: GatewayAudienceSchema,
  compositionRevision,
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
});
export type GatewayContextRequest = typeof GatewayContextRequestSchema.Encoded;

/**
 * The session endpoint's request. `tenantActionKey` names an Action of the audience whose release declares that it
 * takes no Legal Entity; the Shell then asserts the person in the Tenant context, and the receiver runs no other kind
 * of operation under that assertion.
 */
export const SessionGatewayContextRequestSchema = Schema.Struct({
  ...GatewayContextRequestSchema.fields,
  tenantActionKey: Schema.optionalKey(GatewaySourceActionKeySchema),
});
export type SessionGatewayContextRequest = typeof SessionGatewayContextRequestSchema.Encoded;

/**
 * Whom a module call is done for. `Assertion` carries the verified incoming token of a live request;
 * `Originator` names the action invocation of asynchronous work whose requester the call acts for, and may
 * name the one company that work belongs to when the invocation itself ran in the tenant context. The Shell
 * admits that company only for a workload requester bound in the tenant; a person keeps the company the
 * invocation recorded.
 */
export const GatewayRegisteredAssertionSubjectSchema = Schema.TaggedStruct('RegisteredAssertion', {
  declarationKey: GatewayCapabilityKeySchema,
  expectedPrincipalId: Schema.optionalKey(PrincipalIdSchema),
  operationRequirementKey: Schema.optionalKey(GatewayCapabilityKeySchema),
  processingRequestHash: Schema.optionalKey(compositionRevision),
  recoveryRequestHash: Schema.optionalKey(compositionRevision),
  sourceAssertion: Schema.RedactedFromValue(nonEmptyString),
}).check(
  Schema.makeFilter((subject) =>
    subject.processingRequestHash === undefined || subject.recoveryRequestHash === undefined
      ? undefined
      : 'Processing and recovery request restrictions cannot be combined',
  ),
);

export const GatewayRegisteredAdmissionSubjectSchema = Schema.TaggedStruct('RegisteredAdmission', {
  actionInvocationId: ActionInvocationIdSchema,
  declarationKey: GatewayCapabilityKeySchema,
  expectedAuthContextRef: Schema.optionalKey(nonEmptyString.check(Schema.isMaxLength(500))),
  expectedPrincipalId: Schema.optionalKey(PrincipalIdSchema),
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  operationRequirementKey: Schema.optionalKey(GatewayCapabilityKeySchema),
  sourceActionKey: GatewaySourceActionKeySchema,
  tenantId: TenantIdSchema,
});

export const GatewayRegisteredWorkloadSubjectSchema = Schema.TaggedStruct('RegisteredWorkload', {
  claimId: GatewayClaimIdSchema,
  declarationKey: GatewayCapabilityKeySchema,
  deliveryId: GatewayDeliveryIdSchema,
  expectedPrincipalId: Schema.optionalKey(PrincipalIdSchema),
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  operationRequirementKey: Schema.optionalKey(GatewayCapabilityKeySchema),
  tenantId: TenantIdSchema,
  workerKey: GatewayWorkerKeySchema,
});

export const GatewayAssertionSubjectSchema = Schema.TaggedStruct('Assertion', {
  sourceAssertion: Schema.RedactedFromValue(nonEmptyString),
});

export const GatewayOriginatorSubjectSchema = Schema.TaggedStruct('Originator', {
  actionInvocationId: ActionInvocationIdSchema,
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  tenantId: TenantIdSchema,
});
const privacyDispatchAttempt = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));
export const GatewayPrivacyDispatchOperationSchema = Schema.Union([
  Schema.TaggedStruct('SymmyRetention', {}),
  Schema.TaggedStruct('SymmyReceipt', { attempt: Schema.optionalKey(privacyDispatchAttempt) }),
  Schema.TaggedStruct('CommunicationsReceipt', { attempt: Schema.optionalKey(privacyDispatchAttempt) }),
  Schema.TaggedStruct('PrivacyEligibility', {}),
  Schema.TaggedStruct('PrivacyOutcome', { attempt: privacyDispatchAttempt }),
]);
export const GatewayPrivacyDispatchSourceSchema = Schema.Union([
  Schema.TaggedStruct('Worker', {
    claimId: GatewayClaimIdSchema,
    deliveryId: GatewayDeliveryIdSchema,
    tenantId: TenantIdSchema,
    workerKey: GatewayWorkerKeySchema,
  }),
  Schema.TaggedStruct('Dispatch', {
    dispatchInvocationId: ActionInvocationIdSchema,
    legalEntityId: LegalEntityIdSchema,
    tenantId: TenantIdSchema,
  }),
  Schema.TaggedStruct('Assertion', { sourceAssertion: Schema.RedactedFromValue(nonEmptyString) }),
  /** A consumer's own continuation worker, claiming its own delivery of a later human-recorded outcome. */
  Schema.TaggedStruct('Continuation', {
    claimId: GatewayClaimIdSchema,
    deliveryId: GatewayDeliveryIdSchema,
    tenantId: TenantIdSchema,
    workerKey: GatewayWorkerKeySchema,
  }),
]);
export const GatewayPrivacyDispatchSubjectSchema = Schema.TaggedStruct('PrivacyDispatch', {
  operation: GatewayPrivacyDispatchOperationSchema,
  operationRequirementKey: Schema.optionalKey(GatewayCapabilityKeySchema),
  source: GatewayPrivacyDispatchSourceSchema,
});
export const GatewayOrganizationGovernanceReadSubjectSchema = Schema.TaggedStruct('OrganizationGovernanceRead', {
  requestHash: compositionRevision,
  sourceAssertion: Schema.RedactedFromValue(nonEmptyString),
});
const GatewayRecoverySourceSchema = Schema.Union([
  Schema.TaggedStruct('HistoricalDelivery', {
    deliveryId: GatewayDeliveryIdSchema,
    legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
    tenantId: TenantIdSchema,
    workerKey: GatewayWorkerKeySchema,
  }),
  Schema.TaggedStruct('Worker', {
    claimId: GatewayClaimIdSchema,
    deliveryId: GatewayDeliveryIdSchema,
    legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
    tenantId: TenantIdSchema,
    workerKey: GatewayWorkerKeySchema,
  }),
  Schema.TaggedStruct('Admission', {
    actionInvocationId: ActionInvocationIdSchema,
    legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
    sourceActionKey: GatewaySourceActionKeySchema,
    tenantId: TenantIdSchema,
  }),
]);
export const GatewayRecoveryIntentFields = {
  declarationKey: GatewayCapabilityKeySchema,
  expectedPrincipalId: Schema.optionalKey(PrincipalIdSchema),
  operationRequirementKey: Schema.optionalKey(GatewayCapabilityKeySchema),
  originalActionKey: GatewaySourceActionKeySchema,
  originalIdempotencyKey: nonEmptyString.pipe(Schema.brand('OriginalIdempotencyKey'), Schema.decodeTo(Schema.String)),
  originalPrincipalId: PrincipalIdSchema,
  originalRequestHash: compositionRevision,
  requestHash: compositionRevision,
};
export const GatewayRegisteredRecoverySubjectSchema = Schema.TaggedStruct('RegisteredRecovery', {
  ...GatewayRecoveryIntentFields,
  source: GatewayRecoverySourceSchema,
});
export const GatewayDelegatedSubjectSchema = Schema.Union([
  GatewayPrivacyDispatchSubjectSchema,
  GatewayOrganizationGovernanceReadSubjectSchema,
  GatewayRegisteredAssertionSubjectSchema,
  GatewayRegisteredAdmissionSubjectSchema,
  GatewayRegisteredWorkloadSubjectSchema,
  GatewayRegisteredRecoverySubjectSchema,
  GatewayAssertionSubjectSchema,
  GatewayOriginatorSubjectSchema,
]);
export type GatewayDelegatedSubject = typeof GatewayDelegatedSubjectSchema.Encoded;

/** A module-to-module capability request; the calling module authenticates with its own key. */
export const GatewayDelegatedContextRequestSchema = Schema.Struct({
  audience: GatewayAudienceSchema,
  compositionRevision,
  exchangeId: uuid.pipe(Schema.brand('GatewayDelegationExchangeId')),
  /**
   * The company scope the caller states. `subject` carries the subject's Legal Entity, or none when the subject has
   * none; `tenant` carries no Legal Entity.
   */
  legalEntityScope: Schema.Literals(['subject', 'tenant']),
  subject: GatewayDelegatedSubjectSchema,
});
export type GatewayDelegatedContextRequest = typeof GatewayDelegatedContextRequestSchema.Encoded;

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A path on the Shell's origin: a document calls an owner through the Shell's module-API relay. */
const DocumentApiBaseUrlSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1000),
  Schema.isPattern(/^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/u),
);

/** An approved owner release's own API base: a canonical HTTPS (or loopback HTTP) origin and its `/<appId>-api`. */
const OwnerApiBaseUrlSchema = Schema.String.check(
  Schema.isMaxLength(1000),
  Schema.makeFilter((value) => {
    const url = URL.parse(value);
    return url !== null &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && (LOOPBACK_HOSTNAMES.has(url.hostname) || url.hostname.endsWith('.localhost')))) &&
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === '' &&
      /^\/[a-z][a-z0-9-]*-api$/u.test(url.pathname) &&
      value === url.href
      ? undefined
      : 'An owner API base is a canonical HTTPS (or loopback HTTP) origin and its /<appId>-api path';
  }),
);

export const GatewayContextResponseSchema = Schema.Struct({
  apiBaseUrl: DocumentApiBaseUrlSchema,
  compositionRevision,
  expiresAt: epochSeconds,
  machineContext: Schema.optionalKey(
    Schema.Struct({
      authContextRef: nonEmptyString.check(Schema.isMaxLength(500)),
      bindingIncarnation: uuid,
      principalId: PrincipalIdSchema,
    }),
  ),
  recovery: Schema.optionalKey(RegisteredGatewayRecoverySchema),
  token: nonEmptyString,
});
export type GatewayContextResponse = Schema.Schema.Type<typeof GatewayContextResponseSchema>;

/**
 * A delegated mint's answer to a module caller: the same context, addressed to the approved owner release's own API
 * base, which the caller calls directly; a delegation to the Shell keeps the Shell's own API path.
 */
export const GatewayDelegatedContextResponseSchema = Schema.Struct({
  ...GatewayContextResponseSchema.fields,
  apiBaseUrl: Schema.Union([DocumentApiBaseUrlSchema, OwnerApiBaseUrlSchema]),
});

export const GatewayAuthenticationRequiredProblemSchema = Schema.TaggedStruct('GatewayAuthenticationRequiredProblem', {
  ...problemDetailsFields,
  status: Schema.Literal(401),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(401));

export const GatewayAudienceInvalidProblemSchema = Schema.TaggedStruct('GatewayAudienceInvalidProblem', {
  ...problemDetailsFields,
  status: Schema.Literal(400),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(400));

export const GatewayReloadRequiredProblemSchema = Schema.TaggedStruct('GatewayReloadRequiredProblem', {
  ...problemDetailsFields,
  reloadRequired: Schema.Literal(true),
  status: Schema.Literal(409),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(409));

export const GatewayUnavailableProblemSchema = Schema.TaggedStruct('GatewayUnavailableProblem', {
  ...problemDetailsFields,
  retryable: Schema.Literal(true),
  status: Schema.Literal(503),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(503));

export const GatewayInternalProblemSchema = Schema.TaggedStruct('GatewayInternalProblem', {
  ...problemDetailsFields,
  status: Schema.Literal(500),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(500));
export const GatewayForbiddenProblemSchema = Schema.TaggedStruct('GatewayForbiddenProblem', {
  ...problemDetailsFields,
  status: Schema.Literal(403),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(403));
export const GatewayRateLimitedProblemSchema = Schema.TaggedStruct('GatewayRateLimitedProblem', {
  ...problemDetailsFields,
  retryAfterSeconds: Schema.Finite,
  status: Schema.Literal(429),
}).pipe(HttpApiSchema.asJson({ contentType: problemDetailsContentType }), HttpApiSchema.status(429));

export type GatewayAuthenticationRequiredProblem = Schema.Schema.Type<
  typeof GatewayAuthenticationRequiredProblemSchema
>;
export type GatewayAudienceInvalidProblem = Schema.Schema.Type<typeof GatewayAudienceInvalidProblemSchema>;
export type GatewayReloadRequiredProblem = Schema.Schema.Type<typeof GatewayReloadRequiredProblemSchema>;
export type GatewayUnavailableProblem = Schema.Schema.Type<typeof GatewayUnavailableProblemSchema>;
export type GatewayInternalProblem = Schema.Schema.Type<typeof GatewayInternalProblemSchema>;
type GatewayForbiddenProblem = Schema.Schema.Type<typeof GatewayForbiddenProblemSchema>;
type GatewayRateLimitedProblem = Schema.Schema.Type<typeof GatewayRateLimitedProblemSchema>;

export type GatewayContextProblem =
  | GatewayAuthenticationRequiredProblem
  | GatewayAudienceInvalidProblem
  | GatewayReloadRequiredProblem
  | GatewayForbiddenProblem
  | GatewayRateLimitedProblem
  | GatewayUnavailableProblem
  | GatewayInternalProblem;

export const ApiKeyGatewayHeadersSchema = Schema.Struct({
  'x-api-key': Schema.optionalKey(Schema.String),
});

export const GatewayContextApiGroup = HttpApiGroup.make('gatewayContext')
  .add(
    HttpApiEndpoint.post('issueGatewayContext', '/auth/gateway-context', {
      error: [
        GatewayAuthenticationRequiredProblemSchema,
        GatewayAudienceInvalidProblemSchema,
        GatewayReloadRequiredProblemSchema,
        GatewayForbiddenProblemSchema,
        GatewayUnavailableProblemSchema,
        GatewayInternalProblemSchema,
      ],
      payload: SessionGatewayContextRequestSchema,
      success: GatewayContextResponseSchema,
    }),
  )
  .add(
    HttpApiEndpoint.post('issueApiKeyGatewayContext', '/auth/api-key/gateway-context', {
      error: [
        GatewayAuthenticationRequiredProblemSchema,
        GatewayAudienceInvalidProblemSchema,
        GatewayReloadRequiredProblemSchema,
        GatewayForbiddenProblemSchema,
        GatewayRateLimitedProblemSchema,
        GatewayUnavailableProblemSchema,
        GatewayInternalProblemSchema,
      ],
      headers: ApiKeyGatewayHeadersSchema,
      payload: GatewayContextRequestSchema,
      success: GatewayContextResponseSchema,
    }),
  )
  .add(
    HttpApiEndpoint.post('issueDelegatedGatewayContext', '/auth/delegated/gateway-context', {
      error: [
        GatewayAuthenticationRequiredProblemSchema,
        GatewayAudienceInvalidProblemSchema,
        GatewayReloadRequiredProblemSchema,
        GatewayForbiddenProblemSchema,
        GatewayRateLimitedProblemSchema,
        GatewayUnavailableProblemSchema,
        GatewayInternalProblemSchema,
      ],
      headers: ApiKeyGatewayHeadersSchema,
      payload: GatewayDelegatedContextRequestSchema,
      success: GatewayDelegatedContextResponseSchema,
    }),
  );

export const GatewayContextApi = HttpApi.make('shellGatewayContextApi').add(GatewayContextApiGroup);

export const shellGatewayContextContract = {
  apiPrefix: '/shell-super-app-api',
  issueApiKeyGatewayContextPath: '/shell-super-app-api/auth/api-key/gateway-context',
  issueDelegatedGatewayContextPath: '/shell-super-app-api/auth/delegated/gateway-context',
  issueGatewayContextPath: '/shell-super-app-api/auth/gateway-context',
  issueStorefrontClientTokenPath: '/shell-super-app-api/auth/oauth2/token',
  ownerId: 'shell-super-app',
} as const;

export const gatewayContextAuthorizationEntrypoints = [
  {
    authorization: { credential: 'api_key', kind: 'capability_issuance' },
    deployment: shellGatewayContextContract.ownerId,
    entrypointKey: 'shell.gateway-context.issue.delegated',
    owner: shellGatewayContextContract.ownerId,
    path: shellGatewayContextContract.issueDelegatedGatewayContextPath,
    surface: 'capability_issuance',
  },
  {
    authorization: { credential: 'session', kind: 'capability_issuance' },
    deployment: shellGatewayContextContract.ownerId,
    entrypointKey: 'shell.gateway-context.issue.session',
    owner: shellGatewayContextContract.ownerId,
    path: shellGatewayContextContract.issueGatewayContextPath,
    surface: 'capability_issuance',
  },
  {
    authorization: { credential: 'api_key', kind: 'capability_issuance' },
    deployment: shellGatewayContextContract.ownerId,
    entrypointKey: 'shell.gateway-context.issue.api-key',
    owner: shellGatewayContextContract.ownerId,
    path: shellGatewayContextContract.issueApiKeyGatewayContextPath,
    surface: 'capability_issuance',
  },
  {
    authorization: { credential: 'api_key', kind: 'capability_issuance' },
    deployment: shellGatewayContextContract.ownerId,
    entrypointKey: 'shell.gateway-context.issue.storefront-client-token',
    owner: shellGatewayContextContract.ownerId,
    path: shellGatewayContextContract.issueStorefrontClientTokenPath,
    surface: 'capability_issuance',
  },
] as const;

export interface GatewayContextClientOptions {
  readonly baseUrl?: string | URL;
  readonly cookie?: string;
}

export type GatewayContextClientError = GatewayContextProblem | HttpClientError.HttpClientError | Schema.SchemaError;

export type GatewayContextClientEffect<Success> = Effect.Effect<Success, GatewayContextClientError>;

const GatewayContextRequestOptions = Context.Reference<GatewayContextClientOptions>('GatewayContextRequestOptions', {
  defaultValue: () => ({}),
});

const gatewayContextClient = makeEffectHttpApiClient(GatewayContextApi, {
  transformClient: HttpClient.mapRequestEffect((request) =>
    GatewayContextRequestOptions.pipe(
      Effect.map((options) => {
        let nextRequest = HttpClientRequest.prependUrl(
          request,
          (options.baseUrl ?? shellGatewayContextContract.apiPrefix).toString(),
        );
        if (options.cookie !== undefined) {
          nextRequest = HttpClientRequest.setHeader(nextRequest, 'cookie', options.cookie);
        }
        return nextRequest;
      }),
    ),
  ),
});

export const issueGatewayContext = (
  payload: SessionGatewayContextRequest,
  options: GatewayContextClientOptions = {},
): GatewayContextClientEffect<GatewayContextResponse> =>
  Schema.decodeEffect(SessionGatewayContextRequestSchema)(payload).pipe(
    Effect.flatMap((decodedPayload) =>
      gatewayContextClient.pipe(
        Effect.flatMap((client) => client.gatewayContext.issueGatewayContext({ payload: decodedPayload })),
      ),
    ),
    Effect.provideService(GatewayContextRequestOptions, options),
    withCallerPropagation,
  );
