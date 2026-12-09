import { ScopedRoutineInvocationError, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Array as EffectArray, Effect, Match, Option, Order, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CustomerGroupMeaningKeySchema } from '../../shared/domain/group-contract.ts';
import { CustomerGroupPersistenceUnavailable } from '../../shared/domain/group-errors.ts';
import { CustomerGroupMembershipRefSchema } from '../../shared/resources/customer-group-membership.ts';
import { CustomerGroupRefSchema } from '../../shared/resources/customer-group.ts';
import {
  customerGroupPersistenceForTransaction,
  customerGroupRoutineAllowlist,
} from '../../src/persistence/group-persistence.ts';
import type { CustomerGroupScopedRoutineInvoker } from '../../src/persistence/group-persistence.ts';
import type { ScopedRoutineDefinition } from '@app/core-runtime';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const groupId = '30000000-0000-4000-8000-000000000001';
const profileId = '40000000-0000-4000-8000-000000000001';
const membershipId = '50000000-0000-4000-8000-000000000001';
const principalId = '60000000-0000-4000-8000-000000000001';
const actionInvocationId = '70000000-0000-4000-8000-000000000001';
const recordedAt = '2026-09-09T10:00:00.000Z';

const groupRef = Schema.decodeUnknownSync(CustomerGroupRefSchema)({
  moduleId: 'commerce.customer-context',
  resourceId: groupId,
  resourceType: 'commerce.customer-context.customer-group',
  tenantId,
});
const profile = {
  profileKind: 'RETAIL' as const,
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: profileId,
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId,
  } as const,
};
const membershipRef = Schema.decodeUnknownSync(CustomerGroupMembershipRefSchema)({
  moduleId: 'commerce.customer-context',
  resourceId: membershipId,
  resourceType: 'commerce.customer-context.customer-group-membership',
  tenantId,
});
const meaningKey = Schema.decodeUnknownSync(CustomerGroupMeaningKeySchema)('dealer.relationship');
const mismatchedGroupRef = Schema.decodeUnknownSync(CustomerGroupRefSchema)({
  ...groupRef,
  tenantId: '10000000-0000-4000-8000-000000000099',
});
const definition = {
  changeKind: 'CREATED' as const,
  description: 'Independent dealers with an approved agreement.',
  membershipCriteria: 'A signed dealer agreement exists.',
  name: 'Dealers',
  purpose: 'Explainable dealer segmentation.',
  reason: 'Approved catalog definition',
  recordedAt,
  revision: 1,
};
const group = {
  businessCode: 'DEALERS',
  currentDefinition: definition,
  currentState: 'ACTIVE' as const,
  definitionHistory: [definition],
  groupRef,
  lifecycleHistory: [{ activeFrom: recordedAt, archivedAt: null, reason: definition.reason, recordedAt }],
  meaningKey,
  revision: 1,
};
const membership = {
  assignedAt: recordedAt,
  assignmentReason: 'Approved assignment',
  effectiveFrom: '2026-10-01T00:00:00.000Z',
  effectiveTo: null,
  groupRef,
  membershipRef,
  profile,
  removal: null,
  revision: 1,
  state: 'VALID' as const,
};

const trustedPrincipal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '80000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:group-persistence-test',
  authMethod: 'session',
  legalEntityId,
  principalId,
  tenantId,
});
const scope = {
  ...trustedPrincipal,
  correlationId: 'group-persistence-test',
  legalEntityId: Option.getOrThrow(Option.fromUndefinedOr(trustedPrincipal.legalEntityId)),
};

it('declares immutable exact group routine allowlist entries with Core-injected scope first', () => {
  expect(
    EffectArray.sort(
      customerGroupRoutineAllowlist.map(({ name }) => name),
      Order.String,
    ),
  ).toEqual([
    'apply_customer_group_definition_source',
    'archive_customer_group',
    'assign_customer_group_membership',
    'create_customer_group',
    'reactivate_customer_group',
    'read_counterparty_customer_group_memberships',
    'read_customer_group',
    'read_customer_group_definition_source',
    'read_customer_group_history',
    'read_customer_group_members',
    'read_effective_customer_group_memberships',
    'remove_customer_group_membership',
    'update_customer_group',
  ]);
  for (const routine of customerGroupRoutineAllowlist) {
    expect(Object.isFrozen(routine)).toBe(true);
    expect(routine.parameters[0]).toEqual({ source: 'tenantId', type: 'uuid' });
    expect(routine.parameters[1]).toEqual({ source: 'legalEntityId', type: 'uuid' });
  }
});

it.effect('forwards exact actor and Action invocation attribution to create', () =>
  Effect.gen(function* createGroup() {
    let capturedValues: readonly unknown[] = [];
    // SAFETY: This test double exercises only createRoutine and returns its exact decoded row.
    const transaction = {
      invoke: (_routine: ScopedRoutineDefinition, values: readonly unknown[]) => {
        capturedValues = values;
        return Effect.succeed([
          {
            actual_revision: 1,
            changed: true,
            group_json: group,
            outcome: 'CREATED',
          },
        ]);
      },
    } as CustomerGroupScopedRoutineInvoker;
    const persistence = customerGroupPersistenceForTransaction(transaction, scope);
    const outcome = yield* persistence.create({
      actionInvocationId,
      businessCode: 'DEALERS',
      description: definition.description,
      legalEntityId,
      meaningKey,
      membershipCriteria: definition.membershipCriteria,
      name: definition.name,
      principalId,
      purpose: definition.purpose,
      reason: definition.reason,
      recordedAt,
      tenantId,
    });
    expect(
      Match.value(outcome).pipe(
        Match.tag('created', () => true),
        Match.orElse(() => false),
      ),
    ).toBe(true);
    expect(capturedValues.slice(-2)).toEqual([principalId, actionInvocationId]);
  }),
);

it.effect('maps assignment, removal, and deterministic history documents without inventing scope', () =>
  Effect.gen(function* membershipPersistence() {
    const rows = [
      {
        changed: true,
        membership_json: membership,
        outcome: 'ASSIGNED',
        profile_state: null,
      },
      {
        changed: false,
        membership_json: membership,
        outcome: 'REMOVED',
        profile_state: null,
      },
      {
        group_json: group,
        items_json: [membership],
        next_cursor: membershipId,
        outcome: 'PRESENT',
      },
    ];
    let index = 0;
    const invokedValues: (readonly unknown[])[] = [];
    const transaction: CustomerGroupScopedRoutineInvoker = {
      invoke: (routine, values) => {
        invokedValues.push(values);
        const row = rows[index] ?? rows[2];
        index += 1;
        return Schema.decodeUnknownEffect(Schema.Array(Schema.toType(routine.resultSchema)))([row]).pipe(Effect.orDie);
      },
    };
    const persistence = customerGroupPersistenceForTransaction(transaction, scope);
    const assigned = yield* persistence.assign({
      actionInvocationId,
      effectiveFrom: membership.effectiveFrom,
      effectiveTo: null,
      groupRef,
      legalEntityId,
      principalId,
      profile,
      reason: membership.assignmentReason,
      recordedAt,
      tenantId,
    });
    const removed = yield* persistence.remove({
      actionInvocationId,
      effectiveAt: '2026-11-01T00:00:00.000Z',
      groupRef,
      legalEntityId,
      membershipRef,
      principalId,
      profile,
      reason: 'Membership ended',
      recordedAt,
      tenantId,
    });
    const history = yield* persistence.history({
      asOf: null,
      cursor: null,
      groupRef,
      legalEntityId,
      limit: 50,
      tenantId,
    });
    expect(
      Match.value(assigned).pipe(
        Match.tag('assigned', () => true),
        Match.orElse(() => false),
      ),
    ).toBe(true);
    expect(
      Match.value(removed).pipe(
        Match.tag('removed', () => true),
        Match.orElse(() => false),
      ),
    ).toBe(true);
    expect(Option.getOrThrow(history).memberships).toEqual([membership]);
    expect(Option.getOrThrow(history).asOf).toBeNull();
    expect(Option.getOrThrow(history).nextCursor).toBe(membershipId);
    expect(invokedValues[2]).toEqual([groupId, null, null, 50]);
  }),
);

it.effect('refuses to treat a cursor-bearing effective membership read as a complete set', () =>
  Effect.gen(function* refusesPartialSet() {
    // SAFETY: This test supplies the scoped routine response for the one invoked read; all other routine methods are unreachable.
    const transaction = {
      invoke: () =>
        Effect.succeed([
          {
            group_json: null,
            items_json: [],
            next_cursor: membershipId,
            outcome: 'PRESENT',
          },
        ]),
    } as CustomerGroupScopedRoutineInvoker;
    const persistence = customerGroupPersistenceForTransaction(transaction, scope);
    const failure = yield* Effect.flip(
      persistence.effectiveMemberships({
        effectiveAt: '2026-11-01T00:00:00.000Z',
        legalEntityId,
        profile,
        tenantId,
      }),
    );
    expect(Schema.is(CustomerGroupPersistenceUnavailable)(failure)).toBe(true);
  }),
);

it.effect('reads counterparty memberships by business code and counterparty id', () =>
  Effect.gen(function* counterpartyMemberships() {
    let capturedValues: readonly unknown[] = [];
    const transaction: CustomerGroupScopedRoutineInvoker = {
      invoke: (routine, values) => {
        capturedValues = values;
        return Schema.decodeUnknownEffect(Schema.Array(Schema.toType(routine.resultSchema)))([
          { groups_json: [group], items_json: [{ counterpartyResourceId: 'counterparty-1', membership }] },
        ]).pipe(Effect.orDie);
      },
    };
    const persistence = customerGroupPersistenceForTransaction(transaction, scope);
    const result = yield* persistence.counterpartyMemberships({
      businessCodes: ['DEALERS'],
      counterpartyResourceIds: ['counterparty-1', 'counterparty-2'],
      effectiveAt: recordedAt,
      legalEntityId,
      tenantId,
    });
    expect(capturedValues).toEqual([['DEALERS'], ['counterparty-1', 'counterparty-2'], recordedAt]);
    expect(result.groups.map(({ businessCode }) => businessCode)).toEqual(['DEALERS']);
    expect(result.items).toEqual([{ counterpartyResourceId: 'counterparty-1', membership }]);
  }),
);

it.effect('fails closed before invocation when command scope disagrees with Core scope', () =>
  Effect.gen(function* mismatchedScope() {
    let invoked = false;
    // SAFETY: The mismatch must return before this deliberately unreachable generic test double.
    const transaction = {
      invoke: () => {
        invoked = true;
        return Effect.succeed([]);
      },
    } as CustomerGroupScopedRoutineInvoker;
    const persistence = customerGroupPersistenceForTransaction(transaction, scope);
    const error = yield* Effect.flip(
      persistence.detail({
        groupRef: mismatchedGroupRef,
        legalEntityId,
        tenantId,
      }),
    );
    expect(Schema.is(CustomerGroupPersistenceUnavailable)(error)).toBe(true);
    expect(invoked).toBe(false);
  }),
);

it.effect('rejects forged command actor attribution before routine invocation', () =>
  Effect.gen(function* forgedActor() {
    let invoked = false;
    // SAFETY: The actor mismatch must return before this deliberately unreachable generic test double.
    const transaction = {
      invoke: () => {
        invoked = true;
        return Effect.succeed([]);
      },
    } as CustomerGroupScopedRoutineInvoker;
    const persistence = customerGroupPersistenceForTransaction(transaction, scope);
    const error = yield* Effect.flip(
      persistence.create({
        actionInvocationId,
        businessCode: 'DEALERS',
        description: definition.description,
        legalEntityId,
        meaningKey,
        membershipCriteria: definition.membershipCriteria,
        name: definition.name,
        principalId: '60000000-0000-4000-8000-000000000099',
        purpose: definition.purpose,
        reason: definition.reason,
        recordedAt,
        tenantId,
      }),
    );
    expect(Schema.is(CustomerGroupPersistenceUnavailable)(error)).toBe(true);
    expect(invoked).toBe(false);
  }),
);

it.effect('sanitizes Core routine failures as the owner persistence error', () =>
  Effect.gen(function* routineFailure() {
    // SAFETY: This test double returns the exact Core routine failure for every invocation.
    const transaction = {
      invoke: () =>
        Effect.fail(
          new ScopedRoutineInvocationError({
            code: 'scoped_routine_invocation_failed',
            constraint: Option.none(),
            ownerModuleKey: 'commerce.customer-context',
            postgresCode: Option.none(),
            reason: 'private driver detail',
            routineKey: 'customer-group.read-detail',
          }),
        ),
    } as CustomerGroupScopedRoutineInvoker;
    const error = yield* Effect.flip(
      customerGroupPersistenceForTransaction(transaction, scope).detail({
        groupRef,
        legalEntityId,
        tenantId,
      }),
    );
    expect(Schema.is(CustomerGroupPersistenceUnavailable)(error)).toBe(true);
    expect(error.code).toBe('customer_group_persistence_unavailable');
    expect(error.reason).toContain('customer-group.read-detail');
    expect(error.reason).not.toContain('private driver detail');
  }),
);

it('accepts native SQL wire rows at the exact Core result-schema boundary', () => {
  const examples = new Map<string, object>([
    [
      'apply_customer_group_definition_source',
      { actual_revision: 1, changed: true, group_json: group, outcome: 'CREATED' },
    ],
    ['read_customer_group_definition_source', { outcome: 'FOUND', result: { _tag: 'ABSENT' } }],
    ['create_customer_group', { actual_revision: 1, changed: true, group_json: group, outcome: 'CREATED' }],
    [
      'archive_customer_group',
      { actual_revision: 2, cancelled_count: 0, changed: true, ended_count: 1, group_json: group, outcome: 'ARCHIVED' },
    ],
    [
      'assign_customer_group_membership',
      { changed: true, membership_json: membership, outcome: 'ASSIGNED', profile_state: null },
    ],
    [
      'read_effective_customer_group_memberships',
      { group_json: null, items_json: [membership], next_cursor: null, outcome: 'PRESENT' },
    ],
  ]);
  for (const routine of customerGroupRoutineAllowlist) {
    const row = examples.get(routine.name);
    if (row !== undefined) {
      expect(Schema.is(Schema.toType(routine.resultSchema))(row), routine.name).toBe(true);
    }
  }
});

it.effect('strictly decodes raw owner documents instead of accepting foreign fields', () =>
  Effect.gen(function* strictRawDocuments() {
    const malformed = [
      { ...group, injected: true },
      { ...group, revision: 0 },
    ];
    for (const document of malformed) {
      const transaction: CustomerGroupScopedRoutineInvoker = {
        invoke: (routine) =>
          Schema.decodeUnknownEffect(Schema.Array(Schema.toType(routine.resultSchema)))([
            { actual_revision: 1, changed: false, group_json: document, outcome: 'FOUND' },
          ]).pipe(Effect.orDie),
      };
      const failure = yield* Effect.flip(
        customerGroupPersistenceForTransaction(transaction, scope).detail({ groupRef, legalEntityId, tenantId }),
      );
      expect(Schema.is(CustomerGroupPersistenceUnavailable)(failure)).toBe(true);
    }
  }),
);

it.effect('round-trips native raw detail and membership page rows through Core wire validation', () =>
  Effect.gen(function* rawWireRoundTrip() {
    const transaction: CustomerGroupScopedRoutineInvoker = {
      invoke: (routine) =>
        Schema.decodeUnknownEffect(Schema.Array(Schema.toType(routine.resultSchema)))([
          routine.name === 'read_customer_group'
            ? { actual_revision: 1, changed: false, group_json: group, outcome: 'FOUND' }
            : { group_json: null, items_json: [membership], next_cursor: null, outcome: 'PRESENT' },
        ]).pipe(Effect.orDie),
    };
    const persistence = customerGroupPersistenceForTransaction(transaction, scope);
    expect(Option.getOrThrow(yield* persistence.detail({ groupRef, legalEntityId, tenantId }))).toEqual(group);
    const current = yield* persistence.effectiveMemberships({
      effectiveAt: membership.effectiveFrom,
      legalEntityId,
      profile,
      tenantId,
    });
    expect(Option.getOrThrow(current).items).toEqual([membership]);
  }),
);

it.effect('rejects malformed native membership documents after raw row validation', () =>
  Effect.gen(function* rejectsMalformedMembership() {
    const transaction: CustomerGroupScopedRoutineInvoker = {
      invoke: (routine) =>
        Schema.decodeUnknownEffect(Schema.Array(Schema.toType(routine.resultSchema)))([
          {
            changed: true,
            membership_json: { ...membership, unowned: true },
            outcome: 'ASSIGNED',
            profile_state: null,
          },
        ]).pipe(Effect.orDie),
    };
    const failure = yield* Effect.flip(
      customerGroupPersistenceForTransaction(transaction, scope).assign({
        actionInvocationId,
        effectiveFrom: membership.effectiveFrom,
        effectiveTo: null,
        groupRef,
        legalEntityId,
        principalId,
        profile,
        reason: membership.assignmentReason,
        recordedAt,
        tenantId,
      }),
    );
    expect(Schema.is(CustomerGroupPersistenceUnavailable)(failure)).toBe(true);
  }),
);
