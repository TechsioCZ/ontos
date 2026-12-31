import { CommunicationRecipientPrivacySchema } from '@app/communications-contracts/communication-request';
import type { CommunicationRecipientPrivacy } from '@app/communications-contracts/communication-request';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { Layer, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { approvedMessageTypes } from '../../src/domain/catalog/approved-registry.ts';
import { CommunicationOutcome } from '../../src/domain/catalog/decision.ts';
import type { TransactionalMessageType } from '../../src/domain/catalog/message-type.ts';
import { decideRequest } from '../../src/domain/intake/decide-request.ts';
import { communicationsOwnerPortsOver } from '../../src/composition/owner-ports.ts';
import { actionOwnerCall, underOwnerCall } from '../../src/integrations/owner-call.ts';
import { withSoleRecipientReading } from '../../src/integrations/owner-reading.ts';
import type { PortalAuthOwnerTransport } from '../../src/integrations/portal-auth-owner.ts';
import type { PrivacyOwnerTransport } from '../../src/integrations/privacy-eligibility-gate.ts';
import { makeInMemoryResendPort } from '../support/in-memory-resend-port.ts';
import { makeInMemoryTemplatePort } from '../support/in-memory-template-port.ts';
import { communicationRequest } from '../support/intake-fixtures.ts';
import { baseIdentity, makeInMemoryLanguagePolicyPort, seedLanguages } from '../support/language-fixtures.ts';
import { FIXTURE_TENANT_ID } from './support/catalog-fixtures.ts';
import { FIXTURE_RESOLVED_SCOPE, sourceProcessingWireAnswer } from './support/privacy-fixtures.ts';
import { binding } from './support/recipient-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * T1-01 guard: a type registered `ACTIVE` with an `ACTIVE` onboarding must be decidable by the REAL production owner ports.
 * `communicationsOwnerPortsOver` is the production composition with only the TRANSPORTS to the owners supplied (the HTTP edge
 * of Auth and Privacy, SCRIPTED here: they prove how Communications asks and reads, not that an owner answers so). The catalog,
 * the recipient and source adapters, the Privacy gate and the language and scope ports are the production ones, and no
 * owner port is supplied by the test except where a case says so in its name.
 *
 * Every value is FICTIONAL.
 */

const AUTH = 'commerce.customer-context';
const ISSUANCE = 'pa-1';
const ACCOUNT = 'subject-1';

// the Portal Auth types; the invitation's own composition is proven in `counterparty-invitation-owner.test.ts`
const activeTypes = approvedMessageTypes.filter(
  ({ onboarding, purpose, status }) =>
    status === 'ACTIVE' && onboarding === 'ACTIVE' && purpose.includes('.portal-auth.'),
);

const ownerCall = actionOwnerCall({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '30000000-0000-4000-8000-000000000004',
    authContextRef: 'fixture:production-owner-ports',
    authenticationNamespaceId: 'core.staff',
    authMethod: 'session',
    principalId: '30000000-0000-4000-8000-000000000003',
    tenantId: FIXTURE_TENANT_ID,
  }),
  correlationId: 'fixture:production-owner-ports',
});

/** Auth's published answer while the issuance is Current for its account. */
const currentAnswer = (question: { readonly recipientSubjectId?: string }) => {
  const stated = { kind: 'FACTS', latestRevision: 1, verdict: { kind: 'CURRENT' } };
  return question.recipientSubjectId === undefined
    ? { ...stated, binding: { issuanceRef: ISSUANCE } }
    : {
        ...stated,
        binding: { issuanceRef: ISSUANCE, recipientSubjectId: question.recipientSubjectId },
        originalEndpoint: { kind: 'CURRENT', mask: 'h***@example.test' },
      };
};

const authBinding = () =>
  binding('account-holder', ACCOUNT, ISSUANCE, {
    contactOwner: AUTH,
    contactResourceType: `${AUTH}.portal-auth-endpoint`,
    evidence: {
      kind: 'HISTORICAL_SNAPSHOT',
      snapshotRef: { moduleId: AUTH, resourceId: ISSUANCE, resourceType: `${AUTH}.portal-auth-issuance` },
    },
  });

const BINDING = '30000000-0000-4000-8000-0000000000b7';

/** A labelled Privacy double ON THE WIRE: it allows exactly the question it was asked and echoes it. */
const allowing = (question: Parameters<PrivacyOwnerTransport>[0]) => {
  if (question.kind === 'SOURCE_PROCESSING') {
    return sourceProcessingWireAnswer(question.request, 'fixture-privacy-subject', 'ALLOWED');
  }
  const { request } = question;
  const { consumerModuleId: _consumer, intendedUse, ...facts } = request;
  return {
    evaluatedAt: '2026-11-19T10:00:00.000Z',
    evidence: {
      authoritativeReferences: [],
      evaluatedScope: { ...FIXTURE_RESOLVED_SCOPE, subjectRef: { resourceId: request.bindingRef } },
      outcome: 'ALLOWED',
      policyRevisions: [{ policyRef: intendedUse.ref, revision: intendedUse.version }],
      reasonCodes: ['fixture_allowed'],
      trustedDecisionTime: '2026-11-19T10:00:00.000Z',
    },
    facts,
    intendedUse,
    outcome: 'ALLOWED',
  };
};

interface SourceReferences {
  readonly privacy: CommunicationRecipientPrivacy;
  readonly respond: typeof allowing;
}

/** The REAL production ports over scripted transports, deciding one Portal Auth request of the given approved type. */
const decide = (type: TransactionalMessageType, references?: SourceReferences) =>
  Effect.gen(function* decideOnProduction() {
    const authAsked: unknown[] = [];
    const privacyAsked: unknown[] = [];
    const portalAuth: PortalAuthOwnerTransport = (question) =>
      Effect.sync(() => {
        authAsked.push(question);
        return currentAnswer(question);
      });
    const privacy: PrivacyOwnerTransport = (question) =>
      Effect.sync(() => {
        privacyAsked.push(question);
      }).pipe(
        Effect.andThen(
          references === undefined
            ? Effect.fail(new Error('a scripted Privacy transport answers nothing'))
            : Effect.sync(() => references.respond(question)),
        ),
      );
    const templates = makeInMemoryTemplatePort();
    yield* seedLanguages(templates.port, ['cs', 'en'], { ...baseIdentity, messageType: type.typeId });
    const bare = communicationRequest({
      bindings: [authBinding()],
      occurrenceId: ISSUANCE,
      purpose: type.purpose,
      sourceModule: type.sourceOwner,
    });
    const [account] = bare.originalRecipients;
    const request =
      references === undefined
        ? bare
        : { ...bare, originalRecipients: [{ ...account, privacy: references.privacy }] as const };
    const plan = yield* decideRequest(request, {
      policies: makeInMemoryLanguagePolicyPort().port,
      resend: makeInMemoryResendPort().port,
      templates: templates.port,
    }).pipe(
      Effect.provideContext(yield* Layer.build(communicationsOwnerPortsOver({ portalAuth, privacy }))),
      underOwnerCall(ownerCall),
      // exactly as the intake Action runs the decision: one reading about the recipient the request names
      withSoleRecipientReading(request.originalRecipients),
    );
    return { authAsked, plan, privacyAsked };
  });

it.layer(NodeCrypto.layer)('An ACTIVE type is decided by the real production owner ports (T1-01)', (suite) => {
  it('the production catalog registers the three Portal Auth types as ACTIVE, so this guard has types to prove', () => {
    expect(activeTypes.map(({ sourceOwner }) => sourceOwner)).toEqual([AUTH, AUTH, AUTH]);
  });

  suite.effect.each(activeTypes.map((type) => [type.typeId, type] as const))(
    '%s is decided, never left undecided for want of an owner adapter, and stops at the unresolved Privacy context',
    ([, type]) =>
      Effect.gen(function* decidedByProduction() {
        const { authAsked, plan, privacyAsked } = yield* decide(type);
        // a durable decision with one concrete message for the account holder
        expect(
          CommunicationOutcome.$match(plan.decision.outcome, {
            Candidates: ({ candidates }) => candidates.length,
            NoMessage: ({ reason }) => reason,
          }),
        ).toBe(1);
        expect(plan.intents).toHaveLength(1);
        // ONE ask of Auth's published Read answered both the occurrence and the recipient (#1632)
        expect(authAsked).toEqual([{ issuanceRef: ISSUANCE, recipientSubjectId: ACCOUNT }]);
        // the request carries no Privacy references, so Privacy is never asked about a guess and nothing reaches handoff
        expect(privacyAsked).toHaveLength(0);
        expect(plan.intents[0]).toMatchObject({
          reason: Option.some('PRIVACY_CONTEXT_AMBIGUOUS'),
          status: 'SUPPRESSED',
        });
      }).pipe(withStandInDatabaseClock),
  );

  suite.effect.each(activeTypes.map((type) => [type.typeId, type] as const))(
    '%s is asked of Privacy and reaches the handoff stop from the references the source published (#1752)',
    ([, type]) =>
      Effect.gen(function* decidedUpToHandoff() {
        const published = yield* Schema.decodeEffect(CommunicationRecipientPrivacySchema)({
          intendedUse: { ref: 'fictional-policy:auth', version: 'fictional-r1' },
          subject: { bindingRef: BINDING, kind: 'PRIVACY_BINDING' },
        });
        const { plan, privacyAsked } = yield* decide(type, { privacy: published, respond: allowing });
        // the production declaration put exactly the source's references and the message facts to Privacy
        expect(privacyAsked).toEqual([
          expect.objectContaining({
            request: {
              bindingRef: BINDING,
              channel: 'email',
              consumerModuleId: 'communications.core',
              intendedUse: published.intendedUse,
              recipientRef: authBinding().recipientRef,
              sourcePurposeRef: type.privacyPurposeRefs[0],
            },
          }),
        ]);
        expect(plan.intents.map(({ status }) => status)).toEqual(['PENDING_HANDOFF']);
        expect(plan.intents[0]?.endpoint).toSatisfy(Option.isSome);
        // the stored endpoint is the contact reference and the mask Auth stated; no address is a field of the plan
        expect(Object.keys(Option.getOrThrow(plan.intents[0]?.endpoint ?? Option.none())).toSorted()).toEqual([
          'channel',
          'contactRef',
          'mask',
        ]);
        expect(Option.getOrThrow(plan.intents[0]?.scope ?? Option.none())).toMatchObject({
          intendedUse: published.intendedUse,
          subject: { bindingRef: BINDING, kind: 'PRIVACY_BINDING' },
        });
      }).pipe(withStandInDatabaseClock),
  );
});
