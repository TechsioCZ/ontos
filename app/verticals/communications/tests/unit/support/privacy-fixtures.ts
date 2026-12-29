import { Context, DateTime, Effect, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import {
  ProcessingEligibilityGate,
  ProcessingEligibilityVerdict,
} from '../../../src/domain/privacy/eligibility-gate.ts';
import type {
  EligibilityEvidence,
  ProcessingEligibilityQuery,
  ProcessingEligibilityVerdictCase,
} from '../../../src/domain/privacy/eligibility-gate.ts';
import { ProcessingEligibilityUnavailable } from '../../../src/domain/privacy/eligibility-errors.ts';
import type { UnavailableReason } from '../../../src/domain/privacy/eligibility-errors.ts';
import {
  PrivacyPurposeVersionIdSchema,
  PrivacyScopeIdSchema,
  ProcessingScopeSchema,
} from '../../../src/domain/privacy/processing-scope.ts';
import type { ProcessingScope } from '../../../src/domain/privacy/processing-scope.ts';
import { HandoffFact, ProviderFact, SourceCurrentness } from '../../../src/domain/privacy/suppression.ts';
import type { HandoffFactCase, ProviderFactCase } from '../../../src/domain/privacy/suppression.ts';
import type { MessageHandoffItem } from '../../../src/domain/privacy/handoff-decision.ts';
import type { RecipientEvaluationInput } from '../../../src/domain/recipient/assess-recipients.ts';
import type { OriginalRecipientBinding } from '../../../src/domain/recipient/original-binding.ts';
import { handoffPinOf } from '../../../src/domain/recipient/recheck-before-handoff.ts';
import { intentIdentity, TEST_GATE_CHECK_TIMEOUT } from './recipient-fixtures.ts';

/**
 * TEST-ONLY fixtures for the Privacy gate. Every controller, purpose, subject and verdict below is fictional. The
 * gate is a labelled test double: it proves how the domain REACTS to an owner answer, never that the real Privacy
 * owner answers so (that is proven against Privacy's real ledgers in `@app/privacy`), and no test using it is
 * delivery or production evidence.
 */

const decodeScope = Schema.decodeUnknownSync(ProcessingScopeSchema, { onExcessProperty: 'error' });
const decodeResolved = Schema.decodeUnknownSync(
  Schema.Struct({
    controllerRef: Schema.String,
    dataCategoryRefs: Schema.Array(Schema.String),
    operation: Schema.String,
    processingScopeRef: Schema.Struct({ scopeId: PrivacyScopeIdSchema, scopeType: Schema.String }),
    purposeRef: Schema.String,
    purposeVersionId: PrivacyPurposeVersionIdSchema,
    recipientRefs: Schema.Array(Schema.String),
  }),
);

export const FIXTURE_PRIVACY_PURPOSE = 'fixture.privacy.purpose';
export const FIXTURE_MARKETING_PURPOSE = 'fixture.privacy.marketing';
export const FIXTURE_INTENDED_USE = { ref: 'fixture:intended-use', version: 'fixture-use-version-1' } as const;

interface ScopeOverrides {
  readonly catalogPurposeRef?: string;
  readonly channel?: string;
  readonly dataCategoryRefs?: readonly string[];
  readonly intendedUse?: { readonly ref: string; readonly version: string };
  readonly recipient?: { readonly moduleId: string; readonly resourceId: string; readonly resourceType: string };
  readonly subject?: unknown;
}

/** The fictional Privacy binding of one fixture recipient: a stable UUID, distinct per recipient id. */
export const fixtureBindingRef = (recipientId: string): string =>
  `30000000-0000-4000-8000-${Hex.encode(new TextEncoder().encode(recipientId)).slice(-12).padStart(12, '0')}`;

/** The declared scope of the fixture message to one recipient: its intended use, facts and a Privacy-bound subject. */
export const processingScope = (recipientId: string, overrides: ScopeOverrides = {}): ProcessingScope =>
  decodeScope({
    catalogPurposeRef: FIXTURE_PRIVACY_PURPOSE,
    channel: 'email',
    intendedUse: FIXTURE_INTENDED_USE,
    recipient: { moduleId: 'fixture.recipients', resourceId: recipientId, resourceType: 'fixture.recipient' },
    subject: { bindingRef: fixtureBindingRef(recipientId), kind: 'PRIVACY_BINDING' },
    ...overrides,
  });

export const FIXTURE_OWNER_DECISION_TIME = '2026-11-19T10:00:00.000Z';

/** What a fictional Privacy owner resolves for the intended use; the source declares none of it. */
export const FIXTURE_RESOLVED_SCOPE = {
  controllerRef: 'fixture-controller',
  dataCategoryRefs: ['fixture:contact'],
  operation: 'FIXTURE_SEND_MESSAGE',
  processingScopeRef: { scopeId: 'fixture-scope', scopeType: 'fixture.processing-scope' },
  purposeRef: 'fixture-purpose',
  purposeVersionId: 'fixture-purpose-version-1',
  recipientRefs: ['fixture.communications'],
};

/** Owner evidence that echoes the question exactly as Privacy would for the evaluated use. */
export const ownerEvidence = (
  scope: ProcessingScope,
  outcome: 'ALLOWED' | 'INDETERMINATE' | 'NOT_ALLOWED',
  reasonCodes: readonly string[] = [`fixture_${outcome.toLowerCase()}`],
  decidedAt: string = FIXTURE_OWNER_DECISION_TIME,
): EligibilityEvidence => {
  // Privacy echoes its own subject: the binding it made for a bound subject, an opaque reference otherwise
  const bindingRef = scope.subject.kind === 'PRIVACY_BINDING' ? scope.subject.bindingRef : 'fixture-privacy-subject';
  const echo = {
    bindingRef,
    channel: scope.channel,
    intendedUse: scope.intendedUse,
    recipient: scope.recipient,
    sourcePurposeRef: scope.catalogPurposeRef,
  };
  // the source-processing Read echoes nothing of the message: the evidence is about the scope the adapter declared
  const declared = {
    basis: 'DECLARED_NOT_ECHOED' as const,
    catalogPurposeRef: scope.catalogPurposeRef,
    channel: scope.channel,
    intendedUse: scope.intendedUse,
    recipient: scope.recipient,
    subject: scope.subject,
  };
  const echoed = scope.dataCategoryRefs === undefined ? echo : { ...echo, dataCategoryRefs: scope.dataCategoryRefs };
  return {
    authoritativeReferences: [{ kind: 'FIXTURE_OWNER_FACT', reference: `fixture:${outcome}`, revision: '1' }],
    echo: scope.subject.kind === 'PRIVACY_BINDING' ? echoed : declared,
    evaluatedScope: {
      ...decodeResolved(FIXTURE_RESOLVED_SCOPE),
      dataCategoryRefs: scope.dataCategoryRefs ?? FIXTURE_RESOLVED_SCOPE.dataCategoryRefs,
      privacySubjectRef: bindingRef,
    },
    policyRevisions: [{ policyRef: scope.intendedUse.ref, revision: scope.intendedUse.version }],
    reasonCodes,
    trustedDecisionTime: DateTime.makeUnsafe(decidedAt),
  };
};

type OwnerReply = Effect.Effect<ProcessingEligibilityVerdictCase, ProcessingEligibilityUnavailable>;
export type PrivacyAnswer = (query: ProcessingEligibilityQuery) => OwnerReply;

export const privacyAllowed: PrivacyAnswer = ({ scope }) =>
  Effect.succeed(ProcessingEligibilityVerdict.Allowed({ evidence: ownerEvidence(scope, 'ALLOWED') }));

/** The owner answered with an already mapped verdict, for example from its public response. */
export const privacyVerdict =
  (verdict: ProcessingEligibilityVerdictCase): PrivacyAnswer =>
  () =>
    Effect.succeed(verdict);

export const privacyNotAllowed =
  (reasonCodes: readonly string[] = ['fixture_current_restriction']): PrivacyAnswer =>
  ({ scope }) =>
    Effect.succeed(
      ProcessingEligibilityVerdict.NotAllowed({
        basis: 'EVALUATED_PROHIBITION',
        evidence: ownerEvidence(scope, 'NOT_ALLOWED', reasonCodes),
      }),
    );

export const privacyIndeterminate: PrivacyAnswer = ({ scope }) =>
  Effect.succeed(
    ProcessingEligibilityVerdict.Indeterminate({
      cause: 'INPUTS_NOT_EVIDENCED',
      evidence: ownerEvidence(scope, 'INDETERMINATE'),
    }),
  );

export const privacyUnavailable =
  (reason: UnavailableReason): PrivacyAnswer =>
  () =>
    Effect.fail(new ProcessingEligibilityUnavailable({ reason }));

/** An owner that answers for ANOTHER use than the one asked about, for example a historical marketing ALLOWED. */
export const privacyAnswersFor =
  (other: (scope: ProcessingScope) => ProcessingScope, outcome: 'ALLOWED' | 'NOT_ALLOWED'): PrivacyAnswer =>
  ({ scope }) =>
    Effect.succeed(
      outcome === 'ALLOWED'
        ? ProcessingEligibilityVerdict.Allowed({ evidence: ownerEvidence(other(scope), 'ALLOWED') })
        : ProcessingEligibilityVerdict.NotAllowed({
            basis: 'EVALUATED_PROHIBITION',
            evidence: ownerEvidence(other(scope), 'NOT_ALLOWED'),
          }),
    );

export const privacyDying: PrivacyAnswer = () => Effect.die(new Error('fixture privacy adapter died'));
export const privacyThrowing: PrivacyAnswer = () => {
  throw new Error('fixture privacy adapter threw');
};
export const privacyHanging: PrivacyAnswer = () => Effect.never;

/**
 * TEST DOUBLE of the Privacy gate. It answers by the recipient id of the query, records EVERY query it receives (so a
 * test can prove that nothing was reused) and, like the real port, has no way to be told a cached answer. A recipient
 * it was not told about fails closed as an unavailable owner.
 */
export const privacyGateDouble = (answers: Readonly<Record<string, PrivacyAnswer>>) => {
  const queries: ProcessingEligibilityQuery[] = [];
  const context = Context.make(ProcessingEligibilityGate, {
    check: (query): OwnerReply => {
      queries.push(query);
      return (answers[query.recipient.recipientRef.resourceId] ?? privacyUnavailable('OWNER_UNAVAILABLE'))(query);
    },
    checkTimeout: TEST_GATE_CHECK_TIMEOUT,
  });
  return { context, queries };
};

/** A message to decide again, exactly as its first decision pinned it. */
export const handoffItem = (
  input: RecipientEvaluationInput,
  binding: OriginalRecipientBinding,
  slotKey: string,
  overrides: {
    readonly handoff?: HandoffFactCase;
    readonly provider?: ProviderFactCase;
    readonly scope?: ProcessingScope;
  } = {},
): MessageHandoffItem => ({
  binding,
  handoff: overrides.handoff ?? HandoffFact.NotAttempted(),
  identity: intentIdentity(input, binding, slotKey),
  pin: handoffPinOf(input.type, binding),
  provider: overrides.provider ?? ProviderFact.Clear(),
  scope: overrides.scope ?? processingScope(binding.recipientRef.resourceId),
});

export const currentSource = SourceCurrentness.Current();
export const staleSource = (
  reason: 'SOURCE_NO_LONGER_VALID' | 'SOURCE_REVISION_NOT_CURRENT' | 'SOURCE_STATE_INELIGIBLE',
) => SourceCurrentness.Stale({ reason });

/**
 * LABELLED Privacy double ON THE WIRE for its source-processing Read (AD-1): the published answer about exactly the
 * locator and activity asked, with this outcome. The Read echoes no message facts; its evidence names the subject it
 * resolved and the policy revision of the intended use asked.
 */
export const sourceProcessingWireAnswer = (
  request: { readonly intendedUse?: { readonly ref: string; readonly version: string }; readonly operation: string },
  subjectRef: string,
  outcome: 'ALLOWED' | 'INDETERMINATE' | 'NOT_ALLOWED',
) => {
  const evaluatedAt = '2026-11-19T10:00:01.000Z';
  const evidence = {
    authoritativeReferences: [],
    evaluatedScope: { ...FIXTURE_RESOLVED_SCOPE, operation: request.operation, subjectRef: { resourceId: subjectRef } },
    outcome,
    policyRevisions:
      request.intendedUse === undefined
        ? []
        : [{ policyRef: request.intendedUse.ref, revision: request.intendedUse.version }],
    reasonCodes: [`fixture_${outcome.toLowerCase()}`],
    trustedDecisionTime: '2026-11-19T10:00:00.000Z',
  };
  if (outcome === 'ALLOWED') {
    return { evaluatedAt, evidence, outcome };
  }
  return { eligibility: { evidence, outcome }, evaluatedAt, outcome: 'DENIED', reason: 'PROCESSING_NOT_ALLOWED' };
};
