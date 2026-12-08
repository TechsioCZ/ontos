import { ProviderObservationInputSchema } from '@app/communications-contracts/message-handoff';
import { DateTime, Effect, Redacted, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { inspect } from 'node:util';

import { providerReferenceOf } from '../../src/provider-reference.ts';
import { RESEND_CALLBACK_MAXIMUM_BYTES, readResendCallback, verifyResendCallback } from '../../src/resend-callback.ts';
import type { ResendCallbackRequest } from '../../src/resend-callback.ts';
import {
  ATTEMPT,
  bytesOf,
  correlationTags,
  EMAIL_ID,
  EVENT_CREATED_AT,
  eventBody,
  freshSecret,
  INTENT,
  officialBounce,
  officialSuppressed,
  officialTags,
  OTHER_TENANT,
  RECEIVED_AT,
  RECEIVED_SECONDS,
  signed,
  signatureOf,
  TENANT,
} from '../support/signed-callback.ts';

/**
 * [#1651, #1652, #1653] The inbound half of the Messaging Adapter: only a request signed with a secret of the route, over
 * the exact bytes and within the time window, is read; the one attempt comes from the server's own tags inside the
 * route's Tenant; and an event says only what it proves. Every payload and secret is FICTIONAL or from the official
 * examples; nothing here is a call of Resend.
 */

const secret = freshSecret();
const scope = { accountRef: 'account-x', environment: 'production', tenantId: TENANT };

const requestOf = (
  delivery: ReturnType<typeof signed>,
  overrides: Partial<ResendCallbackRequest> = {},
): ResendCallbackRequest => ({ ...delivery, receivedAt: RECEIVED_AT, secrets: [secret], ...overrides });

const verdictOf = (request: ResendCallbackRequest) =>
  verifyResendCallback(request).pipe(
    Effect.result,
    Effect.map(Result.match({ onFailure: ({ reason }) => reason, onSuccess: () => 'VERIFIED' as const })),
  );

const body = eventBody('email.delivered');
const delivery = signed(body, { secret });

const readingOf = (text: string, options: { readonly eventId?: string } = {}) =>
  verifyResendCallback(requestOf(signed(text, { ...options, secret }))).pipe(
    Effect.map((verified) => readResendCallback(verified, scope)),
  );

const observationOf = (text: string, options: { readonly eventId?: string } = {}) =>
  readingOf(text, options).pipe(
    Effect.map((reading) => (reading.kind === 'OBSERVATION' ? reading.observation : undefined)),
  );

describe('only the request Resend signed is read (#1651)', () => {
  it.effect('a request signed with a secret of the route is verified and keeps its event identity', () =>
    Effect.gen(function* genuine() {
      const verified = yield* verifyResendCallback(requestOf(delivery));
      expect(verified).toStrictEqual({ eventId: delivery.headers.id, rawBody: delivery.rawBody });
    }),
  );

  it.effect.each([
    ['a changed byte', requestOf(delivery, { rawBody: bytesOf(body.replace('delivered', 'complained')) })],
    ['the same JSON written again', requestOf(delivery, { rawBody: bytesOf(body.replaceAll(':', ': ')) })],
    ['another event id', requestOf(delivery, { headers: { ...delivery.headers, id: 'msg_other' } })],
    [
      'another signed time',
      requestOf(delivery, { headers: { ...delivery.headers, timestamp: String(RECEIVED_SECONDS + 1) } }),
    ],
    ['the secret of another account', requestOf(delivery, { secrets: [freshSecret()] })],
  ] as const)('%s fails the signature', ([_case, request]) =>
    verdictOf(request).pipe(Effect.map((verdict) => expect(verdict).toBe('SIGNATURE_INVALID'))),
  );

  it.effect.each([
    ['no signature', { id: delivery.headers.id, timestamp: delivery.headers.timestamp }],
    ['an empty signature', { ...delivery.headers, signature: '' }],
    ['no signature of version v1', { ...delivery.headers, signature: delivery.headers.signature.replace('v1', 'v2') }],
    ['a signature that is not base64', { ...delivery.headers, signature: 'v1,@@@' }],
    ['no event id', { signature: delivery.headers.signature, timestamp: delivery.headers.timestamp }],
    ['an empty event id', { ...delivery.headers, id: '' }],
    ['no timestamp', { id: delivery.headers.id, signature: delivery.headers.signature }],
    ['a timestamp that is not seconds', { ...delivery.headers, timestamp: '2026-11-30' }],
  ] as const)('%s is no signed request', ([_case, headers]) =>
    verdictOf(requestOf(delivery, { headers })).pipe(Effect.map((verdict) => expect(verdict).toBe('HEADERS_INVALID'))),
  );

  it.effect('any v1 entry may match, so both secrets of a rotation work', () =>
    Effect.gen(function* rotation() {
      const next = freshSecret();
      const { id, timestamp } = delivery.headers;
      const signature = [
        'v1a,unknown',
        signatureOf(next, id, timestamp, delivery.rawBody),
        delivery.headers.signature,
      ].join(' ');
      const headers = { id, signature, timestamp };
      expect(yield* verdictOf(requestOf(delivery, { headers }))).toBe('VERIFIED');
      expect(yield* verdictOf(requestOf(delivery, { headers, secrets: [next] }))).toBe('VERIFIED');
      expect(yield* verdictOf(requestOf(delivery, { secrets: [next, secret] }))).toBe('VERIFIED');
      // a secret that is revoked, so no longer configured, verifies nothing
      expect(yield* verdictOf(requestOf(delivery, { secrets: [next] }))).toBe('SIGNATURE_INVALID');
    }),
  );

  it.effect.each([
    ['five minutes old', -300, 'VERIFIED'],
    ['five minutes ahead', 300, 'VERIFIED'],
    ['older than five minutes', -301, 'TIMESTAMP_OUTSIDE_TOLERANCE'],
    ['further ahead than five minutes', 301, 'TIMESTAMP_OUTSIDE_TOLERANCE'],
  ] as const)('a signature %s', ([_case, offset, expected]) =>
    verdictOf(requestOf(signed(body, { secret, signedAtSeconds: RECEIVED_SECONDS + offset }))).pipe(
      Effect.map((verdict) => expect(verdict).toBe(expected)),
    ),
  );

  it.effect.each([
    ['no secret', []],
    ['a value without the prefix', [Redacted.make('c2VjcmV0')]],
    ['a value that is not base64', [Redacted.make('whsec_@@@')]],
    ['an empty key', [Redacted.make('whsec_')]],
  ] as const)('%s trusts nothing', ([_case, secrets]) =>
    verdictOf(requestOf(delivery, { secrets })).pipe(Effect.map((verdict) => expect(verdict).toBe('SECRET_UNUSABLE'))),
  );

  it.effect('a body over the limit is refused whoever signed it', () =>
    Effect.gen(function* tooLarge() {
      const large = signed('x'.repeat(RESEND_CALLBACK_MAXIMUM_BYTES + 1), { secret });
      expect(yield* verdictOf(requestOf(large))).toBe('TOO_LARGE');
      const largest = signed('x'.repeat(RESEND_CALLBACK_MAXIMUM_BYTES), { secret });
      expect(yield* verdictOf(requestOf(largest))).toBe('VERIFIED');
    }),
  );

  it.effect('a refusal carries its closed reason and nothing of the request or the secret', () =>
    Effect.gen(function* redacted() {
      const failure = yield* Effect.flip(verifyResendCallback(requestOf(delivery, { secrets: [freshSecret()] })));
      const shown = inspect(failure, { depth: 10 });
      expect(shown).not.toContain(delivery.headers.signature.slice(3));
      expect(shown).not.toContain('delivered@resend.dev');
    }),
  );
});

describe('the one attempt comes from the tags, inside the route Tenant (#1652)', () => {
  it.effect('an observation names the attempt, intent, account, environment, e-mail and event of the callback', () =>
    Effect.gen(function* correlated() {
      const observation = yield* observationOf(body);
      expect(observation).toStrictEqual({
        attemptId: ATTEMPT,
        evidence: { basis: 'PROVIDER_EVENT', kind: 'DELIVERY_PROVEN' },
        intentId: INTENT,
        observationKey: delivery.headers.id,
        observedAt: DateTime.makeUnsafe(EVENT_CREATED_AT),
        providerKey: 'resend:account-x:production',
        providerRef: EMAIL_ID,
        tenantId: TENANT,
      });
      expect(Schema.is(ProviderObservationInputSchema)(observation)).toBe(true);
      // no address, subject or provider message text leaves the callback
      expect(inspect(observation, { depth: 10 })).not.toMatch(/resend\.dev|Sending this example/u);
    }),
  );

  it.effect('the same e-mail id in two accounts stays two identities', () =>
    Effect.gen(function* twoAccounts() {
      const verified = yield* verifyResendCallback(requestOf(delivery));
      const other = readResendCallback(verified, { ...scope, accountRef: 'account-y' });
      expect(other).toMatchObject({
        observation: { providerKey: 'resend:account-y:production', providerRef: EMAIL_ID },
      });
    }),
  );

  it.effect('an id outside the safe alphabet is carried as the same reference the receipt has', () =>
    Effect.gen(function* hashed() {
      const external = 'msg id/with space';
      const observation = yield* observationOf(eventBody('email.sent', { email_id: external }), { eventId: external });
      const reference = String(providerReferenceOf(external).valueOrUndefined);
      expect(observation).toMatchObject({ observationKey: reference, providerRef: reference });
    }),
  );

  it.effect.each([257, 4096])(
    'a signed event naming the exact attempt keeps an e-mail and event id of %i characters as its hash (T2-11)',
    (length) =>
      Effect.gen(function* longIds() {
        const external = 'e'.repeat(length);
        const reference = String(providerReferenceOf(external).valueOrUndefined);
        for (const type of ['email.sent', 'email.delivered']) {
          const observation = yield* observationOf(eventBody(type, { email_id: external }), { eventId: external });
          expect(observation).toMatchObject({ attemptId: ATTEMPT, observationKey: reference, providerRef: reference });
          expect(reference).toMatch(/^sha256:[0-9a-f]{64}$/u);
        }
      }),
  );

  it.effect.each([
    ['over the 4 KiB bound', 'a'.repeat(4097)],
    ['that is empty', ''],
  ] as const)(
    'a signed event naming the exact attempt with an e-mail id %s is its observation without a reference',
    ([_case, emailId]) =>
      Effect.gen(function* unrepresentableEmailId() {
        const observation = yield* observationOf(eventBody('email.delivered', { email_id: emailId }));
        expect(observation).toMatchObject({ attemptId: ATTEMPT, evidence: { kind: 'DELIVERY_PROVEN' } });
        expect(observation).not.toHaveProperty('providerRef');
        expect(Schema.is(ProviderObservationInputSchema)(observation)).toBe(true);
      }),
  );

  it.effect('a signed event without an e-mail id is the observation of its attempt without a reference (T2-11)', () =>
    Effect.gen(function* noEmailId() {
      const text = `{"type":"email.delivered","created_at":"${EVENT_CREATED_AT}","data":{"tags":{"ontos_attempt":"${ATTEMPT}","ontos_intent":"${INTENT}","ontos_tenant":"${TENANT}"}}}`;
      const observation = yield* observationOf(text);
      expect(observation).toMatchObject({ attemptId: ATTEMPT, evidence: { kind: 'DELIVERY_PROVEN' } });
      expect(observation).not.toHaveProperty('providerRef');
      expect(Schema.is(ProviderObservationInputSchema)(observation)).toBe(true);
    }),
  );

  it.effect.each([
    ['no tags', eventBody('email.delivered', {}, {})],
    ['the tags of the official example', eventBody('email.delivered', {}, officialTags)],
    ['a missing attempt', eventBody('email.delivered', {}, { ontos_intent: INTENT, ontos_tenant: TENANT })],
    ['an intent that is no id', eventBody('email.delivered', {}, { ...correlationTags, ontos_intent: 'intent' })],
  ] as const)('%s stays unassigned', ([_case, text]) =>
    readingOf(text).pipe(
      Effect.map((reading) => expect(reading).toStrictEqual({ kind: 'IGNORED', reason: 'UNCORRELATED' })),
    ),
  );

  it.effect('a callback that claims another Tenant is never assigned to it', () =>
    Effect.gen(function* foreignTenant() {
      const reading = yield* readingOf(
        eventBody('email.delivered', {}, { ...correlationTags, ontos_tenant: OTHER_TENANT }),
      );
      expect(reading).toStrictEqual({ kind: 'IGNORED', reason: 'FOREIGN_TENANT' });
    }),
  );
});

const failedWith = (failureClass: string) => ({ basis: 'PROVIDER_EVENT', failureClass, kind: 'DELIVERY_FAILED' });
/** AD-5 (T3-27): a drop by the provider's own suppression list is the drop it is, and names no cause. */
const suppressedDrop = failedWith('DROPPED_BY_PROVIDER');
const bounced = (bounce: Readonly<Record<string, string>>) => eventBody('email.bounced', { bounce });

describe('an event says only what it proves (#1653)', () => {
  it.effect.each([
    ['email.sent', eventBody('email.sent'), { basis: 'PROVIDER_EVENT', kind: 'ACCEPTANCE_PROVEN' }],
    ['email.delivered', eventBody('email.delivered'), { basis: 'PROVIDER_EVENT', kind: 'DELIVERY_PROVEN' }],
    ['a Permanent General bounce', bounced({ subType: 'General', type: 'Permanent' }), failedWith('BOUNCED_PERMANENT')],
    ['the official bounce example (Permanent, Suppressed)', bounced(officialBounce), suppressedDrop],
    [
      'a Permanent OnAccountSuppressionList bounce',
      bounced({ subType: 'OnAccountSuppressionList', type: 'Permanent' }),
      suppressedDrop,
    ],
    // T2-7 (#1653 GOLD F3): a permanent bounce is the recipient server's rejection unless its subtype names a suppression
    ['a Permanent NoEmail bounce', bounced({ subType: 'NoEmail', type: 'Permanent' }), failedWith('BOUNCED_PERMANENT')],
    [
      'a Permanent MessageRejected bounce',
      bounced({ subType: 'MessageRejected', type: 'Permanent' }),
      failedWith('BOUNCED_PERMANENT'),
    ],
    [
      'a Permanent bounce of a subtype not named here',
      bounced({ subType: 'SomethingNew', type: 'Permanent' }),
      failedWith('BOUNCED_PERMANENT'),
    ],
    ['a Permanent bounce without a subtype', bounced({ type: 'Permanent' }), failedWith('BOUNCED_PERMANENT')],
    ['a Transient bounce', bounced({ subType: 'MailboxFull', type: 'Transient' }), failedWith('BOUNCED_TRANSIENT')],
    ['a Temporary bounce', bounced({ type: 'Temporary' }), failedWith('BOUNCED_TRANSIENT')],
    [
      'the official suppressed example',
      eventBody('email.suppressed', { suppressed: officialSuppressed }),
      suppressedDrop,
    ],
  ] as const)('%s', ([_case, text, evidence]) =>
    observationOf(text).pipe(Effect.map((observation) => expect(observation?.evidence).toStrictEqual(evidence))),
  );

  it.effect.each([
    ['an Undetermined bounce', bounced({ subType: 'Undetermined', type: 'Undetermined' })],
    ['an unknown bounce type', bounced({ subType: 'General', type: 'Other' })],
    ['another letter case of the type', bounced({ subType: 'General', type: 'permanent' })],
    ['a bounce without its details', eventBody('email.bounced')],
  ] as const)('%s proves nothing', ([_case, text]) =>
    readingOf(text).pipe(
      Effect.map((reading) => expect(reading).toStrictEqual({ kind: 'IGNORED', reason: 'UNQUALIFIED_BOUNCE' })),
    ),
  );

  it.effect('an email.failed whose reason proves the provider dropped the accepted e-mail is that drop (T3-26)', () =>
    observationOf(eventBody('email.failed', { failed: { reason: 'reached_daily_quota' } })).pipe(
      Effect.map((observation) => expect(observation?.evidence).toStrictEqual(failedWith('DROPPED_BY_PROVIDER'))),
    ),
  );

  it.effect.each([
    ['an email.failed of a reason not proven here', eventBody('email.failed', { failed: { reason: 'something_new' } })],
    ['an email.failed without a reason', eventBody('email.failed')],
  ] as const)('%s is unqualified evidence of its attempt, never an outcome (T3-26)', ([_case, text]) =>
    readingOf(text).pipe(
      Effect.map((reading) =>
        expect(reading).toStrictEqual({
          attemptId: ATTEMPT,
          eventType: 'email.failed',
          kind: 'UNQUALIFIED',
          reason: 'FAILURE_REASON_UNPROVEN',
        }),
      ),
    ),
  );

  it.effect('an email.delivery_delayed is unqualified evidence that delivery was delayed, no outcome (T3-26)', () =>
    readingOf(eventBody('email.delivery_delayed')).pipe(
      Effect.map((reading) =>
        expect(reading).toStrictEqual({
          attemptId: ATTEMPT,
          eventType: 'email.delivery_delayed',
          kind: 'UNQUALIFIED',
          reason: 'DELIVERY_DELAYED',
        }),
      ),
    ),
  );

  it.effect.each([
    ['delayed', eventBody('email.delivery_delayed', {}, officialTags)],
    ['failed', eventBody('email.failed', { failed: { reason: 'reached_daily_quota' } }, officialTags)],
  ] as const)('an uncorrelated %s event stays unassigned', ([_case, text]) =>
    readingOf(text).pipe(
      Effect.map((reading) => expect(reading).toStrictEqual({ kind: 'IGNORED', reason: 'UNCORRELATED' })),
    ),
  );

  it.effect.each([
    'email.scheduled',
    'email.received',
    'email.opened',
    'email.clicked',
    'email.complained',
    'suppression.added',
    'suppression.removed',
    'domain.updated',
    'something.new',
  ])('%s invents no outcome', (type) =>
    readingOf(eventBody(type)).pipe(
      Effect.map((reading) => expect(reading).toStrictEqual({ kind: 'IGNORED', reason: 'UNSUPPORTED_EVENT' })),
    ),
  );

  it.effect('an unsupported event need not look like an e-mail event', () =>
    readingOf('{"type":"domain.updated","created_at":"x","data":{}}').pipe(
      Effect.map((reading) => expect(reading).toMatchObject({ reason: 'UNSUPPORTED_EVENT' })),
    ),
  );

  it.effect.each([
    ['not JSON', 'to=delivered@resend.dev', undefined],
    ['no type', '{"data":{}}', undefined],
    ['no event time', '{"type":"email.sent","data":{"email_id":"1"}}', 'email.sent'],
    ['tags that are not an object', eventBody('email.bounced', {}, ['ontos_attempt', ATTEMPT]), 'email.bounced'],
  ] as const)(
    '%s is an authentic but unreadable event: said without its body, never refused (T3-28)',
    ([_case, text, eventType]) =>
      Effect.gen(function* unreadable() {
        const reading = yield* readingOf(text);
        expect(reading).toMatchObject({ kind: 'UNREADABLE' });
        expect(reading.kind === 'UNREADABLE' ? reading.eventType : 'not unreadable').toBe(eventType);
        expect(inspect(reading, { depth: 10 })).not.toMatch(/resend\.dev|Sending this example/u);
      }),
  );

  it.effect('an event type outside the known ones is never carried by an unreadable reading', () =>
    readingOf('{"type":"email.delivered x delivered@resend.dev","data":{}}').pipe(
      Effect.map((reading) => expect(reading).toStrictEqual({ kind: 'IGNORED', reason: 'UNSUPPORTED_EVENT' })),
    ),
  );

  it.effect('an old event in a freshly signed delivery keeps its own time', () =>
    Effect.gen(function* redelivered() {
      const old = body.replaceAll('2026-11', '2025-01');
      const observation = yield* observationOf(old);
      expect(observation?.observedAt).toStrictEqual(DateTime.makeUnsafe('2025-01-22T23:41:12.126Z'));
    }),
  );
});
