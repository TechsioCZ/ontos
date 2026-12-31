import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { CommunicationRequest } from '@app/communications-contracts/communication-request';
import { NodeCrypto } from '@effect/platform-node';
import { Layer, Effect, Option, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CommunicationDecisionUnavailable } from '../../shared/communication-intake-errors.ts';
import { TemplateLegalEntityIdSchema } from '../../shared/template-revision.ts';
import { communicationsOwnerPortsOver } from '../../src/composition/owner-ports.ts';
import { approvedMessageTypes } from '../../src/domain/catalog/approved-registry.ts';
import { CommunicationOutcome } from '../../src/domain/catalog/decision.ts';
import { CommunicationDecisionRequestSchema } from '../../src/domain/catalog/decision-request.ts';
import {
  INVITATION_COPY_APPROVAL,
  INVITATION_COPY_VERSION,
  invitationCopyReview,
  invitationDefaultCopy,
} from '../../src/domain/catalog/invitation-copy-draft.ts';
import { templateContractOf } from '../../src/domain/catalog/template-contract.ts';
import { CommunicationResourceRefSchema } from '../../src/domain/catalog/vocabulary.ts';
import type { ProtectedReleaseRequest } from '../../src/domain/handoff/protected-release.ts';
import { ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import { ProtectedReleaseUnavailable } from '../../src/domain/handoff/protected-release-errors.ts';
import { releaseStopOf } from '../../src/domain/handoff/release-checks.ts';
import { decideRequest } from '../../src/domain/intake/decide-request.ts';
import { decodeIntakeInput } from '../../src/domain/intake/intake-input.ts';
import { SourceOccurrenceAuthority } from '../../src/domain/intake/source-authority.ts';
import { SourceOccurrenceUnavailable } from '../../src/domain/intake/source-authority-errors.ts';
import { renderPinnedRevision } from '../../src/domain/language/handoff-render.ts';
import type { BoundEndpoint } from '../../src/domain/recipient/original-binding.ts';
import { OWNER_ASK_CONSUMERS } from '../../src/handoff/requirement-keys.ts';
import { invitationProtectedReleaseOver } from '../../src/integrations/counterparty-invitation-owner.ts';
import { actionOwnerCall, underOwnerCall, workerOwnerCall } from '../../src/integrations/owner-call.ts';
import { withSoleRecipientReading } from '../../src/integrations/owner-reading.ts';
import type { PortalAuthOwnerTransport } from '../../src/integrations/portal-auth-owner.ts';
import {
  activateRevision,
  prepareRevision,
  templateContentDigest,
} from '../../src/services/template-revision-domain.service.ts';
import {
  allowingPrivacy,
  INVITATION_FIXTURE,
  INVITATION_PRIVACY_REFERENCES,
  invitationCommunicationRequest,
  invitationOwnerDouble,
  releaseAnswerOf,
} from '../support/counterparty-invitation-owner-double.ts';
import type { InvitationOwnerState } from '../support/counterparty-invitation-owner-double.ts';
import { makeInMemoryResendPort } from '../support/in-memory-resend-port.ts';
import { makeInMemoryTemplatePort } from '../support/in-memory-template-port.ts';
import { baseIdentity, makeInMemoryLanguagePolicyPort, seedLanguages } from '../support/language-fixtures.ts';
import { adminOne, companyScope, fictionalDraft, identity } from '../support/template-fixtures.ts';
import { FIXTURE_TENANT_ID } from './support/catalog-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * #1405, #1665: the invitation message over the PRODUCTION owner ports. The invitation owner and Privacy are LABELLED
 * doubles on the wire of their published Reads; the catalog, the adapters, the decision and the release checks are the
 * production ones. Every value is FICTIONAL.
 */

const TYPE_ID = 'commerce.customer-context.counterparty-access-invitation';
const invitationType = approvedMessageTypes.find(({ typeId }) => typeId === TYPE_ID);

const ownerCall = actionOwnerCall({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '30000000-0000-4000-8000-000000000004',
    authContextRef: 'fixture:invitation-owner',
    authenticationNamespaceId: 'core.staff',
    authMethod: 'session',
    principalId: '30000000-0000-4000-8000-000000000003',
    tenantId: FIXTURE_TENANT_ID,
  }),
  correlationId: 'fixture:invitation-owner',
});

const invitationScope = companyScope(TemplateLegalEntityIdSchema.make(INVITATION_FIXTURE.legalEntityId));

/** The decision of one invitation request over the real production owner ports, as the intake Action runs it. */
const decide = (
  owner: ReturnType<typeof invitationOwnerDouble>,
  request: CommunicationRequest = invitationCommunicationRequest({
    privacy: INVITATION_PRIVACY_REFERENCES,
    tenantId: FIXTURE_TENANT_ID,
  }),
) =>
  Effect.gen(function* decideInvitation() {
    const portalAuthAsked: unknown[] = [];
    const portalAuth: PortalAuthOwnerTransport = (question) =>
      Effect.sync(() => {
        portalAuthAsked.push(question);
        return {};
      });
    const templates = makeInMemoryTemplatePort();
    yield* seedLanguages(templates.port, ['cs', 'en'], {
      ...baseIdentity,
      messageType: TYPE_ID,
      scope: invitationScope,
    });
    const plan = yield* decideRequest(request, {
      policies: makeInMemoryLanguagePolicyPort().port,
      resend: makeInMemoryResendPort().port,
      templates: templates.port,
    }).pipe(
      Effect.provideContext(
        yield* Layer.build(
          communicationsOwnerPortsOver({ invitation: owner.assessment, portalAuth, privacy: allowingPrivacy }),
        ),
      ),
      underOwnerCall(ownerCall),
      withSoleRecipientReading(request.originalRecipients),
    );
    // another module-mate type's owner is never asked about an invitation
    expect(portalAuthAsked).toEqual([]);
    return plan;
  });

const noMessageReasonOf = (plan: Effect.Success<ReturnType<typeof decide>>) =>
  CommunicationOutcome.$match(plan.decision.outcome, {
    Candidates: () => 'CANDIDATES',
    NoMessage: ({ reason }) => reason,
  });

it.layer(NodeCrypto.layer)('The invitation decision over the production owner ports (#1405 AC-01)', (suite) => {
  suite.effect('selects the original recipient, the approved type, Czech and its pin from one owner answer', () =>
    Effect.gen(function* decided() {
      const owner = invitationOwnerDouble();
      const plan = yield* decide(owner);
      expect(plan.intents).toHaveLength(1);
      const [intent] = plan.intents;
      expect(intent).toMatchObject({ purpose: TYPE_ID, role: 'invitee', status: 'PENDING_HANDOFF' });
      expect(intent?.binding.recipientRef.resourceId).toBe(INVITATION_FIXTURE.invitationId);
      expect(Option.getOrUndefined(intent?.endpoint ?? Option.none())).toMatchObject({
        channel: 'email',
        mask: INVITATION_FIXTURE.mask,
      });
      expect(Option.getOrUndefined(intent?.language ?? Option.none())).toMatchObject({ language: 'cs' });
      // ONE assessment answered both the source and the recipient gate, and it named the contact the request bound
      expect(owner.assessed).toEqual([
        {
          contactProofReference: INVITATION_FIXTURE.proofReference,
          counterpartyId: INVITATION_FIXTURE.counterpartyId,
          invitationId: INVITATION_FIXTURE.invitationId,
          issueActionInvocationId: INVITATION_FIXTURE.issueActionInvocationId,
          proofReference: INVITATION_FIXTURE.proofReference,
        },
      ]);
      // an intake never releases anything
      expect(owner.released).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect(
    'without Privacy references, as the source publishes it today, stops as an unresolved Privacy context',
    () =>
      Effect.gen(function* production() {
        const plan = yield* decide(
          invitationOwnerDouble(),
          invitationCommunicationRequest({ tenantId: FIXTURE_TENANT_ID }),
        );
        expect(plan.intents).toMatchObject([
          { reason: Option.some('PRIVACY_CONTEXT_AMBIGUOUS'), status: 'SUPPRESSED' },
        ]);
      }).pipe(withStandInDatabaseClock),
  );

  const STOPS = [
    ['REVOKED', 'SOURCE_REVOKED'],
    ['EXPIRED', 'SOURCE_EXPIRED'],
    ['CLAIMED', 'SOURCE_CONSUMED'],
    ['SUPERSEDED', 'SOURCE_SUPERSEDED'],
    ['AUTHORITY_LOST', 'SOURCE_NO_LONGER_VALID'],
    ['BINDING_MISMATCH', 'SOURCE_STATE_INELIGIBLE'],
    // AC-11: no name is invented or borrowed, and the stop says why
    ['COMPANY_NAME_MISSING', 'SOURCE_CONTENT_NOT_APPROVED'],
    // nothing is queued, so no delivery waits on configuration or on a Contact Point nobody can repair
    ['CLAIM_LINK_MISSING', 'SOURCE_CONTENT_NOT_APPROVED'],
    ['CONTACT_NOT_CURRENT', 'SOURCE_NO_LONGER_VALID'],
    ['CONTACT_NOT_TIED', 'SOURCE_NO_LONGER_VALID'],
  ] as const satisfies readonly (readonly [InvitationOwnerState, string])[];

  suite.effect.each(STOPS)('an owner answer %s creates no message and says %s', ([state, reason]) =>
    Effect.gen(function* stopped() {
      const plan = yield* decide(invitationOwnerDouble(state));
      expect(noMessageReasonOf(plan)).toBe(reason);
      expect(plan.intents).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect.each(['UNCONFIRMED', 'OUTAGE'] as const)(
    '%s decides nothing at all, so the same request is decided later and no invalidity is stored (#1664)',
    (state) =>
      Effect.gen(function* undecided() {
        const owner = invitationOwnerDouble(state);
        const failure = yield* Effect.flip(decide(owner));
        expect(Schema.is(CommunicationDecisionUnavailable)(failure)).toBe(true);
        owner.state = 'CURRENT';
        expect((yield* decide(owner)).intents.map(({ status }) => status)).toEqual(['PENDING_HANDOFF']);
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect.each([
    ['UNCONFIRMED', 'SOURCE_UNCONFIRMED'],
    ['OUTAGE', 'OWNER_UNAVAILABLE'],
  ] as const)(
    'the source read reports %s as %s, so history tells a not-yet-committed source from an outage',
    ([state, reason]) =>
      Effect.gen(function* sourceReason() {
        const request = invitationCommunicationRequest({
          privacy: INVITATION_PRIVACY_REFERENCES,
          tenantId: FIXTURE_TENANT_ID,
        });
        const { decisionRequest } = yield* decodeIntakeInput(request);
        const failure = yield* Effect.gen(function* readSource() {
          const authority = yield* SourceOccurrenceAuthority;
          return yield* authority.read(decisionRequest);
        }).pipe(
          Effect.provideContext(
            yield* Layer.build(
              communicationsOwnerPortsOver({
                invitation: invitationOwnerDouble(state).assessment,
                portalAuth: () => Effect.die('not asked'),
                privacy: allowingPrivacy,
              }),
            ),
          ),
          underOwnerCall(ownerCall),
          withSoleRecipientReading(request.originalRecipients),
          Effect.flip,
        );
        expect(failure).toEqual(new SourceOccurrenceUnavailable({ reason }));
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect('sends the request’s own contact to the owner, which refuses a contact of another proof', () =>
    Effect.gen(function* mismatch() {
      const owner = invitationOwnerDouble('BINDING_MISMATCH');
      yield* decide(
        owner,
        invitationCommunicationRequest({
          contactProofReference: '60000000-0000-4000-8000-0000000000ff',
          privacy: INVITATION_PRIVACY_REFERENCES,
          tenantId: FIXTURE_TENANT_ID,
        }),
      );
      expect(owner.assessed[0]).toMatchObject({
        contactProofReference: '60000000-0000-4000-8000-0000000000ff',
        proofReference: INVITATION_FIXTURE.proofReference,
      });
    }).pipe(withStandInDatabaseClock),
  );
});

const decodeRef = Schema.decodeUnknownSync(CommunicationResourceRefSchema);
const decodeOccurrence = Schema.decodeUnknownSync(CommunicationDecisionRequestSchema.fields.occurrence);
const typedRef = (resourceType: string, resourceId: string) =>
  decodeRef({ moduleId: 'commerce.customer-context', resourceId, resourceType });

const boundEndpoint: BoundEndpoint = {
  channel: 'email',
  contactRef: typedRef('commerce.customer-context.counterparty-invitation-endpoint', INVITATION_FIXTURE.proofReference),
  mask: INVITATION_FIXTURE.mask,
  snapshotRef: typedRef(
    'commerce.customer-context.counterparty-invitation-issue',
    INVITATION_FIXTURE.issueActionInvocationId,
  ),
};

const releaseRequest = (): ProtectedReleaseRequest => {
  const request = invitationCommunicationRequest({ tenantId: FIXTURE_TENANT_ID });
  const [recipient] = request.originalRecipients;
  if (invitationType === undefined || recipient === undefined) {
    throw new Error('the invitation type or its fixture is missing');
  }
  return {
    binding: { attemptId: 'attempt-1', intentId: 'intent-1', templateContentDigest: 'digest-1' },
    boundEndpoint,
    legalEntityId: INVITATION_FIXTURE.legalEntityId,
    occurrence: decodeOccurrence({ occurrenceId: INVITATION_FIXTURE.proofReference, revision: 1 }),
    ownerSlots: ['invitation_link'],
    ownerValueNames: ['inviting_company_name'],
    purpose: invitationType.purpose,
    recipientRef: typedRef(
      'commerce.customer-context.counterparty-invitation-recipient',
      INVITATION_FIXTURE.invitationId,
    ),
    recipientScope: recipient.scope,
    sourceModule: invitationType.sourceOwner,
    tenantId: FIXTURE_TENANT_ID,
    typeId: invitationType.typeId,
  };
};

const handoffCall = workerOwnerCall(
  {
    attemptNumber: 1,
    claimId: 'claim-1',
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: 'communications.core',
    deliveryId: 'delivery-1',
    domainEventId: 'event-1',
    legalEntityScope: 'forbidden',
    messageId: 'message-1',
    producerModuleKey: 'communications.core',
    tenantId: FIXTURE_TENANT_ID,
    tenantSequenceNo: 1n,
    topic: 'communications.core.message-handoff-requested.v1',
    workerKey: 'communications.core.prepare-message-handoff',
  },
  OWNER_ASK_CONSUMERS.PREPARE_HANDOFF,
);

const release = (
  transport: Parameters<typeof invitationProtectedReleaseOver>[1],
  request = releaseRequest(),
  call = handoffCall,
) =>
  invitationProtectedReleaseOver({ checkTimeout: '5 seconds' }, transport).release(request).pipe(underOwnerCall(call));

const stopOf = (released: Effect.Success<ReturnType<typeof release>>) =>
  ProtectedReleaseAnswer.$is('Released')(released)
    ? releaseStopOf(released, {
        asked: releaseRequest(),
        boundEndpoint,
        originalContact: {
          contactRef: boundEndpoint.contactRef,
          evidence: { kind: 'HISTORICAL_SNAPSHOT', snapshotRef: boundEndpoint.snapshotRef ?? boundEndpoint.contactRef },
        },
        storedMask: INVITATION_FIXTURE.mask,
      })
    : 'REFUSED';

describe('The invitation protected release adapter (#1405 AC-04/AC-05, #1665)', () => {
  it.effect('asks for exactly the attempt and takes the address, link and company name the owner released', () =>
    Effect.gen(function* released() {
      const owner = invitationOwnerDouble();
      const answer = yield* release(owner.release);
      expect(owner.released).toEqual([
        {
          binding: releaseRequest().binding,
          contactProofReference: INVITATION_FIXTURE.proofReference,
          counterpartyId: INVITATION_FIXTURE.counterpartyId,
          invitationId: INVITATION_FIXTURE.invitationId,
          issueActionInvocationId: INVITATION_FIXTURE.issueActionInvocationId,
          proofReference: INVITATION_FIXTURE.proofReference,
        },
      ]);
      expect(stopOf(answer)).toBeUndefined();
      if (!ProtectedReleaseAnswer.$is('Released')(answer)) {
        throw new Error('not released');
      }
      expect(Redacted.value(answer.endpoint.address)).toBe(INVITATION_FIXTURE.address);
      expect([...answer.ownerSlots].map(([name, value]) => [name, Redacted.value(value)])).toEqual([
        ['invitation_link', INVITATION_FIXTURE.link],
      ]);
      expect(Object.entries(answer.ownerValues).map(([name, value]) => [name, Redacted.value(value)])).toEqual([
        ['inviting_company_name', { kind: 'text', value: INVITATION_FIXTURE.companyName }],
      ]);
      // nothing of the release prints
      expect(JSON.stringify([...answer.ownerSlots, answer.endpoint, answer.ownerValues])).not.toContain(
        'FICTIONAL-PROOF',
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect.each([
    ['another invitation', { invitationId: '60000000-0000-4000-8000-0000000000ee' }, 'RECIPIENT_IDENTITY_CHANGED'],
    ['another proof', { proofReference: '60000000-0000-4000-8000-0000000000ee' }, 'ENDPOINT_IDENTITY_CHANGED'],
    [
      'another attempt',
      { binding: { attemptId: 'attempt-2', intentId: 'intent-1', templateContentDigest: 'digest-1' } },
      'PROTECTED_RELEASE_UNAVAILABLE',
    ],
  ] as const)('an answer that echoes %s is never used', ([, echo, cause]) =>
    Effect.gen(function* echoed() {
      const answer = yield* release((question) => Effect.succeed(releaseAnswerOf(question, echo)));
      expect(stopOf(answer)).toMatchObject({ cause });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect.each([
    ['REVOKED', 'SOURCE_REVOKED'],
    ['EXPIRED', 'SOURCE_EXPIRED'],
    ['CLAIMED', 'SOURCE_CONSUMED'],
    ['SUPERSEDED', 'SOURCE_SUPERSEDED'],
    ['AUTHORITY_LOST', 'SOURCE_NO_LONGER_VALID'],
    ['BINDING_MISMATCH', 'SOURCE_STATE_INELIGIBLE'],
  ] as const)('a refusal %s releases nothing and carries %s', ([state, reason]) =>
    Effect.gen(function* refused() {
      expect(yield* release(invitationOwnerDouble(state).release)).toEqual(ProtectedReleaseAnswer.Refused({ reason }));
    }).pipe(withStandInDatabaseClock),
  );

  it.effect.each([
    ['UNCONFIRMED', 'SOURCE_UNCONFIRMED'],
    ['OUTAGE', 'OWNER_UNAVAILABLE'],
  ] as const)('%s is unavailable, never a refusal, and keeps its own reason %s (T3-34)', ([state, reason]) =>
    Effect.gen(function* unavailable() {
      const failure = yield* Effect.flip(release(invitationOwnerDouble(state).release));
      expect(failure).toEqual(new ProtectedReleaseUnavailable({ reason }));
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('asks nothing outside the handoff delivery or for a slot the type does not declare', () =>
    Effect.gen(function* neverAsked() {
      const owner = invitationOwnerDouble();
      yield* Effect.flip(release(owner.release, releaseRequest(), ownerCall));
      yield* Effect.flip(release(owner.release, { ...releaseRequest(), ownerSlots: ['otp_code'] }));
      expect(owner.released).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );
});

it.layer(NodeCrypto.layer)(
  'The invitation seed copy is a draft that says only what PO 1B allows (#1405 AC-02)',
  (suite) => {
    suite.effect.each(invitationDefaultCopy.map((copy) => [copy.language, copy] as const))(
      '%s fits the approved type, can be activated only by an administrator and previews with invented values',
      ([language, copy]) =>
        Effect.gen(function* draft() {
          const content = {
            body: copy.body,
            optionalPlaceholders: [],
            requiredPlaceholders: copy.requiredPlaceholders,
            subject: copy.subject,
          };
          expect(yield* templateContentDigest(content)).toBe(copy.contentDigest);
          const memory = makeInMemoryTemplatePort();
          const { revision } = yield* prepareRevision(
            memory.port,
            fictionalDraft({ ...identity({ language, messageType: TYPE_ID }), ...content }),
            adminOne,
          );
          // a prepared draft is nothing in force
          expect(memory.state.activations).toEqual([]);
          yield* activateRevision(
            memory.port,
            { reason: 'FICTIONAL approval', revisionId: revision.revisionId },
            adminOne,
          );
          if (invitationType === undefined) {
            throw new Error('the invitation type is not approved');
          }
          const rendered = renderPinnedRevision({
            contract: templateContractOf(invitationType),
            language,
            revision: { ...revision, ...content },
            values: { inviting_company_name: { kind: 'text', value: INVITATION_FIXTURE.companyName } },
          });
          const preview = JSON.stringify(rendered);
          expect(preview).toContain(INVITATION_FIXTURE.companyName);
          // the link is the owner's to fill, so no preview holds one
          expect(preview).not.toContain('https://');
          expect(`${copy.subject}\n${copy.body}`).not.toMatch(/permission|oprávněn|role|counterparty/iu);
        }).pipe(withStandInDatabaseClock),
    );

    it('pins the digests of the wording the owner approved on 9 December 2026: any reworded text fails until re-approved', () => {
      expect(INVITATION_COPY_VERSION).toBe(1);
      expect(INVITATION_COPY_APPROVAL).toEqual({
        approvedBy: 'product owner and invitation owner',
        approvedOn: '2026-12-09',
        state: 'APPROVED',
      });
      expect(invitationDefaultCopy.map((copy) => [copy.language, copy.contentDigest])).toEqual([
        ['cs', 'e40dce673d6178046bf01e4ce2851484d839e28fec61790e797e7793d2d81e4e'],
        ['en', '63bdfd5cd2a32f89fc248c1d5788e71554a693e195c24084f61eaf4262d1aa30'],
      ]);
    });

    it('the review marks every text approved by the owner and previews it with invented values only', () => {
      const review = invitationCopyReview();
      expect(review.match(/Approval: APPROVED by product owner and invitation owner on 2026-12-09/gu)).toHaveLength(2);
      expect(review).not.toContain('PENDING-APPROVER');
      expect(review).toContain('FICTIONAL Example Company');
      expect(review).toContain('https://example.invalid/invitation#FICTIONAL');
    });

    suite.effect('a revision that would put the intended Permissions in the message cannot be activated', () =>
      Effect.gen(function* permissions() {
        const memory = makeInMemoryTemplatePort();
        const [copy] = invitationDefaultCopy;
        const failure = yield* prepareRevision(
          memory.port,
          fictionalDraft({
            ...identity({ messageType: TYPE_ID }),
            body: `${copy?.body ?? ''}\n\n{{intended_permissions}}`,
            optionalPlaceholders: [],
            requiredPlaceholders: ['intended_permissions', 'invitation_link', 'inviting_company_name'],
            subject: copy?.subject ?? '',
          }),
          adminOne,
        ).pipe(
          Effect.flatMap(({ revision }) =>
            activateRevision(memory.port, { reason: 'FICTIONAL approval', revisionId: revision.revisionId }, adminOne),
          ),
          Effect.flip,
        );
        expect(memory.state.activations).toEqual([]);
        expect(failure).toBeDefined();
      }).pipe(withStandInDatabaseClock),
    );
  },
);
