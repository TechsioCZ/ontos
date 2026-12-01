import { NodeCrypto } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { HttpClientError } from 'effect/http';

import type { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { messageIntents } from '../../src/database/schema.ts';
import type { MessageHandoff } from '../../src/domain/handoff/message-handoff.ts';
import { processIntentHandoff } from '../../src/handoff/process-intent-handoff.ts';
import type { PrivacyOwnerCoverageOptions } from '../../src/services/privacy-owner-coverage.service.ts';
import { assetRef, LINK_CANARY } from '../support/document-owner-double.ts';
import { documentWorld } from '../support/document-world.spec.ts';
import { decideOne, ingest, intentIdAt, minutesFromNow, scopedIn, step, targetOf } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { communicationRequest, handoffDouble, originalRecipient } from '../support/intake-fixtures.ts';
import { decided, intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativeServices } from '../support/persistence.fixture.ts';
import { coverageOf, subject } from '../support/privacy-coverage-world.ts';
import { attemptsOf } from '../support/recovery-world.ts';
import { providerAnswering, resendAdapter, senderOf, variablesOf } from '../support/resend-adapter-world.ts';
import type { ProviderSide } from '../support/resend-adapter-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';
import { ORIGINAL_ADDRESS } from '../unit/support/recipient-fixtures.ts';

/**
 * [#1670] The external copies of one subject, read by the owner coverage from the stored attempts, their bindings and
 * observations on native PostgreSQL. The submissions go through the real step and, where a binding matters, the REAL
 * Messaging Adapter over a TEST DOUBLE of the provider's HTTP side. Every sender, credential, processing relationship and
 * backup evaluation is FICTIONAL; nothing here is evidence of Resend or of what a provider keeps.
 */

const ACCOUNT_X = 'resend:account-x:production';
const COPY_SCOPE = 'communications.provider-copy-working-copy-protection';

const setup = () => makeRuntimeDatabase().pipe(Effect.flatMap((database) => intakeWorld(database)));

const stepOver = (world: World, handoff: Layer.Layer<MessageHandoff>, intentId: typeof MessageIntentIdSchema.Type) =>
  processIntentHandoff({ intentId, tenantId: world.tenantId }, scopedIn(world)).pipe(
    Effect.provide(Layer.mergeAll(world.portsFor(world.types), handoff, NodeCrypto.layer)),
  );

const lostConnection: ProviderSide = (request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ cause: 'connection reset', request }),
    }),
  );

const evaluated: PrivacyOwnerCoverageOptions = {
  backup: {
    evidenceRef: 'FICTIONAL-backup-evaluation-1',
    kind: 'EVALUATED',
    observedAt: DateTime.makeUnsafe('2026-11-19T10:00:00.000Z'),
  },
  eligibility: {},
  supplied: {},
};
const related = (providerKey: string, ref = 'FICTIONAL-relationship-direct'): PrivacyOwnerCoverageOptions => ({
  ...evaluated,
  externalRelationships: [{ processingRelationshipRef: ref, providerKey }],
});

const answerOf = (world: World, options: PrivacyOwnerCoverageOptions) =>
  coverageOf(world, [subject('customer-1')], options).pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.die('the owner answered not found'), onSome: Effect.succeed })),
  );

type Answer = Effect.Success<ReturnType<typeof answerOf>>;

const copyPart = ({ coverage }: Answer) => {
  const part = coverage.coverageParts.find(({ scopeRef }) => scopeRef === COPY_SCOPE);
  return {
    found: part?.foundContentRefs ?? [],
    reason: part?.unresolvedReason ?? null,
    status: part?.coverageStatus,
  };
};

const disclosuresOf = ({ externalCopies }: Answer) => externalCopies.flatMap(({ disclosures }) => disclosures ?? []);

const disclosureRef = (attemptId: string) => `communications.core.provider-disclosure:${attemptId}`;

const onlyAttempt = (world: World, intentId: string) =>
  attemptsOf(world, intentId).pipe(
    Effect.flatMap(([attempt]) => (attempt === undefined ? Effect.die('no attempt') : Effect.succeed(attempt))),
  );

const submitted = Effect.fn('ExternalCopiesTest.submitted')(function* submit(provider: ProviderSide) {
  const world = yield* setup();
  const adapter = resendAdapter(provider);
  const { intentId } = yield* decideOne(world);
  yield* stepOver(world, adapter.deployed(variablesOf(senderOf(world.tenantId))), intentId);
  const attempt = yield* onlyAttempt(world, intentId);
  return { adapter, attempt, intentId, world };
});

const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

describe('each submission answer has its own external fact, on the original binding (#1670 AC-D1)', () => {
  it.live('an accepted submission: the known scope and correlation, and no claim of a legal holder', () =>
    Effect.gen(function* accepted() {
      const { attempt, intentId, world } = yield* submitted(providerAnswering(200, { id: 'provider-message-1' }));
      const answer = yield* answerOf(world, evaluated);
      const [intent] = yield* world.read((tx) =>
        tx.select().from(messageIntents).where(eq(messageIntents.intentId, intentId)),
      );

      expect(answer.externalCopies).toMatchObject([
        {
          accountRef: 'account-x',
          environment: 'production',
          holderRef: `step-22-provider:${ACCOUNT_X}`,
          unresolvedHolder: true,
        },
      ]);
      expect(answer.externalCopies[0]).not.toHaveProperty('processingRelationshipRef');
      expect(disclosuresOf(answer)).toMatchObject([
        {
          attemptRef: `communications.core.attempt:${attempt.attemptId}`,
          certainty: 'ACCEPTED',
          configurationRef: 'sender-x-1',
          dataKinds: ['RECIPIENT_ENDPOINT', 'MESSAGE_CONTENT', 'PROVIDER_CORRELATION'],
          intentRef: `communications.core.intent:${intentId}`,
          providerRef: 'provider-message-1',
        },
      ]);
      expect(disclosuresOf(answer)[0]?.intendedUse).toMatchObject(
        Schema.decodeUnknownSync(Schema.Struct({ intendedUse: Schema.Struct({ ref: Schema.String }) }))(
          intent?.processingScope,
        ).intendedUse,
      );
      // the holder is not established, so the part stays open although the backup was evaluated
      expect(copyPart(answer)).toMatchObject({ reason: 'EXTERNAL_COPY_HOLDER_NOT_ESTABLISHED', status: 'PARTIAL' });
      expect(copyPart(answer).found).toContain(disclosureRef(attempt.attemptId));
      expect(
        [ORIGINAL_ADDRESS, 'FICTIONAL TEST COPY', 're_fictional'].filter((value) => text(answer).includes(value)),
      ).toStrictEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a lost answer without a receipt stays a possible copy at the original account, never NO_DATA', () =>
    Effect.gen(function* lost() {
      const { attempt, world } = yield* submitted(lostConnection);
      expect(attempt.state).toBe('INDETERMINATE');
      // a supplied relationship settles who holds it, never whether the provider got it
      const answer = yield* answerOf(world, related(ACCOUNT_X));
      expect(answer.externalCopies).toMatchObject([
        { disclosures: [{ certainty: 'POSSIBLE' }], holderRef: `step-22-provider:${ACCOUNT_X}` },
      ]);
      expect(disclosuresOf(answer)[0]).not.toHaveProperty('providerRef');
      expect(copyPart(answer)).toMatchObject({ reason: 'EXTERNAL_PROVIDER_EFFECT_UNKNOWN', status: 'PARTIAL' });
      expect(copyPart(answer).found).toStrictEqual([disclosureRef(attempt.attemptId)]);
      expect(answer.coverage.contentStatus).toBe('FOUND');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a refusal and a reconciled non-acceptance are transmissions, never an acceptance or an absence', () =>
    Effect.gen(function* notAccepted() {
      const refused = yield* submitted(providerAnswering(422, { name: 'validation_error' }));
      const answer = yield* answerOf(refused.world, evaluated);
      expect(disclosuresOf(answer)).toMatchObject([{ certainty: 'TRANSMITTED_NOT_ACCEPTED' }]);
      expect(answer.coverage.contentStatus).not.toBe('NO_DATA');

      const reconciled = yield* submitted(lostConnection);
      const observedAt = yield* minutesFromNow(0);
      yield* ingest(
        reconciled.world,
        step22Double.nonAcceptanceProven(
          targetOf(reconciled.world, reconciled.intentId, reconciled.attempt.attemptId),
          { key: 'reconciliation-1', observedAt, providerKey: ACCOUNT_X },
        ),
      );
      const after = yield* answerOf(reconciled.world, evaluated);
      expect(after.externalCopies).toMatchObject([
        { disclosures: [{ certainty: 'TRANSMITTED_NOT_ACCEPTED' }], holderRef: `step-22-provider:${ACCOUNT_X}` },
      ]);
      expect(copyPart(after).found).toContain(disclosureRef(reconciled.attempt.attemptId));
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('proven no request: an intent and an attempt alone claim no external copy', () =>
    Effect.gen(function* noRequest() {
      const world = yield* setup();
      const adapter = resendAdapter(providerAnswering(200, { id: 'never' }));
      const first = yield* decideOne(world, 'customer-1', 'occurrence-1');
      // no provider variable at all, then a configuration without a sender for this Tenant
      yield* stepOver(world, adapter.deployed({}), first.intentId);
      const second = yield* decideOne(world, 'customer-1', 'occurrence-2');
      yield* stepOver(
        world,
        adapter.deployed(variablesOf(senderOf('00000000-0000-4000-8000-0000000000ff'))),
        second.intentId,
      );
      yield* decideOne(world, 'customer-1', 'occurrence-3');
      expect([
        (yield* onlyAttempt(world, first.intentId)).state,
        (yield* onlyAttempt(world, second.intentId)).state,
      ]).toStrictEqual(['NOT_ATTEMPTED', 'UNAVAILABLE']);
      expect(adapter.requests).toHaveLength(0);

      const answer = yield* answerOf(world, evaluated);
      expect(answer.externalCopies).toStrictEqual([]);
      expect(copyPart(answer)).toStrictEqual({ found: [], reason: null, status: 'COMPLETE' });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

describe('holders come from the owners that know them (#1670 AC-D2)', () => {
  it.live('a supplied relationship closes the direct holder; a subprocessor keeps its own open scope', () =>
    Effect.gen(function* holders() {
      const { world } = yield* submitted(providerAnswering(200, { id: 'provider-message-1' }));
      const direct = yield* answerOf(world, related(ACCOUNT_X));
      expect(direct.externalCopies).toMatchObject([
        { processingRelationshipRef: 'FICTIONAL-relationship-direct', unresolvedHolder: false },
      ]);
      expect(copyPart(direct)).toMatchObject({ reason: null, status: 'COMPLETE' });

      const chain = yield* answerOf(world, {
        ...related(ACCOUNT_X),
        externalRelationships: [
          { processingRelationshipRef: 'FICTIONAL-relationship-direct', providerKey: ACCOUNT_X },
          { processingRelationshipRef: 'FICTIONAL-relationship-sub', providerKey: ACCOUNT_X, subprocessor: true },
        ],
      });
      expect(
        chain.externalCopies.map(({ disclosures, processingRelationshipRef }) => [
          processingRelationshipRef,
          (disclosures ?? []).map(({ certainty }) => certainty),
        ]),
      ).toStrictEqual([
        ['FICTIONAL-relationship-direct', ['ACCEPTED']],
        ['FICTIONAL-relationship-sub', ['POSSIBLE']],
      ]);
      expect(copyPart(chain)).toMatchObject({ reason: 'EXTERNAL_PROVIDER_EFFECT_UNKNOWN', status: 'PARTIAL' });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

describe('a linked document stays apart from its Media Asset (#1670 AC-D4, LINK only)', () => {
  it.live('the copy names the document pin of the message, never the asset or a link', () =>
    Effect.gen(function* linked() {
      const world = yield* documentWorld();
      world.documents.assign('doc-1', assetRef('asset-1'));
      const run = yield* world.runner.submit(
        world.tenantId,
        communicationRequest({
          bindings: [originalRecipient('customer-1')],
          documents: [{ documentId: 'doc-1' }],
          tenantId: world.tenantId,
        }),
      );
      const { decision } = decided(run);
      const intentId = yield* intentIdAt(decision.kind === 'MESSAGE_INTENTS' ? decision.intents : []);
      yield* step(world, handoffDouble(), intentId);

      const answer = yield* answerOf(world, evaluated);
      expect(disclosuresOf(answer)).toMatchObject([
        {
          dataKinds: ['RECIPIENT_ENDPOINT', 'MESSAGE_CONTENT', 'PROVIDER_CORRELATION', 'DOCUMENT_LINK'],
          documentPinRefs: [`communications.core.document-pin:${intentId}:0`],
        },
      ]);
      expect(['asset-1', LINK_CANARY].filter((value) => text(answer.externalCopies).includes(value))).toStrictEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
