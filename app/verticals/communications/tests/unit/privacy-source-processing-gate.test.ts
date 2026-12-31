import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Layer, Context, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { MessageTypeIdSchema, RecipientRoleSchema } from '../../src/domain/catalog/vocabulary.ts';
import { assessPrivacyEligibility, PrivacyAssessment } from '../../src/domain/privacy/assess-privacy.ts';
import { ProcessingEligibilityGate, ProcessingEligibilityVerdict } from '../../src/domain/privacy/eligibility-gate.ts';
import type { ProcessingEligibilityQuery } from '../../src/domain/privacy/eligibility-gate.ts';
import { actionOwnerCall, underOwnerCall } from '../../src/integrations/owner-call.ts';
import {
  privacyProcessingEligibilityGateOver,
  privacyQuestionOf,
} from '../../src/integrations/privacy-eligibility-gate.ts';
import type { PrivacyOwnerQuestion, PrivacyOwnerTransport } from '../../src/integrations/privacy-eligibility-gate.ts';
import { fixtureRequest } from './support/catalog-fixtures.ts';
import { processingScope, sourceProcessingWireAnswer } from './support/privacy-fixtures.ts';
import { binding, TEST_GATE_CHECK_TIMEOUT } from './support/recipient-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * T2-5 / AD-1 — a located source record and a Party target are asked of Privacy's source-processing Read again, with the
 * Processing Activity the source declared and the intended use it named, and each can be ALLOWED and DENIED. The transport
 * is SCRIPTED (it proves how the adapter asks and reads, not that Privacy answers so); Privacy's own Read answers in
 * `@app/privacy`'s `source-processing-communications-postgres` suite.
 */
const OPERATION = 'FIXTURE_SEND_MESSAGE';
const { recipientRef } = binding('original-recipient', 'customer-1');
const SOURCE = {
  issuer: 'fixture.source',
  namespace: 'fixture.namespace',
  occurrenceId: 'fixture-occurrence-1',
  recordId: 'fixture-record-1',
  recordType: 'fixture.order',
  routeRef: 'fixture.route',
};
const sourceScope = processingScope('customer-1', {
  subject: { kind: 'SOURCE_ASSERTED', operation: OPERATION, source: SOURCE },
});
const partyScope = processingScope('customer-1', {
  subject: { kind: 'PARTY_TARGET', operation: OPERATION, partyRef: recipientRef },
});

const queryOf = (scope: ProcessingEligibilityQuery['scope']): ProcessingEligibilityQuery => ({
  occurrence: fixtureRequest().occurrence,
  recipient: { recipientRef, role: RecipientRoleSchema.make('original-recipient') },
  scope,
  sourceModule: fixtureRequest().source.moduleKey,
  tenantId: fixtureRequest().tenantId,
  typeId: MessageTypeIdSchema.make('fixture.single-message'),
});

const ownerCall = actionOwnerCall({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '30000000-0000-4000-8000-000000000004',
    authContextRef: 'fixture:source-processing-gate',
    authenticationNamespaceId: 'core.staff',
    authMethod: 'session',
    principalId: '30000000-0000-4000-8000-000000000003',
    tenantId: fixtureRequest().tenantId,
  }),
  correlationId: 'fixture:source-processing-gate',
});

const OutcomeSchema = Schema.Literals(['ALLOWED', 'INDETERMINATE', 'NOT_ALLOWED']);
type Outcome = typeof OutcomeSchema.Type;

/** A scripted Privacy owner answering the source-processing question with `outcome`; it records what it was asked. */
const owner = (outcome: Outcome, operation?: string) => {
  const asked: PrivacyOwnerQuestion[] = [];
  const transport: PrivacyOwnerTransport = (question) =>
    Effect.sync(() => {
      asked.push(question);
      const request = question.kind === 'SOURCE_PROCESSING' ? question.request : { operation: 'NOT_ASKED' };
      return sourceProcessingWireAnswer(
        { ...request, operation: operation ?? request.operation },
        'subject-1',
        outcome,
      );
    });
  return { asked, transport };
};

const gateOver = (transport: PrivacyOwnerTransport) =>
  privacyProcessingEligibilityGateOver({ checkTimeout: TEST_GATE_CHECK_TIMEOUT }, transport);

const checkWith = (transport: PrivacyOwnerTransport, scope: ProcessingEligibilityQuery['scope']) =>
  Effect.gen(function* check() {
    const gate = Context.get(yield* Layer.build(gateOver(transport)), ProcessingEligibilityGate);
    return yield* gate.check(queryOf(scope));
  }).pipe(underOwnerCall(ownerCall));

describe('T2-5 the question asked for a source record and a Party target', () => {
  it.effect('asks the source-processing Read by the source record, its activity and the intended use', () =>
    Effect.gen(function* asked() {
      const question = yield* privacyQuestionOf(queryOf(sourceScope));
      expect(question.kind).toBe('SOURCE_PROCESSING');
      expect(question.declarationKey).toBe('privacy.core.source-processing-eligibility.read');
      expect(question.request).toStrictEqual({
        consumerModuleId: 'communications.core',
        intendedUse: sourceScope.intendedUse,
        operation: OPERATION,
        source: SOURCE,
        target: null,
      });
    }),
  );

  it.effect('asks the source-processing Read by the Party target, its activity and the intended use', () =>
    Effect.gen(function* asked() {
      const question = yield* privacyQuestionOf(queryOf(partyScope));
      expect(question.declarationKey).toBe('privacy.core.source-processing-eligibility.read');
      expect(question.request).toStrictEqual({
        consumerModuleId: 'communications.core',
        intendedUse: partyScope.intendedUse,
        operation: OPERATION,
        source: null,
        target: { kind: 'PARTY', resourceId: recipientRef.resourceId },
      });
    }),
  );
});

describe('T2-5 each source-processing subject kind can be ALLOWED and DENIED', () => {
  for (const [kind, scope] of [
    ['SOURCE_ASSERTED', sourceScope],
    ['PARTY_TARGET', partyScope],
  ] as const) {
    it.effect(`${kind}: ALLOWED on owner evidence, about the declared scope`, () =>
      Effect.gen(function* allowed() {
        const privacy = owner('ALLOWED');
        const verdict = yield* checkWith(privacy.transport, scope);
        expect(privacy.asked.map(({ kind: asked }) => asked)).toStrictEqual(['SOURCE_PROCESSING']);
        expect(ProcessingEligibilityVerdict.$is('Allowed')(verdict) && verdict.evidence.echo).toStrictEqual({
          basis: 'DECLARED_NOT_ECHOED',
          catalogPurposeRef: scope.catalogPurposeRef,
          channel: scope.channel,
          intendedUse: scope.intendedUse,
          recipient: scope.recipient,
          subject: scope.subject,
        });
        const assessed = yield* assessPrivacyEligibility(queryOf(scope)).pipe(
          underOwnerCall(ownerCall),
          Effect.provideContext(yield* Layer.build(gateOver(privacy.transport))),
        );
        expect(PrivacyAssessment.$is('Allowed')(assessed)).toBe(true);
      }).pipe(withStandInDatabaseClock),
    );

    it.effect(`${kind}: NOT_ALLOWED is an evaluated prohibition`, () =>
      Effect.gen(function* denied() {
        const verdict = yield* checkWith(owner('NOT_ALLOWED').transport, scope);
        expect(ProcessingEligibilityVerdict.$is('NotAllowed')(verdict) && verdict.basis).toBe('EVALUATED_PROHIBITION');
        const assessed = yield* assessPrivacyEligibility(queryOf(scope)).pipe(
          underOwnerCall(ownerCall),
          Effect.provideContext(yield* Layer.build(gateOver(owner('NOT_ALLOWED').transport))),
        );
        expect(PrivacyAssessment.$is('NotAllowed')(assessed)).toBe(true);
      }).pipe(withStandInDatabaseClock),
    );

    it.effect(`${kind}: an ALLOWED about another Processing Activity is never ALLOWED`, () =>
      Effect.gen(function* foreignActivity() {
        const assessed = yield* assessPrivacyEligibility(queryOf(scope)).pipe(
          underOwnerCall(ownerCall),
          Effect.provideContext(yield* Layer.build(gateOver(owner('ALLOWED', 'FIXTURE_OTHER_ACTIVITY').transport))),
        );
        expect(PrivacyAssessment.$is('Indeterminate')(assessed) && assessed.cause).toBe('EVIDENCE_SCOPE_MISMATCH');
      }).pipe(withStandInDatabaseClock),
    );
  }

  it.effect('an answer that evaluated nothing names why, never an outcome', () =>
    Effect.gen(function* notEvaluated() {
      const verdict = yield* checkWith(
        () =>
          Effect.succeed({
            eligibility: { outcome: 'NOT_EVALUATED', reasonCode: 'MULTIPLE_CONTEXTS' },
            evaluatedAt: '2026-11-19T10:00:01.000Z',
            outcome: 'DENIED',
            reason: 'PROCESSING_NOT_ALLOWED',
          }),
        partyScope,
      );
      expect(verdict).toEqual(ProcessingEligibilityVerdict.Indeterminate({ cause: 'CONTEXT_AMBIGUOUS' }));
    }),
  );
});

const failingWith =
  (status: number): PrivacyOwnerTransport =>
  () =>
    Effect.fail({ status });

describe('T2-5 the source-processing Read that cannot be answered is never a Privacy outcome', () => {
  for (const [kind, scope] of [
    ['a source record', sourceScope],
    ['a Party target', partyScope],
  ] as const) {
    it.effect(
      `${kind}: a denied call, an outage and an unreadable answer stop as unavailable, never as a verdict`,
      () =>
        Effect.gen(function* unanswered() {
          expect((yield* Effect.flip(checkWith(failingWith(403), scope))).reason).toBe('AUTHORIZATION_DENIED');
          expect((yield* Effect.flip(checkWith(failingWith(401), scope))).reason).toBe('AUTHORIZATION_DENIED');
          expect((yield* Effect.flip(checkWith(failingWith(503), scope))).reason).toBe('OWNER_UNAVAILABLE');
          // an answer that is not the published shape is no decision at all
          expect((yield* Effect.flip(checkWith(() => Effect.succeed({ outcome: 'ALLOWED' }), scope))).reason).toBe(
            'OWNER_UNAVAILABLE',
          );
        }).pipe(withStandInDatabaseClock),
    );
  }

  it.effect('with no operation in progress Privacy is never asked, for either subject kind', () =>
    Effect.gen(function* withoutAuthority() {
      const asked: unknown[] = [];
      for (const scope of [sourceScope, partyScope]) {
        const gate = Context.get(
          yield* Layer.build(
            gateOver((question) => {
              asked.push(question);
              return Effect.succeed({});
            }),
          ),
          ProcessingEligibilityGate,
        );
        const refused = yield* Effect.flip(gate.check(queryOf(scope)));
        expect(refused.reason).toBe('AUTHORIZATION_DENIED');
      }
      expect(asked).toEqual([]);
    }),
  );

  for (const reasonCode of ['NO_CONTEXT', 'CONTEXT_NOT_CURRENT'] as const) {
    it.effect(
      `Privacy found no legal entity context (${reasonCode}): nothing was evaluated, so never ALLOWED or NOT_ALLOWED`,
      () =>
        Effect.gen(function* noLegalEntity() {
          const verdict = yield* checkWith(
            () =>
              Effect.succeed({
                eligibility: { outcome: 'NOT_EVALUATED', reasonCode },
                evaluatedAt: '2026-11-19T10:00:01.000Z',
                outcome: 'DENIED',
                reason: 'AUTHORITY_NOT_CURRENT',
              }),
            sourceScope,
          );
          expect(verdict).toEqual(ProcessingEligibilityVerdict.Indeterminate({ cause: 'CONTEXT_NOT_SUPPORTED' }));
        }).pipe(withStandInDatabaseClock),
    );
  }
});
