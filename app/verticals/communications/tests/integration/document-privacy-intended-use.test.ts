import { CommunicationRecipientPrivacySchema } from '@app/communications-contracts/communication-request';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { and, eq } from 'drizzle-orm';
import { Effect, Layer, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { intentDocumentPins } from '../../src/database/schema.ts';
import { sourceDeclaredProcessingScopeLayer } from '../../src/domain/intake/scope-declaration.ts';
import { processIntentHandoff } from '../../src/handoff/process-intent-handoff.ts';
import { actionOwnerCall, CurrentOwnerCall } from '../../src/integrations/owner-call.ts';
import { privacyProcessingEligibilityGateOver } from '../../src/integrations/privacy-eligibility-gate.ts';
import type { PrivacyOwnerQuestion, PrivacyOwnerTransport } from '../../src/integrations/privacy-eligibility-gate.ts';
import { assetRef } from '../support/document-owner-double.ts';
import { documentType, documentWorld } from '../support/document-world.spec.ts';
import { intentIdAt, scopedIn } from '../support/history-world.ts';
import { communicationRequest, originalRecipient } from '../support/intake-fixtures.ts';
import { intakeRunnerOver } from '../support/intake-runner.ts';
import { decided } from '../support/intake-world.ts';
import { nativeServices } from '../support/persistence.fixture.ts';
import { attemptsOf } from '../support/recovery-world.ts';
import { providerAnswering, resendAdapter, senderOf, variablesOf } from '../support/resend-adapter-world.ts';
import { FIXTURE_INTENDED_USE, FIXTURE_RESOLVED_SCOPE, fixtureBindingRef } from '../unit/support/privacy-fixtures.ts';
import { TEST_GATE_CHECK_TIMEOUT } from '../unit/support/recipient-fixtures.ts';

/**
 * [#1752 AC5] Documents together with the intended-use Privacy flow, on native PostgreSQL. REAL: the request's published
 * Privacy references, the production source-declared Processing Scope, the production Privacy eligibility adapter (how it
 * asks and reads), intake, the pre-handoff step and the Messaging Adapter. LABELLED doubles: Privacy's answer (scripted at
 * the adapter's transport; Privacy's own bodies are not run here), the document owner, the source and recipient owners, the
 * protected release and the provider's HTTP side. Every reference is FICTIONAL.
 */

type Asked = PrivacyOwnerQuestion['request'];
const OutcomeSchema = Schema.Literals(['ALLOWED', 'NOT_ALLOWED']);
type Outcome = typeof OutcomeSchema.Type;

/** Privacy's published answer about exactly what was asked: the echo and evidence of that scope, with this outcome. */
const answerAbout = (asked: Asked, outcome: Outcome) => {
  const { bindingRef, channel, intendedUse, recipientRef, sourcePurposeRef } = asked;
  const echo = { facts: { bindingRef, channel, recipientRef, sourcePurposeRef }, intendedUse };
  const evidence = {
    authoritativeReferences: [{ kind: 'fixture.binding', reference: bindingRef, revision: '1' }],
    evaluatedScope: { ...FIXTURE_RESOLVED_SCOPE, subjectRef: { resourceId: bindingRef } },
    outcome,
    policyRevisions: [{ policyRef: intendedUse.ref, revision: intendedUse.version }],
    reasonCodes: [`fixture_${outcome.toLowerCase()}`],
    trustedDecisionTime: '2026-11-19T10:00:00.000Z',
  };
  const evaluatedAt = '2026-11-19T10:00:01.000Z';
  return outcome === 'ALLOWED'
    ? { ...echo, evaluatedAt, evidence, outcome }
    : {
        eligibility: { ...echo, evidence, outcome },
        evaluatedAt,
        outcome: 'DENIED',
        reason: 'PROCESSING_NOT_ALLOWED',
      };
};

const privacyOwner = () => {
  const asked: Asked[] = [];
  const state = { outcome: OutcomeSchema.make('ALLOWED') };
  const transport: PrivacyOwnerTransport = ({ request }) =>
    Effect.sync(() => {
      asked.push(request);
      return answerAbout(request, state.outcome);
    });
  return { asked, state, transport };
};

/** One decided message of two documents whose request names its Privacy intended use and subject binding. */
const setup = Effect.fnUntraced(function* decide() {
  const world = yield* documentWorld([documentType()]);
  world.documents.assign('doc-1', assetRef('asset-1'));
  world.documents.assign('doc-2', assetRef('asset-2'));
  const privacy = privacyOwner();
  const operation = actionOwnerCall({
    ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId: '30000000-0000-4000-8000-000000000004',
      authContextRef: 'fixture:document-privacy',
      authenticationNamespaceId: 'core.staff',
      authMethod: 'session',
      principalId: '30000000-0000-4000-8000-000000000003',
      tenantId: world.tenantId,
    }),
    correlationId: 'fixture:document-privacy',
  });
  // the last layer wins: the production declaration and Privacy adapter replace the world's two Privacy doubles
  const ports = Layer.mergeAll(
    world.portsFor(world.types),
    sourceDeclaredProcessingScopeLayer,
    privacyProcessingEligibilityGateOver({ checkTimeout: TEST_GATE_CHECK_TIMEOUT }, privacy.transport),
    Layer.succeed(CurrentOwnerCall, Option.some(operation)),
  );
  const request = communicationRequest({
    bindings: [originalRecipient('customer-1')],
    documents: [{ documentId: 'doc-1' }, { documentId: 'doc-2' }],
    tenantId: world.tenantId,
  });
  const [recipient] = request.originalRecipients;
  const published = Schema.decodeSync(CommunicationRecipientPrivacySchema)({
    intendedUse: FIXTURE_INTENDED_USE,
    subject: { bindingRef: fixtureBindingRef('customer-1'), kind: 'PRIVACY_BINDING' },
  });
  const run = yield* intakeRunnerOver(world.database, ports).submit(world.tenantId, {
    ...request,
    originalRecipients: [{ ...recipient, privacy: published }],
  });
  const { decision } = decided(run);
  const intentId = yield* intentIdAt(decision.kind === 'MESSAGE_INTENTS' ? decision.intents : []);
  const adapter = resendAdapter(providerAnswering(200, { id: 'provider-message-documents' }));
  const askedAtIntake = privacy.asked.length;
  const handOff = processIntentHandoff({ intentId, tenantId: world.tenantId }, scopedIn(world)).pipe(
    Effect.provide(Layer.mergeAll(ports, adapter.deployed(variablesOf(senderOf(world.tenantId))), NodeCrypto.layer)),
  );
  const pins = world.read((tx) =>
    tx
      .select({ assetId: intentDocumentPins.assetId })
      .from(intentDocumentPins)
      .where(and(eq(intentDocumentPins.tenantId, world.tenantId), eq(intentDocumentPins.intentId, intentId))),
  );
  return { adapter, askedAtIntake, handOff, intentId, pins, privacy, world };
});

const stopsOfProcessing = (processing: Effect.Success<ReturnType<typeof processIntentHandoff>>) =>
  processing.kind === 'STOPPED' ? [...new Set(processing.reasons.map(({ category }) => category))] : [];

describe('documents under the intended-use Privacy flow (#1752 AC5)', () => {
  it.live('asks Privacy about the declared intended use and each document its own permission and pin', () =>
    Effect.gen(function* allowed() {
      const { adapter, askedAtIntake, handOff, pins, privacy, world } = yield* setup();
      expect((yield* handOff).kind).toBe('HANDED_OFF');
      expect(adapter.requests).toHaveLength(1);
      // one reading before the documents, one after them and the final one before the permit, each about the declared use
      expect(
        privacy.asked
          .slice(askedAtIntake)
          .map(({ intendedUse, recipientRef }) => [intendedUse, recipientRef.resourceId]),
      ).toStrictEqual([
        [FIXTURE_INTENDED_USE, 'customer-1'],
        [FIXTURE_INTENDED_USE, 'customer-1'],
        [FIXTURE_INTENDED_USE, 'customer-1'],
      ]);
      expect(world.documents.asked.map(({ subject }) => subject)).toEqual([
        'LINK:doc-1',
        'LINK:doc-2',
        'LINK:doc-1',
        'LINK:doc-2',
        'LINK:doc-1',
        'LINK:doc-2',
      ]);
      expect((yield* pins).map(({ assetId }) => assetId).toSorted()).toEqual(['asset-1', 'asset-2']);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a message-level ALLOWED gives no access to a document its owner forbids', () =>
    Effect.gen(function* forbidden() {
      const { adapter, handOff, intentId, pins, privacy, world } = yield* setup();
      world.documents.assign('doc-2', assetRef('asset-2'), { disclosure: 'FORBIDDEN' });
      expect(stopsOfProcessing(yield* handOff)).toEqual(['DOCUMENT_OWNER_FORBIDDEN']);
      expect(privacy.state.outcome).toBe('ALLOWED');
      expect(adapter.requests).toHaveLength(0);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
      expect(yield* pins).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a prohibition of the intended use stops before any document owner is asked', () =>
    Effect.gen(function* prohibited() {
      const { adapter, handOff, privacy, world } = yield* setup();
      privacy.state.outcome = 'NOT_ALLOWED';
      expect(stopsOfProcessing(yield* handOff)).toEqual(['PRIVACY_NOT_ALLOWED']);
      expect([adapter.requests.length, world.documents.asked.length]).toEqual([0, 0]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a withdrawal while the documents are resolved stops the message before the transport', () =>
    Effect.gen(function* withdrawn() {
      const { adapter, handOff, intentId, pins, privacy, world } = yield* setup();
      world.documents.afterNextResolve(
        Effect.sync(() => {
          privacy.state.outcome = 'NOT_ALLOWED';
        }),
      );
      expect(stopsOfProcessing(yield* handOff)).toEqual(['PRIVACY_NOT_ALLOWED']);
      expect(adapter.requests).toHaveLength(0);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
      expect(yield* pins).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
