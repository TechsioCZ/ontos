/* eslint-disable anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- The test harness decodes fixture rows through each owner routine schema before exposing Core's private branded transaction capability; expires: 2027-03-31. */
import type { OwnerAuthorizationInput, ScopedRoutineDefinition, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Deferred, Effect, Fiber, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  counterpartyPermissionByOperation,
  makeCommerceCustomerContextOwnerAuthorizationOverlay,
} from '../../src/persistence/owner-authorization-overlay.ts';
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

    expect(decision).toBe('denied');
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

    expect(yield* Fiber.join(decisionFiber)).toBe('denied');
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
    expect(other).toBe('denied');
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
    for (const [operationKey] of SUPPORTING_COUNTERPARTY_READ_PERMISSIONS) {
      // The buyer holds a grant only for counterparty A; the request names B, so the owner rule
      // must refuse rather than fall through to the scope-wide capability.
      const decision = yield* overlay.authorize(
        transactionWith(grantRowsFor(counterpartyId)),
        factInput(operationKey, { counterpartyId: 'counterparty-two' }),
      );
      expect(decision).toBe('denied');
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
      expect(wrongPermission).toBe('denied');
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
    expect(decision).toBe('denied');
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

    expect(noFact).toBe('denied');
    expect(noRow).toBe('denied');
  }),
);

it.effect('denies a Counterparty capability whose fact bag names no Counterparty', () =>
  Effect.gen(function* malformedFactBag() {
    const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
    const storefrontOnly = yield* overlay.authorize(
      transactionWith(grantRowsFor(counterpartyId)),
      factInput('commerce.customer-context.grant-counterparty-commerce-access', { storefrontId: 'storefront-one' }),
    );

    expect(storefrontOnly).toBe('denied');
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

    expect(profileOnly).toBe('denied');
    expect(permissionOnly).toBe('denied');
    // No profile is visible to this scope: the same refusal as another customer's profile, never a retryable outage.
    expect(unboundProfile).toBe('denied');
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
            routineKey === 'profile.resolve-principal'
              ? [resolution]
              : [{ outcome: 'BINDING_NOT_FOUND', payload: null }],
          ),
          { ...input, operation },
        );
      expect(yield* decide({ outcome: 'PROFILE_NOT_FOUND', payload: null })).toBe('denied');
      // A projection that cannot be read proves nothing about the profile (fail closed, O48).
      expect(yield* decide({ outcome: 'RETAIL_PRINCIPAL_BOUND', payload: null })).toBe('unavailable');
    }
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

    expect(yield* routinesFor('action')).toEqual(['profile.lock-binding', 'profile.resolve-principal']);
    expect(yield* routinesFor('read')).toEqual(['profile.resolve-principal']);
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
  return makeCommerceCustomerContextOwnerAuthorizationOverlay().authorize(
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
  );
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

      // the exact owner permission, for the Counterparty and each of its Storefronts
      expect(yield* decide(rows('counterparty.access.read'), { counterpartyId })).toBe('allowed');
      expect(yield* decide(rows('counterparty.access.read'), { counterpartyId, storefrontId: 'storefront-one' })).toBe(
        'allowed',
      );
      // managing access, or any other Counterparty Permission, is not reading it
      for (const other of ['counterparty.access.manage', 'counterparty.profile.read', 'counterparty.purchase.submit']) {
        expect(yield* decide(rows(other), { counterpartyId })).toBe('denied');
      }
      // no tie: another Counterparty
      expect(yield* decide(rows('counterparty.access.read'), { counterpartyId: 'counterparty-two' })).toBe('denied');
      // a Storefront grant is that Storefront only
      const storefrontGrant = rows('counterparty.access.read', 'storefront-one');
      expect(yield* decide(storefrontGrant, { counterpartyId, storefrontId: 'storefront-one' })).toBe('allowed');
      expect(yield* decide(storefrontGrant, { counterpartyId, storefrontId: 'storefront-two' })).toBe('denied');
      expect(yield* decide(storefrontGrant, { counterpartyId })).toBe('denied');
    }),
);
