import {
  insideDatabaseTransaction,
  refuseInsideDatabaseTransaction,
} from '../../../../packages/core-runtime/src/db/transaction-io-guard.ts';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Fiber, Layer, Option, Ref, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { scopeKey } from '../../src/domain/recipient/original-binding.ts';
import { CommunicationOutcome } from '../../src/domain/catalog/decision.ts';
import { IntentStopReasonSchema, SourceUnresolvedReasonSchema } from '../../src/domain/catalog/vocabulary.ts';
import { decideRequest, prepareRequest, decidePreparedRequest } from '../../src/domain/intake/decide-request.ts';
import type { DecisionPlan } from '../../src/domain/intake/plan.ts';
import { SourceOccurrenceAuthority } from '../../src/domain/intake/source-authority.ts';
import { SourceOccurrenceUnavailable } from '../../src/domain/intake/source-authority-errors.ts';
import type { RecipientLanguageContext } from '../../src/domain/language/vocabulary.ts';
import { RecipientGateVerdict } from '../../src/domain/recipient/current-gate.ts';
import {
  catalogOf,
  communicationRequest,
  originalRecipient,
  privacyOwnerDouble,
  recipientLanguageDouble,
  recipientOwnerDouble,
  scopeDeclarationDouble,
  sourceAuthorityDouble,
} from '../support/intake-fixtures.ts';
import { makeInMemoryResendPort } from '../support/in-memory-resend-port.ts';
import { makeInMemoryTemplatePort } from '../support/in-memory-template-port.ts';
import { baseIdentity, makeInMemoryLanguagePolicyPort, seedLanguages } from '../support/language-fixtures.ts';
import { fixtureType } from './support/catalog-fixtures.ts';
import {
  privacyAllowed,
  privacyDying,
  privacyHanging,
  privacyIndeterminate,
  privacyNotAllowed,
  privacyThrowing,
  privacyUnavailable,
} from './support/privacy-fixtures.ts';
import type { PrivacyAnswer } from './support/privacy-fixtures.ts';
import { TEST_GATE_CHECK_TIMEOUT, usable } from './support/recipient-fixtures.ts';
import { feedOfDecision } from './support/required-feed.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * #1401 I-07 / #1400 LC-05 (a source owner that states nothing is a durable not-sent outcome), #1399 L-02 (an owner-required
 * language is never silently replaced by Czech), #1401 (every stored reason is of the closed stop vocabulary) and T4-02 (an
 * ambiguous slot asks no Privacy owner). The REAL intake decision over in-memory stores; every owner is a labelled double.
 */

const RECIPIENT = 'customer-1';

interface Setup {
  readonly languages?: readonly ('cs' | 'en')[];
  readonly originalAdmitted?: boolean;
  readonly prepareRefusedResend?: boolean;
  /** What the Privacy owner does with each recipient's question; evidenced ALLOWED by default. */
  readonly privacyAnswer?: PrivacyAnswer;
  /** The trusted recipient language of the recipient authority; none is established by default. */
  readonly recipientLanguage?: RecipientLanguageContext;
  readonly recipients?: readonly string[];
  readonly resendOf?: Parameters<typeof communicationRequest>[0]['resendOf'];
  /** Whether a producer declares the Privacy scope of each recipient; default yes. */
  readonly scopeDeclared?: boolean;
  readonly sourceAuthority?: Layer.Layer<SourceOccurrenceAuthority>;
  readonly transactionGuard?: boolean;
  readonly type?: ReturnType<typeof fixtureType>;
}

const run = (setup: Setup = {}) =>
  Effect.gen(function* decideWith() {
    const type = setup.type ?? fixtureType();
    const recipients = setup.recipients ?? [RECIPIENT];
    const crypto = yield* Layer.build(NodeCrypto.layer);
    const templates = makeInMemoryTemplatePort();
    yield* seedLanguages(templates.port, setup.languages ?? ['cs', 'en'], {
      ...baseIdentity,
      messageType: type.typeId,
    }).pipe(Effect.provideContext(crypto));
    const source = sourceAuthorityDouble();
    const language = recipientLanguageDouble();
    yield* Ref.set(language.ref, setup.recipientLanguage ?? { kind: 'not-established' as const });
    const owner = recipientOwnerDouble(Object.fromEntries(recipients.map((id) => [`contact-${id}`, usable()])));
    const privacy = privacyOwnerDouble(
      Object.fromEntries(recipients.map((id) => [id, setup.privacyAnswer ?? privacyAllowed])),
    );
    const scope = scopeDeclarationDouble();
    scope.state.declared = setup.scopeDeclared ?? true;
    const ordinary = { bindings: recipients.map((id) => originalRecipient(id)), purpose: type.purpose };
    const request = communicationRequest(
      setup.resendOf === undefined ? ordinary : { ...ordinary, resendOf: setup.resendOf },
    );
    const stores = {
      policies: makeInMemoryLanguagePolicyPort().port,
      resend: makeInMemoryResendPort(
        setup.originalAdmitted === true && request.resendOf !== undefined
          ? {
              [request.resendOf.originalIntentId]: {
                effectBlock: Option.none(),
                pendingWithoutOutcome: false,
                scopeKey: scopeKey(request.scope),
                sourceModule: request.source.moduleKey,
                typeId: type.typeId,
              },
            }
          : {},
      ).port,
      templates: templates.port,
    };
    const decide = (
      setup.transactionGuard === true || setup.prepareRefusedResend === true
        ? Effect.gen(function* stagedDecision() {
            const prepared = yield* prepareRequest(
              request,
              setup.prepareRefusedResend === true ? Option.some('RESEND_ORIGINAL_NOT_FOUND') : Option.none(),
            );
            return yield* decidePreparedRequest(prepared, stores).pipe(
              insideDatabaseTransaction('communications.core.submit-communication-request'),
            );
          })
        : decideRequest(request, stores)
    ).pipe(
      Effect.provideContext(
        yield* Layer.build(
          Layer.mergeAll(
            Layer.succeedContext(crypto),
            catalogOf(type),
            language.layer,
            setup.sourceAuthority ?? source.layer,
            scope.layer,
            owner.layer,
            privacy.layer,
          ),
        ),
      ),
    );
    return { language, owner, plan: yield* decide, privacy, scope, source };
  });

const noMessageReason = (plan: DecisionPlan) =>
  CommunicationOutcome.$match(plan.decision.outcome, {
    Candidates: () => 'CANDIDATES',
    NoMessage: ({ reason }) => reason,
  });

const languageOf = (plan: DecisionPlan) =>
  Option.getOrThrow(Option.flatten(Option.fromNullishOr(plan.intents[0]?.language)));
const reasonOf = (plan: DecisionPlan) =>
  Option.getOrThrow(Option.flatten(Option.fromNullishOr(plan.intents[0]?.reason)));

const unresolvedSource = (reason: SourceOccurrenceUnavailable['reason']) =>
  Layer.succeed(SourceOccurrenceAuthority, { read: () => Effect.fail(new SourceOccurrenceUnavailable({ reason })) });

describe('Refused resends do not disclose recipient facts', () => {
  it.effect(
    'retries preparation when a refused original becomes admitted instead of deciding with skipped recipient facts',
    () =>
      Effect.gen(function* admissionChanged() {
        const setup = {
          originalAdmitted: true,
          resendOf: { originalIntentId: '33333333-3333-4333-8333-333333333333', reason: 'RECIPIENT_NOT_RECEIVED' },
          type: fixtureType({ resend: 'SOURCE_APPROVED' }),
        };
        const result = yield* Effect.result(run({ ...setup, prepareRefusedResend: true }));
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure).toMatchObject({
            code: 'communication_decision_unavailable',
            reason: expect.stringContaining('retry preparation'),
          });
        }
        const { owner, plan, privacy } = yield* run(setup);
        expect(plan.intents[0]?.status).toBe('PENDING_HANDOFF');
        expect(owner.queries).toHaveLength(1);
        expect(privacy.queries).toHaveLength(1);
      }).pipe(withStandInDatabaseClock),
  );

  for (const [resend, reason] of [
    ['NOT_APPROVED', 'RESEND_NOT_APPROVED'],
    ['SOURCE_APPROVED', 'RESEND_ORIGINAL_NOT_FOUND'],
  ] as const) {
    it.effect(`asks neither recipient nor Privacy when ${reason}`, () =>
      Effect.gen(function* refusedResend() {
        const { owner, plan, privacy } = yield* run({
          resendOf: { originalIntentId: '33333333-3333-4333-8333-333333333333', reason: 'RECIPIENT_NOT_RECEIVED' },
          type: fixtureType(resend === 'SOURCE_APPROVED' ? { resend } : {}),
        });
        expect(noMessageReason(plan)).toBe(reason);
        expect(plan.intents).toEqual([]);
        expect(owner.queries).toEqual([]);
        expect(privacy.queries).toEqual([]);
      }).pipe(withStandInDatabaseClock),
    );
  }
});

describe('A source owner that states nothing is a durable not-sent outcome (#1401 I-07, #1400 LC-05)', () => {
  it.effect('prepares owner facts before the guarded SQL decision and queues an eligible intent', () => {
    const source = sourceAuthorityDouble();
    const guarded = Layer.effect(
      SourceOccurrenceAuthority,
      SourceOccurrenceAuthority.pipe(
        Effect.map((authority) => ({
          read: (request) =>
            refuseInsideDatabaseTransaction('module-transport', 'communication-source').pipe(
              Effect.andThen(authority.read(request)),
            ),
        })),
      ),
    ).pipe(Layer.provide(source.layer));
    return Effect.gen(function* stagedOwnerFacts() {
      const { plan } = yield* run({ sourceAuthority: guarded, transactionGuard: true });
      expect(plan.intents).toHaveLength(1);
      expect(plan.intents[0]?.status).toBe('PENDING_HANDOFF');
      expect(source.state.reads).toBe(1);
    })
      .pipe(withStandInDatabaseClock)
      .pipe(withStandInDatabaseClock);
  });

  it.effect(
    'an owner that answers nothing about the occurrence decides it as NO_MESSAGE SOURCE_OCCURRENCE_UNKNOWN and asks no recipient or Privacy owner',
    () =>
      Effect.gen(function* unresolved() {
        const { owner, plan, privacy, scope } = yield* run({ sourceAuthority: unresolvedSource('OCCURRENCE_UNKNOWN') });
        // the request IS decided: a plan to persist, never a failure with nothing stored
        expect(noMessageReason(plan)).toBe('SOURCE_OCCURRENCE_UNKNOWN');
        expect(Schema.is(SourceUnresolvedReasonSchema)('SOURCE_OCCURRENCE_UNKNOWN')).toBe(true);
        expect(plan.intents).toEqual([]);
        // no recipient is addressed and no owner is asked on a source nobody could state
        expect(owner.queries).toHaveLength(0);
        expect(privacy.queries).toHaveLength(0);
        expect(scope.state.declared).toBe(true);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'an owner that cannot be asked at all is a retryable failure and decides nothing: an outage never loses a message',
    () =>
      Effect.gen(function* outage() {
        const failure = yield* Effect.flip(run({ sourceAuthority: unresolvedSource('OWNER_UNAVAILABLE') }));
        expect(failure).toMatchObject({ code: 'communication_decision_unavailable' });
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('a required type reports the source stop to its workflow as a failed outcome, never as prepared', () =>
    Effect.gen(function* required() {
      const { plan } = yield* run({
        sourceAuthority: unresolvedSource('OCCURRENCE_UNKNOWN'),
        type: fixtureType({ requiredness: 'REQUIRED' }),
      });
      expect(feedOfDecision(plan.decision)).toMatchObject({
        noMessageReason: 'SOURCE_OCCURRENCE_UNKNOWN',
        requiredOutcome: 'FAILED',
        sourceImpact: 'SOURCE_OWNER_DECIDES',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('an owner that does state the occurrence still decides it normally', () =>
    Effect.gen(function* stated() {
      const { plan } = yield* run();
      expect(noMessageReason(plan)).toBe('CANDIDATES');
      expect(plan.intents.map(({ status }) => status)).toEqual(['PENDING_HANDOFF']);
    }).pipe(withStandInDatabaseClock),
  );
});

describe('A Privacy question that fails at intake is a retryable failure and decides nothing (D22, #1396, #1401)', () => {
  it.effect.each([
    ['the Privacy owner is unavailable', privacyUnavailable('OWNER_UNAVAILABLE')],
    ['the caller is refused the question (missing workload binding)', privacyUnavailable('AUTHORIZATION_DENIED')],
    ['the adapter dies', privacyDying],
    ['the adapter throws', privacyThrowing],
  ] as const)('%s', ([_case, privacyAnswer]) =>
    Effect.gen(function* failed() {
      const failure = yield* Effect.flip(run({ privacyAnswer }));
      expect(failure).toMatchObject({ code: 'communication_decision_unavailable' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('the Privacy owner does not answer within its deadline', () =>
    Effect.gen(function* timedOut() {
      const fiber = yield* Effect.forkChild(Effect.flip(run({ privacyAnswer: privacyHanging })));
      yield* TestClock.adjust(TEST_GATE_CHECK_TIMEOUT);
      expect(yield* Fiber.join(fiber)).toMatchObject({ code: 'communication_decision_unavailable' });
    }).pipe(withStandInDatabaseClock),
  );

  // what Privacy ANSWERS, or a question that could never be asked, is decided as before
  it.effect.each([
    ['a proven prohibition', privacyNotAllowed(), 'PRIVACY_NOT_ALLOWED'],
    ['an answer without a decision', privacyIndeterminate, 'PRIVACY_INDETERMINATE'],
    ['a context that names no question', privacyUnavailable('CONTEXT_AMBIGUOUS'), 'PRIVACY_CONTEXT_AMBIGUOUS'],
  ] as const)('%s still stops the message with its own reason', ([_case, privacyAnswer, reason]) =>
    Effect.gen(function* decidedAsBefore() {
      const { plan } = yield* run({ privacyAnswer });
      expect(reasonOf(plan)).toBe(reason);
      expect(plan.intents[0]?.status).toBe('SUPPRESSED');
    }).pipe(withStandInDatabaseClock),
  );
});

describe('An owner-required language is never silently replaced by Czech (#1399 L-02)', () => {
  it.effect('with no declaration both languages are permitted and the default stays Czech', () =>
    Effect.gen(function* none() {
      const { plan } = yield* run();
      expect(languageOf(plan)).toMatchObject({ language: 'cs', outcome: 'selected' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('an owner that requires English sends English even when the recipient context would ask for Czech', () =>
    Effect.gen(function* requiresEnglish() {
      const { plan } = yield* run({
        recipientLanguage: { kind: 'trusted', language: 'cs' },
        type: fixtureType({ ownerRequiredLanguage: 'en' }),
      });
      expect(languageOf(plan)).toMatchObject({ basis: 'owner-required-language', language: 'en', outcome: 'selected' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'an owner that requires English with no usable English revision stops the message and never falls back to Czech',
    () =>
      Effect.gen(function* noEnglish() {
        const { plan } = yield* run({
          languages: ['cs'],
          recipientLanguage: { kind: 'trusted', language: 'cs' },
          type: fixtureType({ ownerRequiredLanguage: 'en' }),
        });
        expect(languageOf(plan)).toMatchObject({ outcome: 'not-sent', reason: 'owner_required_language_unavailable' });
        expect(plan.intents[0]).toMatchObject({
          reason: Option.some('OWNER_REQUIRED_LANGUAGE_UNAVAILABLE'),
          status: 'NOT_SENT',
        });
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('an owner that requires Czech is never sent English because the recipient asks for it', () =>
    Effect.gen(function* requiresCzech() {
      const { plan } = yield* run({
        recipientLanguage: { kind: 'trusted', language: 'en' },
        type: fixtureType({ ownerRequiredLanguage: 'cs' }),
      });
      expect(languageOf(plan)).toMatchObject({ basis: 'owner-required-language', language: 'cs', outcome: 'selected' });
    }).pipe(withStandInDatabaseClock),
  );
});

it.layer(NodeCrypto.layer)('Every stored reason is of the closed stop vocabulary (#1401)', (suite) => {
  suite.effect('a channel other than e-mail stops as CHANNEL_NOT_SUPPORTED', () =>
    Effect.gen(function* otherChannel() {
      const templates = makeInMemoryTemplatePort();
      const type = fixtureType();
      yield* seedLanguages(templates.port, ['cs', 'en'], { ...baseIdentity, messageType: type.typeId });
      const owner = recipientOwnerDouble({
        [`contact-${RECIPIENT}`]: (query) =>
          Effect.succeed(
            RecipientGateVerdict.Usable({
              endpoint: {
                channel: 'sms',
                contactRef: query.contact.contactRef,
                contactRevision: 1,
                mask: 'p***',
              },
            }),
          ),
      });
      const plan = yield* decideRequest(communicationRequest({ bindings: [originalRecipient(RECIPIENT)] }), {
        policies: makeInMemoryLanguagePolicyPort().port,
        resend: makeInMemoryResendPort().port,
        templates: templates.port,
      }).pipe(
        Effect.provideContext(
          yield* Layer.build(
            Layer.mergeAll(
              catalogOf(type),
              recipientLanguageDouble().layer,
              sourceAuthorityDouble().layer,
              scopeDeclarationDouble().layer,
              owner.layer,
              privacyOwnerDouble({ [RECIPIENT]: privacyAllowed }).layer,
            ),
          ),
        ),
      );
      expect(reasonOf(plan)).toBe('CHANNEL_NOT_SUPPORTED');
      expect(plan.intents[0]?.status).toBe('SUPPRESSED');
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('a language stop is its own closed reason, not a case change of free text', () =>
    Effect.gen(function* noCzech() {
      const { plan } = yield* run({ languages: ['en'] });
      expect(reasonOf(plan)).toBe('CZECH_REVISION_UNAVAILABLE');
      expect(plan.intents[0]?.status).toBe('NOT_SENT');
    }).pipe(withStandInDatabaseClock),
  );

  suite.effect('a recipient whose Privacy scope no producer declared stops as an unresolved Privacy context', () =>
    Effect.gen(function* undeclared() {
      const { plan } = yield* run({ scopeDeclared: false });
      expect(reasonOf(plan)).toBe('PRIVACY_CONTEXT_AMBIGUOUS');
      expect(Schema.is(IntentStopReasonSchema)(reasonOf(plan))).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );

  it('the vocabulary is closed: a free-form or case-changed text is not a reason', () => {
    for (const reason of ['RECIPIENT_BASIS_MISSING', 'CHANNEL_NOT_SUPPORTED', 'LANGUAGE_POLICY_UNREADABLE']) {
      expect(Schema.is(IntentStopReasonSchema)(reason)).toBe(true);
    }
    for (const reason of ['czech_revision_unavailable', 'SOMETHING_ELSE', '']) {
      expect(Schema.is(IntentStopReasonSchema)(reason)).toBe(false);
    }
  });
});

describe('An ambiguous slot asks no Privacy owner (T4-02)', () => {
  it.effect(
    'two recipients of an EXACTLY_ONE slot are discarded without a scope declaration or a Privacy question',
    () =>
      Effect.gen(function* ambiguous() {
        const { plan, privacy } = yield* run({ recipients: ['customer-1', 'customer-2'] });
        expect(plan.intents).toEqual([]);
        expect(
          CommunicationOutcome.$match(plan.decision.outcome, {
            Candidates: () => [],
            NoMessage: ({ unresolvedSlots }) => unresolvedSlots.map(({ reason }) => reason),
          }),
        ).toEqual(['RECIPIENT_AMBIGUOUS']);
        expect(privacy.queries).toHaveLength(0);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('one recipient of the same slot is asked as before', () =>
    Effect.gen(function* single() {
      const { privacy } = yield* run();
      expect(privacy.queries).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );
});
