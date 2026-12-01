import type {
  OwnerAuthorizationInput,
  OwnerAuthorizationOutcome,
  OwnerAuthorizationOverlayService,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import { OwnerAuthorizationOverlay, ownerAuthorizationDenial } from '@app/core-runtime';
import { readScopedAdmittedWorkload } from '@app/core-runtime/access/enforcement';
import {
  readVerifiedGatewayActor,
  readVerifiedGatewayRouteScope,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CustomerProfileReadRequestSchema } from '../../shared/domain/customer-profile-read-request.ts';
import { sameCommerceCustomerProfileSubject } from '../api/customer-profile-read-support.ts';
import { readCustomerExportEligibility } from './customer-profile-export-persistence.ts';
import { DateTime, Effect, Layer, Match, Option, Result, Schema } from 'effect';

import {
  CounterpartyRefSchema,
  PrincipalRefSchema as CounterpartyPrincipalRefSchema,
} from '../../shared/domain/access-contract.ts';
import { COUNTERPARTY_PERMISSION_CODES, permissionDescriptor } from '../../shared/domain/permission-catalog.ts';
import type { CounterpartyPermissionCode } from '../../shared/domain/permission-catalog.ts';
import { RetailAccessDecisionRequestSchema } from '../../shared/apis/retail-access-decision.ts';
import { CommerceCustomerProfileTargetSchema } from '../../shared/domain/price-group-contracts.ts';
import { RetailCustomerProfileRefSchema } from '../../shared/resources/retail-customer-profile.ts';
import { RetailPortalPermissionCodeSchema } from '../../shared/domain/profile-contracts.ts';
import type { RetailPortalPermissionCode } from '../../shared/domain/profile-contracts.ts';
import {
  PORTAL_SESSION_FACT,
  portalOwnPermissionByOperation,
  STOREFRONT_CLIENT_WORKLOAD,
} from '../../shared/portal-auth/own-session.ts';
import { readRetailEnrollmentAccountAuthority } from '../enrollment/attempts/registration-persistence.ts';
import { CommercePortalSessionLiveness } from '../portal-auth/persistence/portal-auth-session-liveness.ts';
import type { CommercePortalSessionLivenessService } from '../portal-auth/persistence/portal-auth-session-liveness.ts';
import { lockingCurrentOwnerAccessForTransaction } from './access-persistence.ts';
import { customerPriceGroupProfileValidationForTransaction } from './price-group-persistence.ts';
import { profilePersistenceServicesForTransaction } from './profile-persistence.ts';

/**
 * The stable reason codes of this owner's refusals. They reach the 403 body and Core's refusal
 * warning, because neither the v2 gate nor "Proč?" sees an owner rule: a person who holds the
 * capability is told it is this rule that refuses, and which owner-local right is missing
 * (`requires.<permission>`).
 */
export const OWNER_DENIAL_REASON = {
  counterpartyFactMissing: 'deny.owner.counterparty_fact_missing',
  counterpartyGrantMissing: 'deny.owner.counterparty_grant_missing',
  factsMissing: 'deny.owner.facts_missing',
  factsUnrecognized: 'deny.owner.facts_unrecognized',
  operationUnmapped: 'deny.owner.operation_unmapped',
  portalPartyMismatch: 'deny.owner.portal_party_mismatch',
  portalSessionFactMissing: 'deny.owner.portal_session_fact_missing',
  portalSessionNotLive: 'deny.owner.portal_session_not_live',
  portalSessionUnbound: 'deny.owner.portal_session_unbound',
  retailFactMissing: 'deny.owner.retail_fact_missing',
  storefrontProfileOutsideCompany: 'deny.owner.storefront_profile_outside_company',
} as const;

const requires = (permission: string) => `requires.${permission}`;

/** The retail decision's own outcome names the refusal: `deny.owner.retail_binding_not_found`, … */
const retailDenialReason = (outcome: string) => `deny.owner.retail_${outcome.toLowerCase()}`;

const ownerDecision =
  (permission: CounterpartyPermissionCode) =>
  (decision: 'ALLOWED' | 'DENIED' | 'UNAVAILABLE'): OwnerAuthorizationOutcome => {
    if (decision === 'ALLOWED') {
      return 'allowed';
    }
    if (decision === 'DENIED') {
      // No ACTIVE owner grant of this exact permission for this principal on this Counterparty.
      return ownerAuthorizationDenial(OWNER_DENIAL_REASON.counterpartyGrantMissing, requires(permission));
    }
    return 'unavailable';
  };

/**
 * O70: Core passes the owner's own fact bag (`accessOwnerFacts`) into the overlay unchanged. It is
 * computed from the payload by the descriptor, never supplied by the caller (O64), and it never
 * reaches the decision engine.
 */
const partyRegistryModule = 'party.registry';
const OWNER_FACT_COUNTERPARTY = 'counterpartyId';
const OWNER_FACT_RETAIL_PERMISSION = 'retailPermission';
const OWNER_FACT_RETAIL_PROFILE = 'retailProfileId';
const OWNER_FACT_STOREFRONT = 'storefrontId';

/** The owner and resource type of every Retail profile a fact names. */
const RETAIL_PROFILE_OWNER = {
  moduleId: 'commerce.customer-context',
  resourceType: 'commerce.customer-context.retail-customer-profile',
} as const;

/** The owner-local Counterparty Permission a profile-reading capability needs (O67-Q1). */
const COUNTERPARTY_PROFILE_READ: CounterpartyPermissionCode = 'counterparty.profile.read';

/**
 * The owner-local Counterparty Permission each protected entrypoint needs (O67-Q1). It is read from
 * the owner's own Permission catalogue, so a capability that needs a Counterparty grant can never
 * be satisfied by the v2 capability alone.
 *
 * R5b-1: a handful of counterparty-governed entrypoints are not yet published in the catalogue, so
 * their owner permission is stated here explicitly. Every counterparty-governed operation must be
 * mapped; `decideOwnerFacts` default-denies a Counterparty fact with no mapping, so an unpublished
 * operation can never fall through to the scope-wide capability (O67-Q1, O70).
 */
const unpublishedCounterpartyOperationPermissions: readonly (readonly [string, CounterpartyPermissionCode])[] = [
  ['commerce.customer-context.api.customer-payment-term-entitlement-read', COUNTERPARTY_PROFILE_READ],
  ['commerce.customer-context.api.payment-terms-resolution', COUNTERPARTY_PROFILE_READ],
  ['commerce.customer-context.api.customer-price-group-assignment-read', COUNTERPARTY_PROFILE_READ],
  ['commerce.customer-context.api.customer-price-group-assignment-receipt', COUNTERPARTY_PROFILE_READ],
  ['commerce.customer-context.api.customer-price-group-resolution', COUNTERPARTY_PROFILE_READ],
  ['commerce.customer-context.api.order-commitment-approval-evidence', 'counterparty.purchase.submit'],
];

export const counterpartyPermissionByOperation: ReadonlyMap<string, CounterpartyPermissionCode> = new Map([
  ...COUNTERPARTY_PERMISSION_CODES.flatMap((permission) =>
    permissionDescriptor(permission).protectedEntrypoints.map((entrypoint) => [entrypoint, permission] as const),
  ),
  ...unpublishedCounterpartyOperationPermissions,
]);

/** One owner-local Counterparty grant check for the fact the descriptor published (O70). */
const checkCounterpartyFacts = (
  transaction: ScopedTransactionExecutor,
  input: OwnerAuthorizationInput,
  facts: Readonly<Record<string, string>>,
  permission: CounterpartyPermissionCode,
): Effect.Effect<OwnerAuthorizationOutcome> => {
  const counterpartyId = facts[OWNER_FACT_COUNTERPARTY];
  const storefrontId = facts[OWNER_FACT_STOREFRONT];
  const counterpartyRef = Schema.decodeResult(CounterpartyRefSchema)({
    moduleId: partyRegistryModule,
    resourceId: counterpartyId ?? '',
    resourceType: 'party.registry.counterparty',
    tenantId: input.scope.tenantId,
  });
  const principal = Schema.decodeResult(CounterpartyPrincipalRefSchema)({
    principalId: input.scope.principalId,
    tenantId: input.scope.tenantId,
  });
  if (Result.isFailure(counterpartyRef) || Result.isFailure(principal)) {
    // A capability that needs a Counterparty grant cannot be decided without the Counterparty it
    // acts on; a missing or malformed fact is a denial (O70).
    return Effect.succeed(ownerAuthorizationDenial(OWNER_DENIAL_REASON.counterpartyFactMissing, requires(permission)));
  }
  const { legalEntityId } = input.scope;
  if (legalEntityId === undefined) {
    return Effect.succeed('unavailable' as const);
  }
  return lockingCurrentOwnerAccessForTransaction(transaction, { legalEntityId, tenantId: input.scope.tenantId })({
    counterpartyRef: counterpartyRef.success,
    legalEntityId,
    permission,
    principal: principal.success,
    scope:
      storefrontId === undefined
        ? { kind: 'counterparty' as const }
        : { kind: 'storefront' as const, storefrontKey: storefrontId },
  }).pipe(
    Effect.map(ownerDecision(permission)),
    Effect.orElseSucceed(() => 'unavailable' as const),
  );
};

/** The Retail Portal Self-Service limit: the bound profile's own durable authorization state. */
const checkRetailFacts = (
  transaction: ScopedTransactionExecutor,
  input: OwnerAuthorizationInput,
  facts: Readonly<Record<string, string>>,
): Effect.Effect<OwnerAuthorizationOutcome> => {
  const profileId = facts[OWNER_FACT_RETAIL_PROFILE];
  const requiredPermission = facts[OWNER_FACT_RETAIL_PERMISSION];
  const { legalEntityId } = input.scope;
  const factMissing = Effect.succeed(ownerAuthorizationDenial(OWNER_DENIAL_REASON.retailFactMissing));
  if (profileId === undefined || requiredPermission === undefined || legalEntityId === undefined) {
    return factMissing;
  }
  const request = Schema.decodeUnknownResult(RetailAccessDecisionRequestSchema)({
    profileRef: {
      ...RETAIL_PROFILE_OWNER,
      resourceId: profileId,
      tenantId: input.scope.tenantId,
    },
    requiredPermission,
  });
  if (Result.isFailure(request)) {
    return factMissing;
  }
  const profileRef = Schema.decodeResult(RetailCustomerProfileRefSchema)(request.success.profileRef);
  const permission = Schema.decodeResult(RetailPortalPermissionCodeSchema)(request.success.requiredPermission);
  if (Result.isFailure(profileRef) || Result.isFailure(permission)) {
    return factMissing;
  }
  const services = profilePersistenceServicesForTransaction(transaction, {
    legalEntityId,
    principalId: input.scope.principalId,
    tenantId: input.scope.tenantId,
  });
  return services.retailAccessDecision
    .decideAccess(
      { profileRef: profileRef.success, requiredPermission: permission.success },
      input.scope.principalId,
      input.scope.tenantId,
    )
    .pipe(
      Effect.map(({ decision }): OwnerAuthorizationOutcome => {
        if (decision.allowed) {
          return 'allowed';
        }
        if (decision.outcome === 'AUTHORIZATION_UNAVAILABLE') {
          return 'unavailable';
        }
        return ownerAuthorizationDenial(retailDenialReason(decision.outcome), requires(permission.success));
      }),
      Effect.orElseSucceed(() => 'unavailable' as const),
    );
};

/**
 * The storefront customer's own portal operations: "the session itself is the owner rule". The facts name the admitted
 * session's account (its binding, its customer principal, its provider subject) and the Party the request addresses;
 * none of them is authority. Inside the operation's own transaction the overlay reads which Party that account is
 * bound to here, refuses any other Party, and asks that account's own retail right for this operation (the right the
 * operation needs is chosen by the operation, never by the request). A second customer's session can only ever name
 * its own account, so it can only ever reach its own Party.
 */
const checkPortalSessionFacts = (
  transaction: ScopedTransactionExecutor,
  input: OwnerAuthorizationInput,
  permission: RetailPortalPermissionCode,
  sessions: Option.Option<CommercePortalSessionLivenessService>,
): Effect.Effect<OwnerAuthorizationOutcome> => {
  const facts = input.ownerFacts ?? {};
  const authBindingId = facts[PORTAL_SESSION_FACT.authBindingId];
  const customerPrincipalId = facts[PORTAL_SESSION_FACT.customerPrincipalId];
  const partyId = facts[PORTAL_SESSION_FACT.partyId];
  const providerSubjectId = facts[PORTAL_SESSION_FACT.providerSubjectId];
  const sessionRefDigest = facts[PORTAL_SESSION_FACT.sessionRefDigest];
  const { legalEntityId } = input.scope;
  if (
    authBindingId === undefined ||
    customerPrincipalId === undefined ||
    partyId === undefined ||
    providerSubjectId === undefined ||
    sessionRefDigest === undefined ||
    legalEntityId === undefined
  ) {
    return Effect.succeed(ownerAuthorizationDenial(OWNER_DENIAL_REASON.portalSessionFactMissing, requires(permission)));
  }
  if (Option.isNone(sessions)) {
    // A runtime that cannot read the portal realm's sessions cannot prove one is live: never allowed.
    return Effect.succeed('unavailable' as const);
  }
  return Effect.gen(function* portalSession() {
    // The session the route admitted must still be live for this provider subject when the operation is decided. Its
    // sessions live in the portal realm's own database, read through the realm's own role while this transaction is
    // open (never a grant of the token table to the owner role); a signed-out or expired session is refused.
    const live = yield* sessions.value.isLive({ providerSubjectId, sessionRefDigest });
    if (!live) {
      return ownerAuthorizationDenial(OWNER_DENIAL_REASON.portalSessionNotLive, requires(permission));
    }
    const bound = yield* readRetailEnrollmentAccountAuthority(transaction, {
      authBindingId,
      principalId: customerPrincipalId,
      providerSubjectId,
    });
    if (Option.isNone(bound)) {
      return ownerAuthorizationDenial(OWNER_DENIAL_REASON.portalSessionUnbound, requires(permission));
    }
    if (bound.value.party_id !== partyId) {
      return ownerAuthorizationDenial(OWNER_DENIAL_REASON.portalPartyMismatch);
    }
    const profileRef = yield* Schema.decodeEffect(RetailCustomerProfileRefSchema)({
      ...RETAIL_PROFILE_OWNER,
      resourceId: bound.value.profile_id,
      tenantId: input.scope.tenantId,
    });
    const services = profilePersistenceServicesForTransaction(transaction, {
      legalEntityId,
      principalId: customerPrincipalId,
      tenantId: input.scope.tenantId,
    });
    const { decision } = yield* services.retailAccessDecision.decideAccess(
      { profileRef, requiredPermission: permission },
      customerPrincipalId,
      input.scope.tenantId,
    );
    if (decision.allowed) {
      return 'allowed' as const;
    }
    return decision.outcome === 'AUTHORIZATION_UNAVAILABLE'
      ? ('unavailable' as const)
      : ownerAuthorizationDenial(retailDenialReason(decision.outcome), requires(permission));
  }).pipe(Effect.orElseSucceed(() => 'unavailable' as const));
};

/**
 * Facts are the v2 carrier (O70). The decision reads ccc's own Postgres state only — the v2 gate has
 * already decided the capability itself, and there is no second permission store (O62).
 */
const decideOwnerFacts = (
  transaction: ScopedTransactionExecutor,
  input: OwnerAuthorizationInput,
  facts: Readonly<Record<string, string>>,
): Effect.Effect<OwnerAuthorizationOutcome> => {
  if (facts[OWNER_FACT_RETAIL_PROFILE] !== undefined || facts[OWNER_FACT_RETAIL_PERMISSION] !== undefined) {
    return checkRetailFacts(transaction, input, facts);
  }
  if (facts[OWNER_FACT_COUNTERPARTY] !== undefined) {
    const permission = counterpartyPermissionByOperation.get(input.operationKey);
    // R5b-1: a Counterparty-governed operation the owner has not mapped is denied, never allowed.
    // Falling through to the scope-wide capability would let a buyer with the read's capability
    // read another counterparty's profile data by naming its ids (O67-Q1, O70).
    return permission === undefined
      ? Effect.succeed(ownerAuthorizationDenial(OWNER_DENIAL_REASON.operationUnmapped))
      : checkCounterpartyFacts(transaction, input, facts, permission);
  }
  // A non-empty fact bag that names neither a Counterparty nor a Retail record is not an
  // owner-neutral read: only an explicitly empty bag (a descriptor that published no governed
  // record, handled in `authorize`) is owner-neutral. Anything else fails closed (O70).
  return Effect.succeed(ownerAuthorizationDenial(OWNER_DENIAL_REASON.factsUnrecognized));
};

const authorizeStandardOwnerFacts = (
  transaction: ScopedTransactionExecutor,
  input: OwnerAuthorizationInput,
): Effect.Effect<OwnerAuthorizationOutcome> => {
  // O70: Core computes the owner's fact bag from the descriptor and passes it unchanged; the
  // caller never supplies it (O64) and it never reaches the decision engine.
  const facts = input.ownerFacts;
  if (facts === undefined) {
    // A capability that needs a Counterparty grant cannot be decided without its owner facts, so
    // a descriptor that declares no resolver denies instead of falling back to the scope-wide
    // capability (O70, fail closed).
    const permission = counterpartyPermissionByOperation.get(input.operationKey);
    return Effect.succeed(
      permission === undefined
        ? 'allowed'
        : ownerAuthorizationDenial(OWNER_DENIAL_REASON.factsMissing, requires(permission)),
    );
  }
  if (Object.keys(facts).length === 0) {
    // A declared resolver may name no owner record at all (for example a guest purchase
    // resolution): there is nothing owner-local to check, and the entrypoint's own declaration
    // plus its handler own the request (O70).
    return Effect.succeed('allowed' as const);
  }
  return decideOwnerFacts(transaction, input, facts);
};
const authorizeSourceOwnerFacts = (
  transaction: ScopedTransactionExecutor,
  input: OwnerAuthorizationInput,
  workloadKey: 'commerce.customer-context.source-write' | 'commerce.customer-context.source-read',
): Effect.Effect<OwnerAuthorizationOutcome> =>
  readScopedAdmittedWorkload(transaction, input.scope, workloadKey).pipe(
    Effect.flatMap((selected) =>
      selected ? Effect.succeed('allowed' as const) : authorizeStandardOwnerFacts(transaction, input),
    ),
    Effect.orElseSucceed(() => 'unavailable' as const),
  );

const CUSTOMER_PRICE_GROUP_RESOLUTION = 'commerce.customer-context.api.customer-price-group-resolution';

/** The profile the facts name is a Retail profile sold by the company the storefront is registered for. */
const storefrontOwnRetailProfile = (
  transaction: ScopedTransactionExecutor,
  input: OwnerAuthorizationInput,
): Effect.Effect<OwnerAuthorizationOutcome> => {
  const { legalEntityId } = input.scope;
  const profile = Schema.decodeUnknownResult(CommerceCustomerProfileTargetSchema)({
    ...RETAIL_PROFILE_OWNER,
    kind: 'RETAIL',
    resourceId: input.ownerFacts?.[OWNER_FACT_RETAIL_PROFILE],
    tenantId: input.scope.tenantId,
  });
  if (legalEntityId === undefined || Result.isFailure(profile)) {
    return Effect.succeed(ownerAuthorizationDenial(OWNER_DENIAL_REASON.retailFactMissing));
  }
  return customerPriceGroupProfileValidationForTransaction(transaction, { ...input.scope, legalEntityId })
    .inspect(profile.success, DateTime.formatIso(input.operationAt))
    .pipe(
      Effect.map((inspected) =>
        Match.value(inspected).pipe(
          Match.tag('CURRENT', (): OwnerAuthorizationOutcome => 'allowed'),
          Match.tag('NOT_FOUND', () => ownerAuthorizationDenial(OWNER_DENIAL_REASON.storefrontProfileOutsideCompany)),
          Match.exhaustive,
        ),
      ),
      Effect.orElseSucceed(() => 'unavailable' as const),
    );
};

/**
 * DEMO-LINE RULE (`demo/sales-crm` only; `main` has not decided it): a storefront backend may read the Price Group of
 * its own shop's Retail customers. The Commerce portal admits the signed-in customer's session and then prices the page
 * through Pricing for the Storefront client that relayed it, so Pricing asks this resolution for that same workload.
 * A workload is never bound to a customer's profile, so the Retail rule would always refuse it; and main carries no
 * portal session across a module call (Party's profile read trusts the portal's attestation the same way), so the
 * session rule cannot decide here. Core's gate has already admitted the subject as `commerce.storefront-client`
 * registered for this company (the sealed workload branch, never a credential or payload claim); this rule adds only
 * that the named profile is a Retail profile whose selling company is this one. Another workload, a person, a
 * storefront of another company and every Counterparty (B2B) profile are decided exactly as before.
 */
const authorizeStorefrontRetailPriceGroup = (
  transaction: ScopedTransactionExecutor,
  input: OwnerAuthorizationInput,
): Effect.Effect<OwnerAuthorizationOutcome> =>
  readScopedAdmittedWorkload(transaction, input.scope, STOREFRONT_CLIENT_WORKLOAD).pipe(
    Effect.flatMap((storefront) =>
      storefront ? storefrontOwnRetailProfile(transaction, input) : authorizeStandardOwnerFacts(transaction, input),
    ),
    Effect.orElseSucceed(() => 'unavailable' as const),
  );

const sourceAddressActions = new Set([
  'commerce.customer-context.add-saved-address',
  'commerce.customer-context.update-saved-address',
  'commerce.customer-context.remove-saved-address',
]);
const profileProofOperationMatches = (
  operations: NonNullable<ReturnType<typeof readVerifiedGatewayRouteScope>>['operations'],
) =>
  operations.length === 1 &&
  operations[0]?.entrypointKey === 'commerce.customer-context.api.customer-profile-read' &&
  operations[0]?.schemaVersion === '1';

/** A signed private Party callback, never the original integration's public page receiver. */
export const nativeCustomerExportProfileProof = (input: OwnerAuthorizationInput): boolean => {
  const { scope } = input;
  const route = readVerifiedGatewayRouteScope(scope);
  const native = route?.nativeReadReceiver;
  if (route === undefined || native === undefined) {
    return false;
  }
  return (
    input.operation === 'read' &&
    input.operationKey === 'commerce.customer-context.api.customer-profile-read' &&
    scope.authMethod === 'system' &&
    scope.legalEntityId !== undefined &&
    route.routeKey === 'adminCustomerExport' &&
    route.tenantId === scope.tenantId &&
    route.principalId === scope.principalId &&
    route.legalEntityId === scope.legalEntityId &&
    native.originalWorkloadKey === 'integration.symmy-customer-export' &&
    native.workloadKey === 'commerce.customer-context.customer-export' &&
    native.enrollmentLegalEntityId === scope.legalEntityId &&
    native.originalPrincipalId !== scope.principalId &&
    readVerifiedGatewayActor(scope)?.appId === 'party-registry' &&
    profileProofOperationMatches(route.operations)
  );
};

const authorizeCustomerExportProfileProof = (
  transaction: ScopedTransactionExecutor,
  input: OwnerAuthorizationInput,
): Effect.Effect<OwnerAuthorizationOutcome> =>
  Effect.gen(function* authorizeExportProfile() {
    const facts = input.ownerFacts;
    const { legalEntityId, tenantId } = input.scope;
    const denied = ownerAuthorizationDenial(OWNER_DENIAL_REASON.factsUnrecognized);
    if (facts === undefined || legalEntityId === undefined) {
      return denied;
    }
    const {
      customerExportCompanyId,
      customerExportCompanyTenantId,
      customerExportProfileId,
      customerExportProfileKind: kind,
      customerExportSubjectId,
      customerExportTenantId,
    } = facts;
    if (
      customerExportTenantId !== tenantId ||
      customerExportCompanyId !== legalEntityId ||
      customerExportCompanyTenantId !== tenantId ||
      (kind === 'RETAIL'
        ? facts[OWNER_FACT_RETAIL_PROFILE] !== customerExportProfileId ||
          facts[OWNER_FACT_RETAIL_PERMISSION] !== 'retail.profile.read'
        : kind !== 'COUNTERPARTY' || facts[OWNER_FACT_COUNTERPARTY] !== customerExportSubjectId)
    ) {
      return denied;
    }
    const selected = yield* readScopedAdmittedWorkload(
      transaction,
      input.scope,
      'commerce.customer-context.customer-export',
    );
    if (!selected) {
      return denied;
    }
    const subject =
      kind === 'RETAIL'
        ? {
            kind,
            partyRef: {
              moduleId: partyRegistryModule,
              resourceId: customerExportSubjectId,
              resourceType: 'party.registry.party',
              tenantId,
            },
          }
        : {
            counterpartyRef: {
              moduleId: partyRegistryModule,
              resourceId: customerExportSubjectId,
              resourceType: 'party.registry.counterparty',
              tenantId,
            },
            kind,
          };
    const request = Schema.decodeUnknownResult(CustomerProfileReadRequestSchema)({
      authorizationSubject: {
        ...subject,
        sellingLegalEntityRef: {
          moduleId: 'core.identity',
          resourceId: legalEntityId,
          resourceType: 'core.identity.legal-entity',
          tenantId,
        },
      },
      profileRef: {
        kind,
        moduleId: 'commerce.customer-context',
        resourceId: customerExportProfileId,
        resourceType:
          kind === 'RETAIL'
            ? 'commerce.customer-context.retail-customer-profile'
            : 'commerce.customer-context.counterparty-purchasing-profile',
        tenantId,
      },
    });
    if (Result.isFailure(request)) {
      return denied;
    }
    if (!(yield* readCustomerExportEligibility(transaction, request.success.profileRef))) {
      return denied;
    }
    const services = profilePersistenceServicesForTransaction(transaction, {
      legalEntityId,
      principalId: input.scope.principalId,
      tenantId,
    });
    const current = yield* services.customerProfileRead.readProfile(request.success, tenantId);
    return Match.value(current).pipe(
      Match.tag('PROFILE_AVAILABLE', ({ profile }) =>
        profile.state === 'ACTIVE' &&
        sameCommerceCustomerProfileSubject(profile.subject, request.success.authorizationSubject)
          ? 'allowed'
          : denied,
      ),
      Match.tag('PROFILE_RECONCILIATION_REQUIRED', () => denied),
      Match.exhaustive,
    );
  }).pipe(Effect.orElseSucceed(() => 'unavailable' as const));

export const makeCommerceCustomerContextOwnerAuthorizationOverlay = (
  sessions: Option.Option<CommercePortalSessionLivenessService> = Option.none(),
): OwnerAuthorizationOverlayService => ({
  authorize: (transaction, input) => {
    // A portal self-service operation is decided by its session rule alone, whatever facts it carries. No source
    // workload operation below is one of them.
    const portalPermission = portalOwnPermissionByOperation.get(input.operationKey);
    if (portalPermission !== undefined) {
      return checkPortalSessionFacts(transaction, input, portalPermission, sessions);
    }
    if (nativeCustomerExportProfileProof(input)) {
      return authorizeCustomerExportProfileProof(transaction, input);
    }
    const sourceManagedOwnerFacts =
      (sourceAddressActions.has(input.operationKey) &&
        (input.ownerFacts?.[OWNER_FACT_RETAIL_PROFILE] !== undefined ||
          input.ownerFacts?.[OWNER_FACT_COUNTERPARTY] !== undefined)) ||
      (input.operationKey === 'commerce.customer-context.assign-counterparty-price-group' &&
        input.ownerFacts?.[OWNER_FACT_COUNTERPARTY] !== undefined);
    if (input.operation === 'action' && sourceManagedOwnerFacts) {
      // This is the successful Core gate's sealed branch, never a credential or payload claim.
      // Source factories retain their exact source/Privacy, profile and business invariant checks.
      return authorizeSourceOwnerFacts(transaction, input, 'commerce.customer-context.source-write');
    }
    if (
      input.operation === 'read' &&
      input.operationKey === 'commerce.customer-context.api.customer-price-group-assignment-receipt' &&
      input.ownerFacts?.[OWNER_FACT_COUNTERPARTY] !== undefined
    ) {
      // The factory first proves the immutable original actor/action/hash, then current scoped
      // profile association and Privacy. This grants no generic Counterparty profile Read.
      return authorizeSourceOwnerFacts(transaction, input, 'commerce.customer-context.source-read');
    }
    if (
      input.operation === 'read' &&
      input.operationKey === CUSTOMER_PRICE_GROUP_RESOLUTION &&
      input.ownerFacts?.[OWNER_FACT_RETAIL_PROFILE] !== undefined
    ) {
      return authorizeStorefrontRetailPriceGroup(transaction, input);
    }
    return authorizeStandardOwnerFacts(transaction, input);
  },
});

/** The portal session rule needs the realm's session liveness; without it, a portal operation is unavailable. */
export const commerceCustomerContextOwnerAuthorizationOverlayLive = Layer.effect(
  OwnerAuthorizationOverlay,
  Effect.map(Effect.serviceOption(CommercePortalSessionLiveness), makeCommerceCustomerContextOwnerAuthorizationOverlay),
);
