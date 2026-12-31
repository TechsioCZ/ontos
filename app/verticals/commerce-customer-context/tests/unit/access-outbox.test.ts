import { commerceAuthSha256Live } from '../../src/portal-auth/sha256.ts';
import { expect, it } from 'effect-rstest';
import { Clock, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { TestClock } from 'effect/testing';
import { createActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import type { ActionCollector } from '../../../../packages/core-runtime/src/actions/collector.ts';
import { AccessPortalProjection } from '@app/core-runtime/access/portal';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { getActionHandler } from '@app/core-runtime/testing/actions';
import type { DomainEventContractMap } from '../../../../packages/core-runtime/src/actions/events.ts';
import {
  ContextAccess,
  PrincipalEligibility,
  trustVerifiedGatewayPrincipalContext,
  unavailablePrincipalEligibility,
} from '../../../../packages/core-runtime/src/index.ts';
import {
  CounterpartyAccessContractViolation,
  CounterpartyInvitationClaimAuthority,
  CounterpartyInvitationProofSealer,
  CounterpartyInvitationProofLifecycle,
  unavailableCounterpartyInvitationClaimAuthority,
  unavailableCounterpartyInvitationProofSealer,
  unavailableCounterpartyInvitationProofLifecycle,
} from '../../shared/domain/access-port.ts';
import {
  CounterpartyAccessAdministratorBootstrappedEventPayloadSchema,
  CounterpartyAccessGrantedEventPayloadSchema,
  CounterpartyAccessInvitationClaimedEventPayloadSchema,
  CounterpartyAccessInvitationCreatedEventPayloadSchema,
  CounterpartyAccessInvitationResentEventPayloadSchema,
  CounterpartyAccessInvitationRevokedEventPayloadSchema,
  CounterpartyAccessRevokedEventPayloadSchema,
} from '../../shared/domain/access-outbox-contract.ts';
import { bootstrapCounterpartyAccessAdministratorAction } from '../../src/actions/bootstrap-counterparty-access-administrator.action.ts';
import { claimCounterpartyAccessInvitationAction } from '../../src/actions/claim-counterparty-access-invitation.action.ts';
import { createCounterpartyAccessInvitationAction } from '../../src/actions/create-counterparty-access-invitation.action.ts';
import { grantCounterpartyCommerceAccessAction } from '../../src/actions/grant-counterparty-commerce-access.action.ts';
import { resendCounterpartyAccessInvitationAction } from '../../src/actions/resend-counterparty-access-invitation.action.ts';
import { revokeCounterpartyAccessInvitationAction } from '../../src/actions/revoke-counterparty-access-invitation.action.ts';
import { revokeCounterpartyCommerceAccessAction } from '../../src/actions/revoke-counterparty-commerce-access.action.ts';
import type { BootstrapCounterpartyAccessAdministratorResultSchema } from '../../shared/actions/bootstrap-counterparty-access-administrator.ts';
import type { GrantCounterpartyAccessInput } from '../../shared/domain/access-port.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const compositionRevision = 'a'.repeat(64);

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000002';
const actor = {
  principalId: '30000000-0000-4000-8000-000000000003',
  tenantId,
} as const;
const recipient = {
  principalId: '40000000-0000-4000-8000-000000000004',
  tenantId,
} as const;
const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: 'counterparty-1',
  resourceType: 'party.registry.counterparty',
  tenantId,
} as const;
const grantRef = {
  moduleId: 'commerce.customer-context',
  resourceId: 'grant-1',
  resourceType: 'commerce.customer-context.counterparty-commerce-access-grant',
  tenantId,
} as const;
const invitationRef = {
  moduleId: 'commerce.customer-context',
  resourceId: 'invitation-1',
  resourceType: 'commerce.customer-context.counterparty-access-invitation',
  tenantId,
} as const;
const scope = { kind: 'counterparty' } as const;
const grantedAt = '2026-09-09T10:00:00.000Z';
const expiresAt = '2026-09-10T10:00:00.000Z';
/** When the invitations of these tests are created: one day before they lapse, within the 7-day lifetime. */
const atInvitationCreation = Effect.provideServiceEffect(
  Clock.Clock,
  TestClock.make().pipe(Effect.tap((clock) => clock.setTime(Date.parse(grantedAt)))),
);
const actionInvocationId = '50000000-0000-4000-8000-000000000005';
const testCrypto = SecureRandom.make((size) => new Uint8Array(size));
const unusedAccessDependencies = Layer.mergeAll(
  Layer.succeed(ContextAccess, {
    legalEntities: () => Effect.succeed([]),
    modules: () => Effect.succeed([]),
    ownerPermissions: () => Effect.succeed([]),
    resources: () => Effect.succeed([]),
    tenants: () => Effect.succeed([]),
  }),
  Layer.succeed(PrincipalEligibility, unavailablePrincipalEligibility()),
  Layer.succeed(
    CounterpartyInvitationClaimAuthority,
    unavailableCounterpartyInvitationClaimAuthority('not used by the injected test service'),
  ),
  Layer.succeed(
    CounterpartyInvitationProofSealer,
    unavailableCounterpartyInvitationProofSealer('not used by the injected test service'),
  ),
  Layer.succeed(
    CounterpartyInvitationProofLifecycle,
    unavailableCounterpartyInvitationProofLifecycle('not used by the injected test service'),
  ),
  Layer.succeed(SecureRandom.SecureRandom, testCrypto),
  commerceAuthSha256Live,
  Layer.succeed(AccessPortalProjection, { project: () => Effect.die('A handler never reconciles the engine') }),
);

const expectSingleEvent = (
  material: {
    readonly domainEvents: readonly unknown[];
    readonly outboxMessages: readonly {
      readonly domainEventIndex: number;
      readonly message: { readonly topic: string };
    }[];
  },
  topic: string,
) => {
  expect(material.domainEvents).toHaveLength(1);
  expect(material.outboxMessages).toHaveLength(1);
  expect(material.outboxMessages[0]?.domainEventIndex).toBe(0);
  expect(material.outboxMessages[0]?.message.topic).toBe(topic);
};

const expectEnrolmentNotice = (
  material: {
    readonly domainEvents: readonly unknown[];
    readonly outboxMessages: readonly {
      readonly domainEventIndex: number;
      readonly message: { readonly payloadJson: unknown; readonly topic: string };
    }[];
  },
  topic: string,
) => {
  expect(material.domainEvents).toHaveLength(1);
  expect(material.outboxMessages.map(({ domainEventIndex, message }) => [domainEventIndex, message.topic])).toEqual([
    [0, topic],
    [0, 'commerce.customer-context.b2b-discovery-enrolment.changed'],
  ]);
  expect(material.outboxMessages[1]?.message.payloadJson).toEqual({ changed: true });
};

const commonGrantPayload = {
  catalogVersion: '1',
  counterpartyRef,
  grantRef,
  permission: 'counterparty.purchase.prepare',
  recipient,
  revision: 1,
  scope,
} as const;

const commonInvitationPayload = {
  catalogVersion: '1',
  counterpartyRef,
  invitationRef,
  revision: 1,
  scope,
} as const;

const invitation = {
  ...commonInvitationPayload,
  claimProofVersion: 'commerce-invitation-proof.v1',
  createdAt: grantedAt,
  deliveryMethod: 'VERIFIED_CONTACT_POINT',
  deliveryReference: '7c000000-0000-4000-8000-0000000000c1:1',
  expiresAt,
  grantProgress: [
    {
      permission: 'counterparty.purchase.prepare',
      state: 'PENDING_GRANT',
    },
  ],
  intendedPermissions: ['counterparty.purchase.prepare'],
  invitedBy: actor,
  reason: 'Onboard buyer',
  state: 'PENDING',
} as const;

interface NotDeliverableStop {
  readonly invitationId: string;
  readonly proofReference: string;
}

/** A contact-shaped binding is messageable: no stop may be recorded for it. */
const noMessageStop = () => Effect.die('a messageable invitation records no message stop');

const actionContext = <DomainEvents extends DomainEventContractMap, Services>(
  collector: ActionCollector<DomainEvents>,
  services: Services,
  principalId: string = actor.principalId,
) => ({
  actionInvocationId,
  addDomainEvent: collector.addDomainEvent,
  addOutboxMessage: collector.addOutboxMessage,
  compositionRevision,
  recordAuditEvidence: collector.recordAuditEvidence,
  recordDataAccess: collector.recordDataAccess,
  scope: trustVerifiedGatewayPrincipalContext(
    {
      authBindingId: '80000000-0000-4000-8000-000000000008',
      authContextRef: 'better-auth-api-key:access-outbox-contract',
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key' as const,
      correlationId: 'access-outbox-contract',
      legalEntityId,
      principalId,
      tenantId,
    },
    compositionRevision,
  ),
  services,
});

const accessActions = [
  grantCounterpartyCommerceAccessAction,
  revokeCounterpartyCommerceAccessAction,
  bootstrapCounterpartyAccessAdministratorAction,
  createCounterpartyAccessInvitationAction,
  resendCounterpartyAccessInvitationAction,
  revokeCounterpartyAccessInvitationAction,
  claimCounterpartyAccessInvitationAction,
] as const;

it('publishes exact, secret-safe access event contracts', () => {
  const eventContracts = [
    [CounterpartyAccessGrantedEventPayloadSchema, { ...commonGrantPayload, grantedAt, grantedBy: actor }],
    [CounterpartyAccessRevokedEventPayloadSchema, { ...commonGrantPayload, revokedAt: grantedAt, revokedBy: actor }],
    [
      CounterpartyAccessAdministratorBootstrappedEventPayloadSchema,
      {
        ...commonGrantPayload,
        bootstrappedAt: grantedAt,
        bootstrappedBy: actor,
        permission: 'counterparty.access.manage',
      },
    ],
    [
      CounterpartyAccessInvitationCreatedEventPayloadSchema,
      {
        ...commonInvitationPayload,
        createdAt: grantedAt,
        deliveryMethod: 'VERIFIED_CONTACT_POINT',
        deliveryReference: '7c000000-0000-4000-8000-0000000000c1:1',
        expiresAt,
        intendedPermissions: ['counterparty.purchase.prepare'],
        invitedBy: actor,
      },
    ],
    [
      CounterpartyAccessInvitationResentEventPayloadSchema,
      {
        ...commonInvitationPayload,
        deliveryMethod: 'VERIFIED_CONTACT_POINT',
        deliveryReference: '7c000000-0000-4000-8000-0000000000c1:1',
        expiresAt: '2026-09-10T10:00:00.000Z',
        resentBy: actor,
      },
    ],
    [CounterpartyAccessInvitationRevokedEventPayloadSchema, { ...commonInvitationPayload, revokedBy: actor }],
    [
      CounterpartyAccessInvitationClaimedEventPayloadSchema,
      {
        ...commonInvitationPayload,
        attestationReference: 'claim-attestation-ref-1',
        claimedBy: recipient,
        grantProgress: [
          {
            grantRef,
            permission: 'counterparty.purchase.prepare',
            state: 'ACTIVE',
          },
        ],
        intendedPermissions: ['counterparty.purchase.prepare'],
        verifiedAt: grantedAt,
      },
    ],
  ] as const;

  expect(eventContracts).toHaveLength(7);
  for (const [schema, payload] of eventContracts) {
    expect(Schema.is(schema)(payload)).toBe(true);
    for (const forbiddenKey of ['claimProofRef', 'claimProofReference', 'invitationSecret', 'invitationToken']) {
      expect(() =>
        Schema.decodeUnknownSync(schema, { onExcessProperty: 'error' })({
          ...payload,
          [forbiddenKey]: 'must-never-enter-an-event',
        }),
      ).toThrow();
    }
  }

  const topics = accessActions.flatMap(({ descriptor }) => Object.keys(descriptor.domainEvents));
  expect(new Set(topics)).toEqual(
    new Set([
      'commerce.customer-context.counterparty-access-granted.v1',
      'commerce.customer-context.counterparty-access-revoked.v1',
      'commerce.customer-context.counterparty-access-administrator-bootstrapped.v1',
      'commerce.customer-context.counterparty-access-invitation-created.v1',
      'commerce.customer-context.counterparty-access-invitation-resent.v1',
      'commerce.customer-context.counterparty-access-invitation-revoked.v1',
      'commerce.customer-context.counterparty-access-invitation-claimed.v1',
    ]),
  );
  expect(accessActions.every(({ descriptor }) => Object.keys(descriptor.domainEvents).length === 1)).toBe(true);
});

const outboxPermissions = (material: ReturnType<ReturnType<typeof createActionCollector>['snapshot']>) =>
  material.outboxMessages.map(
    ({ message }) =>
      Schema.decodeUnknownSync(Schema.Struct({ permission: Schema.String }))(message.payloadJson).permission,
  );

it.layer(unusedAccessDependencies)((suite) => {
  suite.effect('publishes the granted event only for a grant this Action applied', () =>
    Effect.gen(function* grantEventAttachment() {
      const payload = {
        counterpartyRef,
        permission: 'counterparty.purchase.prepare' as const,
        recipient,
        scope,
      };
      const grant = { ...commonGrantPayload, grantedAt, grantedBy: actor, state: 'ACTIVE' as const };
      const run = (
        outcome: 'APPLIED' | 'ALREADY_ACTIVE',
        permission: 'counterparty.purchase.prepare' | 'counterparty.profile.read' = 'counterparty.purchase.prepare',
      ) => {
        const collector = createActionCollector(
          grantCounterpartyCommerceAccessAction.descriptor.domainEvents,
          'commerce.customer-context',
          grantCounterpartyCommerceAccessAction.descriptor.accessEvidencePolicy,
          grantCounterpartyCommerceAccessAction.descriptor.auditEvidenceSchema,
        );
        return getActionHandler(grantCounterpartyCommerceAccessAction)(
          { ...payload, permission },
          actionContext(collector, { grant: () => Effect.succeed({ grant: { ...grant, permission }, outcome }) }),
        ).pipe(Effect.map(() => collector.snapshot()));
      };

      expectEnrolmentNotice(
        yield* run('APPLIED', 'counterparty.profile.read'),
        'commerce.customer-context.counterparty-access-granted.v1',
      );
      const material = yield* run('APPLIED');
      expectSingleEvent(material, 'commerce.customer-context.counterparty-access-granted.v1');
      expect(material.outboxMessages[0]?.message.payloadJson).toEqual({
        ...commonGrantPayload,
        grantedAt,
        grantedBy: actor,
      });

      const replay = yield* run('ALREADY_ACTIVE');
      expect(replay.domainEvents).toHaveLength(0);
      expect(replay.outboxMessages).toHaveLength(0);
    }),
  );

  type BootstrapOutcomes = Readonly<
    Partial<
      Record<
        GrantCounterpartyAccessInput['permission'],
        (typeof BootstrapCounterpartyAccessAdministratorResultSchema.Type)['outcome']
      >
    >
  >;

  const bootstrapGrantOf = (permission: GrantCounterpartyAccessInput['permission']) => ({
    ...commonGrantPayload,
    grantedAt,
    grantedBy: actor,
    grantRef: { ...grantRef, resourceId: `grant-${permission}` },
    permission,
    state: 'ACTIVE' as const,
  });

  /** The bootstrap Action over an owner port answering each permission of the group with its own scripted outcome. */
  const runBootstrap = (outcomes: BootstrapOutcomes) => {
    const asked: GrantCounterpartyAccessInput[] = [];
    const collector = createActionCollector(
      bootstrapCounterpartyAccessAdministratorAction.descriptor.domainEvents,
      'commerce.customer-context',
      bootstrapCounterpartyAccessAdministratorAction.descriptor.accessEvidencePolicy,
      bootstrapCounterpartyAccessAdministratorAction.descriptor.auditEvidenceSchema,
    );
    return getActionHandler(bootstrapCounterpartyAccessAdministratorAction)(
      { counterpartyRef, reason: 'Initial administrator', recipient },
      actionContext(collector, {
        bootstrap: (input: GrantCounterpartyAccessInput) => {
          asked.push(input);
          const outcome = outcomes[input.permission];
          if (outcome === undefined) {
            return Effect.die(`bootstrap asked for ${input.permission}`);
          }
          // Another administrator conflicts every grant, answered with that administrator's grant.
          const grant = bootstrapGrantOf(outcome === 'CONFLICT' ? 'counterparty.access.manage' : input.permission);
          return Effect.succeed({ grant, outcome });
        },
      }),
    ).pipe(Effect.map((result) => ({ asked, material: collector.snapshot(), result })));
  };

  suite.effect('bootstraps the whole access-administrator group and publishes an event for each grant it applied', () =>
    Effect.gen(function* bootstrapEventAttachment() {
      const fresh = yield* runBootstrap({
        'counterparty.access.manage': 'APPLIED',
        'counterparty.access.read': 'APPLIED',
      });
      // Both grants state the same recipient, Counterparty, Counterparty-wide scope, invocation and actor; only the
      // permission differs, so the second grant cannot drift from the first.
      const statement = {
        actionInvocationId,
        actor: { principalId: actor.principalId, tenantId },
        counterpartyRef,
        legalEntityId,
        reason: 'Initial administrator',
        recipient,
        scope: { kind: 'counterparty' },
      };
      expect(fresh.asked).toStrictEqual([
        { ...statement, permission: 'counterparty.access.read' },
        { ...statement, permission: 'counterparty.access.manage' },
      ]);
      expect(fresh.result).toEqual({ grant: bootstrapGrantOf('counterparty.access.manage'), outcome: 'APPLIED' });
      expect(outboxPermissions(fresh.material)).toEqual(['counterparty.access.read', 'counterparty.access.manage']);
      expect(fresh.material.domainEvents.map(({ eventType }) => eventType)).toEqual([
        'commerce.customer-context.counterparty-access-administrator-bootstrapped.v1',
        'commerce.customer-context.counterparty-access-administrator-bootstrapped.v1',
      ]);
      expect(fresh.material.outboxMessages[1]?.message.payloadJson).toEqual({
        ...commonGrantPayload,
        bootstrappedAt: grantedAt,
        bootstrappedBy: actor,
        grantRef: { ...grantRef, resourceId: 'grant-counterparty.access.manage' },
        permission: 'counterparty.access.manage',
      });
      expect(fresh.material.auditEvidence).toMatchObject({
        outcome: 'APPLIED',
        permissions: ['counterparty.access.read', 'counterparty.access.manage'],
      });

      // An administrator bootstrapped with manage alone gets the rest of the group when bootstrapped again.
      const completed = yield* runBootstrap({
        'counterparty.access.manage': 'ALREADY_ACTIVE',
        'counterparty.access.read': 'APPLIED',
      });
      expect(completed.result).toMatchObject({ outcome: 'APPLIED' });
      expect(outboxPermissions(completed.material)).toEqual(['counterparty.access.read']);

      const replay = yield* runBootstrap({
        'counterparty.access.manage': 'ALREADY_ACTIVE',
        'counterparty.access.read': 'ALREADY_ACTIVE',
      });
      expect(replay.result).toMatchObject({ outcome: 'ALREADY_ACTIVE' });
      expect(replay.material.domainEvents).toHaveLength(0);
      expect(replay.material.outboxMessages).toHaveLength(0);

      const conflict = yield* runBootstrap({
        'counterparty.access.manage': 'CONFLICT',
        'counterparty.access.read': 'CONFLICT',
      });
      expect(conflict.result).toEqual({ grant: bootstrapGrantOf('counterparty.access.manage'), outcome: 'CONFLICT' });
      expect(conflict.material.outboxMessages).toHaveLength(0);
    }),
  );

  suite.effect('rejects bootstrap from an authMethod-shaped context without trusted provenance', () =>
    Effect.gen(function* bootstrapProvenance() {
      const collector = createActionCollector(
        bootstrapCounterpartyAccessAdministratorAction.descriptor.domainEvents,
        'commerce.customer-context',
        bootstrapCounterpartyAccessAdministratorAction.descriptor.accessEvidencePolicy,
        bootstrapCounterpartyAccessAdministratorAction.descriptor.auditEvidenceSchema,
      );
      let bootstrapCalls = 0;
      const context = actionContext(collector, {
        bootstrap: () => {
          bootstrapCalls += 1;
          return Effect.die('bootstrap must not be reached');
        },
      });
      const failure = yield* Effect.flip(
        getActionHandler(bootstrapCounterpartyAccessAdministratorAction)(
          { counterpartyRef, reason: 'Initial administrator', recipient },
          { ...context, scope: { ...context.scope } },
        ),
      );

      expect(Schema.is(CounterpartyAccessContractViolation)(failure)).toBe(true);
      if (Schema.is(CounterpartyAccessContractViolation)(failure)) {
        expect(failure.code).toBe('bootstrap_required');
      }
      expect(bootstrapCalls).toBe(0);
    }),
  );

  suite.effect('publishes the revoked event only for a grant this Action revoked', () =>
    Effect.gen(function* revokeEventAttachment() {
      const payload = {
        counterpartyRef,
        grantRef,
        permission: 'counterparty.purchase.prepare' as const,
        recipient,
        scope,
      };
      const grant = {
        ...commonGrantPayload,
        grantedAt,
        grantedBy: actor,
        revision: 2,
        revokedAt: expiresAt,
        revokedBy: actor,
        state: 'REVOKED' as const,
      };
      const run = (
        outcome: 'REVOKED' | 'ALREADY_REVOKED',
        permission: 'counterparty.purchase.prepare' | 'counterparty.profile.read' = 'counterparty.purchase.prepare',
      ) => {
        const collector = createActionCollector(
          revokeCounterpartyCommerceAccessAction.descriptor.domainEvents,
          'commerce.customer-context',
          revokeCounterpartyCommerceAccessAction.descriptor.accessEvidencePolicy,
          revokeCounterpartyCommerceAccessAction.descriptor.auditEvidenceSchema,
        );
        return getActionHandler(revokeCounterpartyCommerceAccessAction)(
          { ...payload, permission },
          actionContext(collector, { revoke: () => Effect.succeed({ grant: { ...grant, permission }, outcome }) }),
        ).pipe(Effect.map(() => collector.snapshot()));
      };

      expectEnrolmentNotice(
        yield* run('REVOKED', 'counterparty.profile.read'),
        'commerce.customer-context.counterparty-access-revoked.v1',
      );
      const material = yield* run('REVOKED');
      expectSingleEvent(material, 'commerce.customer-context.counterparty-access-revoked.v1');
      expect(material.outboxMessages[0]?.message.payloadJson).toEqual({
        ...commonGrantPayload,
        revision: 2,
        revokedAt: expiresAt,
        revokedBy: actor,
      });

      const replay = yield* run('ALREADY_REVOKED');
      expect(replay.domainEvents).toHaveLength(0);
      expect(replay.outboxMessages).toHaveLength(0);
    }),
  );

  suite.effect('attaches invitation-created outbox only for a new invitation', () =>
    Effect.gen(function* invitationCreateAttachment() {
      const payload = {
        counterpartyRef,
        deliveryMethod: invitation.deliveryMethod,
        deliveryReference: invitation.deliveryReference,
        expiresAt,
        intendedPermissions: invitation.intendedPermissions,
        reason: invitation.reason,
        scope,
      };
      const run = (outcome: 'CREATED' | 'ALREADY_PENDING') => {
        const collector = createActionCollector(
          createCounterpartyAccessInvitationAction.descriptor.domainEvents,
          'commerce.customer-context',
          createCounterpartyAccessInvitationAction.descriptor.accessEvidencePolicy,
          createCounterpartyAccessInvitationAction.descriptor.auditEvidenceSchema,
        );
        return getActionHandler(createCounterpartyAccessInvitationAction)(
          payload,
          actionContext(collector, {
            create: () => Effect.succeed({ invitation, outcome }),
            recordMessageNotDeliverable: noMessageStop,
            requireReadableContact: () => Effect.succeed('COMPANY_TIE' as const),
          }),
        ).pipe(Effect.map(() => collector.snapshot()));
      };

      const material = yield* run('CREATED');
      expect(material.domainEvents).toHaveLength(1);
      expect(material.outboxMessages).toHaveLength(1);
      expect(material.outboxMessages[0]?.domainEventIndex).toBe(0);
      expect(material.outboxMessages[0]?.message.topic).toBe(
        'commerce.customer-context.counterparty-access-invitation-created.v1',
      );

      const replay = yield* run('ALREADY_PENDING');
      expect(replay.domainEvents).toHaveLength(0);
      expect(replay.outboxMessages).toHaveLength(0);
    }).pipe(atInvitationCreation, withStandInDatabaseClock),
  );

  suite.effect('attaches invitation-resent outbox only for an actual resend', () =>
    Effect.gen(function* invitationResendAttachment() {
      const payload = { counterpartyRef, expectedRevision: 1, invitationRef, scope };
      const run = (outcome: 'RESENT' | 'ALREADY_SENT') => {
        const collector = createActionCollector(
          resendCounterpartyAccessInvitationAction.descriptor.domainEvents,
          'commerce.customer-context',
          resendCounterpartyAccessInvitationAction.descriptor.accessEvidencePolicy,
          resendCounterpartyAccessInvitationAction.descriptor.auditEvidenceSchema,
        );
        return getActionHandler(resendCounterpartyAccessInvitationAction)(
          payload,
          actionContext(collector, {
            recordMessageNotDeliverable: noMessageStop,
            requireReadableContact: () => Effect.succeed('COMPANY_TIE' as const),
            resend: () => Effect.succeed({ invitation, outcome }),
          }),
        ).pipe(Effect.map(() => collector.snapshot()));
      };

      const material = yield* run('RESENT');
      expect(material.domainEvents).toHaveLength(1);
      expect(material.outboxMessages).toHaveLength(1);
      expect(material.outboxMessages[0]?.domainEventIndex).toBe(0);
      expect(material.outboxMessages[0]?.message.topic).toBe(
        'commerce.customer-context.counterparty-access-invitation-resent.v1',
      );

      const replay = yield* run('ALREADY_SENT');
      expect(replay.domainEvents).toHaveLength(0);
      expect(replay.outboxMessages).toHaveLength(0);
    }),
  );

  suite.effect(
    'accepts at Create and at Resend every binding #326 publishes and stops only the message of one without a contact (AD-2)',
    () =>
      Effect.gen(function* notMessageable() {
        const sealedProof = { issuedAt: grantedAt, proofReference: 'sealed-proof-ref-1' } as const;
        const collectorOf = <Action extends typeof createCounterpartyAccessInvitationAction>(action: Action) =>
          createActionCollector(
            action.descriptor.domainEvents,
            'commerce.customer-context',
            action.descriptor.accessEvidencePolicy,
            action.descriptor.auditEvidenceSchema,
            compositionRevision,
          );
        const noContact = [
          { deliveryMethod: 'VERIFIED_CONTACT_POINT', deliveryReference: 'contact-point-ref-1' },
          { deliveryMethod: 'VERIFIED_CONTACT_POINT', deliveryReference: '7c000000-0000-4000-8000-0000000000c1' },
          { deliveryMethod: 'VERIFIED_CONTACT_POINT', deliveryReference: '7c000000-0000-4000-8000-0000000000c1:0' },
          {
            deliveryMethod: 'APPROVED_RECIPIENT_DISCOVERY',
            deliveryReference: '7c000000-0000-4000-8000-0000000000c1:1',
          },
        ] as const;
        for (const delivery of noContact) {
          const asked: string[] = [];
          const stops: NotDeliverableStop[] = [];
          const collector = collectorOf(createCounterpartyAccessInvitationAction);
          const created = yield* getActionHandler(createCounterpartyAccessInvitationAction)(
            {
              counterpartyRef,
              ...delivery,
              expiresAt,
              intendedPermissions: ['counterparty.purchase.prepare'],
              reason: 'Onboard buyer',
              scope,
            },
            actionContext(collector, {
              create: (input: { readonly contactRule?: string | undefined }) => {
                asked.push(`create:${input.contactRule ?? 'none'}`);
                return Effect.succeed({
                  deliveryRequest: sealedProof,
                  invitation: { ...invitation, ...delivery },
                  outcome: 'CREATED' as const,
                });
              },
              recordMessageNotDeliverable: (stop: NotDeliverableStop) =>
                Effect.sync(() => {
                  stops.push(stop);
                }),
              requireReadableContact: () => {
                asked.push('contact');
                return Effect.succeed('COMPANY_TIE' as const);
              },
            }),
          );
          expect(created).toMatchObject({ outcome: 'CREATED' });
          // no contact to ask about: the inviter's own kind (staff here) is the rule recorded
          expect(asked).toStrictEqual(['create:PARTY_READ']);
          // the invitation is created as before D22: its created event is published, its D22 delivery message is not
          expect(collector.snapshot().outboxMessages.map(({ message }) => message.topic)).toStrictEqual([
            'commerce.customer-context.counterparty-access-invitation-created.v1',
          ]);
          expect(stops).toStrictEqual([
            { invitationId: invitation.invitationRef.resourceId, proofReference: sealedProof.proofReference },
          ]);
        }

        const stops: NotDeliverableStop[] = [];
        const collector = createActionCollector(
          resendCounterpartyAccessInvitationAction.descriptor.domainEvents,
          'commerce.customer-context',
          resendCounterpartyAccessInvitationAction.descriptor.accessEvidencePolicy,
          resendCounterpartyAccessInvitationAction.descriptor.auditEvidenceSchema,
          compositionRevision,
        );
        const resent = yield* getActionHandler(resendCounterpartyAccessInvitationAction)(
          { counterpartyRef, expectedRevision: 1, invitationRef, scope },
          actionContext(collector, {
            recordMessageNotDeliverable: (stop: NotDeliverableStop) =>
              Effect.sync(() => {
                stops.push(stop);
              }),
            requireReadableContact: () => Effect.die('a binding without a contact asks no contact rule'),
            resend: () =>
              Effect.succeed({
                deliveryRequest: sealedProof,
                invitation: {
                  ...invitation,
                  deliveryMethod: 'APPROVED_RECIPIENT_DISCOVERY' as const,
                  deliveryReference: 'discovery-ref-1',
                },
                outcome: 'RESENT' as const,
              }),
          }),
        );
        expect(resent).toMatchObject({ outcome: 'RESENT' });
        expect(collector.snapshot().outboxMessages.map(({ message }) => message.topic)).toStrictEqual([
          'commerce.customer-context.counterparty-access-invitation-resent.v1',
        ]);
        expect(stops).toStrictEqual([
          { invitationId: invitation.invitationRef.resourceId, proofReference: sealedProof.proofReference },
        ]);
      }).pipe(atInvitationCreation, withStandInDatabaseClock),
  );

  const deliveryRequest = { issuedAt: grantedAt, proofReference: 'sealed-proof-ref-1' } as const;

  suite.effect('writes nothing when the inviter may not read the delivery contact', () =>
    Effect.gen(function* unreadableContact() {
      const refusal = new CounterpartyAccessContractViolation({
        code: 'invitation_invalid',
        reason: 'FICTIONAL contact refusal',
      });
      const created: string[] = [];
      const createCollector = createActionCollector(
        createCounterpartyAccessInvitationAction.descriptor.domainEvents,
        'commerce.customer-context',
        createCounterpartyAccessInvitationAction.descriptor.accessEvidencePolicy,
        createCounterpartyAccessInvitationAction.descriptor.auditEvidenceSchema,
        compositionRevision,
      );
      const createFailure = yield* getActionHandler(createCounterpartyAccessInvitationAction)(
        {
          counterpartyRef,
          deliveryMethod: invitation.deliveryMethod,
          deliveryReference: invitation.deliveryReference,
          expiresAt,
          intendedPermissions: invitation.intendedPermissions,
          reason: invitation.reason,
          scope,
        },
        actionContext(createCollector, {
          create: () => {
            created.push('create');
            return Effect.succeed({ deliveryRequest, invitation, outcome: 'CREATED' as const });
          },
          recordMessageNotDeliverable: noMessageStop,
          requireReadableContact: () => Effect.fail(refusal),
        }),
      ).pipe(Effect.flip);
      const resendCollector = createActionCollector(
        resendCounterpartyAccessInvitationAction.descriptor.domainEvents,
        'commerce.customer-context',
        resendCounterpartyAccessInvitationAction.descriptor.accessEvidencePolicy,
        resendCounterpartyAccessInvitationAction.descriptor.auditEvidenceSchema,
        compositionRevision,
      );
      const resendFailure = yield* getActionHandler(resendCounterpartyAccessInvitationAction)(
        { counterpartyRef, expectedRevision: 1, invitationRef, scope },
        actionContext(resendCollector, {
          recordMessageNotDeliverable: noMessageStop,
          requireReadableContact: () => Effect.fail(refusal),
          resend: () => Effect.succeed({ deliveryRequest, invitation, outcome: 'RESENT' as const }),
        }),
      ).pipe(Effect.flip);

      expect([createFailure, resendFailure]).toStrictEqual([refusal, refusal]);
      // Create never reaches the owner; Resend fails with its rotation uncommitted, so Core rolls it back
      expect(created).toStrictEqual([]);
      for (const material of [createCollector.snapshot(), resendCollector.snapshot()]) {
        expect(material.outboxMessages).toHaveLength(0);
        expect(material.domainEvents).toHaveLength(0);
      }
    }).pipe(atInvitationCreation, withStandInDatabaseClock),
  );

  const deliveryTopic = 'commerce.customer-context.counterparty-invitation-delivery-requested.v1';
  /** The whole of what the delivery message says: references and times, no proof, address or Permission. */
  const deliveryReferences = {
    counterpartyRef,
    expiresAt,
    invitationRef,
    issueActionInvocationId: actionInvocationId,
    issuedAt: grantedAt,
    legalEntityId,
    proofReference: 'sealed-proof-ref-1',
  };

  suite.effect('publishes a reference-only delivery request with each newly sealed invitation proof', () =>
    Effect.gen(function* invitationDeliveryRequest() {
      const createCollector = createActionCollector(
        createCounterpartyAccessInvitationAction.descriptor.domainEvents,
        'commerce.customer-context',
        createCounterpartyAccessInvitationAction.descriptor.accessEvidencePolicy,
        createCounterpartyAccessInvitationAction.descriptor.auditEvidenceSchema,
        compositionRevision,
      );
      const created = yield* getActionHandler(createCounterpartyAccessInvitationAction)(
        {
          counterpartyRef,
          deliveryMethod: invitation.deliveryMethod,
          deliveryReference: invitation.deliveryReference,
          expiresAt,
          intendedPermissions: invitation.intendedPermissions,
          reason: invitation.reason,
          scope,
        },
        actionContext(createCollector, {
          create: () => Effect.succeed({ deliveryRequest, invitation, outcome: 'CREATED' as const }),
          recordMessageNotDeliverable: noMessageStop,
          requireReadableContact: () => Effect.succeed('COMPANY_TIE' as const),
        }),
      );
      const resendCollector = createActionCollector(
        resendCounterpartyAccessInvitationAction.descriptor.domainEvents,
        'commerce.customer-context',
        resendCounterpartyAccessInvitationAction.descriptor.accessEvidencePolicy,
        resendCounterpartyAccessInvitationAction.descriptor.auditEvidenceSchema,
        compositionRevision,
      );
      const resent = yield* getActionHandler(resendCounterpartyAccessInvitationAction)(
        { counterpartyRef, expectedRevision: 1, invitationRef, scope },
        actionContext(resendCollector, {
          recordMessageNotDeliverable: noMessageStop,
          requireReadableContact: () => Effect.succeed('COMPANY_TIE' as const),
          resend: () => Effect.succeed({ deliveryRequest, invitation, outcome: 'RESENT' as const }),
        }),
      );

      // the Action result carries no proof reference
      expect(created).toEqual({ invitation, outcome: 'CREATED' });
      expect(resent).toEqual({ invitation, outcome: 'RESENT' });
      for (const material of [createCollector.snapshot(), resendCollector.snapshot()]) {
        const delivery = material.outboxMessages.find(({ message }) => message.topic === deliveryTopic);
        expect(delivery?.message.payloadJson).toEqual(deliveryReferences);
        // no completion debt: the reference may wait within the invitation's validity and holds no release drain (T3-31)
        expect(delivery?.completion).toBeUndefined();
        expect(delivery?.domainEventIndex).toBe(0);
        expect(material.outboxMessages).toHaveLength(2);
      }
    }).pipe(atInvitationCreation, withStandInDatabaseClock),
  );

  suite.effect('attaches invitation-revoked outbox only for an actual revocation', () =>
    Effect.gen(function* invitationRevokeAttachment() {
      const payload = {
        counterpartyRef,
        expectedRevision: 1,
        invitationRef,
        reason: 'Access no longer needed',
        scope,
      };
      const revokedInvitation = { ...invitation, revision: 2, state: 'REVOKED' as const };
      const run = (outcome: 'REVOKED' | 'ALREADY_REVOKED') => {
        const collector = createActionCollector(
          revokeCounterpartyAccessInvitationAction.descriptor.domainEvents,
          'commerce.customer-context',
          revokeCounterpartyAccessInvitationAction.descriptor.accessEvidencePolicy,
          revokeCounterpartyAccessInvitationAction.descriptor.auditEvidenceSchema,
        );
        return getActionHandler(revokeCounterpartyAccessInvitationAction)(
          payload,
          actionContext(collector, {
            revoke: () => Effect.succeed({ invitation: revokedInvitation, outcome }),
          }),
        ).pipe(Effect.map(() => collector.snapshot()));
      };

      const material = yield* run('REVOKED');
      expect(material.domainEvents).toHaveLength(1);
      expect(material.outboxMessages).toHaveLength(1);
      expect(material.outboxMessages[0]?.domainEventIndex).toBe(0);
      expect(material.outboxMessages[0]?.message.topic).toBe(
        'commerce.customer-context.counterparty-access-invitation-revoked.v1',
      );

      const replay = yield* run('ALREADY_REVOKED');
      expect(replay.domainEvents).toHaveLength(0);
      expect(replay.outboxMessages).toHaveLength(0);
    }),
  );

  suite.effect('publishes the claimed event only for a claim this Action completed', () =>
    Effect.gen(function* invitationClaimAttachment() {
      const payload = {
        claimant: recipient,
        claimProofReference: 'proof-ref-1',
        counterpartyRef,
        expectedRevision: 1,
        invitationRef,
        scope,
      };
      const attestation = {
        attestationReference: 'claim-attestation-ref-1',
        claimant: recipient,
        counterpartyRef,
        invitationRef,
        inviterAuthority: {
          decision: 'ALLOWED' as const,
          inviter: actor,
          permission: 'counterparty.access.manage' as const,
          scope,
        },
        proofVersion: 'commerce-invitation-proof.v1' as const,
        state: 'VERIFIED_AND_CONSUMED' as const,
        verifiedAt: grantedAt,
      };
      const claimedInvitation = {
        ...invitation,
        claimant: recipient,
        grantProgress: [
          {
            grantRef,
            permission: 'counterparty.purchase.prepare' as const,
            state: 'ACTIVE' as const,
          },
        ],
        revision: 3,
        state: 'CLAIMED' as const,
      };
      const run = (
        claimed: boolean,
        permission: 'counterparty.purchase.prepare' | 'counterparty.profile.read' = 'counterparty.purchase.prepare',
      ) => {
        const claimResult = {
          ...claimedInvitation,
          grantProgress: claimedInvitation.grantProgress.map((progress) => ({ ...progress, permission })),
          intendedPermissions: [permission],
        };
        const collector = createActionCollector(
          claimCounterpartyAccessInvitationAction.descriptor.domainEvents,
          'commerce.customer-context',
          claimCounterpartyAccessInvitationAction.descriptor.accessEvidencePolicy,
          claimCounterpartyAccessInvitationAction.descriptor.auditEvidenceSchema,
        );
        return getActionHandler(claimCounterpartyAccessInvitationAction)(
          payload,
          actionContext(
            collector,
            {
              claim: () =>
                Effect.succeed(
                  claimed
                    ? { attestation, invitation: claimResult, outcome: 'CLAIMED' as const }
                    : { invitation: claimResult, outcome: 'ALREADY_CLAIMED' as const },
                ),
            },
            recipient.principalId,
          ),
        ).pipe(Effect.map(() => collector.snapshot()));
      };

      expectEnrolmentNotice(
        yield* run(true, 'counterparty.profile.read'),
        'commerce.customer-context.counterparty-access-invitation-claimed.v1',
      );
      const material = yield* run(true);
      expect(material.domainEvents).toHaveLength(1);
      expect(material.outboxMessages).toHaveLength(1);
      expect(material.outboxMessages[0]?.domainEventIndex).toBe(0);
      expect(material.outboxMessages[0]?.message.topic).toBe(
        'commerce.customer-context.counterparty-access-invitation-claimed.v1',
      );
      expect(material.outboxMessages[0]?.message.payloadJson).toEqual({
        ...commonInvitationPayload,
        attestationReference: 'claim-attestation-ref-1',
        claimedBy: recipient,
        grantProgress: claimedInvitation.grantProgress,
        intendedPermissions: claimedInvitation.intendedPermissions,
        revision: 3,
        verifiedAt: grantedAt,
      });

      const replay = yield* run(false);
      expect(replay.domainEvents).toHaveLength(0);
      expect(replay.outboxMessages).toHaveLength(0);
    }),
  );

  suite.effect('defers durable proof rejection until after the Action transaction commits', () =>
    Effect.gen(function* deferClaimRejection() {
      const collector = createActionCollector(
        claimCounterpartyAccessInvitationAction.descriptor.domainEvents,
        'commerce.customer-context',
        claimCounterpartyAccessInvitationAction.descriptor.accessEvidencePolicy,
        claimCounterpartyAccessInvitationAction.descriptor.auditEvidenceSchema,
      );
      const committedRejection = yield* getActionHandler(claimCounterpartyAccessInvitationAction)(
        {
          claimant: recipient,
          claimProofReference: 'proof-ref-1',
          counterpartyRef,
          expectedRevision: 1,
          invitationRef,
          scope,
        },
        actionContext(
          collector,
          {
            claim: () =>
              Effect.succeed({
                invitation,
                outcome: 'REJECTED' as const,
                rejection: 'INVALID_PROOF' as const,
              }),
          },
          recipient.principalId,
        ),
      );

      expect(Schema.is(claimCounterpartyAccessInvitationAction.descriptor.resultSchema)(committedRejection)).toBe(
        false,
      );
      const snapshot = collector.snapshot();
      expect(snapshot.auditEvidence).toBeDefined();
      expect(snapshot.dataAccessEvents).toHaveLength(1);
      expect(snapshot.domainEvents).toHaveLength(0);
      expect(snapshot.outboxMessages).toHaveLength(0);
    }),
  );
});
