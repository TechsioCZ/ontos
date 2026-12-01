import { randomUUID } from 'node:crypto';

import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  COMMERCE_PORTAL_AUTH_MFA_POLICY,
  COMMERCE_PORTAL_AUTH_POLICY,
  PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE,
  PORTAL_AUTH_EMAIL_FLOWS,
  PORTAL_AUTH_RECIPIENT_ROLE,
  PORTAL_AUTH_RESOURCE_TYPE,
  PortalAuthIssuanceRefSchema,
  portalAuthCommunicationPurposeOf,
  portalAuthOwnerRenderedSlotOf,
} from '@app/commerce-customer-context/testing/portal-auth-communications';
import {
  approvedMessageTypes,
  buildMessageTypeRegistry,
  CommunicationPurposeKeySchema,
  CommunicationRequestSchema,
  findMessageTypeByPurpose,
  makeRuntimeDatabase,
  makeSourceOwnerWorld,
  messagingAdapterDouble,
  nativeServices,
  PORTAL_AUTH_DEFAULT_COPY_APPROVAL,
  portalAuthDefaultCopy,
  recoveryPolicyOf,
  resendPolicyOf,
} from '@app/communications/testing/source-owner-world';
import { COUNTERPARTY_INVITATION_COMMUNICATION } from '../../packages/counterparty-invitation-contracts/src/counterparty-invitation-communication.ts';
import { counterpartyInvitationCommunicationRequest } from '../../verticals/commerce-customer-context/src/invitation-communications/communication-request.ts';
import {
  allowingPrivacy,
  INVITATION_PRIVACY_REFERENCES,
  invitationOwnerDouble,
} from '../../verticals/communications/tests/support/counterparty-invitation-owner-double.ts';
import { authWorld, flowOfPurpose, worldServices } from './support/auth-communications-world.spec.mts';
import { makeOtpRealm } from './support/auth-communications-realms.spec.mts';

/**
 * #1406: the two owners' strings are SEPARATE source files that must agree. Auth publishes its vocabulary; Communications
 * approves its types; this suite is where a drift between them fails CI. It also pins that language never moves an issuance's
 * lifetime (AC-03).
 */

describe('The Portal Auth vocabulary and the approved Communications catalog agree (#1406)', () => {
  it("every Auth flow has exactly one approved type, owned by Auth, with Auth's verdicts, role and contact source", () => {
    // the other approved type is the Counterparty invitation (#1405), which is not a Portal Auth flow
    expect(approvedMessageTypes.filter(({ purpose }) => purpose.includes('.portal-auth.'))).toHaveLength(
      PORTAL_AUTH_EMAIL_FLOWS.length,
    );
    for (const flow of PORTAL_AUTH_EMAIL_FLOWS) {
      const type = approvedMessageTypes.find(({ purpose }) => purpose === portalAuthCommunicationPurposeOf(flow));
      expect(type).toBeDefined();
      expect(flowOfPurpose(type?.purpose ?? '')).toBe(flow);
      expect(type?.sourceOwner).toBe(PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE);
      // Communications keeps no Auth state: only Auth's Current verdict is eligible and each stop verdict is its own reason
      expect(type?.eligibleSourceStates).toEqual(['communications.core.source-verdict.current']);
      expect(type?.ineligibleSourceStates?.map(({ reason }) => reason)).toEqual([
        'SOURCE_CONSUMED',
        'SOURCE_EXPIRED',
        'SOURCE_NOT_RESUMABLE',
        'SOURCE_REVOKED',
        'SOURCE_SUPERSEDED',
      ]);
      expect(type?.result.kind).toBe('MESSAGE_INTENTS');
      if (type?.result.kind === 'MESSAGE_INTENTS') {
        expect(type.result.slots).toHaveLength(1);
        expect(type.result.slots[0]).toMatchObject({
          cardinality: 'EXACTLY_ONE',
          recipientRole: PORTAL_AUTH_RECIPIENT_ROLE,
          source: {
            contactOwner: PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE,
            contactResourceType: PORTAL_AUTH_RESOURCE_TYPE.endpoint,
            evidenceKinds: ['HISTORICAL_SNAPSHOT'],
          },
        });
      }
      // Auth security meaning: required; no automatic recovery, no resend, no document (Auth owner approves none of them)
      expect(type?.requiredness).toBe('REQUIRED');
      expect(type === undefined ? undefined : recoveryPolicyOf(type)).toEqual({ kind: 'NONE' });
      expect(type === undefined ? undefined : resendPolicyOf(type)).toBe('NOT_ALLOWED');
      expect(type?.documents).toBeUndefined();
      expect(type?.privacyPurposeRefs).toEqual([portalAuthCommunicationPurposeOf(flow)]);
    }
    expect(new Set(PORTAL_AUTH_EMAIL_FLOWS.map(portalAuthOwnerRenderedSlotOf)).size).toBe(3);
    expect(Schema.is(CommunicationPurposeKeySchema)(portalAuthCommunicationPurposeOf('otp'))).toBe(true);
    const registry = Result.getOrThrow(buildMessageTypeRegistry(approvedMessageTypes));
    expect(
      Option.isSome(
        findMessageTypeByPurpose(
          registry,
          Schema.decodeSync(CommunicationPurposeKeySchema)(portalAuthCommunicationPurposeOf('otp')),
        ),
      ),
    ).toBe(true);
  });

  it("the seed copy of Communications names, per flow and language, the approved type of that flow and Auth's own owner-rendered slot, and is not approved by anybody yet", () => {
    expect(PORTAL_AUTH_DEFAULT_COPY_APPROVAL).toBe('PENDING-APPROVER');
    for (const flow of PORTAL_AUTH_EMAIL_FLOWS) {
      const type = approvedMessageTypes.find(({ purpose }) => purpose === portalAuthCommunicationPurposeOf(flow));
      const defaults = portalAuthDefaultCopy.filter((copy) => copy.flow === flow);
      expect(defaults.map(({ language }) => language)).toEqual(['cs', 'en']);
      for (const copy of defaults) {
        expect(copy.messageType).toBe(type?.typeId);
        expect(copy.ownerRenderedSlot).toBe(portalAuthOwnerRenderedSlotOf(flow));
        expect(copy.body.split(`{{${portalAuthOwnerRenderedSlotOf(flow)}}}`)).toHaveLength(2);
      }
    }
  });

  it.live(
    "[AC-03] the lifetime of an issuance is Auth's own policy and does not change with the language, the mode or the revision",
    () =>
      Effect.gen(function* lifetimeOfIssuance() {
        const policySeconds = {
          otp: COMMERCE_PORTAL_AUTH_MFA_POLICY.otpPeriodMinutes * 60,
          'reset-password': COMMERCE_PORTAL_AUTH_POLICY.password.resetTokenExpiresInSeconds,
          'verify-email': COMMERCE_PORTAL_AUTH_POLICY.emailVerification.expiresInSeconds,
        } as const;
        const measured: number[] = [];
        for (const [mode, trusted] of [
          ['B', 'cs'],
          ['A', 'en'],
          ['B', 'en'],
        ] as const) {
          const world = yield* authWorld({ mode, recipientLanguage: 'LABELLED_DOUBLE' });
          yield* world.setTrustedLanguage(trusted);
          const realm = yield* makeOtpRealm(world);
          const challenge = yield* realm.pendingChallenge;
          yield* Effect.promise(
            async () =>
              await realm.auth.api.sendTwoFactorOTP({ body: { trustDevice: false }, headers: challenge.headers }),
          );
          for (let attempt = 0; attempt < 200 && world.submissions.length === 0; attempt += 1) {
            yield* world.relay;
            yield* Effect.sleep(25);
          }
          const issuance = Option.getOrThrow(
            yield* world.handoff.issuanceOf(
              Schema.decodeSync(PortalAuthIssuanceRefSchema)(
                world.submissions[0]?.request.occurrence.occurrenceId ?? '',
              ),
            ),
          );
          measured.push(issuance.expiresAt.epochMilliseconds - issuance.issuedAt.epochMilliseconds);
        }
        // the request states the expiry Auth STORED (the plugin sets it just before the callback), so it is the policy lifetime less the
        // few milliseconds between the two instants: never a different lifetime, and independent of language, mode and revision
        for (const lifetime of measured) {
          expect(lifetime).toBeLessThanOrEqual(policySeconds.otp * 1000);
          expect(lifetime).toBeGreaterThan(policySeconds.otp * 1000 - 5000);
        }
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );
});

/** Portal Auth has no part in an invitation: asking it would be a dispatch error. */
const noPortalAuth = () => Effect.fail({ status: 503 });

describe('The invitation producer and the Communications invitation adapters agree (#1405)', () => {
  it.live(
    'the request Customer Context builds from its committed reference is decided and handed off about exactly that proof',
    () =>
      Effect.gen(function* composedInvitationRequest() {
        const database = yield* makeRuntimeDatabase();
        // LABELLED DOUBLES: the invitation owner's two Reads, Privacy and the Messaging Adapter; every value is FICTIONAL
        const owner = invitationOwnerDouble();
        const world = yield* makeSourceOwnerWorld(database, {
          languages: ['cs'],
          privacyOwner: allowingPrivacy,
          revisionOf: (type) =>
            type.typeId === COUNTERPARTY_INVITATION_COMMUNICATION.messageType
              ? Option.some({
                  body: '[FICTIONAL TEST COPY] {{inviting_company_name}} {{invitation_link}}',
                  requiredPlaceholders: ['invitation_link', 'inviting_company_name'],
                  subject: '[FICTIONAL TEST COPY] invitation',
                })
              : Option.none(),
          types: approvedMessageTypes,
        });
        const intake = world.intakeOnProduction({
          invitation: owner.assessment,
          invitationRelease: owner.release,
          portalAuth: noPortalAuth,
          portalAuthRelease: noPortalAuth,
        });
        // the proof delivery reference exactly as the invitation transaction publishes it
        const reference = {
          counterpartyRef: {
            moduleId: 'party.registry' as const,
            resourceId: randomUUID(),
            resourceType: 'party.registry.counterparty' as const,
            tenantId: world.tenantId,
          },
          expiresAt: '2099-01-01T00:00:00.000Z',
          invitationRef: {
            moduleId: 'commerce.customer-context' as const,
            resourceId: randomUUID(),
            resourceType: 'commerce.customer-context.counterparty-access-invitation' as const,
            tenantId: world.tenantId,
          },
          issueActionInvocationId: randomUUID(),
          issuedAt: '2026-11-19T09:00:00.000Z',
          legalEntityId: randomUUID(),
          proofReference: randomUUID(),
          storefrontId: 'fictional-storefront',
        };
        const produced = yield* counterpartyInvitationCommunicationRequest(reference).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(CommunicationRequestSchema)),
        );
        // the producer publishes no Privacy reference, so the test adds the labelled one to reach the handoff
        const [recipient] = produced.originalRecipients;
        const submitted = yield* intake.submit(
          { ...produced, originalRecipients: [{ ...recipient, privacy: INVITATION_PRIVACY_REFERENCES }] },
          COUNTERPARTY_INVITATION_COMMUNICATION.sourceModule,
        );
        const decision = submitted.result.outcome === 'DECIDED' ? submitted.result.decision : undefined;
        const [intent] = decision?.kind === 'MESSAGE_INTENTS' ? decision.intents : [];
        expect(intent?.status).toBe('PENDING_HANDOFF');
        const subject = {
          contactProofReference: reference.proofReference,
          counterpartyId: reference.counterpartyRef.resourceId,
          invitationId: reference.invitationRef.resourceId,
          issueActionInvocationId: reference.issueActionInvocationId,
          proofReference: reference.proofReference,
          storefrontId: reference.storefrontId,
        };
        expect(owner.assessed).toEqual([subject]);
        const adapter = messagingAdapterDouble();
        expect(yield* intake.step(adapter, intent?.intentId ?? '')).toMatchObject({ kind: 'HANDED_OFF' });
        expect(owner.released).toMatchObject([subject]);
        expect(adapter.calls).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
