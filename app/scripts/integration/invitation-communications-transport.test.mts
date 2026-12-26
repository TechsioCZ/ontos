import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  makeInvitationOwnerWorld,
  INVITATION_OWNER_FICTIONS,
} from '@app/commerce-customer-context/testing/invitation-communications';
import type {
  InvitationDeliveryReference,
  InvitationOwnerAttachment,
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
import { OutboxWorkerDeferred } from '@app/core-runtime/outbox/worker';
import { Context, Effect, FileSystem, Layer, Option, Schema, Stream } from 'effect';
import { assert, describe, expect, layer } from 'effect-rstest';
import { HttpClientError } from 'effect/http';
import { ChildProcess } from 'effect/process';

import { invitationDefaultCopy } from '../../verticals/communications/src/domain/catalog/invitation-copy-draft.ts';
import {
  INVITATION_PRIVACY_REFERENCES,
  invitationOwnerDouble,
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
 * sender, Privacy and its references (Privacy binds no invitee unless a policy exists, and no deployment has one),
 * the approved company name, the original address and the claim link (no deployment supplies them), the grant engine of the
 * owner Reads and the signed workload context. The message text is the approved Czech wording, prepared and activated by
 * the Communications domain directly (no public prepare or activate Action runs). Intake runs the real handler with an in-memory Action collector, and the Read transports are test code
 * that answer every failure as 503. A STAND-IN confirmation (the Communications double of the owner's assessment) is used
 * only to queue and gate a message the real owner would never have let in, so that a handoff really runs against the real
 * release. NOT RUN here: the relay hop between the committed message and the source worker, the Shell, any HTTP leg
 * between the two deployments, Core delivery of the handoff, and any live provider. A double is never delivery, inbox or
 * provider evidence, and nothing here claims, enrolls or grants.
 */

const SOURCE = 'commerce.customer-context';
const TYPE_ID = 'commerce.customer-context.counterparty-access-invitation';
/** The approved Czech wording of the invitation (#1405), as an administrator's own activated revision would hold it. */
const [APPROVED_COPY] = invitationDefaultCopy;
/** A line the capture must have seen before an empty search of it means anything. */
const CONTROL = 'capture-control';
const PROVIDER_KEY = 're_fictional_x';

/** The spans of the parts of a path; a case names those that must have run under its capture. */
const SPAN = {
  assess: ['CounterpartyInvitationOwnerAnswers.assessment', 'CommunicationsInvitationOwner.assess'],
  release: ['CounterpartyInvitationOwnerAnswers.release', 'CommunicationsInvitationOwner.release'],
  step: ['Communications.processIntentHandoff'],
  submit: ['SubmitCounterpartyInvitationCommunicationRequestWorker.handle'],
} as const;

/** What a case holds that no log, span, stored row or outbox payload may ever hold. */
interface Protected {
  readonly address: string;
  readonly proof: string;
}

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

/** The capture read its control lines and the spans a case names, so an empty search of it means something. */
const expectCaptureRead = (sink: ReturnType<typeof diagnostics>, spans: readonly string[]) => {
  expect([sink.logs, sink.output].map((lines) => lines.some((line) => line.includes(CONTROL)))).toEqual([true, true]);
  expect(spans.filter((name) => !sink.spans.some((span) => span.startsWith(`${name} `)))).toEqual([]);
};

const answersOf = (reads: readonly { readonly answer: string }[]) => reads.map(({ answer }) => answer);
const recordInto = (answers: InvitationSubmission[]) => (answer: InvitationSubmission) =>
  Effect.sync(() => answers.push(answer));
const intentIdsOf = (rows: readonly { readonly intentId: string }[]) => new Set(rows.map(({ intentId }) => intentId));
/** The messages queued after `known` that still wait for their handoff. */
const waitingSince = (
  known: ReadonlySet<string>,
  rows: readonly { readonly intentId: string; readonly status: string }[],
) => rows.filter(({ intentId, status }) => !known.has(intentId) && status === 'PENDING_HANDOFF');
const statesOf = (attempts: readonly (readonly { readonly state: string }[])[]) =>
  attempts.map((rows) => rows.map(({ state }) => state));

const composedWorld = Effect.fn('InvitationTransportTest.world')(function* composed() {
  const owner = yield* makeInvitationOwnerWorld();
  const database = yield* makeRuntimeDatabase();
  const privacy = privacyOwnerDouble();
  const communications = yield* makeSourceOwnerWorld(database, {
    languages: ['cs'],
    privacyOwner: privacy.transport,
    revisionOf: (type) => (type.typeId === TYPE_ID ? Option.fromNullishOr(APPROVED_COPY) : Option.none()),
    tenantId: owner.tenantId,
    types: approvedMessageTypes,
  });
  const intake = communications.intakeOnProduction({
    invitation: owner.transports.assessment,
    invitationRelease: owner.transports.release,
    portalAuth: noPortalAuth,
    portalAuthRelease: noPortalAuth,
  });

  /** LABELLED DOUBLE: an owner confirmation that does not (or no longer) hold, in front of the REAL protected release. */
  const standIn = communications.intakeOnProduction({
    invitation: invitationOwnerDouble().assessment,
    invitationRelease: owner.transports.release,
    portalAuth: noPortalAuth,
    portalAuthRelease: noPortalAuth,
  });
  /** Every outbox message Communications' intake handler produced (its collector holds them, no table of this run does). */
  const outboxed: unknown[] = [];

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
        const { outbox, result } = yield* through.submit(published, SOURCE);
        outboxed.push(...outbox);
        return submissionOf(result);
      });

  /** The source worker over one committed delivery message; what Communications answered, for the case to read. */
  const publish = Effect.fn('InvitationTransportTest.publish')(function* publishReference(
    delivery: InvitationDeliveryReference,
    references: 'AS_PUBLISHED' | 'FICTIONAL_PRIVACY' = 'FICTIONAL_PRIVACY',
    through: Pick<typeof intake, 'submit'> = intake,
  ) {
    const answers: InvitationSubmission[] = [];
    const submitted = submit(references, through);
    yield* owner.publish(delivery, (request) => submitted(request).pipe(Effect.tap(recordInto(answers))));
    const [answer] = answers;
    assert(answer?.outcome === 'DECIDED', 'Communications decided nothing');
    return answer;
  });

  /** A message of one committed invitation, decided and waiting for its handoff. */
  const queued = Effect.fn('InvitationTransportTest.queued')(function* queuedIntent(
    delivery: InvitationDeliveryReference,
    through: Pick<typeof intake, 'submit'> = intake,
  ) {
    const { decision, requestId } = yield* publish(delivery, 'FICTIONAL_PRIVACY', through);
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

  /** What the proof of one committed invitation and its original address are, for the searches of a case. */
  const protectedOf = Effect.fn('InvitationTransportTest.protectedOf')(function* secretsOf(invitation: {
    readonly address: string;
    readonly delivery: InvitationDeliveryReference;
  }) {
    return { address: invitation.address, proof: yield* owner.proofOf(invitation.delivery) };
  });

  /**
   * Runs one case under a sink for every log level, console and stream write and span. The capture must have read its
   * control lines and the spans the case names; then nothing the case calls protected may be in anything captured, in any
   * outbox payload of Communications or in any of its stored rows.
   */
  const saysNothingProtected = <Failure, Requirements>(
    spans: readonly string[],
    run: Effect.Effect<readonly Protected[], Failure, Requirements>,
  ) =>
    Effect.gen(function* searched() {
      const sink = diagnostics();
      const held = yield* sink.capture(
        Effect.logInfo(CONTROL).pipe(
          Effect.andThen(
            Effect.sync(() => {
              console.info(CONTROL);
            }),
          ),
          Effect.andThen(run),
        ),
      );
      expectCaptureRead(sink, spans);
      expect(held.length > 0 && held.every(({ address, proof }) => address !== '' && proof !== '')).toBe(true);
      const protectedTexts = [
        ...held.flatMap(({ address, proof }) => [proof, `${INVITATION_OWNER_FICTIONS.claimLinkBase}${proof}`, address]),
        PROVIDER_KEY,
      ];
      const outbox = rendered(outboxed);
      expect(outbox).toContain('intentId');
      expect(leaksIn(protectedTexts, [...sink.logs, ...sink.output, ...sink.spans])).toEqual([]);
      expect(leaksIn(protectedTexts, [outbox, rendered(yield* communications.everyStoredRow)])).toEqual([]);
      return sink;
    });

  return {
    adapterOver,
    attemptsOf,
    communications,
    intake,
    outboxed,
    owner,
    privacy,
    protectedOf,
    publish,
    queued,
    releasesAsked,
    saysNothingProtected,
    standIn,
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

/** LABELLED: the trace a Shell signs for one handoff (#2380); communications-owner-admission proves it on the real Shell. */
const tracedTo = (intentId: string, delivery: InvitationDeliveryReference) => ({
  intentId,
  issueActionInvocationId: delivery.issueActionInvocationId,
  proofReference: delivery.proofReference,
});

const stopOf = (result: { readonly kind: string; readonly reasons?: readonly object[] }) =>
  result.kind === 'STOPPED' ? result.reasons?.[0] : result.kind;

const WORKSPACE = fileURLToPath(new URL('../..', import.meta.url));
const RESTART_CONFIG = 'scripts/integration/support/invitation-restart-worker-config.mts';
const PROVIDER_REQUEST = 'provider-request';
const IdempotencyKeySchema = Schema.String.pipe(Schema.brand('ObservedIdempotencyKey'), Schema.decodeTo(Schema.String));
const IntentIdSchema = Schema.String.pipe(Schema.brand('ObservedIntentId'), Schema.decodeTo(Schema.String));
const ObservationSchema = Schema.fromJsonString(
  Schema.Struct({
    event: Schema.Literals([PROVIDER_REQUEST, 'step']),
    idempotencyKey: Schema.optionalKey(IdempotencyKeySchema),
    intentId: IntentIdSchema,
    kind: Schema.optionalKey(Schema.String),
    pid: Schema.String,
    proofDigest: Schema.optionalKey(Schema.String),
    to: Schema.optionalKey(Schema.String),
  }),
);
const encodeInput = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** One handoff worker as its own OS process (`invitation-restart-worker.spec.mts`), run to its end or its death. */
const workerProcess = Effect.fn('InvitationTransportTest.workerProcess')(function* started(
  owner: InvitationOwnerAttachment,
  steps: readonly { readonly intentId: string; readonly provider: 'ACCEPT' | 'DIE_MID_CALL' }[],
) {
  const files = yield* FileSystem.FileSystem;
  const directory = yield* files.makeTempDirectoryScoped({ prefix: 'ontos-invitation-restart-' });
  const observations = path.join(directory, 'observations.jsonl');
  const input = path.join(directory, 'input.json');
  yield* files.writeFileString(input, encodeInput({ observations, owner, steps }));
  const child = yield* ChildProcess.make('mise', ['exec', '--', 'pnpm', 'exec', 'rstest', '-c', RESTART_CONFIG], {
    cwd: WORKSPACE,
    env: { INVITATION_RESTART_INPUT: input },
    extendEnv: true,
    stderr: 'pipe',
    stdin: 'ignore',
    stdout: 'pipe',
  });
  const [ended, stdout, stderr] = yield* Effect.all(
    [
      // a run that is killed has no exit code: asking for it fails with the signal
      child.exitCode.pipe(
        Effect.map((code) => `EXITED:${String(code)}`),
        Effect.catch((error) => Effect.succeed(`SIGNALLED:${error.message}`)),
      ),
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
    ],
    { concurrency: 3 },
  );
  const written = (yield* files.exists(observations)) ? yield* files.readFileString(observations) : '';
  const lines = yield* Effect.forEach(
    written.split('\n').filter((line) => line !== ''),
    (line) => Schema.decodeUnknownEffect(ObservationSchema)(line),
    { concurrency: 1 },
  );
  return { ended, lines, output: `${stdout}\n${stderr}` };
});

const FOREIGN = [
  ['another invitation', 'REFUSED'],
  ['another Counterparty', 'REFUSED'],
  ['another issuing invocation', 'REFUSED'],
  ['another proof', 'UNCONFIRMED'],
] as const;

/** The committed reference of one invitation, altered to name something of someone else. */
const altered = (
  foreign: (typeof FOREIGN)[number][0],
  delivery: InvitationDeliveryReference,
  other: InvitationDeliveryReference,
): InvitationDeliveryReference =>
  ({
    'another Counterparty': {
      ...delivery,
      counterpartyRef: { ...delivery.counterpartyRef, resourceId: 'counterparty-of-someone-else' },
    },
    'another invitation': { ...delivery, invitationRef: other.invitationRef },
    'another issuing invocation': { ...delivery, issueActionInvocationId: other.issueActionInvocationId },
    'another proof': { ...delivery, proofReference: randomUUID() },
  })[foreign];

/**
 * The provider unavailable AFTER the owner committed (CRT-02-C02): either it received the one request and answered 503,
 * which proves no refusal, or this deployment has no sender for the Tenant, so no request exists at all.
 */
const OUTAGES = [
  [
    'answers unavailable to the one request',
    'PROVIDER_503',
    1,
    { providerStatus: 503, reason: 'provider_unavailable' },
  ],
  ['is definitely not reached for want of a sender', 'NO_SENDER', 0, { reason: 'configuration' }],
] as const;
const NO_SENDER_TENANT = '00000000-0000-4000-8000-0000000000ff';

/** A deployment whose only sender is another Tenant's: it makes no request for this one. */
const withoutSender = () => {
  const adapter = resendAdapter(accepting());
  return {
    deploy: () => ({ layer: adapter.deployed(variablesOf(senderOf(NO_SENDER_TENANT))) }),
    requests: adapter.requests,
  };
};

const INVALIDATIONS = [
  ['revoked by the governed Action', 'REVOKE', 'SOURCE_REVOKED'],
  ['rotated by the governed resend', 'RESEND', 'SOURCE_SUPERSEDED'],
  ['past its expiry', 'EXPIRE', 'SOURCE_EXPIRED'],
  ['redeemed by the invitee', 'CLAIM', 'SOURCE_CONSUMED'],
  ['issued by an inviter who lost the authority', 'AUTHORITY', 'SOURCE_NO_LONGER_VALID'],
] as const;

describe('The real invitation owner and Communications, composed to the provider edge (#1680, #1405)', () => {
  layer(Composed.layer, { excludeTestServices: true, timeout: '300 seconds' })('one deployment', (it) => {
    it.effect(
      '[AC-D1, E23] a committed Action reaches the provider once, with the original address and the original proof',
      () =>
        Effect.gen(function* exactlyOnce() {
          const { adapterOver, attemptsOf, communications, intake, outboxed, owner, publish, queued, releasesAsked } =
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
            ['POST', `ontos-production-attempt-${attempt?.attemptId ?? ''}`],
          ]);
          const [body] = adapter.sent();
          assert(body !== undefined);
          expect(body.to).toEqual([invitation.address]);
          expect(body.attachments).toBeUndefined();
          expect(body.subject).toBe(APPROVED_COPY?.subject);
          const proof = proofInside(body.text);
          expect(yield* owner.isProofOf(invitation.delivery, proof)).toBe(true);
          assert.isDefined(body.html);
          for (const content of [body.text, body.html]) {
            expect(content).toContain(INVITATION_OWNER_FICTIONS.companyName);
            expect(content).toContain(proof);
            // PO 1B: the company name only, never what the invitee was intended to be allowed to do
            expect(content).not.toContain(INVITATION_OWNER_FICTIONS.intendedPermission);
            // #1405 AC-02: nor which Counterparty, invitation, company or Tenant it is; the claim page shows those only
            // after the recipient is verified
            for (const detail of [
              invitation.delivery.counterpartyRef.resourceId,
              invitation.delivery.invitationRef.resourceId,
              invitation.delivery.legalEntityId,
              invitation.delivery.invitationRef.tenantId,
            ]) {
              expect(content).not.toContain(detail);
            }
          }

          // a redelivery, a rebuilt adapter and the same delivery message again add no release and no request
          yield* intake.step(adapter.deploy(), intentId);
          expect(yield* publish(invitation.delivery)).toMatchObject({ replayed: true, requestId });
          yield* intake.step(adapter.deploy(), intentId);
          expect(adapter.requests).toHaveLength(1);
          expect(releasesAsked()).toEqual(['RELEASED']);
          expect(yield* attemptsOf(intentId)).toHaveLength(1);
          // acceptance is a transport fact: no claim, no grant, no other proof, and no principal or login for the invitee
          // (the count reads the inviter's own principal, so it is not an empty search)
          expect(untouched.principals).toBeGreaterThan(0);
          expect(yield* owner.ownerCounts).toEqual(untouched);
          // a person reading in the Tenant context sees nothing of a message scoped to the inviting company: history scope is
          // exact, whatever the source's visibility answer (this world answers VISIBLE); the company's own reader and the
          // Counterparty visibility Read are shown in `scripts/integration/invitation-history-visibility.test.mts`
          const reads = yield* communications.historyReads();
          expect((yield* reads.list()).items).toEqual([]);

          // the scan reads something first: the controls and the spans of both owners' halves of this flow
          const said = [...sink.logs, ...sink.output, ...sink.spans];
          expect([sink.logs, sink.output].map((lines) => lines.some((line) => line.includes(CONTROL)))).toEqual([
            true,
            true,
          ]);
          expect(
            [...SPAN.submit, ...SPAN.release, ...SPAN.step].filter(
              (name) => !sink.spans.some((span) => span.startsWith(`${name} `)),
            ),
          ).toEqual([]);
          // the deployed Action runs in its own runtime: its lines reach this capture too
          expect(sink.output.some((line) => line.includes('/actions/create-counterparty-access-invitation'))).toBe(
            true,
          );
          const link = `${INVITATION_OWNER_FICTIONS.claimLinkBase}${proof}`;
          expect(leaksIn([proof, link, invitation.address, PROVIDER_KEY], said)).toEqual([]);
          // nor in any row of either owner or of Core, nor in the history or Communications' outbox payloads
          const kept = [
            rendered(yield* communications.everyStoredRow),
            rendered(yield* communications.historyOfRequest(requestId)),
            rendered(outboxed),
          ];
          expect(kept[0]).toContain(invitation.delivery.proofReference);
          expect(kept[1]).toContain('ACCEPTED');
          expect(kept[2]).toContain(intentId);
          expect(leaksIn([proof, link, invitation.address, INVITATION_OWNER_FICTIONS.companyName], kept)).toEqual([]);
          // the same search finds the proof's reference, which the owner does store
          expect(yield* owner.tablesHolding(invitation.delivery.proofReference)).not.toEqual([]);
          expect(yield* owner.tablesHolding(proof)).toEqual([]);
          expect(yield* owner.tablesHolding(invitation.address)).toEqual([]);
        }),
    );

    it.effect(
      '[control] a message queued and gated on the stand-in confirmation is sent when the release releases',
      () =>
        Effect.gen(function* standInCanSend() {
          const { adapterOver, owner, queued, releasesAsked, standIn } = yield* Composed;
          const invitation = yield* owner.create();
          const { intentId } = yield* queued(invitation.delivery, standIn);
          const provider = adapterOver();
          const asked = releasesAsked().length;
          expect((yield* standIn.step(provider.deploy(), intentId)).kind).toBe('HANDED_OFF');
          expect(releasesAsked().slice(asked)).toEqual(['RELEASED']);
          expect(provider.sent().map(({ to }) => to)).toEqual([[invitation.address]]);
        }),
    );

    it.effect(
      '[negative race, #1664] an owner transaction still open reaches no provider and is not judged invalid; committed, it does once',
      () =>
        Effect.gen(function* committedLater() {
          const world = yield* Composed;
          const { adapterOver, attemptsOf, communications, intake, owner, queued, releasesAsked, standIn, submit } =
            world;
          yield* world.saysNothingProtected(
            [...SPAN.submit, ...SPAN.assess, ...SPAN.release, ...SPAN.step],
            Effect.gen(function* race() {
              const held = yield* owner.openCreation();
              const provider = adapterOver();
              const before = yield* communications.intentRows;
              const asked = releasesAsked().length;
              const reads = owner.reads.length;
              // the reference is visible before its commit (injected: the product commits both together); an unconfirmed
              // source is not final, so the hop waits while the invitation is valid (T3-31): a deferral, never a rejection
              for (let delivery = 0; delivery < 2; delivery += 1) {
                const failure = yield* owner.publish(held.delivery, submit('FICTIONAL_PRIVACY')).pipe(Effect.flip);
                expect(Schema.is(OutboxWorkerDeferred)(failure)).toBe(true);
              }
              expect(owner.reads.slice(reads).map(({ answer }) => answer)).toEqual(['UNCONFIRMED', 'UNCONFIRMED']);
              expect(yield* communications.intentRows).toHaveLength(before.length);

              // had a message of it been queued all the same: the release refuses it, and so do the gates
              const { intentId } = yield* queued(held.delivery, standIn);
              expect(stopOf(yield* standIn.step(provider.deploy(), intentId))).toMatchObject({ proven: false });
              expect(releasesAsked().slice(asked)).toEqual(['UNCONFIRMED']);
              expect(stopOf(yield* intake.step(provider.deploy(), intentId))).toMatchObject({ proven: false });
              expect(releasesAsked()).toHaveLength(asked + 1);
              expect(provider.requests).toHaveLength(0);
              expect(yield* attemptsOf(intentId)).toEqual([]);

              // temporary invisibility was never a final answer: the same message, once the operation committed
              yield* held.settle('COMMIT');
              expect((yield* intake.step(provider.deploy(), intentId)).kind).toBe('HANDED_OFF');
              expect(provider.sent().map(({ to }) => to)).toEqual([[held.address]]);
              expect(yield* owner.isProofOf(held.delivery, proofInside(provider.sent()[0]?.text ?? ''))).toBe(true);
              return [{ address: held.address, proof: held.proof }];
            }),
          );
        }),
    );

    it.effect('[AC-D1] a rolled back creation is never released or submitted, even for a message queued for it', () =>
      Effect.gen(function* rolledBack() {
        const world = yield* Composed;
        const { adapterOver, attemptsOf, communications, intake, owner, queued, releasesAsked, standIn, submit } =
          world;
        yield* world.saysNothingProtected(
          [...SPAN.submit, ...SPAN.assess, ...SPAN.release, ...SPAN.step],
          Effect.gen(function* rollback() {
            const provider = adapterOver();
            const intents = (yield* communications.intentRows).length;
            const asked = releasesAsked().length;
            const held = yield* owner.openCreation();
            const reads = owner.reads.length;
            yield* owner.publish(held.delivery, submit('FICTIONAL_PRIVACY')).pipe(Effect.flip);
            yield* held.settle('ROLLBACK');
            yield* owner.publish(held.delivery, submit('FICTIONAL_PRIVACY')).pipe(Effect.flip);
            expect(owner.reads.slice(reads).map(({ answer }) => answer)).toEqual(['UNCONFIRMED', 'UNCONFIRMED']);
            expect(yield* communications.intentRows).toHaveLength(intents);

            const { intentId } = yield* queued(held.delivery, standIn);
            expect(stopOf(yield* standIn.step(provider.deploy(), intentId))).toMatchObject({ proven: false });
            expect(releasesAsked().slice(asked)).toEqual(['UNCONFIRMED']);
            expect(stopOf(yield* intake.step(provider.deploy(), intentId))).toMatchObject({ proven: false });
            expect(releasesAsked()).toHaveLength(asked + 1);
            expect(provider.requests).toHaveLength(0);
            expect(yield* attemptsOf(intentId)).toEqual([]);

            // the governed Action that fails after sealing commits no proof and no delivery message
            const messages = (yield* owner.messages).length;
            const { proofs } = yield* owner.ownerCounts;
            const allowDelivery = yield* owner.refuseDelivery;
            expect(yield* owner.tryCreate).toBe(503);
            yield* allowDelivery;
            expect(yield* owner.messages).toHaveLength(messages);
            expect(yield* owner.ownerCounts).toMatchObject({ proofs });
            return [{ address: held.address, proof: held.proof }];
          }),
        );
      }),
    );

    it.effect.each(INVALIDATIONS)(
      '[AC-D1, #1665] a waiting message whose proof was %s is never released or submitted',
      ([, change, cause]) =>
        Effect.gen(function* invalidated() {
          const world = yield* Composed;
          const { adapterOver, attemptsOf, intake, owner, publish, queued, releasesAsked } = world;
          yield* world.saysNothingProtected(
            [...SPAN.submit, ...SPAN.assess, ...SPAN.step],
            Effect.gen(function* invalidation() {
              const invitation = yield* owner.create();
              const original = yield* world.protectedOf(invitation);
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
              if (Option.isNone(replacement)) {
                return [original];
              }

              // rotation: only the owner's own new message sends, once, with the new proof and the same expiry
              expect(replacement.value.delivery.expiresAt).toBe(invitation.delivery.expiresAt);
              const next = yield* queued(replacement.value.delivery);
              expect((yield* intake.step(provider.deploy(), next.intentId)).kind).toBe('HANDED_OFF');
              const [sent, ...others] = provider.sent();
              expect(others).toEqual([]);
              const proof = proofInside(sent?.text ?? '');
              expect(yield* owner.isProofOf(replacement.value.delivery, proof)).toBe(true);
              expect(yield* owner.isProofOf(invitation.delivery, proof)).toBe(false);
              return [original, { address: replacement.value.address, proof }];
            }),
          );
        }),
    );

    it.effect('[AC-D1] a revocation between the gates and the release is refused by the release itself', () =>
      Effect.gen(function* lateRevocation() {
        const world = yield* Composed;
        const { adapterOver, attemptsOf, intake, owner, queued, releasesAsked } = world;
        yield* world.saysNothingProtected(
          [...SPAN.assess, ...SPAN.release, ...SPAN.step],
          Effect.gen(function* refusedRelease() {
            const invitation = yield* owner.create();
            const held = yield* world.protectedOf(invitation);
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
            return [held];
          }),
        );
      }),
    );

    it.effect('an invitation revoked before its message is decided queues nothing, and its release refuses', () =>
      Effect.gen(function* revokedBeforeIntake() {
        const world = yield* Composed;
        const { adapterOver, attemptsOf, owner, publish, queued, releasesAsked, standIn } = world;
        yield* world.saysNothingProtected(
          [...SPAN.submit, ...SPAN.assess, ...SPAN.release, ...SPAN.step],
          Effect.gen(function* revoked() {
            const invitation = yield* owner.create();
            const held = yield* world.protectedOf(invitation);
            yield* owner.revoke(invitation);
            const asked = releasesAsked().length;
            const reads = owner.reads.length;
            const { decision } = yield* publish(invitation.delivery);
            expect(owner.reads.slice(reads).map(({ answer }) => answer)).toEqual(['REFUSED']);
            expect(decision).toEqual({ kind: 'NO_MESSAGE', reason: 'SOURCE_REVOKED' });

            // a message that was queued for such a proof all the same still meets the release
            const second = yield* owner.create();
            const other = yield* world.protectedOf(second);
            yield* owner.revoke(second);
            const { intentId } = yield* queued(second.delivery, standIn);
            const provider = adapterOver();
            expect(stopOf(yield* standIn.step(provider.deploy(), intentId))).toMatchObject({
              cause: 'SOURCE_REVOKED',
              proven: true,
            });
            expect(releasesAsked().slice(asked)).toEqual(['REFUSED']);
            expect(provider.requests).toHaveLength(0);
            expect(yield* attemptsOf(intentId)).toEqual([]);
            return [held, other];
          }),
        );
      }),
    );

    it.effect(
      '[AC-D2, #1663] an owner that cannot answer or release sends nothing and is asked again, never judged invalid',
      () =>
        Effect.gen(function* unavailable() {
          const world = yield* Composed;
          const { adapterOver, attemptsOf, intake, owner, queued, releasesAsked } = world;
          yield* world.saysNothingProtected(
            [...SPAN.assess, ...SPAN.release, ...SPAN.step],
            Effect.gen(function* outage() {
              const invitation = yield* owner.create();
              const held = yield* world.protectedOf(invitation);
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
              expect(yield* owner.isProofOf(invitation.delivery, proofInside(provider.sent()[0]?.text ?? ''))).toBe(
                true,
              );
              return [held];
            }),
          );
        }),
    );

    it.effect('[AC-11] an inviting company without an approved name stops before any release', () =>
      Effect.gen(function* unnamed() {
        const world = yield* Composed;
        const { adapterOver, intake, owner, queued, releasesAsked } = world;
        yield* world.saysNothingProtected(
          [...SPAN.assess, ...SPAN.step],
          Effect.gen(function* missingName() {
            const invitation = yield* owner.create();
            const held = yield* world.protectedOf(invitation);
            const { intentId } = yield* queued(invitation.delivery);
            const provider = adapterOver();
            const asked = releasesAsked().length;
            owner.facts.companyName = 'MISSING';
            const result = yield* intake.step(provider.deploy(), intentId);
            owner.facts.companyName = 'APPROVED';
            expect(stopOf(result)).toMatchObject({ cause: 'SOURCE_CONTENT_NOT_APPROVED', proven: true });
            expect(releasesAsked()).toHaveLength(asked);
            expect(provider.requests).toHaveLength(0);
            return [held];
          }),
        );
      }),
    );

    it.effect('[AC-07] a Privacy prohibition and an undecided Privacy stop with different causes', () =>
      Effect.gen(function* privacyStops() {
        const world = yield* Composed;
        const { adapterOver, intake, owner, privacy, queued, releasesAsked } = world;
        yield* world.saysNothingProtected(
          [...SPAN.assess, ...SPAN.step],
          Effect.gen(function* stops() {
            const provider = adapterOver();
            const asked = releasesAsked().length;
            const categories: unknown[] = [];
            const held: Protected[] = [];
            for (const outcome of ['NOT_ALLOWED', 'INDETERMINATE'] as const) {
              const invitation = yield* owner.create();
              held.push(yield* world.protectedOf(invitation));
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
            return held;
          }),
        );
      }),
    );

    it.effect('the request as the product publishes it today, with no Privacy reference, reaches no provider', () =>
      Effect.gen(function* asPublished() {
        const world = yield* Composed;
        const { adapterOver, intake, owner, publish, releasesAsked } = world;
        yield* world.saysNothingProtected(
          [...SPAN.submit, ...SPAN.assess, ...SPAN.step],
          Effect.gen(function* published() {
            const invitation = yield* owner.create();
            const held = yield* world.protectedOf(invitation);
            const provider = adapterOver();
            const asked = releasesAsked().length;
            const { decision } = yield* publish(invitation.delivery, 'AS_PUBLISHED');
            assert(decision.kind === 'MESSAGE_INTENTS');
            expect(decision.intents.map(({ reason, status }) => [status, reason])).toEqual([
              ['SUPPRESSED', 'PRIVACY_CONTEXT_AMBIGUOUS'],
            ]);
            for (const { intentId } of decision.intents) {
              expect((yield* intake.step(provider.deploy(), intentId)).kind).not.toBe('HANDED_OFF');
            }
            expect(releasesAsked()).toHaveLength(asked);
            expect(provider.requests).toHaveLength(0);
            return [held];
          }),
        );
      }),
    );

    it.effect(
      '[E23, E25] a lost provider answer stays unknown with one request; only a new owner resend brings a new message',
      () =>
        Effect.gen(function* unknownEffect() {
          const world = yield* Composed;
          const { adapterOver, attemptsOf, intake, owner, publish, queued, releasesAsked } = world;
          yield* world.saysNothingProtected(
            [...SPAN.assess, ...SPAN.release, ...SPAN.step],
            Effect.gen(function* lostAnswer() {
              const invitation = yield* owner.create();
              const original = yield* world.protectedOf(invitation);
              const { intentId } = yield* queued(invitation.delivery);
              const lost = adapterOver(answerLost);
              const before = yield* owner.ownerCounts;
              const asked = releasesAsked().length;
              expect((yield* intake.step(lost.deploy(), intentId)).kind).toBe('HANDED_OFF');
              // redelivery, a rebuilt adapter and the same committed message again
              yield* intake.step(lost.deploy(), intentId);
              expect(yield* publish(invitation.delivery)).toMatchObject({ replayed: true });
              yield* intake.step(lost.deploy(), intentId);
              expect(lost.requests).toHaveLength(1);
              expect(releasesAsked()).toHaveLength(asked + 1);
              expect((yield* attemptsOf(intentId)).map(({ state }) => state)).toEqual(['INDETERMINATE']);
              expect(yield* owner.ownerCounts).toEqual(before);

              const resent = yield* owner.resend(invitation);
              const replacement = yield* world.protectedOf(resent);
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
              return [original, replacement];
            }),
          );
        }),
    );

    it.effect.each(OUTAGES)(
      '[#1798, CRT-02-C02] after the owner commit a provider that %s leaves the same pending invitation and no new proof',
      ([, outage, requests, evidence]) =>
        Effect.gen(function* retainedPending() {
          const world = yield* Composed;
          const { adapterOver, attemptsOf, intake, owner, queued } = world;
          yield* world.saysNothingProtected(
            [...SPAN.submit, ...SPAN.assess, ...SPAN.release, ...SPAN.step],
            Effect.gen(function* providerUnavailable() {
              const invitation = yield* owner.create();
              const held = yield* world.protectedOf(invitation);
              // the commit receipt: a new public owner read finds the invitation before anything is asked of a provider
              const committed = yield* owner.read(invitation);
              expect(committed.invitation).toMatchObject({
                invitationRef: invitation.delivery.invitationRef,
                revision: invitation.revision,
                state: 'PENDING',
              });
              expect(committed.delivery).toEqual({ state: 'NOT_OBSERVED' });
              const { intentId } = yield* queued(invitation.delivery);
              const owned = yield* owner.ownerCounts;
              const messages = yield* owner.messages;

              const unavailable =
                outage === 'NO_SENDER'
                  ? withoutSender()
                  : adapterOver(providerAnswering(503, { name: 'service_unavailable' }));
              yield* intake.step(unavailable.deploy(), intentId);
              expect(unavailable.requests).toHaveLength(requests);
              const [attempt, ...others] = yield* attemptsOf(intentId);
              expect([attempt?.state, others.length]).toEqual(['UNAVAILABLE', 0]);
              expect(attempt?.evidence).toMatchObject({ kind: 'UNAVAILABLE', ...evidence });

              // a fresh read: the same pending invitation, no recorded send, no claim, no grant and no replacement proof
              expect(yield* owner.read(invitation)).toEqual(committed);
              expect(yield* owner.ownerCounts).toEqual(owned);
              expect(yield* owner.messages).toEqual(messages);
              expect(yield* owner.proofOf(invitation.delivery)).toBe(held.proof);
              return [held];
            }),
          );
        }),
    );

    it.effect('[#1663] without an onboarded invitation message nothing is queued, released or submitted', () =>
      Effect.gen(function* notOnboarded() {
        const world = yield* Composed;
        const { adapterOver, attemptsOf, communications, owner, queued, releasesAsked, submit } = world;
        yield* world.saysNothingProtected(
          [...SPAN.submit, ...SPAN.assess, ...SPAN.step],
          Effect.gen(function* withoutType() {
            const invitation = yield* owner.create();
            const held = yield* world.protectedOf(invitation);
            const notYet = yield* world.withoutOnboarding();
            const known = (yield* communications.intentRows).length;
            const asked = releasesAsked().length;
            const answers: InvitationSubmission[] = [];
            const submitted = submit('FICTIONAL_PRIVACY', notYet);
            yield* owner
              .publish(invitation.delivery, (request) => submitted(request).pipe(Effect.tap(recordInto(answers))))
              .pipe(Effect.exit);
            expect(answers).toMatchObject([{ decision: { kind: 'NO_MESSAGE', reason: 'UNKNOWN_PURPOSE' } }]);
            expect(yield* communications.intentRows).toHaveLength(known);

            // a message an onboarded Communications queued, handed off by one that is not
            const second = yield* owner.create();
            const other = yield* world.protectedOf(second);
            const { intentId } = yield* queued(second.delivery);
            const provider = adapterOver();
            expect(yield* notYet.step(provider.deploy(), intentId)).toMatchObject({
              kind: 'STOPPED',
              reasons: [{ cause: 'TYPE_NOT_APPROVED', proven: true }],
            });
            expect(releasesAsked()).toHaveLength(asked);
            expect(provider.requests).toHaveLength(0);
            expect(yield* attemptsOf(intentId)).toEqual([]);
            return [held, other];
          }),
        );
      }),
    );

    it.effect.each(FOREIGN)(
      '[AC-D3, #1663] a reference naming %s gets %s from the owner and its release, and reaches no provider',
      ([foreign, answer]) =>
        Effect.gen(function* foreignBinding() {
          const world = yield* Composed;
          const { adapterOver, attemptsOf, communications, owner, queued, releasesAsked, standIn, submit } = world;
          yield* world.saysNothingProtected(
            [...SPAN.submit, ...SPAN.assess, ...SPAN.release, ...SPAN.step],
            Effect.gen(function* foreignReference() {
              const invitation = yield* owner.create();
              const second = yield* owner.create();
              const other = yield* owner.create();
              const held = yield* Effect.forEach([invitation, second, other], world.protectedOf, { concurrency: 1 });
              const asked = releasesAsked().length;
              const known = intentIdsOf(yield* communications.intentRows);
              const reads = owner.reads.length;
              yield* owner
                .publish(altered(foreign, invitation.delivery, other.delivery), submit('FICTIONAL_PRIVACY'))
                .pipe(Effect.exit);
              expect(answersOf(owner.reads.slice(reads))).toEqual([answer]);
              expect(waitingSince(known, yield* communications.intentRows)).toEqual([]);

              // a confirmation held for one binding does not release another: the handoff runs and the release refuses
              const { intentId } = yield* queued(altered(foreign, second.delivery, other.delivery), standIn);
              const provider = adapterOver();
              expect(stopOf(yield* standIn.step(provider.deploy(), intentId))).toMatchObject({
                proven: answer === 'REFUSED',
              });
              expect(releasesAsked().slice(asked)).toEqual([answer]);
              expect(provider.requests).toHaveLength(0);
              expect(yield* attemptsOf(intentId)).toEqual([]);
              return held;
            }),
          );
        }),
    );

    it.effect(
      '[#2380] a handoff traced to one invitation gets no other Current proof of the company, and reaches no provider',
      () =>
        Effect.gen(function* tracedHandoff() {
          const world = yield* Composed;
          const { adapterOver, attemptsOf, intake, owner, queued, releasesAsked } = world;
          yield* world
            .saysNothingProtected(
              [...SPAN.assess, ...SPAN.release, ...SPAN.step],
              Effect.gen(function* traced() {
                const invitation = yield* owner.create();
                const other = yield* owner.create();
                const held = yield* Effect.forEach([invitation, other], world.protectedOf, { concurrency: 1 });
                const provider = adapterOver();
                const asked = releasesAsked().length;
                const swapped = [
                  { proofReference: other.delivery.proofReference },
                  { issueActionInvocationId: other.delivery.issueActionInvocationId },
                  { intentId: randomUUID() },
                ];
                for (const swap of swapped) {
                  const waiting = yield* owner.create();
                  const { intentId } = yield* queued(waiting.delivery);
                  owner.signedHandoff.current = Option.some({ ...tracedTo(intentId, waiting.delivery), ...swap });
                  expect(stopOf(yield* intake.step(provider.deploy(), intentId))).toEqual({
                    category: 'SOURCE_STALE',
                    cause: 'SOURCE_STATE_INELIGIBLE',
                    proven: true,
                  });
                  expect(yield* attemptsOf(intentId)).toEqual([]);
                }
                expect(releasesAsked().slice(asked)).toEqual(['REFUSED', 'REFUSED', 'REFUSED']);
                expect(provider.requests).toHaveLength(0);

                // each of two Current invitations of the company, under its own trace, sends its own proof once
                for (const own of [invitation, other]) {
                  const { intentId } = yield* queued(own.delivery);
                  owner.signedHandoff.current = Option.some(tracedTo(intentId, own.delivery));
                  expect((yield* intake.step(provider.deploy(), intentId)).kind).toBe('HANDED_OFF');
                  const sent = provider.sent().at(-1);
                  expect(sent?.to).toEqual([own.address]);
                  expect(yield* owner.isProofOf(own.delivery, proofInside(sent?.text ?? ''))).toBe(true);
                }
                expect(provider.requests).toHaveLength(2);
                return held;
              }),
            )
            .pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  owner.signedHandoff.current = Option.none();
                }),
              ),
            );
        }),
    );

    it.effect(
      '[restart] another OS process hands off the queued original proof, and one killed mid-call is not followed by a resend',
      () =>
        Effect.gen(function* restarted() {
          const world = yield* Composed;
          const { attemptsOf, owner, queued } = world;
          yield* world.saysNothingProtected(
            [...SPAN.submit, ...SPAN.assess],
            Effect.gen(function* acrossProcesses() {
              const first = yield* owner.create();
              const second = yield* owner.create();
              const held = yield* Effect.forEach([first, second], world.protectedOf, { concurrency: 1 });
              const handedOff = yield* queued(first.delivery);
              const interrupted = yield* queued(second.delivery);
              const attachment = yield* owner.attachment;

              const killed = yield* workerProcess(attachment, [
                { intentId: handedOff.intentId, provider: 'ACCEPT' },
                { intentId: interrupted.intentId, provider: 'DIE_MID_CALL' },
              ]);
              expect(killed.ended).toMatch(/^SIGNALLED:/u);
              // the second step never returned: the process was gone with the request received
              expect(killed.lines.map(({ event, intentId, kind }) => [event, intentId, kind])).toEqual([
                [PROVIDER_REQUEST, handedOff.intentId, undefined],
                ['step', handedOff.intentId, 'HANDED_OFF'],
                [PROVIDER_REQUEST, interrupted.intentId, undefined],
              ]);
              expect(killed.lines.map(({ pid }) => pid)).not.toContain(String(process.pid));
              const requests = killed.lines.filter(({ event }) => event === PROVIDER_REQUEST);
              for (const [index, invitation] of [first, second].entries()) {
                const request = requests[index];
                const [attempt] = yield* attemptsOf([handedOff, interrupted][index]?.intentId ?? '');
                expect([request?.to, request?.idempotencyKey]).toEqual([
                  invitation.address,
                  `ontos-production-attempt-${attempt?.attemptId ?? ''}`,
                ]);
                expect(yield* owner.isProofDigestOf(invitation.delivery, request?.proofDigest ?? '')).toBe(true);
              }
              const attempts = [
                yield* attemptsOf(handedOff.intentId),
                yield* attemptsOf(interrupted.intentId),
              ] as const;
              expect(statesOf(attempts)).toEqual([['ACCEPTED'], ['PREPARED']]);

              // a third process redelivers both messages: nothing reaches the provider again
              const redelivered = yield* workerProcess(attachment, [
                { intentId: handedOff.intentId, provider: 'ACCEPT' },
                { intentId: interrupted.intentId, provider: 'ACCEPT' },
              ]);
              expect(redelivered.ended).toBe('EXITED:0');
              expect(redelivered.lines.map(({ event, kind }) => [event, kind])).toEqual([
                ['step', 'SKIPPED:ALREADY_FINISHED'],
                ['step', 'PREPARED_CALL_UNRESOLVED'],
              ]);
              expect([yield* attemptsOf(handedOff.intentId), yield* attemptsOf(interrupted.intentId)]).toEqual(
                attempts,
              );

              // what the two processes printed is searched too, after it is shown to hold their own log lines
              const printed = [killed.output, redelivered.output];
              expect(printed.map((output) => output.includes('invitation-restart-worker-started'))).toEqual([
                true,
                true,
              ]);
              expect(
                leaksIn(
                  held.flatMap(({ address, proof }) => [address, proof]),
                  printed,
                ),
              ).toEqual([]);
              return held;
            }),
          );
        }),
      300_000,
    );
  });
});
