import type {
  BoundSubmission,
  CallAuthorization,
  MessageTransport,
  NotSubmittedResult,
  PreparedSubmission,
} from '@app/communications-contracts/prepared-submission';
import { DeliveryAttemptIdSchema, MessageIntentIdSchema } from '@app/communications-contracts/communication-intake';
import { ObservationTenantIdSchema } from '@app/communications-contracts/message-handoff';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Layer, Option, Redacted } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  HandoffConfigurationUnavailable,
  HandoffStoreUnavailable,
  OwnerUnavailableRetryDue,
  processIntentHandoff,
  requireRedeliveryWhenRetryDue,
} from '../../src/handoff/process-intent-handoff.ts';
import type { ScopedRunner } from '../../src/handoff/process-intent-handoff.ts';
import { MessageHandoff, unavailableMessageHandoffLayer } from '../../src/domain/handoff/message-handoff.ts';
import {
  ProtectedReleaseAnswer,
  unavailableProtectedReleaseLayer,
} from '../../src/domain/handoff/protected-release.ts';
import type { ProtectedReleaseRequest } from '../../src/domain/handoff/protected-release.ts';
import { ProtectedReleaseUnavailable } from '../../src/domain/handoff/protected-release-errors.ts';
import { CommunicationResourceIdSchema } from '../../src/domain/catalog/vocabulary.ts';
import { attemptIdOf } from '../../src/domain/intake/identity.ts';
import { CurrentOwnerReading } from '../../src/integrations/owner-reading.ts';
import { intentDocumentPins, templateRevisions } from '../../src/database/schema.ts';
import type { MessageIntentIdSchema as IntentId } from '../../shared/communication-intake.ts';
import { fixtureRecovery } from '../unit/support/catalog-fixtures.ts';
import { privacyAllowed, privacyNotAllowed } from '../unit/support/privacy-fixtures.ts';
import {
  binding as recipientBinding,
  ORIGINAL_ADDRESS,
  usable,
  usableWithMask,
} from '../unit/support/recipient-fixtures.ts';
import { RecipientGateVerdict } from '../../src/domain/recipient/current-gate.ts';
import { around, BEGIN, permitsOf } from '../support/call-boundary-world.spec.ts';
import { activateDocumentText, documentPolicyOf, LINK_SLOT } from '../support/document-world.spec.ts';
import { assetRef } from '../support/document-owner-double.ts';
import { scopedIn } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import {
  communicationRequest,
  DOUBLE_CALL_TIMEOUT_MS,
  faithfulReleaseOf,
  handoffDouble,
  handoffResultOf,
  originalRecipient,
  providerBindingOf,
} from '../support/intake-fixtures.ts';
import type { ReleaseScript } from '../support/intake-fixtures.ts';
import { decided } from '../support/intake-world.ts';
import { FIXTURE_SOURCE_MODULE_KEY } from '../support/intake-runner.ts';
import { makeRuntimeDatabase, nativeServices } from '../support/persistence.fixture.ts';
import { activateText, BODY_MARK, decideSlotIntent, SECRET, SLOT, slotType, slotWorld } from '../support/slot-world.ts';
import { companyA } from '../support/template-fixtures.ts';
import {
  answers,
  attemptsOf,
  kindOf,
  observationsOf,
  recoveriesOf,
  runnerFailingAt,
  stepWith,
  stopsOf,
} from '../support/recovery-world.ts';

/**
 * [#1617] The boundary between Communications and the Messaging Adapter on native PostgreSQL as the runtime role, through
 * the REAL scoped routines: what Communications prepares and releases BEFORE the attempt, what it hands the transport,
 * and every stop that keeps the transport from being asked. The transport, the protected release and the owners are
 * LABELLED DOUBLES that record every call, so "no request" is a measured fact. All copy, addresses and secrets are fictional.
 */

const OTHER = '00000000-0000-4000-8000-0000000000ff';
const unreadableAnswer = { kind: 'INDETERMINATE', reason: 'response_invalid' };

const setup = (types?: Parameters<typeof slotWorld>[1], recipients?: Parameters<typeof slotWorld>[2]) =>
  makeRuntimeDatabase().pipe(Effect.flatMap((database) => slotWorld(database, types, recipients)));

const decide = (...options: Parameters<typeof decideSlotIntent>) =>
  decideSlotIntent(...options).pipe(Effect.map(({ intentId }) => intentId));

const revisionRows = (world: World) => world.read((tx) => tx.select().from(templateRevisions));

/** What a prepared submission says, with its protected values read, so a test can assert the whole of it. */
const revealed = (submission: PreparedSubmission | undefined) =>
  submission === undefined
    ? undefined
    : {
        ...submission,
        html: submission.html === undefined ? undefined : Redacted.value(submission.html),
        subject: Redacted.value(submission.subject),
        text: Redacted.value(submission.text),
        to: Redacted.value(submission.to),
      };

const nothingSubmitted = Effect.fn('PreparedSubmissionTest.nothingSubmitted')(function* nothing(
  world: World,
  handoff: ReturnType<typeof handoffDouble>,
  intentId: typeof IntentId.Type,
) {
  expect(handoff.bound).toEqual([]);
  expect(handoff.calls).toEqual([]);
  expect(yield* attemptsOf(world, intentId)).toEqual([]);
});

/**
 * Wraps the labelled transport: before the authorized call, the very closure it bound is asked under each other identity, and
 * how many calls had reached the scripted provider by then is recorded.
 */
const probingTransport = (handoff: ReturnType<typeof handoffDouble>) => {
  const altered: unknown[] = [];
  const authorizations: CallAuthorization[] = [];
  const reachedBeforeAuthorized: number[] = [];
  const other = '00000000-0000-4000-8000-0000000000ff';
  const probed = (submit: BoundSubmission['submit']) =>
    Effect.fn('PreparedSubmissionTest.probe')(function* probe(authorization: CallAuthorization) {
      authorizations.push(authorization);
      const wrong = yield* Effect.forEach(
        [
          { ...authorization, tenantId: ObservationTenantIdSchema.make(other) },
          { ...authorization, intentId: MessageIntentIdSchema.make(other) },
          { ...authorization, attemptId: DeliveryAttemptIdSchema.make(other) },
        ],
        submit,
        { concurrency: 1 },
      );
      altered.push(...wrong.map(({ outcome }) => outcome));
      reachedBeforeAuthorized.push(handoff.calls.length);
      return yield* submit(authorization);
    });
  const wrap = (transport: MessageTransport): MessageTransport => ({
    bind: (message) =>
      transport
        .bind(message)
        .pipe(
          Effect.map((result) =>
            result.kind === 'NOT_SUBMITTED' ? result : { ...result, submit: probed(result.submit) },
          ),
        ),
  });
  const layer = Layer.effect(MessageHandoff, MessageHandoff.pipe(Effect.map(wrap))).pipe(Layer.provide(handoff.layer));
  return { altered, authorizations, layer, reachedBeforeAuthorized };
};

describe('the prepared transport input of one attempt (#1617 AC1 AC2)', () => {
  it.live(
    'carries the original identities, channel, language, exact pin and the released content, and nothing else',
    () =>
      Effect.gen(function* wholeInput() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const run = yield* world.runner.submit(
          world.tenantId,
          communicationRequest({
            bindings: [originalRecipient('customer-1')],
            legalEntityId: companyA,
            occurrenceId: 'fixture-occurrence-le',
            tenantId: world.tenantId,
          }),
          '00000000-0000-4000-8000-0000000000a9',
          FIXTURE_SOURCE_MODULE_KEY,
          companyA,
        );
        const result = decided(run);
        const [intent] = result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : [];
        const intentId = intent?.intentId ?? (yield* Effect.die('one intent'));
        expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
        const attemptId = yield* attemptIdOf(intentId, 1);
        const csRevision = (yield* revisionRows(world)).find(({ revisionId }) =>
          handoff.calls.some(({ template }) => template.revisionId === revisionId),
        );
        expect(handoff.calls).toHaveLength(1);
        expect(revealed(handoff.calls[0])).toEqual({
          attemptId,
          channel: 'email',
          documents: [],
          html: `<p>[FICTIONAL TEST COPY] ${BODY_MARK}: ${SECRET}</p>`,
          intentId,
          legalEntityId: companyA,
          purpose: 'fixture.single',
          recipientRef: originalRecipient('customer-1').recipientRef,
          recipientRole: 'original-recipient',
          subject: '[FICTIONAL TEST COPY] cs',
          template: {
            contentDigest: csRevision?.contentDigest,
            language: 'cs',
            revisionId: csRevision?.revisionId,
            revisionNumber: 1,
          },
          tenantId: world.tenantId,
          text: `[FICTIONAL TEST COPY] ${BODY_MARK}: ${SECRET}`,
          to: ORIGINAL_ADDRESS,
          typeId: 'fixture.single-message',
        });
        // the release was asked for exactly this attempt and content, about the endpoint the gates bound, without an address
        expect(world.release.requests).toEqual([
          {
            binding: { attemptId, intentId, templateContentDigest: csRevision?.contentDigest },
            boundEndpoint: {
              channel: 'email',
              contactRef: originalRecipient('customer-1').originalContact?.contactRef,
              contactRevision: 1,
              mask: 'p***@example.test',
            },
            legalEntityId: companyA,
            occurrence: { occurrenceId: 'fixture-occurrence-le', revision: 1 },
            ownerSlots: [SLOT],
            ownerValueNames: [],
            purpose: 'fixture.single',
            recipientRef: originalRecipient('customer-1').recipientRef,
            recipientScope: { legalEntityId: companyA, tenantId: world.tenantId },
            sourceModule: 'fixture.source',
            tenantId: world.tenantId,
            typeId: 'fixture.single-message',
          },
        ]);
        expect((yield* attemptsOf(world, intentId)).map((row) => [row.attemptId, row.state])).toEqual([
          [attemptId, 'ACCEPTED'],
        ]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('keeps the protected content out of every stored row, outbox message and ordinary result (AC5)', () =>
    Effect.gen(function* noCopy() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const intentId = yield* decide(world);
      const processing = yield* stepWith(world, handoff, intentId);
      expect(Redacted.value(handoff.calls[0]?.text ?? Redacted.make(''))).toContain(SECRET);
      const everything = yield* world.database.everyRowOf(world.tenantId, {
        schemas: ['communications'],
        tables: ['core.outbox_messages', 'core.outbox_deliveries'],
      });
      expect(everything.flatMap(({ rows }) => rows).length).toBeGreaterThan(0);
      const stored = JSON.stringify(everything);
      expect(stored).not.toContain(SECRET);
      expect(stored).not.toContain(ORIGINAL_ADDRESS);
      // the approved text lives only where its author put it: no row keeps the rendered message
      expect(
        everything.filter(({ rows }) => JSON.stringify(rows).includes(BODY_MARK)).map(({ table }) => table),
      ).toEqual(['communications.template_revisions']);
      for (const shown of [processing, handoff.bound, world.release.requests]) {
        expect(JSON.stringify(shown)).not.toMatch(/CANARY|puvodni@/u);
      }
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live(
    'the call carries exactly the committed identities; the same bound content under other ids reaches no provider',
    () =>
      Effect.gen(function* identity() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const probe = probingTransport(handoff);
        const intentId = yield* decide(world);
        yield* processIntentHandoff({ intentId, tenantId: world.tenantId }, scopedIn(world)).pipe(
          Effect.provide(Layer.mergeAll(world.portsFor(world.types), probe.layer, NodeCrypto.layer)),
        );
        expect(probe.authorizations).toEqual([
          { attemptId: yield* attemptIdOf(intentId, 1), intentId, tenantId: world.tenantId },
        ]);
        expect(probe.altered).toEqual(
          Array.from({ length: 3 }, () => ({ kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED' })),
        );
        // none of the altered calls reached the provider; only the authorized one did
        expect(probe.reachedBeforeAuthorized).toEqual([0]);
        expect(handoff.calls).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

/** A transport that calls its provider and answers for other identities than the ones it was authorized for. */
const answeringFor = (other: Partial<CallAuthorization>) => {
  const authorizations: CallAuthorization[] = [];
  const layer = Layer.succeed(MessageHandoff, {
    bind: (message) =>
      Effect.succeed({
        binding: providerBindingOf(message),
        callTimeoutMs: DOUBLE_CALL_TIMEOUT_MS,
        kind: 'BOUND',
        submit: (authorization: CallAuthorization) =>
          Effect.sync(() => {
            authorizations.push(authorization);
            return handoffResultOf(
              { ...authorization, ...other },
              { kind: 'ACCEPTED', providerKey: 'fixture-provider', providerRef: 'foreign-answer' },
            );
          }),
      }),
  });
  return { authorizations, layer };
};

describe('an answer for another Tenant or intent is no answer of this attempt (#1617 AC3)', () => {
  it.live.each([
    ['another Tenant', { tenantId: ObservationTenantIdSchema.make(OTHER) }],
    ['another intent', { intentId: MessageIntentIdSchema.make(OTHER) }],
  ] as const)('%s', ([, other]) =>
    Effect.gen(function* foreignAnswer() {
      const world = yield* setup();
      const transport = answeringFor(other);
      const intentId = yield* decide(world);
      yield* processIntentHandoff({ intentId, tenantId: world.tenantId }, scopedIn(world)).pipe(
        Effect.provide(Layer.mergeAll(world.portsFor(world.types), transport.layer, NodeCrypto.layer)),
      );
      expect(transport.authorizations).toHaveLength(1);
      expect((yield* attemptsOf(world, intentId)).map(({ evidence, state }) => ({ evidence, state }))).toEqual([
        { evidence: unreadableAnswer, state: 'INDETERMINATE' },
      ]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

/** Counts the scoped transactions of one delivery. */
const counting = (world: World) => {
  const counter = { programs: 0 };
  const real = scopedIn(world);
  const scoped: ScopedRunner = (program) =>
    Effect.suspend(() => {
      counter.programs += 1;
      return real(program);
    });
  return { counter, scoped };
};

const unconfiguredResultOf = ({ attemptId, intentId, tenantId }: CallAuthorization): NotSubmittedResult => ({
  attemptId,
  intentId,
  outcome: { kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' },
  tenantId,
});

/** A transport that answers at binding that it submits nothing, optionally for another attempt than the bound one. */
const notSubmitting = (outcome: Parameters<typeof handoffResultOf>[1], otherAttempt = false) => {
  const bound: PreparedSubmission[] = [];
  const layer = Layer.succeed(MessageHandoff, {
    bind: (message) =>
      Effect.sync(() => {
        bound.push(message);
        const identities = otherAttempt ? { ...message, attemptId: DeliveryAttemptIdSchema.make(OTHER) } : message;
        // the published type admits proven no-request outcomes only; a skewed adapter may still answer anything
        const result = Object.assign(unconfiguredResultOf(identities), handoffResultOf(identities, outcome));
        return { kind: 'NOT_SUBMITTED', result };
      }),
  });
  return { bound, layer };
};

describe('a transport that submits nothing is finished in the transaction that began the attempt (#1617)', () => {
  it.live.each([
    [
      'a message the adapter proved invalid',
      notSubmitting({ field: 'to', kind: 'MESSAGE_INVALID', proof: 'PROVIDER_NOT_ASKED', reason: 'invalid_format' })
        .layer,
      'MESSAGE_INVALID',
      'NONE',
    ],
    ['the unavailable adapter', unavailableMessageHandoffLayer, 'NOT_ATTEMPTED', 'NONE'],
    [
      'a broken configuration',
      notSubmitting({ kind: 'UNAVAILABLE', reason: 'configuration' }).layer,
      'UNAVAILABLE',
      'CONFIGURATION_DUE',
    ],
    [
      'an answer bound to another attempt',
      notSubmitting({ kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' }, true).layer,
      'INDETERMINATE',
      'NONE',
    ],
  ] as const)('%s', ([, transport, state, followUp]) =>
    Effect.gen(function* finishedAtBegin() {
      const world = yield* setup();
      const intentId = yield* decide(world);
      const { counter, scoped } = counting(world);
      const processing = yield* processIntentHandoff({ intentId, tenantId: world.tenantId }, scoped).pipe(
        Effect.provide(Layer.mergeAll(world.portsFor(world.types), transport, NodeCrypto.layer)),
      );
      expect(processing).toMatchObject({ followUp, kind: 'HANDED_OFF' });
      const redelivery = yield* Effect.flip(requireRedeliveryWhenRetryDue(processing)).pipe(Effect.option);
      expect(Option.getOrUndefined(redelivery)).toEqual(
        followUp === 'NONE' ? undefined : new HandoffConfigurationUnavailable({ intentId }),
      );
      // one program to read and gate, one that begins AND finishes: no attempt is ever left PREPARED by a call never made
      expect(counter.programs).toBe(2);
      expect((yield* attemptsOf(world, intentId)).map((row) => row.state)).toEqual([state]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live.each([
    ['an acceptance', { kind: 'ACCEPTED', providerKey: 'fixture-provider', providerRef: 'never-asked' }],
    ['a provider refusal', { kind: 'REJECTED', reason: 'provider_rejected' }],
    ['a provider rate limit', { kind: 'REJECTED', reason: 'rate_limited' }],
    ['an unknown effect', { kind: 'INDETERMINATE', reason: 'timeout' }],
    ['an unavailable provider', { kind: 'UNAVAILABLE', reason: 'provider_unavailable' }],
    ['a configuration with a provider status', { kind: 'UNAVAILABLE', providerStatus: 401, reason: 'configuration' }],
    ['a refused call authority', { kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED' }],
  ] as const)('a bind that submits nothing cannot claim %s', ([, claimed]) =>
    Effect.gen(function* unprovenClaim() {
      // an approved recovery rule: a recorded rate limit would otherwise start an automatic retry
      const world = yield* setup([slotType({ recovery: fixtureRecovery(3) })]);
      const transport = notSubmitting(claimed);
      const intentId = yield* decide(world);
      const step = processIntentHandoff({ intentId, tenantId: world.tenantId }, scopedIn(world)).pipe(
        Effect.provide(Layer.mergeAll(world.portsFor(world.types), transport.layer, NodeCrypto.layer)),
      );
      expect(yield* step).toMatchObject({ evidence: { outcome: unreadableAnswer }, followUp: 'NONE' });
      expect((yield* attemptsOf(world, intentId)).map(({ evidence, state }) => ({ evidence, state }))).toEqual([
        { evidence: unreadableAnswer, state: 'INDETERMINATE' },
      ]);
      expect(kindOf(yield* step)).toBe('SKIPPED:RECONCILIATION_REQUIRED');
      expect(transport.bound).toHaveLength(1);
      expect(yield* observationsOf(world, intentId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live(
    'a submit answer that claims a broken configuration against a provider status is unknown, never sent again',
    () =>
      Effect.gen(function* contradictorySubmit() {
        // no recovery rule: only the claim that no request was made could continue this intent
        const world = yield* setup();
        const handoff = handoffDouble(() =>
          Effect.succeed({ kind: 'UNAVAILABLE', providerStatus: 502, reason: 'configuration' } as const),
        );
        const intentId = yield* decide(world);
        const processing = yield* stepWith(world, handoff, intentId);
        expect(processing).toMatchObject({ evidence: { outcome: unreadableAnswer }, followUp: 'NONE' });
        yield* requireRedeliveryWhenRetryDue(processing);
        expect((yield* attemptsOf(world, intentId)).map(({ evidence, state }) => ({ evidence, state }))).toEqual([
          { evidence: unreadableAnswer, state: 'INDETERMINATE' },
        ]);
        expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('SKIPPED:RECONCILIATION_REQUIRED');
        expect(handoff.calls).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('an attempt whose begin transaction fails leaves no attempt and no call', () =>
    Effect.gen(function* rolledBack() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const intentId = yield* decide(world);
      const failed = yield* Effect.flip(
        processIntentHandoff({ intentId, tenantId: world.tenantId }, runnerFailingAt(world, 2)).pipe(
          Effect.provide(Layer.mergeAll(world.portsFor(world.types), handoff.layer, NodeCrypto.layer)),
        ),
      );
      expect(failed).toBeInstanceOf(HandoffStoreUnavailable);
      expect(handoff.calls).toEqual([]);
      expect(yield* attemptsOf(world, intentId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

type FaithfulRelease = ReturnType<typeof faithfulReleaseOf>;

const releasing =
  (change: (release: FaithfulRelease, request: ProtectedReleaseRequest) => FaithfulRelease): ReleaseScript =>
  (request) =>
    Effect.succeed(ProtectedReleaseAnswer.Released(change(faithfulReleaseOf(request), request)));

const unavailableRelease = ['SOURCE_AUTHORITY_UNAVAILABLE', 'PROTECTED_RELEASE_UNAVAILABLE', false] as const;
const incompleteRelease = ['CONTENT_INCOMPLETE', 'PROTECTED_RELEASE_INCOMPLETE', false] as const;
const channelStop = (cause: string) => ['CHANNEL_UNUSABLE', cause, true] as const;

const RELEASE_STOPS: readonly (readonly [string, ReleaseScript, readonly [string, string, boolean]])[] = [
  [
    'the owner refuses',
    () => Effect.succeed(ProtectedReleaseAnswer.Refused({ reason: 'SOURCE_EXPIRED' })),
    ['SOURCE_STALE', 'SOURCE_EXPIRED', true],
  ],
  [
    'the owner cannot answer',
    () => Effect.fail(new ProtectedReleaseUnavailable({ reason: 'OWNER_UNAVAILABLE' })),
    unavailableRelease,
  ],
  [
    'it echoes another intent',
    releasing((release) => ({
      ...release,
      binding: { ...release.binding, intentId: MessageIntentIdSchema.make(OTHER) },
    })),
    unavailableRelease,
  ],
  [
    'it echoes another attempt',
    releasing((release) => ({
      ...release,
      binding: { ...release.binding, attemptId: DeliveryAttemptIdSchema.make(OTHER) },
    })),
    unavailableRelease,
  ],
  [
    'it echoes other content',
    releasing((release) => ({ ...release, binding: { ...release.binding, templateContentDigest: 'other' } })),
    unavailableRelease,
  ],
  [
    'it names another recipient',
    releasing((release) => ({
      ...release,
      recipientRef: originalRecipient('customer-2').recipientRef,
    })),
    channelStop('RECIPIENT_IDENTITY_CHANGED'),
  ],
  [
    'it releases another contact',
    releasing((release) => ({
      ...release,
      endpoint: {
        ...release.endpoint,
        contactRef: { ...release.endpoint.contactRef, resourceId: CommunicationResourceIdSchema.make('contact-other') },
      },
    })),
    channelStop('ENDPOINT_IDENTITY_CHANGED'),
  ],
  [
    'it releases another revision of the contact',
    releasing((release) => ({ ...release, endpoint: { ...release.endpoint, contactRevision: 2 } })),
    channelStop('ENDPOINT_IDENTITY_CHANGED'),
  ],
  [
    'it releases another channel',
    releasing((release) => ({ ...release, endpoint: { ...release.endpoint, channel: 'sms' } })),
    channelStop('ENDPOINT_IDENTITY_CHANGED'),
  ],
  [
    'the released address is blank',
    releasing((release) => ({ ...release, endpoint: { ...release.endpoint, address: Redacted.make('   ') } })),
    channelStop('ORIGINAL_ENDPOINT_UNUSABLE'),
  ],
  [
    'the released address is not one address',
    releasing((release) => ({
      ...release,
      endpoint: { ...release.endpoint, address: Redacted.make('a@example.test\nbcc: b@example.test') },
    })),
    channelStop('ORIGINAL_ENDPOINT_UNUSABLE'),
  ],
  [
    'it releases a slot the type does not declare',
    releasing((release) => ({
      ...release,
      ownerSlots: new Map([...release.ownerSlots, ['reset_link', Redacted.make(SECRET)]]),
    })),
    channelStop('RELEASE_SLOT_UNDECLARED'),
  ],
  [
    'it supplies a value nobody asked for',
    releasing((release) => ({
      ...release,
      ownerValues: { purpose: Redacted.make({ kind: 'text', value: 'x' } as const) },
    })),
    channelStop('RELEASE_SLOT_UNDECLARED'),
  ],
  ['it supplies no slot value', releasing((release) => ({ ...release, ownerSlots: new Map() })), incompleteRelease],
  [
    'it supplies an empty slot value',
    releasing((release) => ({ ...release, ownerSlots: new Map([[SLOT, Redacted.make('')]]) })),
    incompleteRelease,
  ],
];

describe('a release that is not exactly the bound attempt stops before the attempt (#1617 AC5, design 2.2)', () => {
  it.live.each(RELEASE_STOPS)('%s', ([, answer, [category, cause, proven]]) =>
    Effect.gen(function* refusedRelease() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const intentId = yield* decide(world);
      world.release.state.answer = answer;
      const processing = yield* stepWith(world, handoff, intentId);
      expect(processing).toEqual({ intentId, kind: 'STOPPED', reasons: [{ category, cause, proven }] });
      yield* nothingSubmitted(world, handoff, intentId);
      expect((yield* stopsOf(world, intentId)).map(({ reasons }) => reasons)).toEqual([[{ category, cause, proven }]]);
      expect(world.release.requests).toHaveLength(1);
      // only an owner that could not release is delivered again; an incomplete release is the owner's answer (T3-7), and a
      // proven stop is final and nothing is looked up instead
      const redelivery = yield* Effect.flip(requireRedeliveryWhenRetryDue(processing)).pipe(Effect.option);
      expect(redelivery.pipe(Option.map(({ _tag }) => _tag))).toEqual(
        category === 'SOURCE_AUTHORITY_UNAVAILABLE' ? Option.some('OwnerUnavailableRetryDue') : Option.none(),
      );
      expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe(proven ? 'SKIPPED:ALREADY_STOPPED' : 'STOPPED');
      expect(world.release.requests).toHaveLength(proven ? 1 : 2);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('the address is handed to the transport exactly as it was checked, without surrounding space', () =>
    Effect.gen(function* trimmedAsSent() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const intentId = yield* decide(world);
      world.release.state.answer = releasing((release) => ({
        ...release,
        endpoint: { ...release.endpoint, address: Redacted.make(` \t${ORIGINAL_ADDRESS}\r\n`) },
      }));
      expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
      expect(handoff.calls.map(({ to }) => Redacted.value(to))).toEqual([ORIGINAL_ADDRESS]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a mask that holds the released address stops, though it hid nothing the gates could see', () =>
    Effect.gen(function* maskHoldsAddress() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const intentId = yield* decide(world);
      world.recipientAuthority.answers.set('contact-customer-1', usableWithMask(`***[${ORIGINAL_ADDRESS}]`));
      expect(yield* stepWith(world, handoff, intentId)).toMatchObject({
        kind: 'STOPPED',
        reasons: [{ category: 'CHANNEL_UNUSABLE', cause: 'ENDPOINT_MASK_UNSAFE', proven: true }],
      });
      yield* nothingSubmitted(world, handoff, intentId);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a mask stored with the decision that holds the released address stops, whatever the gates show now', () =>
    Effect.gen(function* storedMaskHoldsAddress() {
      const world = yield* setup();
      const handoff = handoffDouble();
      world.recipientAuthority.answers.set('contact-customer-1', usableWithMask(`**${ORIGINAL_ADDRESS}**`));
      const intentId = yield* decide(world);
      world.recipientAuthority.answers.set('contact-customer-1', usable());
      expect(yield* stepWith(world, handoff, intentId)).toMatchObject({
        kind: 'STOPPED',
        reasons: [{ category: 'CHANNEL_UNUSABLE', cause: 'ENDPOINT_MASK_UNSAFE', proven: true }],
      });
      yield* nothingSubmitted(world, handoff, intentId);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a deployment without a release owner stops, unproven, whatever the transport is', () =>
    Effect.gen(function* noReleaseOwner() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const intentId = yield* decide(world);
      const processing = yield* processIntentHandoff({ intentId, tenantId: world.tenantId }, scopedIn(world)).pipe(
        Effect.provide(
          Layer.mergeAll(
            world.portsFor(world.types),
            handoff.layer,
            unavailableProtectedReleaseLayer,
            NodeCrypto.layer,
          ),
        ),
      );
      expect(processing).toMatchObject({ kind: 'STOPPED', reasons: [{ cause: 'PROTECTED_RELEASE_UNAVAILABLE' }] });
      yield* nothingSubmitted(world, handoff, intentId);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a release refused on a Technical Retry is the recovery evaluation of the earlier attempt', () =>
    Effect.gen(function* refusedRetry() {
      const world = yield* setup([slotType({ recovery: fixtureRecovery(3) })]);
      const handoff = handoffDouble(answers.rateLimited);
      const intentId = yield* decide(world);
      yield* stepWith(world, handoff, intentId);
      world.release.state.answer = () => Effect.succeed(ProtectedReleaseAnswer.Refused({ reason: 'SOURCE_CONSUMED' }));
      expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('STOPPED');
      expect(yield* recoveriesOf(world, intentId)).toMatchObject([
        { code: 'SOURCE_CONSUMED', outcome: 'STOPPED', proven: true },
      ]);
      expect(handoff.calls).toHaveLength(1);
      expect(yield* attemptsOf(world, intentId)).toHaveLength(1);
      expect(world.release.requests.map(({ binding }) => binding.attemptId)).toEqual([
        yield* attemptIdOf(intentId, 1),
        yield* attemptIdOf(intentId, 2),
      ]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a release of another snapshot than the bound one stops (the Portal Auth shape)', () =>
    Effect.gen(function* otherSnapshot() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const snapshotRef = { ...originalRecipient('customer-1').recipientRef, resourceId: 'snapshot-1' };
      const run = yield* world.runner.submit(
        world.tenantId,
        communicationRequest({
          bindings: [
            recipientBinding('original-recipient', 'customer-1', 'contact-customer-1', {
              evidence: { kind: 'HISTORICAL_SNAPSHOT', snapshotRef },
            }),
          ],
          tenantId: world.tenantId,
        }),
      );
      const result = decided(run);
      const [intent] = result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : [];
      const intentId = intent?.intentId ?? (yield* Effect.die('one intent'));
      world.release.state.answer = releasing((release, request) => {
        expect(request.boundEndpoint.snapshotRef?.resourceId).toBe('snapshot-1');
        return {
          ...release,
          endpoint: {
            ...release.endpoint,
            snapshotRef: { ...snapshotRef, resourceId: CommunicationResourceIdSchema.make('snapshot-other') },
          },
        };
      });
      expect(yield* stepWith(world, handoff, intentId)).toMatchObject({
        kind: 'STOPPED',
        reasons: [{ category: 'CHANNEL_UNUSABLE', cause: 'ENDPOINT_IDENTITY_CHANGED', proven: true }],
      });
      expect(world.release.requests).toHaveLength(1);
      yield* nothingSubmitted(world, handoff, intentId);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a release owner that cannot answer a Technical Retry is an unproven recovery stop, asked again', () =>
    Effect.gen(function* unavailableRetry() {
      const world = yield* setup([slotType({ recovery: fixtureRecovery(3) })]);
      const handoff = handoffDouble(answers.rateLimited);
      const intentId = yield* decide(world);
      yield* stepWith(world, handoff, intentId);
      world.release.state.answer = () => Effect.fail(new ProtectedReleaseUnavailable({ reason: 'OWNER_UNAVAILABLE' }));
      const processing = yield* stepWith(world, handoff, intentId);
      expect(yield* Effect.flip(requireRedeliveryWhenRetryDue(processing))).toBeInstanceOf(OwnerUnavailableRetryDue);
      expect(yield* recoveriesOf(world, intentId)).toMatchObject([
        { code: 'PROTECTED_RELEASE_UNAVAILABLE', outcome: 'STOPPED', proven: false },
      ]);
      expect(handoff.calls).toHaveLength(1);
      expect(yield* attemptsOf(world, intentId)).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('the release is asked of no owner while an earlier gate stops the message', () =>
    Effect.gen(function* gatesFirst() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const intentId = yield* decide(world);
      world.privacy.answers.set('customer-1', privacyNotAllowed());
      expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('STOPPED');
      expect(world.release.requests).toEqual([]);
      yield* nothingSubmitted(world, handoff, intentId);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

describe('original identities and pins survive (#1617 AC3 AC4, GOLD I)', () => {
  it.live('two recipients that share an address keep their own intent, attempt and recipient', () =>
    Effect.gen(function* sharedAddress() {
      const world = yield* setup([slotType()], ['customer-1', 'customer-2']);
      const handoff = handoffDouble();
      const first = yield* decide(world, 'customer-1', 'fixture-occurrence-1');
      const second = yield* decide(world, 'customer-2', 'fixture-occurrence-2');
      yield* stepWith(world, handoff, first);
      yield* stepWith(world, handoff, second);
      expect(
        handoff.calls.map((call) => [call.intentId, call.recipientRef.resourceId, Redacted.value(call.to)]),
      ).toEqual([
        [first, 'customer-1', ORIGINAL_ADDRESS],
        [second, 'customer-2', ORIGINAL_ADDRESS],
      ]);
      expect(new Set(handoff.calls.map(({ attemptId }) => attemptId)).size).toBe(2);
      for (const intentId of [first, second]) {
        expect((yield* attemptsOf(world, intentId)).map((row) => row.state)).toEqual(['ACCEPTED']);
      }
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a Technical Retry after revision 2 was activated hands over revision 1 under a new attempt identity', () =>
    Effect.gen(function* retryKeepsPin() {
      const world = yield* setup([slotType({ recovery: fixtureRecovery(3) })]);
      const handoff = handoffDouble(answers.rateLimited);
      const intentId = yield* decide(world);
      yield* stepWith(world, handoff, intentId);
      yield* activateText(world, 'SECOND-REVISION');
      yield* stepWith(world, handoff, intentId);
      const [first, retry] = handoff.calls.map(revealed);
      expect(handoff.calls).toHaveLength(2);
      expect(retry).toEqual({ ...first, attemptId: yield* attemptIdOf(intentId, 2) });
      expect(retry?.template.revisionNumber).toBe(1);
      expect(retry?.text).toContain(BODY_MARK);
      const [firstBinding, retryBinding] = handoff.bound.map((message) => providerBindingOf(message));
      expect(retryBinding?.idempotencyKey).not.toBe(firstBinding?.idempotencyKey);
      // each attempt got its own release
      expect(world.release.requests.map(({ binding }) => binding.attemptId)).toEqual([
        first?.attemptId,
        retry?.attemptId,
      ]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

/** A type with a source slot and a document link slot, and an approved text that carries both. */
const documentSetup = Effect.fnUntraced(function* withDocumentText() {
  const world = yield* setup([
    slotType({
      documents: documentPolicyOf(),
      placeholderContract: {
        placeholders: [
          { kind: 'owner-rendered', name: SLOT, required: true },
          { kind: 'owner-rendered', name: LINK_SLOT, required: false },
        ],
      },
    }),
  ]);
  yield* activateDocumentText(world, 'with a document', [SLOT]);
  return world;
});

/** Records which reading each owner question of the step was asked in. */
const readingsOf = (world: World) => {
  const asked: (readonly [string, unknown])[] = [];
  const record = (owner: string) =>
    CurrentOwnerReading.pipe(Effect.map((reading) => asked.push([owner, Option.getOrUndefined(reading)])));
  world.recipientAuthority.answers.set('contact-customer-1', (query) =>
    record('recipient').pipe(Effect.andThen(usable()(query))),
  );
  world.privacy.answers.set('customer-1', (query) => record('privacy').pipe(Effect.andThen(privacyAllowed(query))));
  return asked;
};

const decideWithLink = Effect.fn('PreparedSubmissionTest.decideWithLink')(function* decideDocument(world: World) {
  const run = yield* world.runner.submit(
    world.tenantId,
    communicationRequest({
      bindings: [originalRecipient('customer-1')],
      documents: [{ documentId: 'doc-1' }],
      tenantId: world.tenantId,
    }),
  );
  const result = decided(run);
  const [intent] = result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : [];
  world.documents.assign('doc-1', assetRef('asset-1'));
  return intent?.intentId ?? (yield* Effect.die('one intent'));
});

describe('documents travel as pinned link references only, after one final reading (#1617 AC2, design 2.2)', () => {
  it.live(
    'every owner reading is its own: one, then the final one before the permit, for a message without documents',
    () =>
      Effect.gen(function* oneReading() {
        const world = yield* setup();
        const handoff = handoffDouble();
        const intentId = yield* decide(world);
        const asked = readingsOf(world);
        yield* stepWith(world, handoff, intentId);
        expect(asked.map(([owner]) => owner).toSorted()).toEqual(['privacy', 'privacy', 'recipient', 'recipient']);
        const [reading] = new Set(asked.map(([, value]) => value));
        expect(new Set(asked.slice(0, 2).map(([, value]) => value)).size).toBe(1);
        expect(new Set(asked.slice(2).map(([, value]) => value)).size).toBe(1);
        expect(new Set(asked.map(([, value]) => value)).size).toBe(2);
        // the reading names the recipient and how the source bound it (#1405)
        expect(reading).toMatchObject({
          original: { recipientRef: originalRecipient('customer-1').recipientRef },
          recipientRef: originalRecipient('customer-1').recipientRef,
        });
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live(
    'a message with documents is read three times, after the release and after the begin, and carries the link tuples',
    () =>
      Effect.gen(function* twoReadings() {
        const world = yield* documentSetup();
        const handoff = handoffDouble();
        const intentId = yield* decideWithLink(world);
        const asked = readingsOf(world);
        const faithful = world.release.state.answer;
        world.release.state.answer = (request) => {
          asked.push(['release', undefined]);
          return faithful(request);
        };
        expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
        expect(asked.map(([owner]) => owner)).toEqual([
          'recipient',
          'privacy',
          'release',
          'recipient',
          'privacy',
          'recipient',
          'privacy',
        ]);
        expect(new Set([asked[0]?.[1], asked[1]?.[1]]).size).toBe(1);
        expect(new Set([asked[3]?.[1], asked[4]?.[1]]).size).toBe(1);
        expect(new Set([asked[5]?.[1], asked[6]?.[1]]).size).toBe(1);
        expect(new Set([asked[0]?.[1], asked[3]?.[1], asked[5]?.[1]]).size).toBe(3);
        expect(handoff.calls[0]?.documents).toEqual([
          {
            assetRef: assetRef('asset-1'),
            classification: 'fixture.classification.customer',
            documentRef: {
              moduleId: 'fixture.documents',
              resourceId: 'doc-1',
              resourceType: 'fixture.documents.document',
            },
            form: 'LINK',
            position: 0,
            recipientScope: 'ORIGINAL_RECIPIENT',
            revision: 1,
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a final reading that answers another endpoint than the released one stops the message', () =>
    Effect.gen(function* movedEndpoint() {
      const world = yield* documentSetup();
      const handoff = handoffDouble();
      const intentId = yield* decideWithLink(world);
      const faithful = world.release.state.answer;
      world.release.state.answer = (request) => {
        world.recipientAuthority.answers.set('contact-customer-1', (query) =>
          usable()(query).pipe(
            Effect.map((verdict) =>
              RecipientGateVerdict.$is('Usable')(verdict)
                ? RecipientGateVerdict.Usable({
                    endpoint: { ...verdict.endpoint, snapshotRef: originalRecipient('customer-1').recipientRef },
                  })
                : verdict,
            ),
          ),
        );
        return faithful(request);
      };
      expect(yield* stepWith(world, handoff, intentId)).toMatchObject({
        kind: 'STOPPED',
        reasons: [{ category: 'CHANNEL_UNUSABLE', cause: 'ENDPOINT_IDENTITY_CHANGED', proven: true }],
      });
      yield* nothingSubmitted(world, handoff, intentId);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a prohibition that lands during the release stops the message at the final reading', () =>
    Effect.gen(function* lateProhibition() {
      const world = yield* documentSetup();
      const handoff = handoffDouble();
      const intentId = yield* decideWithLink(world);
      const faithful = world.release.state.answer;
      world.release.state.answer = (request) => {
        world.privacy.answers.set('customer-1', privacyNotAllowed());
        return faithful(request);
      };
      expect(yield* stepWith(world, handoff, intentId)).toMatchObject({
        kind: 'STOPPED',
        reasons: [{ category: 'PRIVACY_NOT_ALLOWED', proven: true }],
      });
      yield* nothingSubmitted(world, handoff, intentId);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

/** A runner that withdraws a right right after the transaction that begins the attempt committed. */
const revokedAfterBegin = (world: World, revoke: () => void) =>
  around(world, BEGIN, (transaction) => transaction.pipe(Effect.tap(() => Effect.sync(revoke))));

describe('the final Current reading runs after the begin, right before the call permit (#1608 F, #1598 R5, #1667)', () => {
  it.live('a Privacy prohibition that lands after the begin: no permit, no call, and the stop is Privacy’s own', () =>
    Effect.gen(function* revokedPrivacy() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const intentId = yield* decide(world);
      const refused = yield* stepWith(
        world,
        handoff,
        intentId,
        world.types,
        undefined,
        revokedAfterBegin(world, () => {
          world.privacy.answers.set('customer-1', privacyNotAllowed());
        }),
      );
      expect(refused).toMatchObject({
        evidence: { outcome: { kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED', refusal: 'CURRENT_GATE' } },
        followUp: 'CALL_DUE',
      });
      expect(handoff.calls).toEqual([]);
      expect(yield* permitsOf(world, intentId)).toEqual([]);
      expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['NOT_ATTEMPTED']);
      // the redelivered evaluation records the truthful stop; nothing is ever sent
      expect(yield* stepWith(world, handoff, intentId)).toMatchObject({
        kind: 'STOPPED',
        reasons: [{ category: 'PRIVACY_NOT_ALLOWED', proven: true }],
      });
      expect(handoff.calls).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('a document right withdrawn after the begin: no permit and no call', () =>
    Effect.gen(function* revokedDocument() {
      const world = yield* documentSetup();
      const handoff = handoffDouble();
      const intentId = yield* decideWithLink(world);
      const refused = yield* stepWith(
        world,
        handoff,
        intentId,
        world.types,
        undefined,
        revokedAfterBegin(world, () => world.documents.assign('doc-1', assetRef('asset-2'))),
      );
      expect(refused).toMatchObject({ evidence: { outcome: { refusal: 'CURRENT_GATE' } }, followUp: 'CALL_DUE' });
      expect(handoff.calls).toEqual([]);
      expect(yield* permitsOf(world, intentId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('[#1791] one of two documents revoked after the begin: no permit, no call, both original pins stay', () =>
    Effect.gen(function* revokedOneOfTwo() {
      const world = yield* documentSetup();
      const handoff = handoffDouble();
      const run = yield* world.runner.submit(
        world.tenantId,
        communicationRequest({
          bindings: [originalRecipient('customer-1')],
          documents: [{ documentId: 'doc-1' }, { documentId: 'doc-2' }],
          tenantId: world.tenantId,
        }),
      );
      const result = decided(run);
      const [intent] = result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : [];
      const intentId = intent?.intentId ?? (yield* Effect.die('one intent'));
      world.documents.assign('doc-1', assetRef('asset-1'));
      world.documents.assign('doc-2', assetRef('asset-2'));
      const originalPins = [
        ['doc-1', 'asset-1'],
        ['doc-2', 'asset-2'],
      ];
      const pins = world
        .read((tx) => tx.select().from(intentDocumentPins))
        .pipe(
          Effect.map((rows) =>
            rows
              .toSorted((left, right) => left.position - right.position)
              .map(({ assetId, documentId }) => [documentId, assetId]),
          ),
        );
      const refused = yield* stepWith(
        world,
        handoff,
        intentId,
        world.types,
        undefined,
        revokedAfterBegin(world, () =>
          world.documents.assign('doc-2', assetRef('asset-2'), { disclosure: 'FORBIDDEN' }),
        ),
      );
      expect(refused).toMatchObject({ evidence: { outcome: { refusal: 'CURRENT_GATE' } }, followUp: 'CALL_DUE' });
      expect(handoff.calls).toEqual([]);
      expect(yield* permitsOf(world, intentId)).toEqual([]);
      expect(yield* pins).toEqual(originalPins);
      // the redelivered evaluation records the owner's own stop for the whole message and repoints nothing
      expect(yield* stepWith(world, handoff, intentId)).toMatchObject({
        kind: 'STOPPED',
        reasons: [{ category: 'DOCUMENT_OWNER_FORBIDDEN', proven: true }],
      });
      expect(handoff.calls).toEqual([]);
      expect(yield* pins).toEqual(originalPins);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('control: unchanged rights permit the one call', () =>
    Effect.gen(function* unchanged() {
      const world = yield* setup();
      const handoff = handoffDouble();
      const intentId = yield* decide(world);
      expect(kindOf(yield* stepWith(world, handoff, intentId))).toBe('HANDED_OFF');
      expect(handoff.calls).toHaveLength(1);
      expect(yield* permitsOf(world, intentId)).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
