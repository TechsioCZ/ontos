import { ReadHandlerUnavailable } from '@app/core-runtime';
import { expect, it } from 'effect-rstest';
import { Array as EffectArray, Effect, Match, Option, Order, Predicate, Schema } from 'effect';
import {
  CustomerProfileIcoRequestSchema,
  CustomerProfileIcoResponseSchema,
} from '../../shared/apis/customer-profile-ico.ts';
import { ChangeCustomerProfileIcoPayloadSchema } from '../../shared/domain/customer-profile-ico.ts';
import { customerProfileSubjectOwnerFacts } from '../../src/api/read-owner-facts.ts';
import {
  CustomerProfileReadResponseSchema,
  DurableCustomerProfileReadSchema,
} from '../../shared/apis/customer-profile-read.ts';
import { CustomerProfileReadRequestSchema } from '../../shared/domain/customer-profile-read-request.ts';
import {
  CustomerProfileTradingGateRequestSchema,
  CustomerProfileTradingGateResponseSchema,
} from '../../shared/apis/customer-profile-trading-gate.ts';
import {
  GuestAttributionStatusRequestSchema,
  GuestAttributionStatusResponseSchema,
} from '../../shared/apis/guest-attribution-status.ts';
import { ProfileReconciliationReadRequestSchema } from '../../shared/apis/profile-reconciliation-read.ts';
import { RetailAccessDecisionRequestSchema } from '../../shared/apis/retail-access-decision.ts';
import { RetailPortalProfileBindingReadRequestSchema } from '../../shared/apis/retail-portal-profile-binding-read.ts';
import { RetailPrincipalResolutionRequestSchema } from '../../shared/apis/retail-principal-resolution.ts';
import { ProfileReconciliationCaseRefSchema } from '../../shared/resources/profile-reconciliation-case.ts';
import { profilePersistenceServicesForTransaction } from '../../src/persistence/profile-persistence.ts';
import type { ProfileScopedRoutineInvoker } from '../../src/persistence/profile-persistence.ts';
import { readCustomerProfileIcoFromServices } from '../../src/api/customer-profile-ico.read.ts';
import { readCustomerProfileFromServices } from '../../src/api/customer-profile-read.read.ts';
import {
  decideRetailAccessFromCurrentOwnerSnapshot,
  retailAccessDecisionServicesUnavailable,
} from '../../src/api/retail-access-decision.read.ts';
import { retailPortalProfileBindingReadServicesUnavailable } from '../../src/api/retail-portal-profile-binding-read.read.ts';
import {
  resolveRetailPrincipalFromServices,
  retailPrincipalResolutionServicesUnavailable,
} from '../../src/api/retail-principal-resolution.read.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const otherTenantId = '22222222-2222-4222-8222-222222222222';
const principalId = '33333333-3333-4333-8333-333333333333';
const legalEntityId = '44444444-4444-4444-8444-444444444444';

const retailProfileRef = {
  moduleId: 'commerce.customer-context',
  resourceId: 'retail-profile-1',
  resourceType: 'commerce.customer-context.retail-customer-profile',
  tenantId,
} as const;
const taggedRetailProfileRef = { ...retailProfileRef, kind: 'RETAIL' as const };
const counterpartyProfileRef = {
  moduleId: 'commerce.customer-context',
  resourceId: 'counterparty-profile-1',
  resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
  tenantId,
} as const;
const taggedCounterpartyProfileRef = {
  ...counterpartyProfileRef,
  kind: 'COUNTERPARTY' as const,
};
const bindingRef = {
  moduleId: 'commerce.customer-context',
  resourceId: 'binding-1',
  resourceType: 'commerce.customer-context.retail-portal-profile-binding',
  tenantId,
} as const;
const reconciliationCaseRef = Schema.decodeUnknownSync(ProfileReconciliationCaseRefSchema)({
  moduleId: 'commerce.customer-context',
  resourceId: 'case-1',
  resourceType: 'commerce.customer-context.profile-reconciliation-case',
  tenantId,
});
const sellingLegalEntityRef = {
  moduleId: 'core.identity',
  resourceId: 'selling-legal-entity-1',
  resourceType: 'core.identity.legal-entity',
  tenantId,
} as const;
const partyRef = {
  moduleId: 'party.registry',
  resourceId: 'party-1',
  resourceType: 'party.registry.party',
  tenantId,
} as const;
const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: 'counterparty-1',
  resourceType: 'party.registry.counterparty',
  tenantId,
} as const;
const retailSubject = { kind: 'RETAIL', partyRef, sellingLegalEntityRef } as const;
const counterpartySubject = { counterpartyRef, kind: 'COUNTERPARTY' } as const;
const provenance = [
  {
    freshness: {
      observedAt: '2026-09-09T10:00:00.000Z',
      revision: 'profile-revision-1',
      sourceModuleId: 'commerce.customer-context',
      status: 'CURRENT',
    },
    projection: 'PROFILE',
    sourceResourceRef: 'retail-profile-1',
  },
] as const;

const unavailable = () =>
  new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'Test dependency unavailable',
  });

it.effect('profile API requests require concrete profile, binding, case, and Permission identity', () =>
  Effect.gen(function* profileApiRequestContracts() {
    expect(
      (yield* Schema.decodeUnknownEffect(CustomerProfileReadRequestSchema)({
        authorizationSubject: counterpartySubject,
        profileRef: taggedCounterpartyProfileRef,
      })).profileRef.resourceType,
    ).toBe('commerce.customer-context.counterparty-purchasing-profile');
    expect(
      (yield* Schema.decodeUnknownEffect(CustomerProfileTradingGateRequestSchema)({
        authorizationSubject: retailSubject,
        profileRef: taggedRetailProfileRef,
      })).profileRef.resourceType,
    ).toBe('commerce.customer-context.retail-customer-profile');
    expect(
      (yield* Schema.decodeUnknownEffect(RetailAccessDecisionRequestSchema)({
        profileRef: retailProfileRef,
        requiredPermission: 'retail.profile.read',
      })).requiredPermission,
    ).toBe('retail.profile.read');
    expect(
      (yield* Schema.decodeUnknownEffect(RetailPortalProfileBindingReadRequestSchema)({
        bindingRef,
        profileRef: retailProfileRef,
      })).bindingRef,
    ).toEqual(bindingRef);
    expect(
      (yield* Schema.decodeUnknownEffect(ProfileReconciliationReadRequestSchema)({
        reconciliationCaseRef,
      })).reconciliationCaseRef,
    ).toEqual(reconciliationCaseRef);
    expect(
      (yield* Schema.decodeUnknownEffect(RetailPrincipalResolutionRequestSchema)({
        profileRef: retailProfileRef,
      })).profileRef,
    ).toEqual(retailProfileRef);
    expect(
      (yield* Schema.decodeUnknownEffect(GuestAttributionStatusRequestSchema)({
        attributionCorrelationId: 'checkout-1',
        sellingLegalEntityRef,
      })).sellingLegalEntityRef,
    ).toEqual(sellingLegalEntityRef);
  }),
);

it.effect('profile reads expose fail-closed reconciliation, trading, and Guest dependency outcomes', () =>
  Effect.gen(function* profileApiResponseContracts() {
    const profileRead = yield* Schema.decodeUnknownEffect(CustomerProfileReadResponseSchema)({
      _tag: 'PROFILE_RECONCILIATION_REQUIRED',
      profileRef: taggedRetailProfileRef,
      provenance,
      reconciliationCaseRef,
      targetSubject: retailSubject,
    });
    expect(
      Match.value(profileRead).pipe(
        Match.tag('PROFILE_RECONCILIATION_REQUIRED', () => true),
        Match.tag('PROFILE_AVAILABLE', 'BOUND_PROFILE_AVAILABLE', 'BOUND_PROFILE_RECONCILIATION_REQUIRED', () => false),
        Match.exhaustive,
      ),
    ).toBe(true);

    const tradingGate = yield* Schema.decodeUnknownEffect(CustomerProfileTradingGateResponseSchema)({
      evaluatedAt: '2026-09-09T10:00:00.000Z',
      gate: { canAcceptNewOrder: false, outcome: 'SUSPENDED' },
      profileRef: taggedRetailProfileRef,
      provenance,
      revision: 3,
      state: 'SUSPENDED',
      subject: retailSubject,
    });
    expect(tradingGate.gate.canAcceptNewOrder).toBe(false);

    const guestStatus = yield* Schema.decodeUnknownEffect(GuestAttributionStatusResponseSchema)({
      attributionCorrelationId: 'checkout-1',
      observedAt: '2026-09-09T10:00:00.000Z',
      outcome: {
        canAcceptOrder: false,
        outcome: 'PARTY_RESOLUTION_UNAVAILABLE',
        portalAccessGranted: false,
      },
      partyFreshness: {
        observedAt: '2026-09-09T10:00:00.000Z',
        sourceModuleId: 'party.registry',
        status: 'UNAVAILABLE',
      },
      partyRef: null,
      profileRef: null,
      provenance,
      sellingLegalEntityRef,
    });
    expect(guestStatus.outcome.canAcceptOrder).toBe(false);
  }),
);

it.effect('reports migration required for exact Retail and Counterparty profiles before IČO cutover', () =>
  Effect.gen(function* customerProfileIcoBeforeCutover() {
    for (const { profileRef, scopeLegalEntityId, subject } of [
      {
        profileRef: taggedRetailProfileRef,
        scopeLegalEntityId: sellingLegalEntityRef.resourceId,
        subject: retailSubject,
      },
      { profileRef: taggedCounterpartyProfileRef, scopeLegalEntityId: legalEntityId, subject: counterpartySubject },
    ]) {
      const input = yield* Schema.decodeUnknownEffect(CustomerProfileIcoRequestSchema)({
        authorizationSubject: subject,
        profileRef,
      });
      const profile = yield* Schema.decodeUnknownEffect(DurableCustomerProfileReadSchema)({
        _tag: 'PROFILE_AVAILABLE',
        completeness: 'FULL',
        profile: {
          createdAt: '2026-09-09T10:00:00.000Z',
          kind: subject.kind,
          profileRef,
          revision: 1,
          state: 'ACTIVE',
          stateChangedAt: '2026-09-09T10:00:00.000Z',
          subject,
          updatedAt: '2026-09-09T10:00:00.000Z',
        },
        provenance,
        unavailableSections: [],
      });
      const readProfile = () => Effect.succeed(profile);

      const result = yield* readCustomerProfileIcoFromServices(input, tenantId, scopeLegalEntityId, { readProfile });
      expect(Schema.is(CustomerProfileIcoResponseSchema)(result)).toBe(true);
      expect(result.profileRef).toStrictEqual(input.profileRef);

      const wrongSubject = yield* Effect.flip(
        readCustomerProfileIcoFromServices(
          {
            ...input,
            authorizationSubject:
              subject.kind === 'RETAIL'
                ? { ...subject, partyRef: { ...subject.partyRef, resourceId: 'wrong-party' } }
                : { ...subject, counterpartyRef: { ...subject.counterpartyRef, resourceId: 'wrong-counterparty' } },
          },
          tenantId,
          scopeLegalEntityId,
          { readProfile },
        ),
      );
      expect(Predicate.isTagged(wrongSubject, 'ReadHandlerNotFound')).toBe(true);
    }
  }),
);

it.effect('keeps an unavailable profile owner distinct from an unresolved IČO migration', () =>
  Effect.gen(function* customerProfileIcoOwnerUnavailable() {
    const error = yield* Effect.flip(
      readCustomerProfileIcoFromServices(
        { authorizationSubject: counterpartySubject, profileRef: taggedCounterpartyProfileRef },
        tenantId,
        legalEntityId,
        { readProfile: () => Effect.fail(unavailable()) },
      ),
    );
    expect(Predicate.isTagged(error, 'ReadHandlerUnavailable')).toBe(true);
  }),
);

it.effect('fails closed before invoking profile services for a cross-Tenant ResourceRef', () =>
  Effect.gen(function* crossTenantProfileRead() {
    let invoked = false;
    const error = yield* Effect.flip(
      readCustomerProfileFromServices(
        {
          authorizationSubject: retailSubject,
          profileRef: { ...taggedRetailProfileRef, tenantId: otherTenantId },
        },
        tenantId,
        legalEntityId,
        {
          readProfile: () =>
            Effect.sync(() => {
              invoked = true;
            }).pipe(Effect.flatMap(() => Effect.fail(unavailable()))),
        },
      ),
    );
    expect(invoked).toBe(false);
    expect(Predicate.isTagged(error, 'ReadHandlerNotFound')).toBe(true);
  }),
);

it.effect('fails closed when the authorized subject does not match the durable profile', () =>
  Effect.gen(function* profileSubjectConfusedDeputy() {
    const error = yield* Effect.flip(
      readCustomerProfileFromServices(
        { authorizationSubject: retailSubject, profileRef: taggedRetailProfileRef },
        tenantId,
        legalEntityId,
        {
          readProfile: () =>
            Effect.succeed({
              _tag: 'PROFILE_AVAILABLE' as const,
              completeness: 'PARTIAL' as const,
              profile: {
                createdAt: '2026-09-09T10:00:00.000Z',
                kind: 'RETAIL' as const,
                profileRef: retailProfileRef,
                revision: 1,
                state: 'ACTIVE' as const,
                stateChangedAt: '2026-09-09T10:00:00.000Z',
                subject: {
                  ...retailSubject,
                  partyRef: { ...partyRef, resourceId: 'different-party' },
                },
                updatedAt: '2026-09-09T10:00:00.000Z',
              },
              provenance,
              unavailableSections: ['PARTY_IDENTITY'] as const,
            }),
        },
      ),
    );
    expect(Predicate.isTagged(error, 'ReadHandlerNotFound')).toBe(true);
  }),
);

it.effect('reads a bound Retail profile without a stated Party, still only in the trusted company', () =>
  Effect.gen(function* boundRetailSubject() {
    const seller = retailSubject.sellingLegalEntityRef.resourceId;
    const input = yield* Schema.decodeUnknownEffect(CustomerProfileReadRequestSchema)(
      { authorizationSubject: { kind: 'RETAIL', sellingLegalEntityRef }, profileRef: taggedRetailProfileRef },
      { onExcessProperty: 'error' },
    );
    const durable = yield* Schema.decodeUnknownEffect(DurableCustomerProfileReadSchema)({
      _tag: 'PROFILE_AVAILABLE',
      completeness: 'FULL',
      profile: {
        createdAt: '2026-09-09T10:00:00.000Z',
        kind: 'RETAIL',
        profileRef: taggedRetailProfileRef,
        revision: 1,
        state: 'ACTIVE',
        stateChangedAt: '2026-09-09T10:00:00.000Z',
        subject: retailSubject,
        updatedAt: '2026-09-09T10:00:00.000Z',
      },
      provenance,
      unavailableSections: [],
    });
    const services = { readProfile: () => Effect.succeed(durable) };
    // The caller stated no Party, so none is answered: no Party reference, no Party evidence.
    const answer = yield* readCustomerProfileFromServices(input, tenantId, seller, services);
    // Decoding keeps every member, so this is the whole answer and nothing beside it.
    expect(answer).toStrictEqual(
      yield* Schema.decodeUnknownEffect(CustomerProfileReadResponseSchema)({
        _tag: 'BOUND_PROFILE_AVAILABLE',
        completeness: 'FULL',
        profile: { revision: 1, state: 'ACTIVE' },
        unavailableSections: [],
      }),
    );
    expect(EffectArray.sort(Object.keys(answer), Order.String)).toStrictEqual([
      '_tag',
      'completeness',
      'profile',
      'unavailableSections',
    ]);
    expect(JSON.stringify(answer)).not.toContain(partyRef.resourceId);
    // The bound form is decided by the caller's own Current binding to this exact profile (#1422).
    expect(customerProfileSubjectOwnerFacts(input, {})).toStrictEqual({
      retailPermission: 'retail.profile.read',
      retailProfileId: taggedRetailProfileRef.resourceId,
    });

    const reconciliation = yield* Schema.decodeUnknownEffect(DurableCustomerProfileReadSchema)({
      _tag: 'PROFILE_RECONCILIATION_REQUIRED',
      profileRef: taggedRetailProfileRef,
      provenance,
      reconciliationCaseRef,
      targetSubject: retailSubject,
    });
    expect(
      yield* readCustomerProfileFromServices(input, tenantId, seller, {
        readProfile: () => Effect.succeed(reconciliation),
      }),
    ).toStrictEqual(
      yield* Schema.decodeUnknownEffect(CustomerProfileReadResponseSchema)({
        _tag: 'BOUND_PROFILE_RECONCILIATION_REQUIRED',
      }),
    );

    const otherCompany = yield* Effect.flip(readCustomerProfileFromServices(input, tenantId, legalEntityId, services));
    expect(Predicate.isTagged(otherCompany, 'ReadHandlerNotFound')).toBe(true);
    // A stated Party is still checked exactly, never ignored into the Party-free form.
    const wrongParty = yield* Schema.decodeUnknownEffect(CustomerProfileReadRequestSchema)({
      authorizationSubject: { ...retailSubject, partyRef: { ...partyRef, resourceId: 'wrong-party' } },
      profileRef: taggedRetailProfileRef,
    });
    const mismatched = yield* Effect.flip(readCustomerProfileFromServices(wrongParty, tenantId, seller, services));
    expect(Predicate.isTagged(mismatched, 'ReadHandlerNotFound')).toBe(true);
    const malformed = yield* Effect.flip(
      Schema.decodeUnknownEffect(CustomerProfileReadRequestSchema)({
        authorizationSubject: { kind: 'RETAIL', partyRef: 'party-1', sellingLegalEntityRef },
        profileRef: taggedRetailProfileRef,
      }),
    );
    expect(Schema.isSchemaError(malformed)).toBe(true);
  }),
);

it.effect('keeps the Party-free subject out of the IČO read and change contracts', () =>
  Effect.gen(function* boundSubjectStaysNarrow() {
    const partyFree = {
      authorizationSubject: { kind: 'RETAIL', sellingLegalEntityRef },
      profileRef: taggedRetailProfileRef,
    };
    const read = yield* Effect.flip(Schema.decodeUnknownEffect(CustomerProfileIcoRequestSchema)(partyFree));
    expect(Schema.isSchemaError(read)).toBe(true);
    const change = yield* Effect.flip(
      Schema.decodeUnknownEffect(ChangeCustomerProfileIcoPayloadSchema)({
        ...partyFree,
        effectId: 'effect-1',
        effectiveAt: '2026-09-09T10:00:00.000Z',
        expectedRevision: 1,
        operation: 'END',
        provenance: {
          assertionId: 'assertion-1',
          countryCode: 'CZ',
          evidenceRef: 'evidence-1',
          source: 'source-1',
          sourceContext: { channel: 'B2C' },
          sourceRevision: '1',
        },
        reason: 'end',
      }),
    );
    expect(String(change)).toContain('partyRef');
  }),
);

it.effect('derives the Retail Principal exclusively from trusted governed-read scope', () =>
  Effect.gen(function* principalResolutionScope() {
    let observedPrincipalId: string | undefined;
    const error = yield* Effect.flip(
      resolveRetailPrincipalFromServices({ profileRef: retailProfileRef }, principalId, tenantId, {
        resolvePrincipal: (_input, trustedPrincipalId) => {
          observedPrincipalId = trustedPrincipalId;
          return Effect.fail(unavailable());
        },
      }),
    );
    expect(observedPrincipalId).toBe(principalId);
    expect(Predicate.isTagged(error, 'ReadHandlerUnavailable')).toBe(true);
  }),
);

const currentAuthorizationFreshness = {
  observedAt: '2026-09-09T10:00:00.000Z',
  revision: 'authorization-1',
  sourceModuleId: 'core.identity',
  status: 'CURRENT',
} as const;

it('allows Retail access only when the owner snapshot has an Active binding and authorization', () => {
  const result = decideRetailAccessFromCurrentOwnerSnapshot(
    { profileRef: retailProfileRef, requiredPermission: 'retail.profile.read' },
    {
      authorizationFreshness: currentAuthorizationFreshness,
      authorizationOperation: 'grant',
      authorizationState: 'ACTIVE',
      bindingRef,
      bindingState: 'ACTIVE',
      grantedPermissions: ['retail.profile.read'],
      profileRef: retailProfileRef,
      provenance,
    },
  );

  expect(result.decision).toEqual({ allowed: true, outcome: 'ALLOWED' });
  expect(result.bindingRef).toEqual(Option.some(bindingRef));
  expect(result.bindingState).toEqual(Option.some('ACTIVE'));
});

it('does not authorize an Active binding whose owner authorization names no grant', () => {
  const result = decideRetailAccessFromCurrentOwnerSnapshot(
    { profileRef: retailProfileRef, requiredPermission: 'retail.profile.read' },
    {
      authorizationFreshness: currentAuthorizationFreshness,
      authorizationOperation: 'revoke',
      authorizationState: 'ACTIVE',
      bindingRef,
      bindingState: 'ACTIVE',
      grantedPermissions: ['retail.profile.read'],
      profileRef: retailProfileRef,
      provenance,
    },
  );

  expect(result.decision).toEqual({ allowed: false, outcome: 'AUTHORIZATION_UNAVAILABLE' });
});

it('treats an owner revoke as revoked even while stale permission facts look Current', () => {
  const result = decideRetailAccessFromCurrentOwnerSnapshot(
    { profileRef: retailProfileRef, requiredPermission: 'retail.profile.read' },
    {
      authorizationFreshness: currentAuthorizationFreshness,
      authorizationOperation: 'revoke',
      authorizationState: 'REVOKED',
      bindingRef,
      bindingState: 'ACTIVE',
      grantedPermissions: ['retail.profile.read'],
      profileRef: retailProfileRef,
      provenance,
    },
  );

  expect(result.decision).toEqual({ allowed: false, outcome: 'BINDING_REVOKED' });
});

it.effect('keeps every Retail binding-dependent production read unavailable without owner state', () =>
  Effect.gen(function* unavailableRetailOwnerState() {
    const errors = yield* Effect.all([
      Effect.flip(
        retailAccessDecisionServicesUnavailable().decideAccess(
          { profileRef: retailProfileRef, requiredPermission: 'retail.profile.read' },
          principalId,
          tenantId,
        ),
      ),
      Effect.flip(
        retailPrincipalResolutionServicesUnavailable().resolvePrincipal(
          { profileRef: retailProfileRef },
          principalId,
          tenantId,
        ),
      ),
      Effect.flip(
        retailPortalProfileBindingReadServicesUnavailable().readBinding(
          { bindingRef, profileRef: retailProfileRef },
          principalId,
          tenantId,
        ),
      ),
    ]);

    expect(errors.every((error) => Predicate.isTagged(error, 'ReadHandlerUnavailable'))).toBe(true);
  }),
);

it.effect('production Guest status mapping satisfies strict Core validation and nullable wire references', () =>
  Effect.gen(function* strictProductionGuestStatus() {
    const profileId = '77777777-7777-4777-8777-777777777777';
    const observedAt = '2026-09-09T10:00:00.000Z';
    const input = yield* Schema.decodeUnknownEffect(GuestAttributionStatusRequestSchema)({
      attributionCorrelationId: 'checkout-production-mapping',
      sellingLegalEntityRef,
    });
    // Only the routine port is scripted; the owner mapping and declared codec are real.
    for (const profileAvailable of [true, false]) {
      const calls: { readonly name: string; readonly values: readonly unknown[] }[] = [];
      const transaction: ProfileScopedRoutineInvoker = {
        invoke: (routine, values) =>
          Effect.sync(() => {
            calls.push({ name: routine.name, values });
            if (calls.length === 1) {
              return [
                {
                  outcome: 'ATTRIBUTION_AVAILABLE',
                  payload: {
                    correlationRoot: input.attributionCorrelationId,
                    observedAt,
                    outcome: 'ATTRIBUTED',
                    partyResourceId: partyRef.resourceId,
                    profileId,
                    reconciliationRef: null,
                  },
                },
              ];
            }
            if (!profileAvailable) {
              return [{ outcome: 'PROFILE_NOT_FOUND', payload: null }];
            }
            return [
              {
                outcome: 'PROFILE_AVAILABLE',
                payload: {
                  createdAt: observedAt,
                  profileId,
                  profileKind: 'RETAIL',
                  revision: 1,
                  scopeLegalEntityId: legalEntityId,
                  state: 'ACTIVE',
                  subject: {
                    attributionKind: 'GUEST_ACCEPTANCE',
                    kind: 'RETAIL',
                    partyResourceId: partyRef.resourceId,
                    partyResourceRevision: null,
                  },
                  updatedAt: observedAt,
                },
              },
            ];
          }),
      };
      const mapped = yield* profilePersistenceServicesForTransaction(transaction, {
        legalEntityId,
        principalId,
        tenantId,
      }).guestAttributionStatus.readStatus(input, tenantId);
      const validated = yield* Schema.decodeUnknownEffect(Schema.toType(GuestAttributionStatusResponseSchema), {
        onExcessProperty: 'error',
      })(mapped);
      const wire = yield* Schema.encodeEffect(GuestAttributionStatusResponseSchema)(validated);
      expect(calls).toEqual([
        { name: 'read_guest_attribution', values: [input.attributionCorrelationId] },
        { name: 'read_profile_trading_gate', values: [profileId, 'RETAIL'] },
      ]);
      if (validated.outcome.outcome === 'ATTRIBUTION_COMPLETED') {
        expect(profileAvailable).toBe(true);
        expect(validated.outcome.profile.kind).toBe('RETAIL');
        expect(wire.partyRef).toEqual(partyRef);
        expect(wire.profileRef).toEqual({ ...retailProfileRef, resourceId: profileId });
      } else {
        expect(profileAvailable).toBe(false);
        expect(validated.outcome.canAcceptOrder).toBe(false);
        expect(wire.partyRef).toBeNull();
        expect(wire.profileRef).toBeNull();
      }
    }
  }),
);
