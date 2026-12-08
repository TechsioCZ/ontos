import { MessageHandoffResultSchema } from '@app/communications-contracts/message-handoff';
import type { MessageHandoffOutcome } from '@app/communications-contracts/message-handoff';
import { Cause, Effect, Exit, Fiber, Match, Redacted, Schema, Tracer } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { HttpClientError, HttpClientRequest } from 'effect/http';
import { TestClock } from 'effect/testing';

import { capturedLogs, senderA } from '../support/provider-variables.ts';
import type { Respond } from '../support/transport-fixture.spec.ts';
import {
  accepting,
  answering,
  ATTEMPT,
  authorizationOf,
  boundOf,
  HTML,
  preparedMessage,
  providerDouble,
  RECIPIENT,
  SUBJECT,
  submitted,
  TEXT,
  transportOver,
} from '../support/transport-fixture.spec.ts';

/**
 * [#1649, #1650] Each provider answer and local failure becomes the published outcome its EVIDENCE supports, through the
 * real Resend transport over a TEST DOUBLE of the provider. Nothing here is provider evidence.
 */

const decodeStrictly = Schema.decodeUnknownEffect(MessageHandoffResultSchema, { onExcessProperty: 'error' });

/** The outcome of one authorized call, after proving it is a strict contract answer of exactly that attempt. */
const outcomeOf = Effect.fn('TransportOutcome.outcome')(function* outcome(
  respond: Respond,
  message = preparedMessage(),
  requests = 1,
) {
  const provider = providerDouble(respond);
  const { result } = yield* submitted(provider, message);
  const read = yield* decodeStrictly(result);
  expect(read).toMatchObject(authorizationOf(message));
  expect(provider.requests).toHaveLength(requests);
  return read.outcome;
});

const ACCEPTED = {
  kind: 'ACCEPTED',
  providerKey: 'resend:account-a:production',
  providerRef: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794',
} as const;
const rejected = (reason: 'provider_rejected' | 'rate_limited') => ({ kind: 'REJECTED', reason }) as const;
const unknownWithStatus = (providerStatus: number) =>
  ({ kind: 'UNAVAILABLE', providerStatus, reason: 'provider_unavailable' }) as const;
const indeterminate = (reason: 'response_invalid' | 'timeout' | 'transport') =>
  ({ kind: 'INDETERMINATE', reason }) as const;

const body =
  (content: BodyInit): Respond =>
  () =>
    Effect.succeed(new Response(content, { headers: { 'content-type': 'application/json' }, status: 200 }));
const redirect: Respond = () =>
  Effect.succeed(new Response(null, { headers: { location: 'https://elsewhere.example.test' }, status: 307 }));

describe('a provider answer is read by what it proves (#1649)', () => {
  const answers: readonly (readonly [
    string,
    Respond,
    MessageHandoffOutcome | Readonly<Record<string, number | string>>,
  ])[] = [
    ['2xx with an id: acceptance, not delivery', accepting, ACCEPTED],
    ...[400, 401, 403, 404, 405, 422].map(
      (status) =>
        [
          `${status}: a refusal`,
          answering(status, { name: 'validation_error' }),
          rejected('provider_rejected'),
        ] as const,
    ),
    ['429 rate limit', answering(429, { name: 'rate_limit_exceeded' }), rejected('rate_limited')],
    ['429 daily quota halts', answering(429, { name: 'daily_quota_exceeded' }), rejected('provider_rejected')],
    ['429 monthly quota halts', answering(429, { name: 'monthly_quota_exceeded' }), rejected('provider_rejected')],
    [
      '409 another request with the key is in progress',
      answering(409, { name: 'concurrent_idempotent_requests' }),
      unknownWithStatus(409),
    ],
    [
      '409 the key was used with another payload',
      answering(409, { name: 'invalid_idempotent_request' }),
      unknownWithStatus(409),
    ],
    ['408', answering(408, { name: 'request_timeout' }), unknownWithStatus(408)],
    ['418', answering(418, { name: 'teapot' }), unknownWithStatus(418)],
    ['500', answering(500, { name: 'application_error' }), unknownWithStatus(500)],
    ['503', answering(503, { name: 'service_unavailable' }), unknownWithStatus(503)],
    ['a redirect', redirect, indeterminate('response_invalid')],
    ['an opaque redirect', () => Effect.succeed(Response.error()), indeterminate('response_invalid')],
    ['2xx that is not JSON', body('<html></html>'), indeterminate('response_invalid')],
    ['2xx that names no submission', body('{}'), indeterminate('response_invalid')],
    ['2xx with an empty id', body('{"id":""}'), indeterminate('response_invalid')],
    // over the 4 KiB bound the id is no reference: the effect stays unknown, never 'not sent'
    ['2xx with an id of 4097 characters', body(`{"id":"${'a'.repeat(4097)}"}`), indeterminate('response_invalid')],
    [
      'a lost connection',
      (request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ cause: 'connection reset', request }),
          }),
        ),
      indeterminate('transport'),
    ],
  ];

  it.effect.each(answers)('%s', ([, respond, expected]) =>
    Effect.gen(function* mapped() {
      expect(yield* outcomeOf(respond)).toStrictEqual(expected);
    }),
  );

  it.effect('no answer within the transport timeout is an unknown effect', () =>
    Effect.gen(function* timedOut() {
      const running = yield* outcomeOf(() => Effect.never).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust('10 seconds');
      expect(yield* Fiber.join(running)).toStrictEqual(indeterminate('timeout'));
    }),
  );
});

describe('an accepted submission keeps its acceptance whatever its id looks like (#1650)', () => {
  const ids = [
    ['200 characters', 'a'.repeat(200), 'a'.repeat(200)],
    ['201 characters', 'a'.repeat(201), undefined],
    ['256 characters', 'a'.repeat(256), undefined],
    ['257 characters', 'a'.repeat(257), undefined],
    ['4096 characters', 'a'.repeat(4096), undefined],
    ['characters outside the safe alphabet', '<0102@example.com>', undefined],
  ] as const;

  it.effect.each(ids)('%s', ([, id, kept]) =>
    Effect.gen(function* acceptedId() {
      const outcome = yield* outcomeOf(answering(200, { id }));
      expect(outcome).toMatchObject({ kind: 'ACCEPTED', providerKey: 'resend:account-a:production' });
      expect(outcome.kind === 'ACCEPTED' ? outcome.providerRef : '').toMatch(
        kept === undefined ? /^sha256:[0-9a-f]{64}$/u : new RegExp(`^${kept}$`, 'u'),
      );
    }),
  );
});

describe('a message the transport cannot send is refused when it is bound, before any attempt is called (#1649, #1602)', () => {
  const invalid = [
    ['a recipient that is no address', { to: Redacted.make('not an address') }, 'to', 'invalid_format'],
    [
      'a subject with a header break',
      { subject: Redacted.make('a\r\nBcc: x@example.test') },
      'subject',
      'control_character',
    ],
    ['an empty text', { text: Redacted.make('') }, 'text', 'empty'],
    ['a subject over the header limit', { subject: Redacted.make('s'.repeat(999)) }, 'subject', 'too_long'],
    ['a control character in the subject', { subject: Redacted.make('a\u0000b') }, 'subject', 'control_character'],
  ] as const;

  it.effect.each(invalid)('%s', ([, override, field, reason]) =>
    Effect.gen(function* invalidMessage() {
      const provider = providerDouble();
      const transport = yield* transportOver(provider);
      const message = preparedMessage(override);
      expect(yield* transport.bind(message)).toStrictEqual({
        kind: 'NOT_SUBMITTED',
        result: {
          attemptId: message.attemptId,
          intentId: message.intentId,
          outcome: { field, kind: 'MESSAGE_INVALID', proof: 'PROVIDER_NOT_ASKED', reason },
          tenantId: message.tenantId,
        },
      });
      expect(provider.requests).toStrictEqual([]);
    }),
  );
});

const CONTENT = [
  RECIPIENT,
  SUBJECT,
  TEXT,
  HTML,
  'LEAK-',
  senderA.apiKey,
  'ontos-production-attempt-',
  'api.resend.com',
];
const contentIn = (text: string) => CONTENT.filter((value) => text.includes(value));

const LoggedLinesSchema = Schema.fromJsonString(Schema.Unknown);

/** The outcome kind of one call with every line it logged, each as level, message and annotations. */
const loggedUnder = Effect.fn('TransportOutcome.logged')(function* logged(respond: Respond) {
  const logs = capturedLogs();
  const { kind } = yield* logs.capture(outcomeOf(respond));
  const text = logs.text();
  const lines = text === '' ? [] : text.split('\n').map((line) => Schema.decodeUnknownSync(LoggedLinesSchema)(line));
  return { kind, lines, text };
});

describe('a refusal of the provider leaves its cause behind (#1649)', () => {
  it.effect.each([400, 401, 403, 404, 405, 422, 429])('%i: one line with the status and the attempt', (status) =>
    Effect.gen(function* refusal() {
      const { kind, lines, text } = yield* loggedUnder(
        answering(status, { message: `LEAK-PROVIDER-TEXT ${RECIPIENT} ${senderA.apiKey}`, name: 'leak_name' }),
      );
      expect(kind).toBe('REJECTED');
      expect(lines).toStrictEqual([['Error', ['PROVIDER_SUBMISSION_REFUSED'], { attemptId: ATTEMPT, status }]]);
      expect(contentIn(text)).toStrictEqual([]);
      expect(text).not.toContain('leak_name');
    }),
  );

  it.effect('a quota refusal says which quota halted it, and nothing of the provider text', () =>
    Effect.gen(function* quota() {
      const { kind, lines } = yield* loggedUnder(
        answering(429, { message: `LEAK-PROVIDER-TEXT ${RECIPIENT}`, name: 'daily_quota_exceeded' }),
      );
      expect(kind).toBe('REJECTED');
      expect(lines).toStrictEqual([
        ['Error', ['PROVIDER_SUBMISSION_REFUSED'], { attemptId: ATTEMPT, quota: 'daily', status: 429 }],
      ]);
    }),
  );

  it.effect.each(['concurrent_idempotent_requests', 'invalid_idempotent_request'] as const)(
    'a 409 %s stays unknown and says which conflict answered',
    (conflict) =>
      Effect.gen(function* idempotencyConflict() {
        const { kind, lines, text } = yield* loggedUnder(
          answering(409, { message: `LEAK-PROVIDER-TEXT ${RECIPIENT}`, name: conflict }),
        );
        expect(kind).toBe('UNAVAILABLE');
        expect(lines).toStrictEqual([['Warn', ['PROVIDER_SUBMISSION_CONFLICT'], { attemptId: ATTEMPT, conflict }]]);
        expect(contentIn(text)).toStrictEqual([]);
      }),
  );

  const others: readonly (readonly [string, Respond])[] = [
    ['an accepted call', accepting],
    ['a status that proves no refusal', answering(500, { name: 'application_error' })],
  ];

  it.effect.each(others)('%s says no refusal', ([, respond]) =>
    Effect.gen(function* unrefused() {
      expect((yield* loggedUnder(respond)).text).toBe('');
    }),
  );
});

/** What a span recorded: its name, its attributes and, when it failed, the cause. */
const recordedBy = ({ attributes, name, status }: Tracer.NativeSpan) => [
  name,
  ...[...attributes].map(([key, value]) => `${key}=${String(value)}`),
  Match.value(status).pipe(
    Match.tag('Ended', ({ exit }) => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : '')),
    Match.orElse(() => ''),
  ),
];

/** Every span a run made, as one text. */
const capturedSpans = () => {
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return { spans, text: () => spans.flatMap(recordedBy).join('\n'), tracer };
};

const held = () => new Error(`LEAK-EXCEPTION ${RECIPIENT} ${TEXT} ${senderA.apiKey}`);

describe('the call leaves nothing of the message in a span or a log (#1636)', () => {
  const failures: readonly (readonly [
    string,
    Respond,
    MessageHandoffOutcome | Readonly<Record<string, number | string>>,
  ])[] = [
    ['an accepted call', accepting, ACCEPTED],
    ['a failing provider', answering(500, { message: 'LEAK-PROVIDER-TEXT' }), unknownWithStatus(500)],
    ['a client that dies with the message', () => Effect.die(held()), indeterminate('transport')],
    [
      'a client that throws it',
      () => {
        throw held();
      },
      indeterminate('transport'),
    ],
  ];

  it.effect.each(failures)('%s', ([, respond, expected]) =>
    Effect.gen(function* quiet() {
      const spans = capturedSpans();
      const logs = capturedLogs();
      const outcome = yield* logs
        .capture(outcomeOf(respond))
        .pipe(Effect.withSpan('transport.test'), Effect.withTracer(spans.tracer));
      expect(outcome).toStrictEqual(expected);
      // the tracer is in force: it recorded the surrounding span
      expect(spans.spans.map(({ name }) => name)).toContain('transport.test');
      expect(contentIn(spans.text())).toStrictEqual([]);
      expect(contentIn(logs.text())).toStrictEqual([]);
    }),
  );

  it.effect('control: the same tracer sees the request of a client that traces it', () =>
    Effect.gen(function* control() {
      const spans = capturedSpans();
      const provider = providerDouble();
      yield* provider.client
        .execute(
          HttpClientRequest.setHeader(
            HttpClientRequest.post('https://api.resend.com/emails'),
            'idempotency-key',
            'ontos-production-attempt-x',
          ),
        )
        .pipe(Effect.withTracer(spans.tracer));
      expect(contentIn(spans.text())).toContain('api.resend.com');
    }),
  );

  it.effect('says a defect with one closed code and nothing of it', () =>
    Effect.gen(function* defect() {
      const logs = capturedLogs();
      yield* logs.capture(outcomeOf(() => Effect.die(held())));
      expect(logs.text()).toContain('PROVIDER_SUBMISSION_DEFECT');
      expect(contentIn(logs.text())).toStrictEqual([]);
    }),
  );

  it.effect('lets a shutdown stay a shutdown', () =>
    Effect.gen(function* interrupted() {
      const provider = providerDouble(() => Effect.never);
      const bound = yield* boundOf(provider);
      const running = yield* bound
        .submit(authorizationOf(preparedMessage()))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Fiber.interrupt(running);
      const exit = running.pollUnsafe();
      expect(exit !== undefined && Exit.hasInterrupts(exit)).toBe(true);
      expect(provider.requests).toHaveLength(1);
    }),
  );
});
