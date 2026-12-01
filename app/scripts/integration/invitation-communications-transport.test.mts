import {
  makeInvitationOwnerWorld,
  INVITATION_OWNER_FICTIONS,
} from '@app/commerce-customer-context/testing/invitation-communications';
import type {
  InvitationDeliveryReference,
  InvitationSubmission,
} from '@app/commerce-customer-context/testing/invitation-communications';
import {
  approvedMessageTypes,
  CommunicationRequestSchema,
  makeRuntimeDatabase,
  makeSourceOwnerWorld,
  nativeServices,
} from '@app/communications/testing/source-owner-world';
import type { CommunicationRequestEncoded } from '@app/communications/testing/source-owner-world';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { assert, describe, expect, layer } from 'effect-rstest';
import { HttpClientError } from 'effect/http';

import {
  INVITATION_PRIVACY_REFERENCES,
  privacyOwnerDouble,
} from '../../verticals/communications/tests/support/counterparty-invitation-owner-double.ts';
import { diagnostics, leaksIn, rendered } from '../../verticals/communications/tests/support/diagnostics.ts';
import {
  providerAnswering,
  resendAdapter,
  senderOf,
  sentText,
  variablesOf,
} from '../../verticals/communications/tests/support/resend-adapter-world.ts';
import type { ProviderSide } from '../../verticals/communications/tests/support/resend-adapter-world.ts';

/**
 * [#1680, #1405, #1661-#1665] The Counterparty invitation from the REAL invitation owner to the provider edge, both owners
 * over one native PostgreSQL: the governed create, resend and revoke Actions, the committed reference-only delivery
 * message, the real source worker, the REAL Communications intake, persistence and pre-handoff step over the PRODUCTION
 * owner ports, both published owner Reads through Core's Read runtime, and the REAL Messaging Adapter composed from
 * deployment variables.
 *
 * providerMode: CONTROLLED_DOUBLE. LABELLED DOUBLES: the provider's HTTP side (it counts what reaches it), every key and
 * sender, the copy, Privacy and its references (Privacy publishes no way to bind an invitee), the approved company name, the
 * original address and the claim link (no deployment supplies them), the grant engine of the owner Reads and the signed
 * workload context. NOT RUN here: the relay hop between the committed message and the source worker, the Shell, any HTTP leg
 * between the two deployments, Core delivery of the handoff, and any live provider. A double is never delivery, inbox or
 * provider evidence, and nothing here claims, enrolls or grants.
 */

const SOURCE = 'commerce.customer-context';
const TYPE_ID = 'commerce.customer-context.counterparty-access-invitation';
const COPY = '[FICTIONAL TEST COPY]';
/** A line the capture must have seen before an empty search of it means anything. */
const CONTROL = 'capture-control';

const decodeRequest = Schema.decodeUnknownEffect(CommunicationRequestSchema);
const SentSchema = Schema.fromJsonString(
  Schema.Struct({
    attachments: Schema.optionalKey(Schema.Unknown),
    html: Schema.optionalKey(Schema.String),
    subject: Schema.String,
    text: Schema.String,
    to: Schema.Array(Schema.String),
  }),
);

const noPortalAuth = () => Effect.fail({ status: 503 });

const accepting = () => providerAnswering(200, { id: 'provider-message-1' });
/** The provider received the request and the answer never came back. */
const answerLost: ProviderSide = (request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ cause: 'connection reset', request }),
    }),
  );

const withPrivacyReferences = (recipient: CommunicationRequestEncoded['originalRecipients'][number]) => ({
  ...recipient,
  privacy: INVITATION_PRIVACY_REFERENCES,
});

type DecidedIntake = Extract<
  Effect.Success<ReturnType<ReturnType<Intake['intakeOnProduction']>['submit']>>['result'],
  { readonly outcome: 'DECIDED' }
>['decision'];
type Intake = Effect.Success<ReturnType<typeof makeSourceOwnerWorld>>;

const summaryOf = (decision: DecidedIntake) =>
  decision.kind === 'NO_MESSAGE'
    ? { kind: 'NO_MESSAGE' as const, reason: decision.reason }
    : {
        intents: decision.intents.map(({ intentId, reason, status }) =>
          reason === undefined ? { intentId, status } : { intentId, reason, status },
        ),
        kind: 'MESSAGE_INTENTS' as const,
      };

/** Communications' answer as the source worker's gateway reads it. */
const submissionOf = (
  result: Effect.Success<ReturnType<ReturnType<Intake['intakeOnProduction']>['submit']>>['result'],
): InvitationSubmission =>
  result.outcome === 'CONFLICT'
    ? { originalDecisionId: result.originalDecisionId, outcome: 'CONFLICT', requestId: result.requestId }
    : {
        decision: summaryOf(result.decision),
        decisionId: result.decisionId,
        outcome: 'DECIDED',
        replayed: result.replayed,
        requestId: result.requestId,
      };

const composedWorld = Effect.fn('InvitationTransportTest.world')(function* composed() {
  const owner = yield* makeInvitationOwnerWorld();
  const database = yield* makeRuntimeDatabase();
  const privacy = privacyOwnerDouble();
  const communications = yield* makeSourceOwnerWorld(database, {
    languages: ['cs'],
    privacyOwner: privacy.transport,
    revisionOf: (type) =>
      type.typeId === TYPE_ID
        ? Option.some({
            body: `${COPY} {{inviting_company_name}}\n\n{{invitation_link}}`,
            requiredPlaceholders: ['invitation_link', 'inviting_company_name'],
            subject: `${COPY} invitation`,
          })
        : Option.none(),
    tenantId: owner.tenantId,
    types: approvedMessageTypes,
  });
  const intake = communications.intakeOnProduction({
    invitation: owner.transports.assessment,
    invitationRelease: owner.transports.release,
    portalAuth: noPortalAuth,
    portalAuthRelease: noPortalAuth,
  });

  /**
   * The public intake as the source worker reaches it, in process. `privacy` adds the FICTIONAL Privacy references the
   * product cannot state yet; without them the request goes in exactly as the source worker built it.
   */
  const submit =
    (references: 'AS_PUBLISHED' | 'FICTIONAL_PRIVACY', through: Pick<typeof intake, 'submit'> = intake) =>
    (encoded: CommunicationRequestEncoded) =>
      Effect.gen(function* submitRequest() {
        const stated =
          references === 'AS_PUBLISHED'
            ? encoded
            : { ...encoded, originalRecipients: encoded.originalRecipients.map(withPrivacyReferences) };
        const published = yield* decodeRequest(stated);
        const { result } = yield* through.submit(published, SOURCE);
        return submissionOf(result);
      });

  /** The source worker over one committed delivery message; what Communications answered, for the case to read. */
  const publish = Effect.fn('InvitationTransportTest.publish')(function* publishReference(
    delivery: InvitationDeliveryReference,
    references: 'AS_PUBLISHED' | 'FICTIONAL_PRIVACY' = 'FICTIONAL_PRIVACY',
  ) {
    const answers: InvitationSubmission[] = [];
    const record = (answer: InvitationSubmission) => Effect.sync(() => answers.push(answer));
    const submitted = submit(references);
    yield* owner.publish(delivery, (request) => submitted(request).pipe(Effect.tap(record)));
    const [answer] = answers;
    assert(answer?.outcome === 'DECIDED', 'Communications decided nothing');
    return answer;
  });

  /** A message of one committed invitation, decided and waiting for its handoff. */
  const queued = Effect.fn('InvitationTransportTest.queued')(function* queuedIntent(
    delivery: InvitationDeliveryReference,
  ) {
    const { decision, requestId } = yield* publish(delivery);
    const [intent] = decision.kind === 'MESSAGE_INTENTS' ? decision.intents : [];
    assert(intent?.status === 'PENDING_HANDOFF', `the invitation was not queued: ${JSON.stringify(decision)}`);
    return { intentId: intent.intentId, requestId };
  });

  /** The composed Messaging Adapter over a counting provider double, as one deployment builds it. */
  const adapterOver = (provider: ProviderSide = accepting()) => {
    const adapter = resendAdapter(provider);
    const deploy = () => ({ layer: adapter.deployed(variablesOf(senderOf(owner.tenantId))) });
    return {
      deploy,
      requests: adapter.requests,
      sent: () => adapter.requests.map((request) => Schema.decodeUnknownSync(SentSchema)(sentText(request))),
    };
  };

  const attemptsOf = (intentId: string) =>
    communications.attemptRows.pipe(Effect.map((rows) => rows.filter((row) => row.intentId === intentId)));

  const releasesAsked = () => owner.reads.filter(({ read }) => read === 'release').map(({ answer }) => answer);

  /** The same Communications as a deployment would be before it onboarded the invitation message. */
  const withoutOnboarding = Effect.fn('InvitationTransportTest.withoutOnboarding')(function* notOnboarded() {
    const world = yield* makeSourceOwnerWorld(database, {
      languages: [],
      privacyOwner: privacy.transport,
      revisionOf: () => Option.none(),
      tenantId: owner.tenantId,
      types: approvedMessageTypes.filter(({ typeId }) => typeId !== TYPE_ID),
    });
    return world.intakeOnProduction({
      invitation: owner.transports.assessment,
      invitationRelease: owner.transports.release,
      portalAuth: noPortalAuth,
      portalAuthRelease: noPortalAuth,
    });
  });

  return {
    adapterOver,
    attemptsOf,
    communications,
    intake,
    owner,
    privacy,
    publish,
    queued,
    releasesAsked,
    submit,
    withoutOnboarding,
  };
});

class Composed extends Context.Service<Composed, Effect.Success<ReturnType<typeof composedWorld>>>()(
  '@app/scripts/integration/InvitationTransportTest/Composed',
) {
  static readonly layer = Layer.effect(Composed, composedWorld()).pipe(Layer.provideMerge(nativeServices));
}

/** The claim link the owner's release carries; the proof is its fragment. */
const proofInside = (text: string) => {
  const start = text.indexOf(INVITATION_OWNER_FICTIONS.claimLinkBase);
  assert(start !== -1, 'the body carries no claim link');
  return text.slice(start + INVITATION_OWNER_FICTIONS.claimLinkBase.length).split(/\s/u)[0] ?? '';
};

const stopOf = (result: { readonly kind: string; readonly reasons?: readonly object[] }) =>
  result.kind === 'STOPPED' ? result.reasons?.[0] : result.kind;

describe('The real invitation owner and Communications, composed to the provider edge (#1680, #1405)', () => {
  layer(Composed.layer, { excludeTestServices: true, timeout: '300 seconds' })('one deployment', (it) => {
    it.effect(
      '[AC-D1, E23] a committed Action reaches the provider once, with the original address and the original proof',
      () =>
        Effect.gen(function* exactlyOnce() {
          const { adapterOver, attemptsOf, communications, intake, owner, publish, queued, releasesAsked } =
            yield* Composed;
          const sink = diagnostics();
          const { adapter, intentId, invitation, requestId, untouched } = yield* sink.capture(
            Effect.gen(function* flow() {
              yield* Effect.logInfo(CONTROL);
              yield* Effect.sync(() => {
                console.info(CONTROL);
              });
              // owner creation: the governed Action commits the invitation, its sealed proof and the delivery message
              const created = yield* owner.create();
              const before = yield* owner.ownerCounts;
              const message = yield* queued(created.delivery);
              const provider = adapterOver();
              expect(releasesAsked()).toEqual([]);
              expect(provider.requests).toHaveLength(0);
              expect((yield* intake.step(provider.deploy(), message.intentId)).kind).toBe('HANDED_OFF');
              return { adapter: provider, invitation: created, untouched: before, ...message };
            }),
          );

          // after-commit release: one protected release, of the owner's own judgement
          expect(releasesAsked()).toEqual(['RELEASED']);
          // transport outcome: one request, to the original address, under the attempt's idempotency key
          const [attempt, ...otherAttempts] = yield* attemptsOf(intentId);
          expect([attempt?.state, otherAttempts.length]).toEqual(['ACCEPTED', 0]);
          expect(adapter.requests.map(({ headers, method }) => [method, headers['idempotency-key']])).toEqual([
            ['POST', `ontos-attempt-${attempt?.attemptId ?? ''}`],
          ]);
          const [body] = adapter.sent();
          assert(body !== undefined);
          expect(body.to).toEqual([invitation.address]);
          expect(body.attachments).toBeUndefined();
          expect(body.subject).toBe(`${COPY} invitation`);
          const proof = proofInside(body.text);
          expect(yield* owner.isProofOf(invitation.delivery, proof)).toBe(true);
          assert.isDefined(body.html);
          for (const content of [body.text, body.html]) {
            expect(content).toContain(INVITATION_OWNER_FICTIONS.companyName);
            expect(content).toContain(proof);
            // PO 1B: the company name only, never what the invitee was intended to be allowed to do
            expect(content).not.toContain(INVITATION_OWNER_FICTIONS.intendedPermission);
          }

          // a redelivery, a restarted adapter and the same delivery message again add no release and no request
          yield* intake.step(adapter.deploy(), intentId);
          expect(yield* publish(invitation.delivery)).toMatchObject({ replayed: true, requestId });
          yield* intake.step(adapter.deploy(), intentId);
          expect(adapter.requests).toHaveLength(1);
          expect(releasesAsked()).toEqual(['RELEASED']);
          expect(yield* attemptsOf(intentId)).toHaveLength(1);
          // acceptance is a transport fact: no claim, no grant, no other proof
          expect(yield* owner.ownerCounts).toEqual(untouched);
          // a person reader sees nothing of a company-scoped message: no visibility Read of the source is published
          const reads = yield* communications.historyReads();
          expect((yield* reads.list()).items).toEqual([]);

          // the scan reads something first: the controls and the spans of both owners' halves of this flow
          const said = [...sink.logs, ...sink.output, ...sink.spans];
          expect([sink.logs, sink.output].map((lines) => lines.some((line) => line.includes(CONTROL)))).toEqual([
            true,
            true,
          ]);
          expect(
            [
              'SubmitCounterpartyInvitationCommunicationRequestWorker.handle',
              'CounterpartyInvitationOwnerAnswers.release',
              'CommunicationsInvitationOwner.release',
              'Communications.processIntentHandoff',
            ].filter((name) => !sink.spans.some((span) => span.startsWith(`${name} `))),
          ).toEqual([]);
          const link = `${INVITATION_OWNER_FICTIONS.claimLinkBase}${proof}`;
          expect(leaksIn([proof, link, invitation.address, 're_fictional_x'], said)).toEqual([]);
          // nor in any row of either owner or of Core, nor in the history
          const rows = [
            rendered(yield* communications.everyStoredRow),
            rendered(yield* communications.historyOfRequest(requestId)),
          ];
          expect(rows[0]).toContain(invitation.delivery.proofReference);
          expect(rows[1]).toContain('ACCEPTED');
          expect(leaksIn([proof, link, invitation.address, INVITATION_OWNER_FICTIONS.companyName], rows)).toEqual([]);
          // the same search finds the proof's reference, which the owner does store
          expect(yield* owner.tablesHolding(invitation.delivery.proofReference)).not.toEqual([]);
          expect(yield* owner.tablesHolding(proof)).toEqual([]);
          expect(yield* owner.tablesHolding(invitation.address)).toEqual([]);
        }),
    );

    it.effect(
      '[negative race, #1664] an owner transaction still open reaches no provider and is not judged invalid; committed, it does once',
      () =>
        Effect.gen(function* committedLater() {
          const { adapterOver, communications, intake, owner, queued, releasesAsked, submit } = yield* Composed;
          const held = yield* owner.openCreation();
          const provider = adapterOver();
          const before = yield* communications.intentRows;
          const asked = releasesAsked().length;
          const reads = owner.reads.length;
          // the reference is visible before its commit (injected: the product commits both together)
          for (let delivery = 0; delivery < 2; delivery += 1) {
            const failure = yield* owner.publish(held.delivery, submit('FICTIONAL_PRIVACY')).pipe(Effect.flip);
            expect(failure).toMatchObject({ retryable: true });
          }
          expect(owner.reads.slice(reads).map(({ answer }) => answer)).toEqual(['UNCONFIRMED', 'UNCONFIRMED']);
          expect(yield* communications.intentRows).toHaveLength(before.length);
          expect(releasesAsked()).toHaveLength(asked);

          yield* held.settle('COMMIT');
          // the same reference again: temporary invisibility was never stored as a final answer
          const { intentId } = yield* queued(held.delivery);
          expect((yield* intake.step(provider.deploy(), intentId)).kind).toBe('HANDED_OFF');
          expect(provider.sent().map(({ to }) => to)).toEqual([[held.address]]);
          expect(yield* owner.isProofOf(held.delivery, proofInside(provider.sent()[0]?.text ?? ''))).toBe(true);
        }),
    );

    it.effect(
      '[AC-D1] a rolled back creation never reaches a provider, in the owner transaction or the governed Action',
      () =>
        Effect.gen(function* rolledBack() {
          const { adapterOver, communications, owner, releasesAsked, submit } = yield* Composed;
          const provider = adapterOver();
          const intents = (yield* communications.intentRows).length;
          const asked = releasesAsked().length;
          const held = yield* owner.openCreation();
          const reads = owner.reads.length;
          yield* owner.publish(held.delivery, submit('FICTIONAL_PRIVACY')).pipe(Effect.flip);
          yield* held.settle('ROLLBACK');
          yield* owner.publish(held.delivery, submit('FICTIONAL_PRIVACY')).pipe(Effect.flip);
          expect(owner.reads.slice(reads).map(({ answer }) => answer)).toEqual(['UNCONFIRMED', 'UNCONFIRMED']);

          // the governed Action that fails after sealing commits no proof and no delivery message: nothing to publish
          const messages = (yield* owner.messages).length;
          const { proofs } = yield* owner.ownerCounts;
          const allowDelivery = yield* owner.refuseDelivery;
          expect(yield* owner.tryCreate).toBe(503);
          yield* allowDelivery;
          expect(yield* owner.messages).toHaveLength(messages);
          expect(yield* owner.ownerCounts).toMatchObject({ proofs });

          expect(yield* communications.intentRows).toHaveLength(intents);
          expect(releasesAsked()).toHaveLength(asked);
          expect(provider.requests).toHaveLength(0);
        }),
    );

    const INVALIDATIONS = [
      ['revoked by the governed Action', 'REVOKE', 'SOURCE_REVOKED'],
      ['rotated by the governed resend', 'RESEND', 'SOURCE_SUPERSEDED'],
      ['past its expiry', 'EXPIRE', 'SOURCE_EXPIRED'],
      ['redeemed by the invitee', 'CLAIM', 'SOURCE_CONSUMED'],
      ['issued by an inviter who lost the authority', 'AUTHORITY', 'SOURCE_NO_LONGER_VALID'],
    ] as const;

    it.effect.each(INVALIDATIONS)(
      '[AC-D1, #1665] a waiting message whose proof was %s is never released or submitted',
      ([, change, cause]) =>
        Effect.gen(function* invalidated() {
          const { adapterOver, attemptsOf, intake, owner, publish, queued, releasesAsked } = yield* Composed;
          const invitation = yield* owner.create();
          const { intentId } = yield* queued(invitation.delivery);
          const provider = adapterOver();
          const asked = releasesAsked().length;
          const replacement =
            change === 'RESEND' ? Option.some(yield* owner.resend(invitation)) : Option.none<typeof invitation>();
          if (change === 'REVOKE') {
            yield* owner.revoke(invitation);
          } else if (change === 'EXPIRE') {
            yield* owner.expire(invitation);
          } else if (change === 'CLAIM') {
            yield* owner.claim(invitation);
          } else if (change === 'AUTHORITY') {
            yield* owner.loseInviterAuthority;
          }
          const { proofs } = yield* owner.ownerCounts;

          expect(stopOf(yield* intake.step(provider.deploy(), intentId))).toEqual({
            category: 'SOURCE_STALE',
            cause,
            proven: true,
          });
          // a proven stop stays: a later answer of the owner does not revive it, and the adapter issues nothing
          yield* owner.restoreInviterAuthority;
          expect((yield* intake.step(provider.deploy(), intentId)).kind).toBe('SKIPPED');
          expect(yield* publish(invitation.delivery)).toMatchObject({ replayed: true });
          expect(provider.requests).toHaveLength(0);
          expect(releasesAsked()).toHaveLength(asked);
          expect(yield* attemptsOf(intentId)).toEqual([]);
          expect(yield* owner.ownerCounts).toMatchObject({ proofs });

          // rotation: only the owner's own new message sends, once, with the new proof
          if (Option.isSome(replacement)) {
            const next = yield* queued(replacement.value.delivery);
            expect((yield* intake.step(provider.deploy(), next.intentId)).kind).toBe('HANDED_OFF');
            const [sent, ...others] = provider.sent();
            expect(others).toEqual([]);
            const proof = proofInside(sent?.text ?? '');
            expect(yield* owner.isProofOf(replacement.value.delivery, proof)).toBe(true);
            expect(yield* owner.isProofOf(invitation.delivery, proof)).toBe(false);
          }
        }),
    );

    it.effect('[AC-D1] a revocation between the gates and the release is refused by the release itself', () =>
      Effect.gen(function* lateRevocation() {
        const { adapterOver, attemptsOf, intake, owner, queued, releasesAsked } = yield* Composed;
        const invitation = yield* owner.create();
        const { intentId } = yield* queued(invitation.delivery);
        const provider = adapterOver();
        const asked = releasesAsked().length;
        owner.beforeRelease.current = owner.revoke(invitation).pipe(Effect.orDie);
        expect(stopOf(yield* intake.step(provider.deploy(), intentId))).toEqual({
          category: 'SOURCE_STALE',
          cause: 'SOURCE_REVOKED',
          proven: true,
        });
        expect(releasesAsked().slice(asked)).toEqual(['REFUSED']);
        expect(provider.requests).toHaveLength(0);
        expect(yield* attemptsOf(intentId)).toEqual([]);
      }),
    );

    it.effect('an invitation already revoked when its message is first decided queues nothing', () =>
      Effect.gen(function* revokedBeforeIntake() {
        const { owner, publish, releasesAsked } = yield* Composed;
        const invitation = yield* owner.create();
        yield* owner.revoke(invitation);
        const asked = releasesAsked().length;
        const reads = owner.reads.length;
        const { decision } = yield* publish(invitation.delivery);
        expect(owner.reads.slice(reads).map(({ answer }) => answer)).toEqual(['REFUSED']);
        expect(decision).toEqual({ kind: 'NO_MESSAGE', reason: 'SOURCE_REVOKED' });
        expect(releasesAsked()).toHaveLength(asked);
      }),
    );

    it.effect(
      '[AC-D2, #1663] an owner that cannot answer or release sends nothing and is asked again, never judged invalid',
      () =>
        Effect.gen(function* unavailable() {
          const { adapterOver, attemptsOf, intake, owner, queued, releasesAsked } = yield* Composed;
          const invitation = yield* owner.create();
          const { intentId } = yield* queued(invitation.delivery);
          const provider = adapterOver();
          const asked = releasesAsked().length;
          const reads = owner.reads.length;
          // production today: no deployment composes the company name, the original address or the claim link
          owner.facts.composed = false;
          const uncomposed = yield* intake.step(provider.deploy(), intentId);
          // a replaced seal key opens nothing the Actions sealed
          owner.facts.composed = true;
          owner.facts.sealKey = 'LOST';
          const lostKey = yield* intake.step(provider.deploy(), intentId);
          owner.facts.sealKey = 'ORIGINAL';
          for (const result of [uncomposed, lostKey]) {
            expect(stopOf(result)).toMatchObject({ proven: false });
          }
          // the uncomposed owner cannot even assess; with the key replaced it assesses and cannot release
          expect(owner.reads.slice(reads).map(({ answer, read }) => `${read}:${answer}`)).toEqual([
            'assessment:ReadHandlerUnavailable',
            'assessment:CURRENT',
            'release:ReadHandlerUnavailable',
          ]);
          expect(releasesAsked().slice(asked)).toEqual(['ReadHandlerUnavailable']);
          expect(provider.requests).toHaveLength(0);
          expect(yield* attemptsOf(intentId)).toEqual([]);

          // the same intent and proof, once the owner answers again
          expect((yield* intake.step(provider.deploy(), intentId)).kind).toBe('HANDED_OFF');
          expect(provider.requests).toHaveLength(1);
          expect(yield* owner.isProofOf(invitation.delivery, proofInside(provider.sent()[0]?.text ?? ''))).toBe(true);
        }),
    );

    it.effect('[AC-11] an inviting company without an approved name stops before any release', () =>
      Effect.gen(function* unnamed() {
        const { adapterOver, intake, owner, queued, releasesAsked } = yield* Composed;
        const invitation = yield* owner.create();
        const { intentId } = yield* queued(invitation.delivery);
        const provider = adapterOver();
        const asked = releasesAsked().length;
        owner.facts.companyName = 'MISSING';
        const result = yield* intake.step(provider.deploy(), intentId);
        owner.facts.companyName = 'APPROVED';
        expect(stopOf(result)).toMatchObject({ cause: 'SOURCE_CONTENT_NOT_APPROVED', proven: true });
        expect(releasesAsked()).toHaveLength(asked);
        expect(provider.requests).toHaveLength(0);
      }),
    );

    it.effect('[AC-07] a Privacy prohibition and an undecided Privacy stop with different causes', () =>
      Effect.gen(function* privacyStops() {
        const { adapterOver, intake, owner, privacy, queued, releasesAsked } = yield* Composed;
        const provider = adapterOver();
        const asked = releasesAsked().length;
        const categories: unknown[] = [];
        for (const outcome of ['NOT_ALLOWED', 'INDETERMINATE'] as const) {
          const invitation = yield* owner.create();
          const { intentId } = yield* queued(invitation.delivery);
          privacy.outcome = outcome;
          const result = yield* intake.step(provider.deploy(), intentId);
          privacy.outcome = 'ALLOWED';
          categories.push(stopOf(result));
        }
        expect(categories).toMatchObject([
          { category: 'PRIVACY_NOT_ALLOWED', proven: true },
          { category: 'PRIVACY_INDETERMINATE', proven: false },
        ]);
        expect(releasesAsked()).toHaveLength(asked);
        expect(provider.requests).toHaveLength(0);
      }),
    );

    it.effect('the request as the product publishes it today, with no Privacy reference, reaches no provider', () =>
      Effect.gen(function* asPublished() {
        const { adapterOver, intake, owner, publish, releasesAsked } = yield* Composed;
        const invitation = yield* owner.create();
        const provider = adapterOver();
        const asked = releasesAsked().length;
        const { decision } = yield* publish(invitation.delivery, 'AS_PUBLISHED');
        assert(decision.kind === 'MESSAGE_INTENTS');
        for (const { intentId } of decision.intents) {
          expect((yield* intake.step(provider.deploy(), intentId)).kind).not.toBe('HANDED_OFF');
        }
        expect(decision.intents.map(({ reason, status }) => [status, reason])).toEqual([
          ['SUPPRESSED', 'PRIVACY_CONTEXT_AMBIGUOUS'],
        ]);
        expect(releasesAsked()).toHaveLength(asked);
        expect(provider.requests).toHaveLength(0);
      }),
    );

    it.effect(
      '[E23, E25] a lost provider answer stays unknown with one request; only a new owner resend brings a new message',
      () =>
        Effect.gen(function* unknownEffect() {
          const { adapterOver, attemptsOf, intake, owner, publish, queued, releasesAsked } = yield* Composed;
          const invitation = yield* owner.create();
          const { intentId } = yield* queued(invitation.delivery);
          const lost = adapterOver(answerLost);
          const before = yield* owner.ownerCounts;
          const asked = releasesAsked().length;
          expect((yield* intake.step(lost.deploy(), intentId)).kind).toBe('HANDED_OFF');
          // redelivery, a restarted adapter and the same committed message again
          yield* intake.step(lost.deploy(), intentId);
          expect(yield* publish(invitation.delivery)).toMatchObject({ replayed: true });
          yield* intake.step(lost.deploy(), intentId);
          expect(lost.requests).toHaveLength(1);
          expect(releasesAsked()).toHaveLength(asked + 1);
          expect((yield* attemptsOf(intentId)).map(({ state }) => state)).toEqual(['INDETERMINATE']);
          expect(yield* owner.ownerCounts).toEqual(before);

          const resent = yield* owner.resend(invitation);
          const next = yield* queued(resent.delivery);
          expect(next.intentId).not.toBe(intentId);
          const provider = adapterOver();
          expect((yield* intake.step(provider.deploy(), next.intentId)).kind).toBe('HANDED_OFF');
          yield* intake.step(provider.deploy(), intentId);
          expect(provider.requests).toHaveLength(1);
          expect(yield* owner.isProofOf(resent.delivery, proofInside(provider.sent()[0]?.text ?? ''))).toBe(true);
          // a revocation after the attempt rewrites nothing and sends nothing again
          yield* owner.revoke(resent);
          expect((yield* intake.step(provider.deploy(), next.intentId)).kind).toBe('SKIPPED');
          expect(provider.requests).toHaveLength(1);
          expect((yield* attemptsOf(next.intentId)).map(({ state }) => state)).toEqual(['ACCEPTED']);
          expect((yield* attemptsOf(intentId)).map(({ state }) => state)).toEqual(['INDETERMINATE']);
        }),
    );

    it.effect('[#1663] without an onboarded invitation message nothing is queued, released or submitted', () =>
      Effect.gen(function* notOnboarded() {
        const { communications, owner, releasesAsked, submit, withoutOnboarding } = yield* Composed;
        const invitation = yield* owner.create();
        const notYet = yield* withoutOnboarding();
        const known = (yield* communications.intentRows).length;
        const asked = releasesAsked().length;
        const answers: InvitationSubmission[] = [];
        const record = (answer: InvitationSubmission) => Effect.sync(() => answers.push(answer));
        const submitted = submit('FICTIONAL_PRIVACY', notYet);
        yield* owner
          .publish(invitation.delivery, (request) => submitted(request).pipe(Effect.tap(record)))
          .pipe(Effect.exit);
        expect(answers).toMatchObject([{ decision: { kind: 'NO_MESSAGE', reason: 'UNKNOWN_PURPOSE' } }]);
        expect(yield* communications.intentRows).toHaveLength(known);
        expect(releasesAsked()).toHaveLength(asked);
      }),
    );

    const FOREIGN = [
      ['another invitation', 'REFUSED'],
      ['another Counterparty', 'REFUSED'],
      ['another issuing invocation', 'REFUSED'],
      ['another proof', 'UNCONFIRMED'],
    ] as const;

    it.effect.each(FOREIGN)(
      '[AC-D3, #1663] a reference naming %s gets %s from the owner, no release and no provider request',
      ([foreign, answer]) =>
        Effect.gen(function* foreignBinding() {
          const { adapterOver, communications, owner, releasesAsked, submit } = yield* Composed;
          const invitation = yield* owner.create();
          const other = yield* owner.create();
          const { delivery } = invitation;
          const altered: InvitationDeliveryReference = {
            'another Counterparty': {
              ...delivery,
              counterpartyRef: { ...delivery.counterpartyRef, resourceId: 'counterparty-of-someone-else' },
            },
            'another invitation': { ...delivery, invitationRef: other.delivery.invitationRef },
            'another issuing invocation': {
              ...delivery,
              issueActionInvocationId: other.delivery.issueActionInvocationId,
            },
            'another proof': { ...delivery, proofReference: '60000000-0000-4000-8000-00000000ffff' },
          }[foreign];
          const provider = adapterOver();
          const asked = releasesAsked().length;
          const known = new Set((yield* communications.intentRows).map(({ intentId }) => intentId));
          const reads = owner.reads.length;
          yield* owner.publish(altered, submit('FICTIONAL_PRIVACY')).pipe(Effect.exit);
          expect(owner.reads.slice(reads).map((read) => read.answer)).toEqual([answer]);
          const queuedNow = (yield* communications.intentRows).filter(
            ({ intentId, status }) => !known.has(intentId) && status === 'PENDING_HANDOFF',
          );
          expect(queuedNow).toEqual([]);
          expect(releasesAsked()).toHaveLength(asked);
          expect(provider.requests).toHaveLength(0);
        }),
    );
  });
});
