import {
  CommunicationRecipientPrivacySchema,
  CommunicationRequestSchema,
} from '@app/communications-contracts/communication-request';
import type {
  CommunicationRecipientPrivacy,
  CommunicationRequest,
} from '@app/communications-contracts/communication-request';
import { COUNTERPARTY_INVITATION_COMMUNICATION as NAMES } from '@app/counterparty-invitation-contracts/counterparty-invitation-communication';
import type { CounterpartyInvitationRefusal } from '@app/counterparty-invitation-contracts/counterparty-invitation';
import { CounterpartyInvitationAssessmentResponseSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import type { CounterpartyInvitationAssessmentRequest } from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import { CounterpartyInvitationReleaseResponseSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import type {
  CounterpartyInvitationReleaseRequest,
  CounterpartyInvitationReleaseResponse,
} from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import { Effect, Schema } from 'effect';

import type {
  CounterpartyInvitationAssessmentTransport,
  CounterpartyInvitationReleaseTransport,
} from '../../src/integrations/counterparty-invitation-owner.ts';
import type { PrivacyOwnerTransport } from '../../src/integrations/privacy-eligibility-gate.ts';
import { FIXTURE_RESOLVED_SCOPE, sourceProcessingWireAnswer } from '../unit/support/privacy-fixtures.ts';

/**
 * LABELLED DOUBLE of the invitation owner (#326) at the wire of its two published Reads, and the Communication Request its
 * module commits for one proof. It proves how Communications asks and reads the owner, never that the owner answers so
 * (its answers are proven in Customer Context's own suites). Every value is FICTIONAL.
 */

export const INVITATION_FIXTURE = {
  address: 'invitee@example.test',
  companyName: 'FICTIONAL Inviting Company',
  counterpartyId: 'fictional-counterparty-1',
  invitationId: '60000000-0000-4000-8000-0000000000a1',
  issueActionInvocationId: '60000000-0000-4000-8000-0000000000a2',
  legalEntityId: '60000000-0000-4000-8000-0000000000a3',
  link: 'https://example.invalid/invitation#FICTIONAL-PROOF',
  mask: 'i***@example.test',
  proofReference: '60000000-0000-4000-8000-0000000000a4',
} as const;

/** FICTIONAL Privacy references: the invitation source publishes none in production, so there it stops before this. */
export const INVITATION_PRIVACY_REFERENCES = Schema.decodeSync(CommunicationRecipientPrivacySchema)({
  intendedUse: { ref: 'fictional-policy:invitation', version: 'fictional-r1' },
  subject: { bindingRef: '30000000-0000-4000-8000-0000000000b7', kind: 'PRIVACY_BINDING' },
});

type PrivacyQuestion = Extract<Parameters<PrivacyOwnerTransport>[0], { readonly kind: 'PRE_VERIFICATION' }>['request'];

/** What the double says Privacy decides: `INDETERMINATE` is its answer when the authority to decide is not Current. */
const PrivacyDoubleOutcomeSchema = Schema.Literals(['ALLOWED', 'INDETERMINATE', 'NOT_ALLOWED']);
type PrivacyDoubleOutcome = typeof PrivacyDoubleOutcomeSchema.Type;

interface PrivacyDoubleJudgement {
  outcome: PrivacyDoubleOutcome;
}

const privacyAnswerOf = (outcome: PrivacyDoubleOutcome, request: PrivacyQuestion) => {
  const { consumerModuleId: _consumer, intendedUse, ...facts } = request;
  const evaluatedAt = '2026-11-19T10:00:00.000Z';
  const evidence = {
    authoritativeReferences: [],
    evaluatedScope: { ...FIXTURE_RESOLVED_SCOPE, subjectRef: { resourceId: request.bindingRef } },
    outcome,
    policyRevisions: [{ policyRef: intendedUse.ref, revision: intendedUse.version }],
    reasonCodes: [`fixture_${outcome.toLowerCase()}`],
    trustedDecisionTime: evaluatedAt,
  };
  if (outcome === 'ALLOWED') {
    return { evaluatedAt, evidence, facts, intendedUse, outcome };
  }
  return outcome === 'NOT_ALLOWED'
    ? {
        eligibility: { evidence, facts, intendedUse, outcome },
        evaluatedAt,
        outcome: 'DENIED',
        reason: 'PROCESSING_NOT_ALLOWED',
      }
    : { evaluatedAt, outcome: 'DENIED', reason: 'AUTHORITY_NOT_CURRENT' };
};

/** A LABELLED Privacy double on the wire: it answers exactly the question it was asked, with its current outcome. */
export const privacyOwnerDouble = () => {
  const privacy: PrivacyDoubleJudgement = { outcome: 'ALLOWED' };
  const transport: PrivacyOwnerTransport = (question) =>
    Effect.sync(() =>
      question.kind === 'PRE_VERIFICATION'
        ? privacyAnswerOf(privacy.outcome, question.request)
        : sourceProcessingWireAnswer(question.request, 'fixture-privacy-subject', privacy.outcome),
    );
  return Object.assign(privacy, { transport });
};

export const allowingPrivacy: PrivacyOwnerTransport = privacyOwnerDouble().transport;

const ref = (resourceType: string, resourceId: string, moduleId: string = NAMES.sourceModule) => ({
  moduleId,
  resourceId,
  resourceType,
});

const decodeRequest = Schema.decodeUnknownSync(CommunicationRequestSchema, { onExcessProperty: 'error' });

/** The request of one proof, as the invitation module's source worker builds it. */
export const invitationCommunicationRequest = (input: {
  readonly contactProofReference?: string;
  readonly privacy?: CommunicationRecipientPrivacy;
  readonly proofReference?: string;
  readonly tenantId: string;
}): CommunicationRequest => {
  const proofReference = input.proofReference ?? INVITATION_FIXTURE.proofReference;
  const scope = {
    counterpartyRef: ref('party.registry.counterparty', INVITATION_FIXTURE.counterpartyId, 'party.registry'),
    legalEntityId: INVITATION_FIXTURE.legalEntityId,
    tenantId: input.tenantId,
  };
  const occurrence = { occurrenceId: proofReference, revision: 1 };
  const recipient = {
    originalContact: {
      contactRef: ref(NAMES.contactResourceType, input.contactProofReference ?? proofReference),
      evidence: {
        kind: 'HISTORICAL_SNAPSHOT',
        snapshotRef: ref(NAMES.issueResourceType, INVITATION_FIXTURE.issueActionInvocationId),
      },
    },
    recipientRef: ref(NAMES.recipientResourceType, INVITATION_FIXTURE.invitationId),
    role: NAMES.recipientRole,
    scope,
    validAt: '2026-11-19T09:00:00.000Z',
  };
  return decodeRequest({
    idempotency: { key: `commerce.customer-context.counterparty-invitation:${proofReference}` },
    occurrence,
    originalRecipients: [input.privacy === undefined ? recipient : { ...recipient, privacy: input.privacy }],
    purpose: NAMES.purpose,
    safeReferences: [
      {
        key: 'commerce.customer-context.counterparty-access-invitation',
        ref: ref('commerce.customer-context.counterparty-access-invitation', INVITATION_FIXTURE.invitationId),
      },
    ],
    schemaVersion: 1,
    scope,
    source: { moduleKey: NAMES.sourceModule },
  });
};

/** The echoes a case may make wrong. */
interface ReleaseEchoOverrides {
  readonly binding?: { readonly attemptId: string; readonly intentId: string; readonly templateContentDigest: string };
  readonly invitationId?: string;
  readonly proofReference?: string;
}

/** How the owner currently judges the proof; `OUTAGE` is an owner that does not answer. */
export type InvitationOwnerState =
  | CounterpartyInvitationRefusal
  | 'CLAIM_LINK_MISSING'
  | 'COMPANY_NAME_MISSING'
  | 'CURRENT'
  | 'OUTAGE'
  | 'UNCONFIRMED';

const decodeAssessmentResponse = Schema.decodeUnknownSync(CounterpartyInvitationAssessmentResponseSchema, {
  onExcessProperty: 'error',
});
const decodeReleaseResponse = Schema.decodeUnknownSync(CounterpartyInvitationReleaseResponseSchema, {
  onExcessProperty: 'error',
});

/** The owner's assessment in its wire form. */
const assessmentWireOf = (
  state: Exclude<InvitationOwnerState, 'OUTAGE'>,
  question: CounterpartyInvitationAssessmentRequest,
) => {
  if (state === 'UNCONFIRMED') {
    return { kind: 'UNCONFIRMED' };
  }
  if (state !== 'CURRENT' && state !== 'CLAIM_LINK_MISSING' && state !== 'COMPANY_NAME_MISSING') {
    return { kind: 'REFUSED', reason: state };
  }
  return {
    claimLinkTemplate: state === 'CLAIM_LINK_MISSING' ? 'MISSING' : 'CONFIGURED',
    endpointMask: INVITATION_FIXTURE.mask,
    expiresAt: '2026-12-31T00:00:00.000Z',
    invitationId: question.invitationId,
    invitingCompanyName:
      state === 'COMPANY_NAME_MISSING'
        ? { kind: 'MISSING' }
        : { kind: 'APPROVED', name: INVITATION_FIXTURE.companyName },
    kind: 'CURRENT',
    proofReference: question.proofReference,
  };
};

/** The release of one attempt as the owner publishes it, echoing the question unless a case overrides an echo. */
export const releaseAnswerOf = (
  question: CounterpartyInvitationReleaseRequest,
  overrides: ReleaseEchoOverrides = {},
): CounterpartyInvitationReleaseResponse =>
  decodeReleaseResponse({
    binding: question.binding,
    claimLink: INVITATION_FIXTURE.link,
    endpoint: INVITATION_FIXTURE.address,
    invitationId: question.invitationId,
    invitingCompanyName: INVITATION_FIXTURE.companyName,
    kind: 'RELEASED',
    proofReference: question.proofReference,
    ...overrides,
  });

interface InvitationOwnerJudgement {
  /** The state the release judges; none, the assessment's state. */
  releaseState: InvitationOwnerState | null;
  state: InvitationOwnerState;
}

/**
 * The owner double: one state it judges the proof by, changeable between questions (revoked, claimed, committed...), and
 * every question it was asked. Its release judges the same state the assessment does, as the real owner's does. Both
 * answer decoded from the wire form, as the generated clients hand them over.
 */
export const invitationOwnerDouble = (initial: InvitationOwnerState = 'CURRENT') => {
  const assessed: CounterpartyInvitationAssessmentRequest[] = [];
  const released: CounterpartyInvitationReleaseRequest[] = [];
  const owner: InvitationOwnerJudgement = { releaseState: null, state: initial };
  const assessment: CounterpartyInvitationAssessmentTransport = (question) =>
    Effect.suspend(() => {
      assessed.push(question);
      return owner.state === 'OUTAGE'
        ? Effect.fail({ status: 503 })
        : Effect.succeed(decodeAssessmentResponse(assessmentWireOf(owner.state, question)));
    });
  const release: CounterpartyInvitationReleaseTransport = (question) =>
    Effect.suspend(() => {
      released.push(question);
      const state = owner.releaseState ?? owner.state;
      if (state === 'CURRENT') {
        return Effect.succeed(releaseAnswerOf(question));
      }
      if (state === 'OUTAGE' || state === 'CLAIM_LINK_MISSING' || state === 'COMPANY_NAME_MISSING') {
        // the owner answers unavailable for a release it cannot complete
        return Effect.fail({ status: 503 });
      }
      return Effect.succeed(
        decodeReleaseResponse(state === 'UNCONFIRMED' ? { kind: 'UNCONFIRMED' } : { kind: 'REFUSED', reason: state }),
      );
    });
  return Object.assign(owner, { assessed, assessment, release, released });
};
