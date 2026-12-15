import { expect, it } from 'effect-rstest';
import { Predicate, Schema } from 'effect';
import { PaymentTermDefinitionSnapshotSchema } from '../../shared/domain/payment-term-contracts.ts';
import { getActionOwnerFactsResolver } from '../../../../packages/core-runtime/src/actions/definition.ts';
import { changeCustomerPaymentTermsAction } from '../../src/actions/change-customer-payment-terms.action.ts';
import { removeCustomerPaymentTermAction } from '../../src/actions/remove-customer-payment-term.action.ts';
import {
  changeCustomerPaymentTerms,
  projectCustomerPaymentTermsAt,
  removeCustomerPaymentTerm,
  resolvePaymentTerms,
} from '../../shared/domain/payment-terms.ts';
import type {
  CustomerPaymentTermsState,
  PaymentTermDefinitionSnapshot,
  PaymentTermReference,
} from '../../shared/domain/payment-term-contracts.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const profileRef = {
  moduleId: 'commerce.customer-context' as const,
  resourceId: '22222222-2222-4222-8222-222222222222',
  resourceType: 'commerce.customer-context.retail-customer-profile' as const,
  tenantId,
};
const counterpartyRef = {
  moduleId: 'party.registry' as const,
  resourceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  resourceType: 'party.registry.counterparty' as const,
  tenantId,
};
const counterpartyProfileRef = {
  moduleId: 'commerce.customer-context' as const,
  resourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  resourceType: 'commerce.customer-context.counterparty-purchasing-profile' as const,
  tenantId,
};
const entitlementRef = {
  moduleId: 'commerce.customer-context' as const,
  resourceId: '33333333-3333-4333-8333-333333333333',
  resourceType: 'commerce.customer-context.customer-payment-term-entitlement' as const,
  tenantId,
};

const paymentTermRef = (resourceId: string): PaymentTermReference => ({
  moduleId: 'payment.term-catalog',
  resourceId,
  resourceType: 'payment.term-catalog.payment-term',
  tenantId,
});

const immediate = (
  resourceId: string,
  overrides: Partial<PaymentTermDefinitionSnapshot> = {},
): PaymentTermDefinitionSnapshot => ({
  code: `TERM_${resourceId.replaceAll('-', '_')}`,
  compatibilityId: 'immediate.v1',
  definitionRevisionId: '88888888-8888-4888-8888-888888888888',
  lifecycle: {
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    effectiveTo: null,
    state: 'ACTIVE',
  },
  metadataRevision: 1,
  name: 'Immediate',
  paymentTermRef: paymentTermRef(resourceId),
  semanticFingerprint: 'a'.repeat(64),
  semanticRevisionId: resourceId,
  semantics: {
    calculationRuleVersion: 2,
    calendarRule: 'NOT_APPLICABLE',
    kind: 'IMMEDIATE',
  },
  ...overrides,
});

const emptyState = (): CustomerPaymentTermsState => ({
  entitlements: [],
  preferences: [],
  profileRef,
  revision: 1,
});

const expectTag = (value: { readonly _tag: string }, tag: string): void => {
  expect(Predicate.isTagged(value, tag)).toBe(true);
};

it('keeps both Counterparty mutations fail-closed behind the exact settings permission', () => {
  for (const action of [changeCustomerPaymentTermsAction, removeCustomerPaymentTermAction]) {
    expect(action.descriptor.idempotency).toBe('required');
    expect(action.descriptor.legalEntityScope).toBe('required');
    expect(action.descriptor.accessOwnerFacts).toBeDefined();
    expect(action.descriptor.auditEvidenceSchema).toBeDefined();
    expect(action.descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
  }

  const ownerFacts = getActionOwnerFactsResolver(changeCustomerPaymentTermsAction)?.(
    {
      changes: [{ _tag: 'CLEAR_PREFERENCE', effectiveAt: '2026-01-01T00:00:00.000Z' }],
      counterpartyRef,
      expectedRevision: 1,
      profileRef: counterpartyProfileRef,
      reason: 'Customer request',
    },
    {
      authMethod: 'system',
      correlationId: 'payment-terms-permission',
      legalEntityId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      principalId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      tenantId,
    },
  );
  // The v2 declaration gates the capability; the owner facts name the counterparty whose own
  // payment-terms grant the owner overlay then checks (O67-Q1, O70).
  expect(ownerFacts).toEqual({ counterpartyId: counterpartyRef.resourceId });
});

it('grants a future entitlement and preference without making either current early', () => {
  const term = immediate('44444444-4444-4444-8444-444444444444');
  const changed = changeCustomerPaymentTerms({
    catalogDefinitions: [term],
    changes: [
      {
        _tag: 'GRANT_ENTITLEMENT',
        effectiveFrom: '2027-01-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: term.paymentTermRef,
        semanticRevisionId: term.semanticRevisionId,
      },
      {
        _tag: 'SET_PREFERENCE',
        effectiveFrom: '2027-01-01T00:00:00.000Z',
        paymentTermRef: term.paymentTermRef,
      },
    ],
    expectedRevision: 1,
    state: emptyState(),
  });

  expectTag(changed, 'CHANGED');
  if (!Predicate.isTagged(changed, 'CHANGED')) {
    return;
  }
  expect(changed.state.revision).toBe(2);
  expectTag(
    resolvePaymentTerms({
      at: '2026-12-31T23:59:59.000Z',
      definitions: [term],
      eligiblePaymentTermRefs: [term.paymentTermRef],
      policyExplicitlyPermittedRefs: [],
      policyFallbackRefs: [],
      policyRevision: 'policy-revision-1',
      policySource: 'customer-commerce-policy',
      purchasingContextRevision: 'context-revision-1',
      state: changed.state,
    }),
    'NO_USABLE_PAYMENT_TERM',
  );
  expectTag(
    resolvePaymentTerms({
      at: '2027-01-01T00:00:00.000Z',
      definitions: [term],
      eligiblePaymentTermRefs: [term.paymentTermRef],
      policyExplicitlyPermittedRefs: [],
      policyFallbackRefs: [],
      policyRevision: 'policy-revision-1',
      policySource: 'customer-commerce-policy',
      purchasingContextRevision: 'context-revision-1',
      state: changed.state,
    }),
    'PREFERRED_ENTITLEMENT',
  );
});

it('rejects overlapping periods for the same profile and term', () => {
  const term = immediate('44444444-4444-4444-8444-444444444444');
  const first = changeCustomerPaymentTerms({
    catalogDefinitions: [term],
    changes: [
      {
        _tag: 'GRANT_ENTITLEMENT',
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        effectiveTo: '2026-07-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: term.paymentTermRef,
        semanticRevisionId: term.semanticRevisionId,
      },
    ],
    expectedRevision: 1,
    state: emptyState(),
  });
  expectTag(first, 'CHANGED');
  if (!Predicate.isTagged(first, 'CHANGED')) {
    return;
  }

  const overlapping = changeCustomerPaymentTerms({
    catalogDefinitions: [term],
    changes: [
      {
        _tag: 'GRANT_ENTITLEMENT',
        effectiveFrom: '2026-06-30T00:00:00.000Z',
        entitlementRef: { ...entitlementRef, resourceId: '55555555-5555-4555-8555-555555555555' },
        paymentTermRef: term.paymentTermRef,
        semanticRevisionId: term.semanticRevisionId,
      },
    ],
    expectedRevision: 2,
    state: first.state,
  });
  expectTag(overlapping, 'ENTITLEMENT_OVERLAP');
});

it('rejects an entitlement absent from the current canonical catalog', () => {
  const term = immediate('44444444-4444-4444-8444-444444444444');
  const outcome = changeCustomerPaymentTerms({
    catalogDefinitions: [],
    changes: [
      {
        _tag: 'GRANT_ENTITLEMENT',
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: term.paymentTermRef,
        semanticRevisionId: term.semanticRevisionId,
      },
    ],
    expectedRevision: 1,
    state: emptyState(),
  });
  expectTag(outcome, 'PAYMENT_TERM_UNUSABLE');
  if (Predicate.isTagged(outcome, 'PAYMENT_TERM_UNUSABLE')) {
    expect(outcome.reason).toBe('MISSING_DEFINITION');
  }
});

it('ends a current entitlement, clears its preference, and treats the same removal as idempotent', () => {
  const term = immediate('44444444-4444-4444-8444-444444444444');
  const state: CustomerPaymentTermsState = {
    entitlements: [
      {
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: term.paymentTermRef,
        semanticRevisionId: term.semanticRevisionId,
        status: 'ACTIVE',
      },
    ],
    preferences: [
      {
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        paymentTermRef: term.paymentTermRef,
      },
    ],
    profileRef,
    revision: 4,
  };
  const removed = removeCustomerPaymentTerm({
    effectiveAt: '2026-06-01T00:00:00.000Z',
    entitlementRef,
    expectedRevision: 4,
    state,
  });
  expectTag(removed, 'REMOVED');
  if (!Predicate.isTagged(removed, 'REMOVED')) {
    return;
  }
  expect(removed.removalKind).toBe('ENDED');
  expect(removed.preferenceCleared).toBe(true);
  expect(removed.state.preferences[0]?.effectiveTo).toBe('2026-06-01T00:00:00.000Z');

  const repeated = removeCustomerPaymentTerm({
    effectiveAt: '2026-06-01T00:00:00.000Z',
    entitlementRef,
    expectedRevision: 5,
    state: removed.state,
  });
  expectTag(repeated, 'REMOVED');
  if (Predicate.isTagged(repeated, 'REMOVED')) {
    expect(repeated.changed).toBe(false);
  }
});

it('cancels a never-effective future entitlement instead of recording effective history', () => {
  const term = immediate('44444444-4444-4444-8444-444444444444');
  const state: CustomerPaymentTermsState = {
    ...emptyState(),
    entitlements: [
      {
        effectiveFrom: '2027-01-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: term.paymentTermRef,
        semanticRevisionId: term.semanticRevisionId,
        status: 'ACTIVE',
      },
    ],
  };
  const removed = removeCustomerPaymentTerm({
    effectiveAt: '2026-06-01T00:00:00.000Z',
    entitlementRef,
    expectedRevision: 1,
    state,
  });
  expectTag(removed, 'REMOVED');
  if (!Predicate.isTagged(removed, 'REMOVED')) {
    return;
  }
  expect(removed.removalKind).toBe('CANCELLED');
  expect(removed.state.entitlements[0]?.status).toBe('CANCELLED');
});

it('projects half-open current state and excludes cancelled schedules from effective history', () => {
  const term = immediate('44444444-4444-4444-8444-444444444444');
  const state: CustomerPaymentTermsState = {
    entitlements: [
      {
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        effectiveTo: '2026-06-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: term.paymentTermRef,
        semanticRevisionId: term.semanticRevisionId,
        status: 'ACTIVE',
      },
      {
        cancelledAt: '2026-01-15T00:00:00.000Z',
        effectiveFrom: '2027-01-01T00:00:00.000Z',
        entitlementRef: {
          ...entitlementRef,
          resourceId: '55555555-5555-4555-8555-555555555555',
        },
        paymentTermRef: term.paymentTermRef,
        semanticRevisionId: term.semanticRevisionId,
        status: 'CANCELLED',
      },
    ],
    preferences: [],
    profileRef,
    revision: 2,
  };

  const beforeEnd = projectCustomerPaymentTermsAt(state, '2026-05-31T23:59:59.999Z', false);
  expect(beforeEnd.currentEntitlements).toHaveLength(1);
  expect(projectCustomerPaymentTermsAt(state, '2026-06-01T00:00:00.000Z', false).currentEntitlements).toHaveLength(0);
  expect(projectCustomerPaymentTermsAt(state, '2027-02-01T00:00:00.000Z', true).state.entitlements).toHaveLength(1);
});

it('implements explicit, preferred, fallback, invalid, broken, missing, and inconsistent outcomes', () => {
  const entitled = immediate('44444444-4444-4444-8444-444444444444');
  const fallback = immediate('66666666-6666-4666-8666-666666666666');
  const other = immediate('77777777-7777-4777-8777-777777777777');
  const state: CustomerPaymentTermsState = {
    entitlements: [
      {
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: entitled.paymentTermRef,
        semanticRevisionId: entitled.semanticRevisionId,
        status: 'ACTIVE',
      },
    ],
    preferences: [
      {
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        paymentTermRef: entitled.paymentTermRef,
      },
    ],
    profileRef,
    revision: 1,
  };
  const policy = {
    eligiblePaymentTermRefs: [entitled.paymentTermRef, fallback.paymentTermRef, other.paymentTermRef],
    explicitlyPermittedPaymentTermRefs: [],
    fallbackPaymentTermRefs: [fallback.paymentTermRef],
    policyRevision: 'policy-revision-1',
    policySource: 'commerce.customer-context/payment-term-policy-current',
  };
  const base = {
    at: '2026-06-01T00:00:00.000Z',
    definitions: [entitled, fallback, other],
    eligiblePaymentTermRefs: policy.eligiblePaymentTermRefs,
    policyExplicitlyPermittedRefs: policy.explicitlyPermittedPaymentTermRefs,
    policyRevision: policy.policyRevision,
    policySource: policy.policySource,
    purchasingContextRevision: 'context-revision-1',
    state,
  };

  expectTag(
    resolvePaymentTerms({
      ...base,
      explicitChoice: entitled.paymentTermRef,
      policyFallbackRefs: [],
    }),
    'EXPLICIT_CHOICE',
  );
  expectTag(resolvePaymentTerms({ ...base, policyFallbackRefs: [] }), 'PREFERRED_ENTITLEMENT');
  expectTag(
    resolvePaymentTerms({
      ...base,
      explicitChoice: other.paymentTermRef,
      policyFallbackRefs: [fallback.paymentTermRef],
    }),
    'EXPLICIT_CHOICE_INVALID',
  );
  expectTag(
    resolvePaymentTerms({
      ...base,
      eligiblePaymentTermRefs: [fallback.paymentTermRef],
      policyFallbackRefs: [fallback.paymentTermRef],
    }),
    'POLICY_FALLBACK',
  );
  expectTag(
    resolvePaymentTerms({
      ...base,
      definitions: [fallback],
      policyFallbackRefs: [fallback.paymentTermRef],
    }),
    'BROKEN_ENTITLEMENT',
  );
  expectTag(
    resolvePaymentTerms({
      ...base,
      eligiblePaymentTermRefs: [],
      policyFallbackRefs: [],
    }),
    'NO_USABLE_PAYMENT_TERM',
  );
  expectTag(
    resolvePaymentTerms({
      ...base,
      eligiblePaymentTermRefs: [fallback.paymentTermRef, other.paymentTermRef],
      policyFallbackRefs: [fallback.paymentTermRef, other.paymentTermRef],
    }),
    'INCONSISTENT_CONFIGURATION',
  );
});

it('honors a valid explicit choice before reporting an unrelated broken entitlement', () => {
  const entitled = immediate('44444444-4444-4444-8444-444444444444');
  const missing = immediate('66666666-6666-4666-8666-666666666666');
  const state: CustomerPaymentTermsState = {
    entitlements: [
      {
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: entitled.paymentTermRef,
        semanticRevisionId: entitled.semanticRevisionId,
        status: 'ACTIVE',
      },
      {
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        entitlementRef: {
          ...entitlementRef,
          resourceId: '99999999-9999-4999-8999-999999999999',
        },
        paymentTermRef: missing.paymentTermRef,
        semanticRevisionId: missing.semanticRevisionId,
        status: 'ACTIVE',
      },
    ],
    preferences: [],
    profileRef,
    revision: 1,
  };

  expectTag(
    resolvePaymentTerms({
      at: '2026-06-01T00:00:00.000Z',
      definitions: [entitled],
      eligiblePaymentTermRefs: [entitled.paymentTermRef],
      explicitChoice: entitled.paymentTermRef,
      policyExplicitlyPermittedRefs: [],
      policyFallbackRefs: [],
      policyRevision: 'policy-revision-1',
      policySource: 'customer-commerce-policy',
      purchasingContextRevision: 'context-revision-1',
      state,
    }),
    'EXPLICIT_CHOICE',
  );
});

it('retains legacy snapshot identity and rejects legacy semantics for a new entitlement', () => {
  const legacy = immediate('88888888-8888-4888-8888-888888888888', {
    semantics: { calculationRuleVersion: 1, calendarRule: 'NOT_APPLICABLE', kind: 'IMMEDIATE' },
  });
  const decoded = Schema.decodeUnknownSync(PaymentTermDefinitionSnapshotSchema)(legacy);
  expect(decoded).toEqual(legacy);
  const state = emptyState();
  const outcome = changeCustomerPaymentTerms({
    catalogDefinitions: [decoded],
    changes: [
      {
        _tag: 'GRANT_ENTITLEMENT',
        effectiveFrom: '2026-09-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: legacy.paymentTermRef,
        semanticRevisionId: legacy.semanticRevisionId,
      },
    ],
    expectedRevision: state.revision,
    state,
  });
  expectTag(outcome, 'PAYMENT_TERM_UNUSABLE');
  expect(outcome).toMatchObject({ reason: 'INCOMPATIBLE_CONSUMER' });
  expect(state).toEqual(emptyState());
  expect(decoded.paymentTermRef).toEqual(legacy.paymentTermRef);
  expect(decoded.semanticFingerprint).toEqual(legacy.semanticFingerprint);
});

it('applies owner lifecycle validation to the consumer snapshot', () => {
  const definition = immediate('88888888-8888-4888-8888-888888888888');
  expect(Schema.is(PaymentTermDefinitionSnapshotSchema)(definition)).toBe(true);
  expect(
    Schema.is(PaymentTermDefinitionSnapshotSchema)({
      ...definition,
      lifecycle: { ...definition.lifecycle, state: 'RETIRED' },
    }),
  ).toBe(false);
  expect(
    Schema.is(PaymentTermDefinitionSnapshotSchema)({
      ...definition,
      lifecycle: { ...definition.lifecycle, effectiveTo: '2025-01-01T00:00:00.000Z', state: 'RETIRED' },
    }),
  ).toBe(false);
});

it('does not remap retained legacy entitlements to a replacement or policy fallback', () => {
  const legacy = immediate('88888888-8888-4888-8888-888888888888', {
    semantics: { calculationRuleVersion: 1, calendarRule: 'NOT_APPLICABLE', kind: 'IMMEDIATE' },
  });
  const replacement = immediate('99999999-9999-4999-8999-999999999999');
  const state: CustomerPaymentTermsState = {
    ...emptyState(),
    entitlements: [
      {
        effectiveFrom: '2026-01-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: legacy.paymentTermRef,
        semanticRevisionId: legacy.semanticRevisionId,
        status: 'ACTIVE',
      },
    ],
  };
  const outcome = resolvePaymentTerms({
    at: '2026-09-01T00:00:00.000Z',
    definitions: [legacy, replacement],
    eligiblePaymentTermRefs: [legacy.paymentTermRef, replacement.paymentTermRef],
    policyExplicitlyPermittedRefs: [],
    policyFallbackRefs: [replacement.paymentTermRef],
    policyRevision: 'policy-v1',
    policySource: 'owner-policy',
    purchasingContextRevision: 'context-v1',
    state,
  });
  expectTag(outcome, 'BROKEN_ENTITLEMENT');
  expect(outcome).toMatchObject({ paymentTermRef: legacy.paymentTermRef });
  expect(state.entitlements[0]?.paymentTermRef).toEqual(legacy.paymentTermRef);
  expect(state.entitlements[0]?.semanticRevisionId).toEqual(legacy.semanticRevisionId);
  expect(state.revision).toBe(1);
});

const finiteGrantState = (): CustomerPaymentTermsState => {
  const term = immediate('44444444-4444-4444-8444-444444444444');
  const grant = changeCustomerPaymentTerms({
    catalogDefinitions: [term],
    changes: [
      {
        _tag: 'GRANT_ENTITLEMENT',
        effectiveFrom: '2027-01-01T00:00:00.000Z',
        effectiveTo: '2027-06-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: term.paymentTermRef,
        semanticRevisionId: term.semanticRevisionId,
      },
    ],
    expectedRevision: 1,
    state: emptyState(),
  });
  expectTag(grant, 'CHANGED');
  return Predicate.isTagged(grant, 'CHANGED') ? grant.state : emptyState();
};

it('cancels an ordinarily granted finite future period while retaining its original schedule', () => {
  const state = finiteGrantState();
  const result = removeCustomerPaymentTerm({
    effectiveAt: '2026-10-18T00:00:00.000Z',
    entitlementRef,
    expectedRevision: state.revision,
    state,
  });
  expectTag(result, 'REMOVED');
  if (!Predicate.isTagged(result, 'REMOVED')) {
    return;
  }
  expect(result.removalKind).toBe('CANCELLED');
  expect(result.state.entitlements[0]).toMatchObject({
    cancelledAt: '2026-10-18T00:00:00.000Z',
    effectiveFrom: '2027-01-01T00:00:00.000Z',
    effectiveTo: '2027-06-01T00:00:00.000Z',
    originalEffectiveTo: '2027-06-01T00:00:00.000Z',
    status: 'CANCELLED',
  });
  for (const asOf of ['2027-01-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z', '2027-06-01T00:00:00.000Z']) {
    expect(projectCustomerPaymentTermsAt(result.state, asOf, true).state.entitlements).toHaveLength(0);
  }
});

it('shortens a current finite grant while keeping the immutable original end and exact explicit End', () => {
  const state = finiteGrantState();
  const result = removeCustomerPaymentTerm({
    effectiveAt: '2027-03-01T00:00:00.000Z',
    entitlementRef,
    expectedRevision: state.revision,
    state,
  });
  expectTag(result, 'REMOVED');
  if (!Predicate.isTagged(result, 'REMOVED')) {
    return;
  }
  expect(result.state.entitlements[0]).toMatchObject({
    effectiveTo: '2027-03-01T00:00:00.000Z',
    endedAt: '2027-03-01T00:00:00.000Z',
    originalEffectiveTo: '2027-06-01T00:00:00.000Z',
    status: 'ACTIVE',
  });
});

it('preserves exact cancellation replay, rejects conflicting schedules and stale revisions', () => {
  const state = finiteGrantState();
  const effectiveAt = '2026-10-18T00:00:00.000Z';
  const cancelled = removeCustomerPaymentTerm({ effectiveAt, entitlementRef, expectedRevision: state.revision, state });
  expectTag(cancelled, 'REMOVED');
  if (!Predicate.isTagged(cancelled, 'REMOVED')) {
    return;
  }
  const replay = removeCustomerPaymentTerm({
    effectiveAt,
    entitlementRef,
    expectedRevision: cancelled.state.revision,
    state: cancelled.state,
  });
  expectTag(replay, 'REMOVED');
  if (Predicate.isTagged(replay, 'REMOVED')) {
    expect(replay.changed).toBe(false);
    expect(replay.state).toEqual(cancelled.state);
  }
  expectTag(
    removeCustomerPaymentTerm({
      effectiveAt: '2026-10-19T00:00:00.000Z',
      entitlementRef,
      expectedRevision: cancelled.state.revision,
      state: cancelled.state,
    }),
    'REMOVAL_CONFLICT',
  );
  expectTag(
    removeCustomerPaymentTerm({
      effectiveAt,
      entitlementRef,
      expectedRevision: state.revision,
      state: cancelled.state,
    }),
    'REVISION_CONFLICT',
  );
  expectTag(
    removeCustomerPaymentTerm({
      effectiveAt,
      entitlementRef: { ...entitlementRef, resourceId: '99999999-9999-4999-8999-999999999999' },
      expectedRevision: state.revision,
      state,
    }),
    'ENTITLEMENT_NOT_FOUND',
  );
});

it('retains explicit End replay and refuses changing its actual removal time', () => {
  const state = finiteGrantState();
  const effectiveAt = '2027-03-01T00:00:00.000Z';
  const ended = removeCustomerPaymentTerm({ effectiveAt, entitlementRef, expectedRevision: state.revision, state });
  expectTag(ended, 'REMOVED');
  if (!Predicate.isTagged(ended, 'REMOVED')) {
    return;
  }
  const replay = removeCustomerPaymentTerm({
    effectiveAt,
    entitlementRef,
    expectedRevision: ended.state.revision,
    state: ended.state,
  });
  expectTag(replay, 'REMOVED');
  if (Predicate.isTagged(replay, 'REMOVED')) {
    expect(replay.changed).toBe(false);
  }
  for (const different of ['2026-10-18T00:00:00.000Z', '2027-04-01T00:00:00.000Z']) {
    expectTag(
      removeCustomerPaymentTerm({
        effectiveAt: different,
        entitlementRef,
        expectedRevision: ended.state.revision,
        state: ended.state,
      }),
      'REMOVAL_CONFLICT',
    );
  }
  expect(projectCustomerPaymentTermsAt(ended.state, effectiveAt, false).currentEntitlements).toHaveLength(0);
  expect(projectCustomerPaymentTermsAt(ended.state, effectiveAt, true).state.entitlements[0]).toMatchObject({
    originalEffectiveTo: '2027-06-01T00:00:00.000Z',
  });
});

it('distinguishes a finite grant from open grant plus explicit End within one Change batch', () => {
  const term = immediate('44444444-4444-4444-8444-444444444444');
  const ended = changeCustomerPaymentTerms({
    catalogDefinitions: [term],
    changes: [
      {
        _tag: 'GRANT_ENTITLEMENT',
        effectiveFrom: '2027-01-01T00:00:00.000Z',
        entitlementRef,
        paymentTermRef: term.paymentTermRef,
        semanticRevisionId: term.semanticRevisionId,
      },
      { _tag: 'END_ENTITLEMENT', effectiveAt: '2027-06-01T00:00:00.000Z', entitlementRef },
    ],
    expectedRevision: 1,
    state: emptyState(),
  });
  expectTag(ended, 'CHANGED');
  if (!Predicate.isTagged(ended, 'CHANGED')) {
    return;
  }
  expect(ended.state.entitlements[0]).toMatchObject({ endedAt: '2027-06-01T00:00:00.000Z', originalEffectiveTo: null });
  expect(finiteGrantState().entitlements[0]).toMatchObject({ originalEffectiveTo: '2027-06-01T00:00:00.000Z' });
  expectTag(
    removeCustomerPaymentTerm({
      effectiveAt: '2026-10-18T00:00:00.000Z',
      entitlementRef,
      expectedRevision: ended.state.revision,
      state: ended.state,
    }),
    'REMOVAL_CONFLICT',
  );
});

it('keeps half-open boundaries without inventing explicit removal on natural expiry', () => {
  const state = finiteGrantState();
  expect(projectCustomerPaymentTermsAt(state, '2027-01-01T00:00:00.000Z', false).currentEntitlements).toHaveLength(1);
  expect(projectCustomerPaymentTermsAt(state, '2027-06-01T00:00:00.000Z', false).currentEntitlements).toHaveLength(0);
  const atEnd = removeCustomerPaymentTerm({
    effectiveAt: '2027-06-01T00:00:00.000Z',
    entitlementRef,
    expectedRevision: state.revision,
    state,
  });
  expectTag(atEnd, 'REMOVED');
  if (Predicate.isTagged(atEnd, 'REMOVED')) {
    expect(atEnd.changed).toBe(false);
    expect(atEnd.state).toEqual(state);
    expect(atEnd.state.entitlements[0]?.endedAt).toBeUndefined();
  }
  expectTag(
    removeCustomerPaymentTerm({
      effectiveAt: '2027-06-02T00:00:00.000Z',
      entitlementRef,
      expectedRevision: state.revision,
      state,
    }),
    'REMOVAL_CONFLICT',
  );
  const atStart = removeCustomerPaymentTerm({
    effectiveAt: '2027-01-01T00:00:00.000Z',
    entitlementRef,
    expectedRevision: state.revision,
    state,
  });
  expectTag(atStart, 'REMOVED');
  if (Predicate.isTagged(atStart, 'REMOVED')) {
    expect(atStart.removalKind).toBe('CANCELLED');
  }
});

it('keeps ambiguous finite legacy provenance unknown and immutable while preserving known cancelled replay', () => {
  const state = finiteGrantState();
  const legacy: CustomerPaymentTermsState = {
    ...state,
    entitlements: state.entitlements.map(({ originalEffectiveTo: _original, ...retained }) => retained),
  };
  for (const effectiveAt of ['2026-10-18T00:00:00.000Z', '2027-03-01T00:00:00.000Z', '2027-06-01T00:00:00.000Z']) {
    expectTag(
      removeCustomerPaymentTerm({ effectiveAt, entitlementRef, expectedRevision: legacy.revision, state: legacy }),
      'REMOVAL_CONFLICT',
    );
  }
  expect(legacy.entitlements[0]?.originalEffectiveTo).toBeUndefined();
  expect(legacy.entitlements[0]?.endedAt).toBeUndefined();
  const cancelled = {
    ...legacy,
    entitlements: legacy.entitlements.map((entitlement) => ({
      ...entitlement,
      cancelledAt: '2026-10-18T00:00:00.000Z',
      status: 'CANCELLED' as const,
    })),
  };
  const replay = removeCustomerPaymentTerm({
    effectiveAt: '2026-10-18T00:00:00.000Z',
    entitlementRef,
    expectedRevision: cancelled.revision,
    state: cancelled,
  });
  expectTag(replay, 'REMOVED');
  if (Predicate.isTagged(replay, 'REMOVED')) {
    expect(replay.changed).toBe(false);
    expect(replay.state).toEqual(cancelled);
  }
});

// PAY-01-T04: a Payment Term the Catalog has retired must never block cleaning up an assignment of it.
const retiredTerm = () =>
  immediate('44444444-4444-4444-8444-444444444444', {
    lifecycle: {
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      effectiveTo: '2026-05-01T00:00:00.000Z',
      state: 'ACTIVE',
    },
  });
const stateAssigning = (term: PaymentTermDefinitionSnapshot): CustomerPaymentTermsState => ({
  entitlements: [
    {
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      entitlementRef,
      paymentTermRef: term.paymentTermRef,
      semanticRevisionId: term.semanticRevisionId,
      status: 'ACTIVE',
    },
  ],
  preferences: [],
  profileRef,
  revision: 4,
});

it('removes the assignment of a retired Payment Term without reading the Catalog', () => {
  const state = stateAssigning(retiredTerm());
  const removed = removeCustomerPaymentTerm({
    effectiveAt: '2026-06-01T00:00:00.000Z',
    entitlementRef,
    expectedRevision: state.revision,
    state,
  });
  expectTag(removed, 'REMOVED');
  if (Predicate.isTagged(removed, 'REMOVED')) {
    expect(removed.removalKind).toBe('ENDED');
    expect(removed.changed).toBe(true);
    expect(
      projectCustomerPaymentTermsAt(removed.state, '2026-06-01T00:00:00.000Z', true).currentEntitlements,
    ).toHaveLength(0);
  }
});

it('replaces the assignment of a retired Payment Term by ending it and granting an active one in one change', () => {
  const retired = retiredTerm();
  const active = immediate('55555555-5555-4555-8555-555555555555');
  const replacementRef = { ...entitlementRef, resourceId: '66666666-6666-4666-8666-666666666666' };
  const state = stateAssigning(retired);
  const changes = [
    { _tag: 'END_ENTITLEMENT', effectiveAt: '2026-06-01T00:00:00.000Z', entitlementRef },
    {
      _tag: 'GRANT_ENTITLEMENT',
      effectiveFrom: '2026-06-01T00:00:00.000Z',
      entitlementRef: replacementRef,
      paymentTermRef: active.paymentTermRef,
      semanticRevisionId: active.semanticRevisionId,
    },
  ] as const;
  // The retired term is no longer a current Catalog definition: ending its assignment needs none.
  const replaced = changeCustomerPaymentTerms({
    catalogDefinitions: [active],
    changes,
    expectedRevision: state.revision,
    state,
  });
  expectTag(replaced, 'CHANGED');
  if (Predicate.isTagged(replaced, 'CHANGED')) {
    const current = projectCustomerPaymentTermsAt(replaced.state, '2026-06-01T00:00:00.000Z', true).currentEntitlements;
    expect(current.map(({ entitlementRef: ref }) => ref.resourceId)).toEqual([replacementRef.resourceId]);
  }
  // Granting the retired term again stays refused: retirement closes new use, not cleanup.
  const regrant = changeCustomerPaymentTerms({
    catalogDefinitions: [retired],
    changes: [
      {
        _tag: 'GRANT_ENTITLEMENT',
        effectiveFrom: '2026-06-01T00:00:00.000Z',
        entitlementRef: replacementRef,
        paymentTermRef: retired.paymentTermRef,
        semanticRevisionId: retired.semanticRevisionId,
      },
    ],
    expectedRevision: 1,
    state: emptyState(),
  });
  expectTag(regrant, 'PAYMENT_TERM_UNUSABLE');
  if (Predicate.isTagged(regrant, 'PAYMENT_TERM_UNUSABLE')) {
    expect(regrant.reason).toBe('NOT_CURRENT');
  }
});
