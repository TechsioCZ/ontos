import {
  AcceptCounterpartyAccessInvitationViewRequestSchema,
  AcceptCounterpartyAccessInvitationViewSchema,
  CounterpartyAccessInvitationAcceptanceViewApi,
} from '@app/commerce-customer-context-contracts/counterparty-access-invitation-acceptance';
import {
  CounterpartyAccessInvitationActionViewApi,
  CounterpartyAccessInvitationDeliveryViewSchema,
  CounterpartyAccessInvitationReadViewApi,
  CreateCounterpartyAccessInvitationViewRequestSchema,
  CreateCounterpartyAccessInvitationViewSchema,
  ResendCounterpartyAccessInvitationViewRequestSchema,
  ReadCounterpartyAccessInvitationViewRequestSchema,
  ReadCounterpartyAccessInvitationViewSchema,
  ResendCounterpartyAccessInvitationViewSchema,
  RevokeCounterpartyAccessInvitationViewRequestSchema,
} from '@app/commerce-customer-context-contracts/counterparty-access-invitations';
import {
  GuestSessionActionViewApi,
  IssueGuestSessionViewRequestSchema,
  IssueGuestSessionViewSchema,
} from '@app/commerce-customer-context-contracts/guest-session';
import {
  ChangeRetailPaymentTermPreferenceViewSchema,
  ClearRetailPaymentTermPreferenceViewRequestSchema,
  RetailPaymentTermPreferenceActionViewApi,
  SetRetailPaymentTermPreferenceViewRequestSchema,
} from '@app/commerce-customer-context-contracts/retail-payment-term-preference';
import { Array as EffectArray, Effect, Order, Schema, SchemaAST, Struct } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ChangeRetailPaymentTermPreferencePayloadSchema,
  ChangeRetailPaymentTermPreferenceResultSchema,
} from '../../shared/actions/change-retail-payment-term-preference.ts';
import {
  CreateCounterpartyAccessInvitationPayloadSchema,
  CreateCounterpartyAccessInvitationResultSchema,
} from '../../shared/actions/create-counterparty-access-invitation.ts';
import {
  ResendCounterpartyAccessInvitationPayloadSchema,
  ResendCounterpartyAccessInvitationResultSchema,
} from '../../shared/actions/resend-counterparty-access-invitation.ts';
import {
  IssueGuestSessionPayloadSchema,
  IssueGuestSessionResultSchema,
} from '../../shared/actions/issue-guest-session.ts';
import {
  CounterpartyAccessInvitationReadRequestSchema,
  CounterpartyAccessInvitationReadResponseSchema,
} from '../../shared/apis/counterparty-access-invitation-read.ts';
import { CounterpartyAccessInvitationDeliveryStateSchema } from '../../shared/domain/invitation-contract.ts';
import { RevokeCounterpartyAccessInvitationPayloadSchema } from '../../shared/actions/revoke-counterparty-access-invitation.ts';
import {
  AcceptCounterpartyAccessInvitationPayloadSchema,
  AcceptCounterpartyAccessInvitationResultSchema,
} from '../../shared/invitation-acceptance/acceptance-api.ts';
import { commerceCustomerContextApi } from '../../shared/api.ts';

/*
 * The Storefront API edge forwards creating, resending and revoking a Counterparty invitation and setting or clearing a
 * Retail payment term preference,
 * and issuing a Guest session, through consumer views kept in `commerce-customer-context-contracts`. Each view must name the owner's own path, send
 * only what the owner accepts and declare every problem the owner can answer.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const counterpartyRef = ref('party.registry', 'party.registry.counterparty', '22222222-2222-4222-8222-222222222222');
const retailProfileRef = ref(
  'commerce.customer-context',
  'commerce.customer-context.retail-customer-profile',
  '33333333-3333-4333-8333-333333333333',
);
const paymentTermId = '55555555-5555-4555-8555-555555555555';
const invitationRef = ref(
  'commerce.customer-context',
  'commerce.customer-context.counterparty-access-invitation',
  '44444444-4444-4444-8444-444444444444',
);

/**
 * A view request is exactly what the edge sends, in its wire form (a secret travels as its plain value): the owner must
 * accept it without any member of its own.
 */
const acceptedByOwner = <View, Owner>(
  view: Schema.ConstraintDecoder<View>,
  owner: Schema.ConstraintDecoder<Owner>,
  request: Schema.Json,
) =>
  Schema.decodeUnknownEffect(view)(request, { onExcessProperty: 'error' }).pipe(
    Effect.andThen(Schema.decodeUnknownEffect(owner)(request, { onExcessProperty: 'error' })),
  );

const literalOf = (schema: Schema.Top, member: string): string => {
  const found = SchemaAST.isObjects(schema.ast)
    ? schema.ast.propertySignatures.find(({ name }) => name === member)?.type
    : undefined;
  return found !== undefined && SchemaAST.isLiteral(found) ? String(found.literal) : '';
};

/** Each declared problem as its tag and status, which is what a consumer decides by. */
const problemsOf = (errors: ReadonlySet<Schema.Top>): readonly string[] =>
  EffectArray.sort(
    [...errors].map((schema) => `${literalOf(schema, '_tag')}:${literalOf(schema, 'status')}`),
    Order.String,
  );

const viewGroups = {
  ...CounterpartyAccessInvitationAcceptanceViewApi.groups,
  ...CounterpartyAccessInvitationActionViewApi.groups,
  ...GuestSessionActionViewApi.groups,
  ...RetailPaymentTermPreferenceActionViewApi.groups,
};

it('publishes each change view on the owner path and declares every problem the owner endpoint declares', () => {
  const names = Struct.keys(viewGroups);
  expect(names).toHaveLength(6);
  for (const name of names) {
    const view = viewGroups[name].endpoints.execute;
    const owner = commerceCustomerContextApi.groups[name].endpoints.execute;
    expect([view.method, view.path], name).toStrictEqual([owner.method, owner.path]);
    expect(problemsOf(owner.error).length, name).toBeGreaterThanOrEqual(8);
    expect(problemsOf(view.error), name).toStrictEqual(problemsOf(owner.error));
  }
});

it.effect('sends each owner only change requests it accepts', () =>
  Effect.gen(function* ownerAcceptsViewRequests() {
    yield* acceptedByOwner(
      AcceptCounterpartyAccessInvitationViewRequestSchema,
      Schema.toCodecJson(AcceptCounterpartyAccessInvitationPayloadSchema),
      {
        claimProofReference: 'safe-proof-reference',
        invitationId: invitationRef.resourceId,
        invitationSecret: 'invitation-secret-value-0123456789',
      },
    );
    for (const scope of [{ kind: 'counterparty' }, { kind: 'storefront', storefrontKey: 'b2b-main' }]) {
      yield* acceptedByOwner(
        RevokeCounterpartyAccessInvitationViewRequestSchema,
        RevokeCounterpartyAccessInvitationPayloadSchema,
        { counterpartyRef, expectedRevision: 3, invitationRef, reason: 'storefront-customer-request', scope },
      );
      yield* acceptedByOwner(
        ResendCounterpartyAccessInvitationViewRequestSchema,
        ResendCounterpartyAccessInvitationPayloadSchema,
        { counterpartyRef, expectedRevision: 3, invitationRef, reason: 'storefront-customer-request', scope },
      );
      yield* acceptedByOwner(
        CreateCounterpartyAccessInvitationViewRequestSchema,
        CreateCounterpartyAccessInvitationPayloadSchema,
        {
          counterpartyRef,
          deliveryMethod: 'VERIFIED_CONTACT_POINT',
          deliveryReference: '55555555-5555-4555-8555-555555555555:2',
          expiresAt: '2026-12-15T10:00:00.000Z',
          intendedPermissions: ['counterparty.profile.read', 'counterparty.purchase.submit'],
          reason: 'storefront-customer-request',
          scope,
        },
      );
    }
    yield* acceptedByOwner(
      ClearRetailPaymentTermPreferenceViewRequestSchema,
      ChangeRetailPaymentTermPreferencePayloadSchema,
      {
        change: { _tag: 'CLEAR_PREFERENCE' },
        expectedRevision: 2,
        profileRef: retailProfileRef,
      },
    );
    yield* acceptedByOwner(
      SetRetailPaymentTermPreferenceViewRequestSchema,
      ChangeRetailPaymentTermPreferencePayloadSchema,
      {
        change: {
          _tag: 'SET_PREFERENCE',
          paymentTermRef: ref('payment.term-catalog', 'payment.term-catalog.payment-term', paymentTermId),
        },
        expectedRevision: 2,
        profileRef: retailProfileRef,
      },
    );
  }),
);

it.effect('reads the owner preference answer as the view states it', () =>
  Effect.gen(function* preferenceAnswer() {
    const owned = yield* Schema.decodeUnknownEffect(ChangeRetailPaymentTermPreferenceResultSchema)({
      changed: true,
      state: {
        entitlements: [],
        preferences: [
          {
            effectiveFrom: '2026-12-08T10:00:00.000Z',
            paymentTermRef: ref('payment.term-catalog', 'payment.term-catalog.payment-term', paymentTermId),
          },
        ],
        profileRef: retailProfileRef,
        revision: 3,
      },
    });
    const encoded = yield* Schema.encodeEffect(ChangeRetailPaymentTermPreferenceResultSchema)(owned);
    expect(yield* Schema.decodeUnknownEffect(ChangeRetailPaymentTermPreferenceViewSchema)(encoded)).toStrictEqual({
      changed: true,
      state: {
        preferences: [{ effectiveFrom: '2026-12-08T10:00:00.000Z', paymentTermRef: { resourceId: paymentTermId } }],
        revision: 3,
      },
    });
  }),
);

/** A pending invitation as the owner answers it, with everything the view must leave behind. */
const ownerInvitation = {
  catalogVersion: '1',
  claimProofVersion: 'commerce-invitation-proof.v1',
  counterpartyRef,
  createdAt: '2026-12-08T10:00:00.000Z',
  deliveryMethod: 'VERIFIED_CONTACT_POINT',
  deliveryReference: '55555555-5555-4555-8555-555555555555:2',
  expiresAt: '2026-12-15T10:00:00.000Z',
  grantProgress: [],
  intendedPermissions: ['counterparty.profile.read'],
  invitationRef,
  invitedBy: { principalId: '66666666-6666-4666-8666-666666666666', tenantId },
  reason: 'storefront-customer-request',
  revision: 2,
  scope: { kind: 'counterparty' },
  state: 'PENDING',
};

it.effect('reads the owner invitation answers as the view states them, without the delivery or the inviter', () =>
  Effect.gen(function* invitationAnswers() {
    const shown = {
      createdAt: ownerInvitation.createdAt,
      expiresAt: ownerInvitation.expiresAt,
      intendedPermissions: ownerInvitation.intendedPermissions,
      invitationRef: { resourceId: invitationRef.resourceId },
      revision: 2,
      scope: { kind: 'counterparty' },
      state: 'PENDING',
    };
    for (const [owner, view, outcome] of [
      [CreateCounterpartyAccessInvitationResultSchema, CreateCounterpartyAccessInvitationViewSchema, 'CREATED'],
      [ResendCounterpartyAccessInvitationResultSchema, ResendCounterpartyAccessInvitationViewSchema, 'RESENT'],
    ] as const) {
      const owned = yield* Schema.decodeUnknownEffect(owner)({ invitation: ownerInvitation, outcome });
      const encoded = yield* Schema.encodeEffect(owner)(owned);
      const read = yield* Schema.decodeUnknownEffect(view)(encoded);
      expect(read).toStrictEqual({ invitation: shown, outcome });
      expect(JSON.stringify(read)).not.toContain(ownerInvitation.deliveryReference);
      expect(JSON.stringify(read)).not.toContain(ownerInvitation.invitedBy.principalId);
    }
  }),
);

it.effect('issues a Guest session with nothing of the caller and reads the owner answer as the view states it', () =>
  Effect.gen(function* guestSessionAnswer() {
    yield* acceptedByOwner(IssueGuestSessionViewRequestSchema, IssueGuestSessionPayloadSchema, {});
    const answered = {
      expiresAt: '2026-12-11T10:00:00.000Z',
      guestSessionRef: 'ccc:guest-session:66666666-6666-4666-8666-666666666666',
      issuedAt: '2026-12-10T10:00:00.000Z',
      revision: 1,
    };
    const owned = yield* Schema.decodeUnknownEffect(IssueGuestSessionResultSchema)(answered);
    const encoded = yield* Schema.encodeEffect(IssueGuestSessionResultSchema)(owned);
    expect(yield* Schema.decodeUnknownEffect(IssueGuestSessionViewSchema)(encoded)).toStrictEqual(answered);
  }),
);

it.effect('reads the owner acceptance answer as the view states it', () =>
  Effect.gen(function* acceptanceAnswer() {
    for (const scope of [{ kind: 'counterparty' }, { kind: 'storefront', storefrontKey: 'b2b-main' }] as const) {
      const answered = {
        counterpartyId: counterpartyRef.resourceId,
        invitationId: invitationRef.resourceId,
        outcome: 'ACCEPTED',
        permissions: ['counterparty.access.read'],
        scope,
      };
      const owned = yield* Schema.decodeUnknownEffect(AcceptCounterpartyAccessInvitationResultSchema)(answered);
      const encoded = yield* Schema.encodeEffect(AcceptCounterpartyAccessInvitationResultSchema)(owned);
      expect(yield* Schema.decodeUnknownEffect(AcceptCounterpartyAccessInvitationViewSchema)(encoded)).toStrictEqual(
        answered,
      );
    }
  }),
);

it('publishes the invitation read view on the owner path and declares every problem the owner Read declares', () => {
  const view = CounterpartyAccessInvitationReadViewApi.groups.counterpartyAccessInvitationRead.endpoints.execute;
  const owner = commerceCustomerContextApi.groups.counterpartyAccessInvitationRead.endpoints.execute;
  expect([view.method, view.path]).toStrictEqual([owner.method, owner.path]);
  expect(problemsOf(owner.error)).toHaveLength(8);
  expect(problemsOf(view.error)).toStrictEqual(problemsOf(owner.error));
});

it.effect('sends the owner invitation Read only a request it accepts', () =>
  Effect.gen(function* ownerAcceptsReadRequest() {
    for (const scope of [{ kind: 'counterparty' }, { kind: 'storefront', storefrontKey: 'b2b-main' }]) {
      yield* acceptedByOwner(
        ReadCounterpartyAccessInvitationViewRequestSchema,
        CounterpartyAccessInvitationReadRequestSchema,
        { counterpartyRef, invitationRef, scope },
      );
    }
  }),
);

it.effect('states each delivery state the owner records and no other, never a final delivery', () =>
  Effect.sync(() => {
    expect(CounterpartyAccessInvitationDeliveryViewSchema.fields.state.literals).toStrictEqual(
      CounterpartyAccessInvitationDeliveryStateSchema.literals,
    );
    expect(CounterpartyAccessInvitationDeliveryViewSchema.fields.state.literals).not.toContain('DELIVERED');
  }),
);

it.effect(
  'reads the owner invitation answer as the view states it, with the delivery and nothing the owner keeps',
  () =>
    Effect.gen(function* readAnswer() {
      const shown = {
        createdAt: ownerInvitation.createdAt,
        expiresAt: ownerInvitation.expiresAt,
        intendedPermissions: ownerInvitation.intendedPermissions,
        invitationRef: { resourceId: invitationRef.resourceId },
        revision: 2,
        scope: { kind: 'counterparty' },
        state: 'PENDING',
      };
      for (const delivery of [
        { state: 'NOT_OBSERVED' },
        { observedAt: '2026-12-09T08:02:00.000Z', state: 'PROVIDER_ACCEPTED' },
        { observedAt: '2026-12-09T08:04:00.000Z', state: 'FAILED' },
      ] as const) {
        const owned = yield* Schema.decodeUnknownEffect(CounterpartyAccessInvitationReadResponseSchema)({
          delivery,
          invitation: ownerInvitation,
        });
        const encoded = yield* Schema.encodeEffect(CounterpartyAccessInvitationReadResponseSchema)(owned);
        const read = yield* Schema.decodeUnknownEffect(ReadCounterpartyAccessInvitationViewSchema)(encoded);
        expect(read).toStrictEqual({ delivery, invitation: shown });
        expect(JSON.stringify(read)).not.toContain(ownerInvitation.deliveryReference);
        expect(JSON.stringify(read)).not.toContain(ownerInvitation.invitedBy.principalId);
      }
    }),
);
