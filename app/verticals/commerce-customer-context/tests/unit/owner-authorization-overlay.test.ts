import { addSavedAddressAction } from '../../src/actions/add-saved-address.action.ts';
/* eslint-disable anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- The test harness decodes fixture rows through each owner routine schema before exposing Core's private branded transaction capability; expires: 2027-03-31. */
import type {
  OwnerAuthorizationInput,
  OwnerAuthorizationOutcome,
  ScopedRoutineDefinition,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import { getReadServiceFactory } from '@app/core-runtime/testing/reads';
import { retailAccessDecisionRead } from '../../src/api/retail-access-decision.read.ts';
import { RetailAccessDecisionRequestSchema } from '../../shared/apis/retail-access-decision.ts';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import type { AccessDecision } from '@app/core-runtime/access/decision/contract';
import type { GateInput } from '@app/core-runtime/access/enforcement';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import {
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Deferred, Effect, Fiber, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  decodeOwnerAuthorizationOutcome,
  ownerAuthorizationFromExit,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { CommercePortalAuthSessionReadUnavailable } from '../../api/portal-auth/provider/session-read-unavailable.ts';
import { bindScopedWorkloadAdmission } from '../../../../packages/core-runtime/src/access/enforcement/workload-admission.ts';
import {
  at,
  makeAuthority,
  makeCheck,
  tenant,
} from '../../../../packages/core-runtime/tests/unit/access-decision-support.ts';
import { CustomerPriceGroupResolutionRequestSchema } from '../../shared/apis/customer-price-group-resolution.ts';
import { customerPriceGroupOwnerFacts } from '../../src/api/customer-price-group-read-permission.ts';
import { customerPriceGroupResolutionRead } from '../../src/api/customer-price-group-resolution.read.ts';
import {
  counterpartyPermissionByOperation,
  makeCommerceCustomerContextOwnerAuthorizationOverlay,
} from '../../src/persistence/owner-authorization-overlay.ts';
import type { CommercePortalSessionLivenessService } from '../../src/portal-auth/persistence/portal-auth-session-liveness.ts';
import { probeCounterpartyId, publishedOwnerFacts } from '../support/owner-facts-probe.ts';

const tenantId = '20000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const principalId = '50000000-0000-4000-8000-000000000001';
const counterpartyId = 'counterparty-one';
const operationAt = DateTime.makeUnsafe(new Date('2026-09-09T09:00:00.000Z'));

const scope = Object.freeze({
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:owner-overlay-test',
  authMethod: 'session' as const,
  correlationId: 'owner-overlay-correlation',
  legalEntityId,
  principalId,
  tenantId,
  trustedStorefrontId: 'storefront-one',
});

const ownerRow = (state: 'ACTIVE' | 'REVOKED', storefrontResourceId: string | null = null) => ({
  counterparty_resource_id: counterpartyId,
  grant_id: '70000000-0000-4000-8000-000000000001',
  granted_at: '2026-09-09T09:00:00.000Z',
  granted_by: principalId,
  permission_code: 'counterparty.access.manage',
  principal_id: principalId,
  reason: 'Owner overlay test',
  revision: 2,
  revoked_at: state === 'REVOKED' ? '2026-09-09T09:01:00.000Z' : null,
  revoked_by: state === 'REVOKED' ? principalId : null,
  state,
  storefront_resource_id: storefrontResourceId,
});

type RoutineHandler = (routineKey: string, values: readonly unknown[]) => readonly object[];

const transactionWith = (handler: RoutineHandler): ScopedTransactionExecutor =>
  // SAFETY: Every fixture row is decoded by the invoked owner routine schema; this harness only
  // exercises the adapter's scoped `invoke` capability.
  ({
    invoke: (routine: ScopedRoutineDefinition, values: readonly unknown[] = []) =>
      Effect.sync(() => handler(routine.routineKey, values)).pipe(
        Effect.flatMap((rows) =>
          // oxlint-disable-next-line unicorn/no-array-method-this-argument -- Effect.forEach's second argument is the element effect, not Array thisArg.
          Effect.forEach(rows, (row) => Schema.decodeUnknownEffect(routine.resultSchema)(row)),
        ),
      ),
  }) as unknown as ScopedTransactionExecutor;

const transactionWithEffect = (
  handler: (routineKey: string) => Effect.Effect<readonly object[]>,
): ScopedTransactionExecutor =>
  // SAFETY: Every fixture row is decoded by the invoked owner routine schema; this harness only
  // exercises the adapter's scoped `invoke` capability.
  ({
    invoke: (routine: ScopedRoutineDefinition) =>
      handler(routine.routineKey).pipe(
        Effect.flatMap((rows) =>
          // oxlint-disable-next-line unicorn/no-array-method-this-argument -- Effect.forEach's second argument is the element effect, not Array thisArg.
          Effect.forEach(rows, (row) => Schema.decodeUnknownEffect(routine.resultSchema)(row)),
        ),
      ),
  }) as unknown as ScopedTransactionExecutor;

const factInput = (operationKey: string, ownerFacts?: Readonly<Record<string, string>>): OwnerAuthorizationInput => {
  const base: OwnerAuthorizationInput = {
    capabilityKey: operationKey,
    operation: 'action',
    operationAt,
    operationKey,
    owningModuleKey: 'commerce.customer-context',
    scope,
    targets: [],
  };
  return ownerFacts === undefined ? base : { ...base, ownerFacts };
};

const grantCounterpartyCommerceAccess = 'commerce.customer-context.grant-counterparty-commerce-access';

/** A refusal names its owner rule and the owner-local right the actor lacks, for the 403 and the log. */
const refused = (...reasons: readonly string[]) => ({ decision: 'denied', reasons });
const accessManageGrantMissing = refused(
  'deny.owner.counterparty_grant_missing',
  'requires.counterparty.access.manage',
);
/** No binding of this principal to the profile is visible, so the profile's own existence is never told. */
const retailProfileReadBindingMissing = refused('deny.owner.retail_binding_not_found', 'requires.retail.profile.read');
/** The bare decision Core acts on, for tests that pin only which way the owner rule decides. */
const decisionOf = (outcome: OwnerAuthorizationOutcome) => decodeOwnerAuthorizationOutcome(outcome).decision;

it.effect('denies once the owner row is revoked', () =>
  Effect.gen(function* ownerRevoked() {
    const calls: string[] = [];
    const transaction = transactionWith((routineKey) => {
      calls.push(routineKey);
      return routineKey === 'counterparty-access.lock-grant-authority' ? [ownerRow('REVOKED')] : [];
    });
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const decision = yield* overlay.authorize(
      transaction,
      factInput(grantCounterpartyCommerceAccess, { counterpartyId }),
    );

    expect(decision).toEqual(accessManageGrantMissing);
    expect(calls).toEqual(['counterparty-access.lock-grant-authority']);
  }),
);

it.effect('uses a broad active owner row for a narrower storefront fact', () =>
  Effect.gen(function* broadActiveOwnerGrant() {
    const transaction = transactionWith((routineKey) =>
      routineKey === 'counterparty-access.lock-grant-authority'
        ? [ownerRow('ACTIVE'), ownerRow('REVOKED', 'storefront-one')]
        : [],
    );
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const decision = yield* overlay.authorize(
      transaction,
      factInput(grantCounterpartyCommerceAccess, { counterpartyId, storefrontId: 'storefront-one' }),
    );

    expect(decision).toBe('allowed');
  }),
);

it.effect('fences a grant reauthorization against a concurrent revoke', () =>
  Effect.gen(function* revokeBeforeGrantReauthorization() {
    const lockStarted = yield* Deferred.make<null>();
    const releaseFence = yield* Deferred.make<null>();
    let revokeCommitted = false;
    const transaction = transactionWithEffect((routineKey) => {
      if (routineKey !== 'counterparty-access.lock-grant-authority') {
        return Effect.succeed([]);
      }
      return Effect.gen(function* ownerFence() {
        yield* Deferred.succeed(lockStarted, null);
        yield* Deferred.await(releaseFence);
        return [ownerRow(revokeCommitted ? 'REVOKED' : 'ACTIVE')];
      });
    });
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const decisionFiber = yield* Effect.forkScoped(
      overlay.authorize(transaction, factInput(grantCounterpartyCommerceAccess, { counterpartyId })),
    );
    yield* Deferred.await(lockStarted);
    revokeCommitted = true;
    yield* Deferred.succeed(releaseFence, null);

    expect(yield* Fiber.join(decisionFiber)).toEqual(accessManageGrantMissing);
  }),
);

/** The real scoped SQL returns rows only for the Counterparty it was asked about. */
const grantRowsFor = (grantedCounterpartyId?: string) => (routineKey: string, values: readonly unknown[]) => {
  if (
    routineKey !== 'counterparty-access.lock-grant-authority' ||
    grantedCounterpartyId === undefined ||
    values[0] !== grantedCounterpartyId
  ) {
    return [];
  }
  return [{ ...ownerRow('ACTIVE'), counterparty_resource_id: grantedCounterpartyId }];
};

it.effect('allows the Counterparty the owner granted and denies a different one (O67-Q1)', () =>
  Effect.gen(function* perCounterpartyGrant() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const granted = yield* overlay.authorize(
      transactionWith(grantRowsFor(counterpartyId)),
      factInput('commerce.customer-context.grant-counterparty-commerce-access', { counterpartyId }),
    );
    const other = yield* overlay.authorize(
      transactionWith(grantRowsFor(counterpartyId)),
      factInput('commerce.customer-context.grant-counterparty-commerce-access', { counterpartyId: 'counterparty-two' }),
    );

    expect(granted).toBe('allowed');
    expect(other).toEqual(accessManageGrantMissing);
  }),
);

/**
 * Counterparty-governed reads and the owner-local Permission the overlay must apply to their Counterparty
 * fact (R5b-1). The catalogue publishes them; this table pins which Permission each one needs.
 */
const SUPPORTING_COUNTERPARTY_READ_PERMISSIONS = [
  ['commerce.customer-context.api.customer-payment-term-entitlement-read', 'counterparty.profile.read'],
  ['commerce.customer-context.api.payment-terms-resolution', 'counterparty.profile.read'],
  ['commerce.customer-context.api.customer-price-group-assignment-read', 'counterparty.profile.read'],
  ['commerce.customer-context.api.customer-price-group-resolution', 'counterparty.profile.read'],
  ['commerce.customer-context.api.order-commitment-approval-evidence', 'counterparty.purchase.submit'],
] as const;

it.effect('denies a Counterparty-governed read whose fact names a different Counterparty (R5b-1)', () =>
  Effect.gen(function* buyerATargetB() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    for (const [operationKey, permission] of SUPPORTING_COUNTERPARTY_READ_PERMISSIONS) {
      // The buyer holds a grant only for counterparty A; the request names B, so the owner rule
      // must refuse rather than fall through to the scope-wide capability.
      const decision = yield* overlay.authorize(
        transactionWith(grantRowsFor(counterpartyId)),
        factInput(operationKey, { counterpartyId: 'counterparty-two' }),
      );
      expect(decision).toEqual(refused('deny.owner.counterparty_grant_missing', `requires.${permission}`));
    }
  }),
);

it.effect('admits a Counterparty-governed read only with the exact owner permission (R5b-1)', () =>
  Effect.gen(function* exactOwnerPermission() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    for (const [operationKey, permission] of SUPPORTING_COUNTERPARTY_READ_PERMISSIONS) {
      const rowsWith = (permissionCode: string) => () => [{ ...ownerRow('ACTIVE'), permission_code: permissionCode }];
      const granted = yield* overlay.authorize(
        transactionWith(rowsWith(permission)),
        factInput(operationKey, { counterpartyId }),
      );
      const wrongPermission = yield* overlay.authorize(
        transactionWith(rowsWith('counterparty.access.manage')),
        factInput(operationKey, { counterpartyId }),
      );
      expect(granted).toBe('allowed');
      expect(wrongPermission).toEqual(refused('deny.owner.counterparty_grant_missing', `requires.${permission}`));
    }
  }),
);

it.effect('denies an unmapped operation that carries a Counterparty fact (R5b-1 default case)', () =>
  Effect.gen(function* unmappedCounterpartyOperation() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    // A Counterparty fact with no owner permission mapped is never allowed to reach the scope-wide
    // capability (O67-Q1, O70).
    const decision = yield* overlay.authorize(
      transactionWith(grantRowsFor(counterpartyId)),
      factInput('commerce.customer-context.api.some-unmapped-counterparty-read', { counterpartyId }),
    );
    expect(decision).toEqual(refused('deny.owner.operation_unmapped'));
  }),
);

it.effect('denies a Counterparty capability whose descriptor declares no owner facts', () =>
  Effect.gen(function* missingFactResolver() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const noFact = yield* overlay.authorize(
      transactionWith(() => []),
      factInput('commerce.customer-context.grant-counterparty-commerce-access'),
    );
    const noRow = yield* overlay.authorize(
      transactionWith(grantRowsFor()),
      factInput('commerce.customer-context.grant-counterparty-commerce-access', { counterpartyId }),
    );

    expect(noFact).toEqual(refused('deny.owner.facts_missing', 'requires.counterparty.access.manage'));
    expect(noRow).toEqual(accessManageGrantMissing);
  }),
);

it.effect('denies a Counterparty capability whose fact bag names no Counterparty', () =>
  Effect.gen(function* malformedFactBag() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const storefrontOnly = yield* overlay.authorize(
      transactionWith(grantRowsFor(counterpartyId)),
      factInput('commerce.customer-context.grant-counterparty-commerce-access', { storefrontId: 'storefront-one' }),
    );

    expect(storefrontOnly).toEqual(refused('deny.owner.facts_unrecognized'));
  }),
);

it.effect('leaves a declared but empty fact bag owner-neutral for a guest resolution', () =>
  Effect.gen(function* guestResolution() {
    const calls: string[] = [];
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const decision = yield* overlay.authorize(
      transactionWith((routineKey) => {
        calls.push(routineKey);
        return [];
      }),
      factInput('commerce.customer-context.api.invoice-recipient-resolution', {}),
    );

    // The owner declared the request names no Counterparty record; the v2 gate and the read
    // handler own it, so the overlay stays neutral and never guesses a Counterparty (O70).
    expect(decision).toBe('allowed');
    expect(calls).toEqual([]);
  }),
);

it.effect('leaves a capability without owner-governed Counterparty authority to the v2 gate', () =>
  Effect.gen(function* capabilityOnly() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const decision = yield* overlay.authorize(
      transactionWith(() => []),
      factInput('commerce.customer-context.test.ungoverned-capability'),
    );

    expect(decision).toBe('allowed');
  }),
);

it.effect('denies a Retail capability whose profile fact or retail permission is missing', () =>
  Effect.gen(function* retailFactsRequired() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const profileOnly = yield* overlay.authorize(
      transactionWith(() => []),
      factInput('commerce.customer-context.api.retail-access-decision', { retailProfileId: 'profile-one' }),
    );
    const permissionOnly = yield* overlay.authorize(
      transactionWith(() => []),
      factInput('commerce.customer-context.api.retail-access-decision', { retailPermission: 'retail.profile.read' }),
    );
    const unboundProfile = yield* overlay.authorize(
      transactionWith(() => []),
      factInput('commerce.customer-context.api.retail-access-decision', {
        retailPermission: 'retail.profile.read',
        retailProfileId: 'profile-one',
      }),
    );

    expect(profileOnly).toEqual(refused('deny.owner.retail_fact_missing'));
    expect(permissionOnly).toEqual(refused('deny.owner.retail_fact_missing'));
    // No profile is visible to this scope: the same refusal as another customer's profile, never a retryable outage.
    expect(unboundProfile).toEqual(retailProfileReadBindingMissing);
  }),
);

it.effect('denies an unknown Retail profile like a foreign one, and keeps an unreadable owner state unavailable', () =>
  Effect.gen(function* unknownRetailProfile() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const input = factInput('commerce.customer-context.api.retail-access-decision', {
      retailPermission: 'retail.profile.read',
      retailProfileId: 'profile-one',
    });
    for (const operation of ['action', 'read'] as const) {
      const decide = (resolution: { readonly outcome: string; readonly payload: null }) =>
        overlay.authorize(
          transactionWith((routineKey) =>
            routineKey === 'profile.read-access' ? [resolution] : [{ outcome: 'BINDING_NOT_FOUND', payload: null }],
          ),
          { ...input, operation },
        );
      expect(yield* decide({ outcome: 'PROFILE_NOT_FOUND', payload: null })).toEqual(retailProfileReadBindingMissing);
      // A projection that cannot be read proves nothing about the profile (fail closed, O48).
      expect(yield* decide({ outcome: 'RETAIL_PRINCIPAL_BOUND', payload: null })).toBe('unavailable');
    }
  }),
);

it.effect('hands one scoped grant snapshot from the overlay to the exact retail Read only', () =>
  Effect.gen(function* oneSnapshot() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const profileId = '90000000-0000-4000-8000-000000000001';
    const bindingId = '90000000-0000-4000-8000-000000000002';
    const observedAt = DateTime.formatIso(operationAt);
    const input = yield* Schema.decodeUnknownEffect(RetailAccessDecisionRequestSchema)({
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId: profileId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId,
      },
      requiredPermission: 'retail.profile.read',
    });
    const calls: string[] = [];
    const transaction = transactionWith((key) => {
      calls.push(key);
      return [
        {
          outcome: 'RETAIL_PRINCIPAL_BOUND',
          payload: {
            binding: {
              outcome: 'BINDING_AVAILABLE',
              payload: {
                actionInvocationId: bindingId,
                authorizationOperation: 'grant',
                authorizationState: 'ACTIVE',
                bindingId,
                createdAt: observedAt,
                enrollmentEvidenceRef: 'proof',
                grantedPermissions: ['retail.profile.read'],
                principalId,
                profileId,
                reason: 'enrolled',
                revision: 1,
                revokedAt: null,
                state: 'ACTIVE',
                updatedAt: observedAt,
              },
            },
            bindingId,
            observedAt,
            profileId,
            revision: 1,
          },
        },
      ];
    });
    expect(
      yield* overlay.authorize(transaction, {
        ...factInput(retailAccessDecisionRead.descriptor.readKey, {
          retailPermission: input.requiredPermission,
          retailProfileId: profileId,
        }),
        operation: 'read',
      }),
    ).toBe('allowed');
    const services = yield* getReadServiceFactory(retailAccessDecisionRead)(transaction, scope, 'a'.repeat(64));
    expect((yield* services.decideAccess(input, principalId, tenantId)).decision.allowed).toBe(true);
    expect(
      yield* Effect.isFailure(
        services.decideAccess({ ...input, requiredPermission: 'retail.consent.manage' }, principalId, tenantId),
      ),
    ).toBe(true);
    expect(calls).toEqual(['profile.read-access']);
  }),
);

it.effect('locks the Retail binding for an Action before it reads grants, and never for a Read (#325)', () =>
  Effect.gen(function* retailActionsSerializeAgainstRevoke() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const routinesFor = Effect.fnUntraced(function* routinesFor(operation: 'action' | 'read') {
      const calls: string[] = [];
      yield* overlay.authorize(
        transactionWith((routineKey) => {
          calls.push(routineKey);
          return [];
        }),
        {
          ...factInput('commerce.customer-context.api.retail-access-decision', {
            retailPermission: 'retail.profile.read',
            retailProfileId: 'profile-one',
          }),
          operation,
        },
      );
      return calls;
    });

    expect(yield* routinesFor('action')).toEqual(['profile.lock-binding', 'profile.read-access']);
    expect(yield* routinesFor('read')).toEqual(['profile.read-access']);
  }),
);

/** One portal session's facts: its binding, its customer principal, its provider subject and the Party it names. */
const portalSession = {
  portalAuthBindingId: '60000000-0000-4000-8000-000000000001',
  portalCustomerPrincipalId: '60000000-0000-4000-8000-000000000002',
  portalPartyId: '60000000-0000-4000-8000-000000000003',
  portalProviderSubjectId: 'customer-subject-one',
  portalSessionRefDigest: 'a'.repeat(64),
};
/** The portal realm's sessions: the one this test's session names is live, unless a test says otherwise. */
const sessionsWhere = (live: boolean | 'unreadable') =>
  Option.some<CommercePortalSessionLivenessService>({
    isLive: ({ providerSubjectId, sessionRefDigest }) =>
      live === 'unreadable'
        ? Effect.fail(new CommercePortalAuthSessionReadUnavailable({ reason: 'sessions unreadable' }))
        : Effect.succeed(
            live &&
              providerSubjectId === portalSession.portalProviderSubjectId &&
              sessionRefDigest === portalSession.portalSessionRefDigest,
          ),
  });
const liveSessions = sessionsWhere(true);
const boundProfileId = '60000000-0000-4000-8000-000000000004';
/** The owner's own account mapping: which Party (and profile) this session's account is bound to here. */
const accountBoundTo = (partyId: string) => (routineKey: string) =>
  routineKey === 'portal-enrollment.account-party.read' ? [{ party_id: partyId, profile_id: boundProfileId }] : [];
/** Each portal operation and the retail right its session's account must hold (the operation chooses it). */
const PORTAL_OPERATIONS = [
  ['commerce.customer-context.api.customer-profile-read-own', 'retail.profile.read'],
  ['commerce.customer-context.update-own-customer-profile', 'retail.profile.read'],
  ['commerce.customer-context.api.customer-consent-read-own', 'retail.consent.manage'],
  ['commerce.customer-context.update-own-customer-consent', 'retail.consent.manage'],
  ['commerce.customer-context.change-own-customer-password', 'retail.profile.read'],
] as const;

it.effect('a portal operation is refused without its full session facts, whatever else it carries', () =>
  Effect.gen(function* portalFactsRequired() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay(liveSessions);
    for (const [operation, right] of PORTAL_OPERATIONS) {
      const { portalPartyId: _party, ...withoutParty } = portalSession;
      const factBags: readonly (Readonly<Record<string, string>> | undefined)[] = [
        undefined,
        {},
        withoutParty,
        { counterpartyId },
      ];
      for (const facts of factBags) {
        const answer = yield* overlay.authorize(
          transactionWith(accountBoundTo(portalSession.portalPartyId)),
          factInput(operation, facts),
        );
        expect(answer).toEqual(refused('deny.owner.portal_session_fact_missing', `requires.${right}`));
      }
    }
  }),
);

it.effect("a portal session reaches only the Party its own account is bound to: never another customer's", () =>
  Effect.gen(function* portalPartyIsTheSession() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay(liveSessions);
    const otherCustomersParty = '60000000-0000-4000-8000-0000000000ff';
    for (const [operation, right] of PORTAL_OPERATIONS) {
      // The session's account is bound to another Party than the request names: refused before any retail check.
      const mismatch = yield* overlay.authorize(
        transactionWith(accountBoundTo(otherCustomersParty)),
        factInput(operation, portalSession),
      );
      expect(mismatch).toEqual(refused('deny.owner.portal_party_mismatch'));
      // The session's account is bound nowhere in this company: refused, naming the right it would need.
      const unbound = yield* overlay.authorize(
        transactionWith(() => []),
        factInput(operation, portalSession),
      );
      expect(unbound).toEqual(refused('deny.owner.portal_session_unbound', `requires.${right}`));
    }
  }),
);

it.effect("a bound portal session still needs its account's own retail right for the operation", () =>
  Effect.gen(function* portalRetailRight() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay(liveSessions);
    const notBound = (routineKey: string) => {
      if (routineKey === 'portal-enrollment.account-party.read') {
        return [{ party_id: portalSession.portalPartyId, profile_id: boundProfileId }];
      }
      return routineKey === 'profile.read-access'
        ? [
            {
              outcome: 'RETAIL_PRINCIPAL_NOT_BOUND',
              payload: { observedAt: '2026-09-09T09:00:00.000Z', profileId: boundProfileId, revision: 1 },
            },
          ]
        : [];
    };
    expect(
      yield* overlay.authorize(
        transactionWith(notBound),
        factInput('commerce.customer-context.update-own-customer-consent', portalSession),
      ),
    ).toEqual(refused('deny.owner.retail_binding_not_found', 'requires.retail.consent.manage'));
    expect(
      yield* overlay.authorize(
        transactionWith(notBound),
        factInput('commerce.customer-context.change-own-customer-password', portalSession),
      ),
    ).toEqual(refused('deny.owner.retail_binding_not_found', 'requires.retail.profile.read'));
  }),
);

it.effect('an unreadable account mapping is unavailable, never an allow', () =>
  Effect.gen(function* portalUnavailable() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay(liveSessions);
    const input = factInput('commerce.customer-context.api.customer-profile-read-own', portalSession);
    // As Core decodes the overlay's answer: a crash of the owner state read is unavailable.
    const exit = yield* Effect.exit(
      overlay.authorize(
        transactionWithEffect(() => Effect.die(new Error('owner state unreadable'))),
        input,
      ),
    );
    expect(yield* ownerAuthorizationFromExit(input)(exit)).toEqual({ decision: 'unavailable' });
  }),
);

it.effect('a portal session that is no longer live is refused; unknown liveness is unavailable, never an allow', () =>
  Effect.gen(function* portalSessionLive() {
    for (const [operation, right] of PORTAL_OPERATIONS) {
      const input = factInput(operation, portalSession);
      const bound = transactionWith(accountBoundTo(portalSession.portalPartyId));
      // Signed out, expired or revoked: the realm has no live session with this reference for this subject.
      expect(
        yield* makeCommerceCustomerContextOwnerAuthorizationOverlay(sessionsWhere(false)).authorize(bound, input),
      ).toEqual(refused('deny.owner.portal_session_not_live', `requires.${right}`));
      // Another subject's session reference proves nothing for this one.
      expect(
        yield* makeCommerceCustomerContextOwnerAuthorizationOverlay(liveSessions).authorize(
          bound,
          factInput(operation, { ...portalSession, portalProviderSubjectId: 'customer-subject-two' }),
        ),
      ).toEqual(refused('deny.owner.portal_session_not_live', `requires.${right}`));
      // The realm cannot be read, or this runtime has no reader at all: unavailable.
      expect(
        yield* makeCommerceCustomerContextOwnerAuthorizationOverlay(sessionsWhere('unreadable')).authorize(
          bound,
          input,
        ),
      ).toBe('unavailable');
      expect(yield* makeCommerceCustomerContextOwnerAuthorizationOverlay().authorize(bound, input)).toBe('unavailable');
    }
  }),
);

it.effect('does not accept unsealed credentials as source Assignment or receipt authority', () =>
  Effect.gen(function* sourceAssignmentNeedsCurrentGate() {
    const calls: string[] = [];
    const transaction = transactionWith((routineKey) => {
      calls.push(routineKey);
      return [];
    });
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    for (const authMethod of ['system', 'api_key'] as const) {
      const input = factInput('commerce.customer-context.assign-counterparty-price-group', { counterpartyId });
      const sourceScope = { ...scope, authMethod };
      expect(yield* overlay.authorize(transaction, { ...input, scope: sourceScope })).toBe('unavailable');
      expect(
        yield* overlay.authorize(transaction, {
          ...input,
          operation: 'read',
          operationKey: 'commerce.customer-context.api.customer-price-group-assignment-receipt',
          scope: sourceScope,
        }),
      ).toBe('unavailable');
    }
    expect(calls).toEqual([]);
  }),
);

/*
 * The stage run: the Commerce portal prices a signed-in customer's page through Pricing for the Storefront client that
 * relayed the session, and Pricing asks this resolution for that same workload. Core's own decision service decides the
 * call over the read's real carrier (only its identity, workload registry and role ports are scripted), Core's own
 * admission seals the transaction with the branch it chose, and the owner's real overlay decides on that seal.
 */
const company = LegalEntityIdSchema.make('c0c78a3e-6e2a-47e0-9d0d-86253499fee7');
const otherCompany = LegalEntityIdSchema.make('c0c78a3e-6e2a-47e0-9d0d-86253499feff');
const storefrontPrincipal = '183e774e-aa24-44e0-b524-f7ceac47c918';
const profileId = '14604891-d3c2-4def-b165-5c889e8885ab';
const now = at('2026-11-21T15:00:00.000Z');
const storefrontOperationAt = DateTime.makeUnsafe('2026-11-21T15:00:00.000Z');

const resolutionRequest = Schema.decodeUnknownSync(CustomerPriceGroupResolutionRequestSchema)({
  authorizationSubject: { kind: 'RETAIL' },
  effectiveAt: '2026-11-21T15:00:00.000Z',
  profile: {
    kind: 'RETAIL',
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId: tenant,
  },
});
const companyCounterpartyId = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
const companyRequest = Schema.decodeUnknownSync(CustomerPriceGroupResolutionRequestSchema)({
  authorizationSubject: {
    counterpartyRef: {
      moduleId: 'party.registry',
      resourceId: companyCounterpartyId,
      resourceType: 'party.registry.counterparty',
      tenantId: tenant,
    },
    kind: 'COUNTERPARTY',
  },
  effectiveAt: '2026-11-21T15:00:00.000Z',
  profile: {
    kind: 'COUNTERPARTY',
    moduleId: 'commerce.customer-context',
    resourceId: '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a',
    resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
    tenantId: tenant,
  },
});

const { descriptor } = customerPriceGroupResolutionRead;
const resolutionCarrier: GateInput['carrier'] = {
  accessActor: descriptor.accessActor,
  accessDeclaration: descriptor.accessDeclaration,
};

/** The Storefront client as the subject of a module call, with the Shell's seal of the calling module beside it. */
const calledBy = (appId: string, companyId: string = company) => {
  const subject = {
    ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId: '70000000-0000-4000-8000-000000000001',
      authContextRef: 'api_key:akros-playground-storefront',
      authMethod: 'api_key',
      legalEntityId: companyId,
      principalId: storefrontPrincipal,
      tenantId: tenant,
    }),
    correlationId: 'storefront-price-group-resolution',
  };
  const verified = trustVerifiedGatewayPrincipalContext(subject, 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'storefront-price-group-resolution-caller',
    principalId: '66666666-6666-4666-8666-666666666666',
  });
  return preserveSystemPrincipalContextTrust(verified, { ...verified, correlationId: subject.correlationId });
};
type CallScope = ReturnType<typeof calledBy>;

/** The workload registry the stage holds: the storefront principal bound to these keys, registered for these companies. */
const gateFor = (keys: readonly string[], companies: readonly string[] = [company]) => {
  const authority = {
    cells: [],
    legalEntityScope: { _tag: 'LegalEntity' as const, legalEntityId: company, tenantId: tenant },
  };
  return makeAccessDecisionService({
    authorityFor: () => makeAuthority(authority).port,
    check: makeCheck({ authority }).port,
    decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [company] }) },
    principalKinds: { readKind: () => Effect.succeed(Option.some('service' as const)) },
    workloadBindings: {
      readWorkloadAuthority: () =>
        Effect.succeed({
          activeCompanyIds: new Set(companies.map((id) => LegalEntityIdSchema.make(id))),
          workloadKeys: new Set(keys),
        }),
    },
  });
};
const gateDecision = (callScope: CallScope, keys: readonly string[], companies?: readonly string[]) =>
  gateFor(keys, companies).decide({ carrier: resolutionCarrier, legalEntityScope: 'required', now, scope: callScope });

/** The owner's routines over the scoped transaction of the read's own company, each row decoded by its schema. */
const storefrontTransaction = (callScope: CallScope, handler: RoutineHandler): ScopedTransactionExecutor => ({
  ...transactionWith(handler),
  scope: callScope,
});

/** The transaction exactly as the read runtime hands it to the owner overlay: sealed with the gate's own decision. */
const sealed = (callScope: CallScope, decision: AccessDecision | undefined, handler: RoutineHandler) =>
  bindScopedWorkloadAdmission(
    storefrontTransaction(callScope, handler),
    { carrier: resolutionCarrier, scope: callScope },
    decision,
  ).transaction;

const ownerInput = (callScope: CallScope, request: typeof resolutionRequest): OwnerAuthorizationInput => ({
  capabilityKey: descriptor.accessDeclaration?.key ?? descriptor.readKey,
  operation: 'read',
  operationAt: storefrontOperationAt,
  operationKey: descriptor.readKey,
  ownerFacts: customerPriceGroupOwnerFacts(request, callScope),
  owningModuleKey: 'commerce.customer-context',
  scope: callScope,
  targets: [],
});

const PROFILE_INSPECT = 'price-group.profile.inspect';
/** The selling company's own Retail profile, current at the instant. */
const retailProfileOfThisCompany = (routineKey: string): readonly object[] =>
  routineKey === PROFILE_INSPECT
    ? [{ counterparty_resource_id: null, outcome: 'CURRENT', profile_state: 'ACTIVE', revision: 1 }]
    : [];

/** The caller is bound to no Retail profile: what the Retail rule reads for a caller that is not the customer. */
const notBoundToTheStorefront = (routineKey: string): readonly object[] =>
  routineKey === 'profile.read-access'
    ? [
        {
          outcome: 'RETAIL_PRINCIPAL_NOT_BOUND',
          payload: { observedAt: '2026-11-21T15:00:00.000Z', profileId, revision: 1 },
        },
      ]
    : retailProfileOfThisCompany(routineKey);

describe("a storefront-relayed resolution of its own shop's Retail customer", () => {
  it.effect('is admitted by the gate as commerce.storefront-client and by the owner rule for that profile', () =>
    Effect.gen(function* admitted() {
      const callScope = calledBy('pricing');
      const decision = yield* gateDecision(callScope, ['commerce.storefront-client']);
      expect(decision.outcome).toBe('ALLOWED');
      const routineCalls: (readonly [string, readonly unknown[]])[] = [];
      const answer = yield* makeCommerceCustomerContextOwnerAuthorizationOverlay().authorize(
        sealed(callScope, decision, (routineKey, values) => {
          routineCalls.push([routineKey, values]);
          return retailProfileOfThisCompany(routineKey);
        }),
        ownerInput(callScope, resolutionRequest),
      );
      expect(answer).toBe('allowed');
      // Only the profile's own company is asked: a Retail profile with this id, at the operation's instant.
      expect(routineCalls).toEqual([[PROFILE_INSPECT, [profileId, 'RETAIL', '2026-11-21T15:00:00.000Z', null]]]);
    }),
  );

  it.effect('refuses a profile that is no Retail profile of the company the storefront is registered for', () =>
    Effect.gen(function* foreignProfile() {
      const callScope = calledBy('pricing');
      const decision = yield* gateDecision(callScope, ['commerce.storefront-client']);
      const answer = yield* makeCommerceCustomerContextOwnerAuthorizationOverlay().authorize(
        sealed(callScope, decision, (routineKey) =>
          routineKey === PROFILE_INSPECT
            ? [{ counterparty_resource_id: null, outcome: 'NOT_FOUND', profile_state: null, revision: 0 }]
            : [],
        ),
        ownerInput(callScope, resolutionRequest),
      );
      expect(answer).toEqual({ decision: 'denied', reasons: ['deny.owner.storefront_profile_outside_company'] });
    }),
  );

  it.effect("refuses another company's storefront, another workload and another calling module at the gate", () =>
    Effect.gen(function* refusedAtGate() {
      // Registered only for another company: the workload may not act in this one.
      expect((yield* gateDecision(calledBy('pricing'), ['commerce.storefront-client'], [otherCompany])).outcome).toBe(
        'DENIED',
      );
      expect((yield* gateDecision(calledBy('pricing'), ['demo.storefront-client'])).outcome).toBe('DENIED');
      expect((yield* gateDecision(calledBy('catalog'), ['commerce.storefront-client'])).outcome).toBe('DENIED');
    }),
  );

  it.effect('decides a call without the storefront branch and a company profile exactly as before', () =>
    Effect.gen(function* unchanged() {
      const callScope = calledBy('pricing');
      const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
      // Admitted without a workload branch (a person): the Retail rule asks whether the caller is bound to the profile.
      expect(
        yield* overlay.authorize(
          sealed(callScope, undefined, notBoundToTheStorefront),
          ownerInput(callScope, resolutionRequest),
        ),
      ).toEqual({
        decision: 'denied',
        reasons: ['deny.owner.retail_binding_not_found', 'requires.retail.profile.read'],
      });
      // A Counterparty (B2B) profile still needs the caller's own Counterparty grant, storefront or not.
      const decision = yield* gateDecision(callScope, ['commerce.storefront-client']);
      expect(
        yield* overlay.authorize(
          sealed(callScope, decision, () => []),
          ownerInput(callScope, companyRequest),
        ),
      ).toEqual({
        decision: 'denied',
        reasons: ['deny.owner.counterparty_grant_missing', 'requires.counterparty.profile.read'],
      });
    }),
  );
});

it.effect(
  'admits source-owned Counterparty saved addresses only through the exact live Core source-write decision',
  () =>
    Effect.gen(function* sourceCounterpartyAddress() {
      const { descriptor: address } = addSavedAddressAction;
      const carrier: GateInput['carrier'] = {
        accessDeclaration: address.accessDeclaration,
        accessWorkload: address.accessWorkload,
      };
      const sourceScope = trustVerifiedGatewayPrincipalContext(
        {
          ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
            authBindingId: '70000000-0000-4000-8000-000000000001',
            authContextRef: 'api_key:source-address-unit',
            authMethod: 'api_key',
            legalEntityId: company,
            principalId: storefrontPrincipal,
            tenantId: tenant,
          })),
          correlationId: 'source-counterparty-address',
        },
        'c'.repeat(64),
      );
      const decision = yield* gateFor(['commerce.customer-context.source-write']).decide({
        carrier,
        legalEntityScope: 'required',
        now,
        scope: sourceScope,
      });
      expect(decision.outcome).toBe('ALLOWED');
      const calls: string[] = [];
      const native = {
        ...transactionWith((key) => {
          calls.push(key);
          return [];
        }),
        scope: { legalEntityId: company, tenantId: tenant },
      };
      const admission = bindScopedWorkloadAdmission(native, { carrier, scope: sourceScope }, decision);
      const input: OwnerAuthorizationInput = {
        capabilityKey: address.accessDeclaration?.key ?? address.actionKey,
        operation: 'action',
        operationAt: storefrontOperationAt,
        operationKey: address.actionKey,
        ownerFacts: { counterpartyId: companyCounterpartyId },
        owningModuleKey: 'commerce.customer-context',
        scope: sourceScope,
        targets: [],
      };
      const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
      expect(yield* overlay.authorize(admission.transaction, input)).toBe('allowed');
      expect(calls).toEqual([]);
      expect(
        yield* overlay.authorize(admission.transaction, {
          ...input,
          scope: { ...sourceScope, legalEntityId: otherCompany },
        }),
      ).not.toBe('allowed');
      expect(
        yield* overlay.authorize(admission.transaction, { ...input, operationKey: grantCounterpartyCommerceAccess }),
      ).not.toBe('allowed');
      admission.close();
      expect(yield* overlay.authorize(admission.transaction, input)).not.toBe('allowed');
      const unselected = bindScopedWorkloadAdmission(native, { carrier, scope: sourceScope });
      expect(yield* overlay.authorize(unselected.transaction, input)).not.toBe('allowed');
      unselected.close();
      expect(yield* overlay.authorize(native, input)).not.toBe('allowed');
    }),
);

/** Counterparty data a trusted Storefront request may reach with a grant for exactly that Storefront (#328). */
const STOREFRONT_CONTEXT_OPERATIONS = [
  'commerce.customer-context.api.customer-payment-term-entitlement-read',
  'commerce.customer-context.api.customer-price-group-assignment-read',
  'commerce.customer-context.api.customer-price-group-resolution',
  'commerce.customer-context.api.customer-profile-read',
  'commerce.customer-context.api.customer-profile-trading-gate',
  'commerce.customer-context.api.delivery-destination-resolution',
  'commerce.customer-context.api.invoice-recipient-resolution',
  'commerce.customer-context.api.market-subject-restrictions-current',
  'commerce.customer-context.api.payment-terms-resolution',
  'commerce.customer-context.api.purchase-currency-resolution',
  'commerce.customer-context.api.repeat-order-preparation',
  'commerce.customer-context.api.saved-address-defaults',
  'commerce.customer-context.api.saved-address-detail',
  'commerce.customer-context.api.saved-address-list',
] as const;

/**
 * Records and policies that carry no Storefront of their own: admitting a Storefront grant would open every
 * Storefront's data to it, so only a Counterparty-wide grant decides them.
 */
const COUNTERPARTY_WIDE_OPERATIONS = [
  'commerce.customer-context.api.counterparty-all-customer-archive',
  'commerce.customer-context.api.counterparty-all-order-history',
  'commerce.customer-context.api.counterparty-all-order-history-detail',
  'commerce.customer-context.api.counterparty-order-history',
  'commerce.customer-context.api.counterparty-order-history-detail',
  'commerce.customer-context.api.customer-archive',
  'commerce.customer-context.api.purchase-limit-policy-read',
  'commerce.customer-context.change-counterparty-purchase-limit',
  'commerce.customer-context.change-principal-purchase-limit-override',
] as const;

const trustedStorefront = 'storefront-one';
const otherStorefront = 'storefront-two';
const { trustedStorefrontId: _trusted, ...scopeWithoutStorefront } = scope;

/** The real resolver and the real owner rule, over one ACTIVE grant of exactly the operation's Permission. */
const decideWithGrant = (input: {
  readonly grantStorefrontId: string | null;
  readonly operationKey: string;
  readonly requestScope: OwnerAuthorizationInput['scope'];
}) => {
  const permission = counterpartyPermissionByOperation.get(input.operationKey);
  const facts = publishedOwnerFacts('COUNTERPARTY', input.requestScope, otherStorefront).get(input.operationKey);
  expect(permission, input.operationKey).toBeDefined();
  expect(facts?.['counterpartyId'], input.operationKey).toBe(probeCounterpartyId);
  return makeCommerceCustomerContextOwnerAuthorizationOverlay()
    .authorize(
      transactionWith((routineKey) =>
        routineKey.startsWith('counterparty-access.')
          ? [{ ...ownerRow('ACTIVE', input.grantStorefrontId), permission_code: permission }]
          : [],
      ),
      {
        ...factInput(input.operationKey, facts),
        operation: input.operationKey.includes('.api.') ? 'read' : 'action',
        scope: input.requestScope,
      },
    )
    .pipe(Effect.map(decisionOf));
};

it.effect('admits a grant for the trusted Storefront, and no other, on Storefront-context reads (#328)', () =>
  Effect.gen(function* trustedStorefrontGrant() {
    for (const operationKey of STOREFRONT_CONTEXT_OPERATIONS) {
      const decide = (grantStorefrontId: string | null, requestScope: OwnerAuthorizationInput['scope'] = scope) =>
        decideWithGrant({ grantStorefrontId, operationKey, requestScope });

      expect(yield* decide(trustedStorefront), operationKey).toBe('allowed');
      expect(yield* decide(null), operationKey).toBe('allowed');
      // The request payload names storefront-two throughout: it never selects the scope the grant is held to.
      expect(yield* decide(otherStorefront), operationKey).toBe('denied');
      expect(yield* decide(otherStorefront, scopeWithoutStorefront), operationKey).toBe('denied');
      expect(yield* decide(trustedStorefront, scopeWithoutStorefront), operationKey).toBe('denied');
      expect(yield* decide(null, scopeWithoutStorefront), operationKey).toBe('allowed');
    }
  }),
);

it.effect('keeps records without a Storefront of their own to Counterparty-wide grants (#328)', () =>
  Effect.gen(function* counterpartyWideOnly() {
    for (const operationKey of COUNTERPARTY_WIDE_OPERATIONS) {
      const decide = (grantStorefrontId: string | null) =>
        decideWithGrant({ grantStorefrontId, operationKey, requestScope: scope });

      expect(yield* decide(trustedStorefront), operationKey).toBe('denied');
      expect(yield* decide(otherStorefront), operationKey).toBe('denied');
      expect(yield* decide(null), operationKey).toBe('allowed');
    }
  }),
);

const receiptFacts = (requestScope: OwnerAuthorizationInput['scope']) =>
  publishedOwnerFacts('COUNTERPARTY', requestScope, otherStorefront).get(
    'commerce.customer-context.api.customer-price-group-assignment-receipt',
  );

// The receipt's owner rule first asks the sealed source gate, which no unit transaction answers, so this pins
// the facts that rule falls back to.
it('names only the trusted Storefront on the source-gated Assignment receipt read (#328)', () => {
  expect(receiptFacts(scope)).toStrictEqual({ counterpartyId: probeCounterpartyId, storefrontId: trustedStorefront });
  expect(receiptFacts(scopeWithoutStorefront)).toStrictEqual({ counterpartyId: probeCounterpartyId });
});

it.effect('decides a replay on the same facts without taking the grant lock', () =>
  Effect.gen(function* replayWithoutLock() {
    let grantState: 'ACTIVE' | 'REVOKED' = 'ACTIVE';
    const calls: string[] = [];
    const transaction = transactionWith((routineKey) => {
      calls.push(routineKey);
      return routineKey.includes('lock') ? [] : [ownerRow(grantState)];
    });
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const input = factInput(grantCounterpartyCommerceAccess, { counterpartyId });

    const { authorizeReplay } = overlay;
    expect(authorizeReplay).toBeDefined();
    const decide = authorizeReplay ?? (() => Effect.succeed('unavailable' as const));
    expect(yield* decide(transaction, input)).toBe('allowed');
    grantState = 'REVOKED';
    expect(yield* decide(transaction, input)).toBe('denied');
    expect(calls.some((key) => key.includes('lock'))).toBe(false);
  }),
);

it.effect(
  'lets a person see the history of exactly the Counterparty scope they may read the access of (#1405 AC-09)',
  () =>
    Effect.gen(function* historyVisibility() {
      const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
      const visibility = 'commerce.customer-context.api.counterparty-invitation-history-visibility';
      const rows =
        (permissionCode: string, storefrontResourceId: string | null = null) =>
        (routineKey: string, values: readonly unknown[]) =>
          routineKey === 'counterparty-access.lock-grant-authority' && values[0] === counterpartyId
            ? [{ ...ownerRow('ACTIVE', storefrontResourceId), permission_code: permissionCode }]
            : [];
      const decide = (grant: ReturnType<typeof rows>, facts: Readonly<Record<string, string>>) =>
        overlay.authorize(transactionWith(grant), factInput(visibility, facts));
      const accessReadGrantMissing = refused(
        'deny.owner.counterparty_grant_missing',
        'requires.counterparty.access.read',
      );

      // the exact owner permission, for the Counterparty and each of its Storefronts
      expect(yield* decide(rows('counterparty.access.read'), { counterpartyId })).toBe('allowed');
      expect(yield* decide(rows('counterparty.access.read'), { counterpartyId, storefrontId: 'storefront-one' })).toBe(
        'allowed',
      );
      // managing access, or any other Counterparty Permission, is not reading it
      for (const other of ['counterparty.access.manage', 'counterparty.profile.read', 'counterparty.purchase.submit']) {
        expect(yield* decide(rows(other), { counterpartyId })).toEqual(accessReadGrantMissing);
      }
      // no tie: another Counterparty
      expect(yield* decide(rows('counterparty.access.read'), { counterpartyId: 'counterparty-two' })).toEqual(
        accessReadGrantMissing,
      );
      // a Storefront grant is that Storefront only
      const storefrontGrant = rows('counterparty.access.read', 'storefront-one');
      expect(yield* decide(storefrontGrant, { counterpartyId, storefrontId: 'storefront-one' })).toBe('allowed');
      expect(yield* decide(storefrontGrant, { counterpartyId, storefrontId: 'storefront-two' })).toEqual(
        accessReadGrantMissing,
      );
      expect(yield* decide(storefrontGrant, { counterpartyId })).toEqual(accessReadGrantMissing);
    }),
);
