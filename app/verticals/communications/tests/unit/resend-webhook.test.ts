import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';

import type { ProviderObservationInput } from '@app/communications-contracts/message-handoff';
import { NodeCrypto } from '@effect/platform-node';
import { Context, Effect, Result } from 'effect';
import type { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ProviderEvidenceIngest,
  ProviderEvidenceNotTakenOver,
} from '../../src/integrations/resend/resend-evidence-ingest.ts';
import type {
  ProviderEvidenceCall,
  ProviderEvidenceIngestService,
} from '../../src/integrations/resend/resend-evidence-ingest.ts';
import { receiveResendCallback } from '../../src/integrations/resend/resend-webhook.service.ts';
import type { ResendWebhookRequest } from '../../src/integrations/resend/resend-webhook.service.ts';
import { diagnostics, leaksIn } from '../support/diagnostics.ts';
import {
  configuredWith,
  deliveryTo,
  freshSigningSecret,
  routeOf,
  webhookVariables,
} from '../support/resend-callback-world.ts';
import type { CallbackCase } from '../support/resend-callback-world.ts';

/**
 * [#1651, #1652, #1655] The webhook program from its route configuration to its answer, with the ingest behind a LABELLED
 * DOUBLE that records every handover. A success is what a route may acknowledge; every failure must stay a non-2xx answer
 * so the provider delivers the event again. The configuration, secrets and events are FICTIONAL.
 */

const TENANT_A = '0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a01';
const TENANT_B = '0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a02';
const tags = { ontos_attempt: randomUUID(), ontos_intent: randomUUID(), ontos_tenant: TENANT_A };

const delivered: CallbackCase = { emailId: 'email-1', eventId: 'msg_delivered_1', tags, type: 'email.delivered' };

interface Handover {
  readonly call: ProviderEvidenceCall;
  readonly observation: ProviderObservationInput;
}

/** TEST DOUBLE of the ingest: records every handover and answers as the case says. */
const ingestDouble = (answer: ProviderEvidenceIngestService['ingest']) => {
  const handovers: Handover[] = [];
  const context = Context.make(ProviderEvidenceIngest, {
    ingest: (observation, call) => {
      handovers.push({ call, observation });
      return answer(observation, call);
    },
  });
  return { context, handovers };
};
const recording = () => ingestDouble(() => Effect.succeed({ kind: 'INGESTED', outcome: 'RECORDED' } as const));

const receive = (
  routes: readonly Readonly<Record<string, Schema.Json>>[],
  request: ResendWebhookRequest,
  ingest: ReturnType<typeof ingestDouble>,
) =>
  receiveResendCallback(request).pipe(
    Effect.provideContext(ingest.context),
    configuredWith(webhookVariables(...routes)),
  );

/** The answer as a route would see it: the acknowledgement, or the failure's tag and closed reason. */
const answerOf = (
  routes: readonly Readonly<Record<string, Schema.Json>>[],
  request: ResendWebhookRequest,
  ingest: ReturnType<typeof ingestDouble>,
) =>
  receive(routes, request, ingest).pipe(
    Effect.result,
    Effect.map(
      Result.match({
        onFailure: (failure) => ('reason' in failure ? `${failure._tag}:${failure.reason}` : failure._tag),
        onSuccess: (acknowledgement) => acknowledgement,
      }),
    ),
  );

it.layer(NodeCrypto.layer)('the route is the only source of account, Tenant and secret (#1651, #1652)', (suite) => {
  suite.effect('a verified event is handed over once under the route account and Tenant', () =>
    Effect.gen(function* handedOver() {
      const route = routeOf(TENANT_A);
      const ingest = recording();
      const request = yield* deliveryTo(route, delivered);

      expect(yield* answerOf([route], request, ingest)).toStrictEqual({ kind: 'INGESTED', outcome: 'RECORDED' });
      expect(ingest.handovers).toHaveLength(1);
      expect(ingest.handovers[0]?.observation).toMatchObject({
        attemptId: tags.ontos_attempt,
        providerKey: 'resend:account-x:production',
        tenantId: TENANT_A,
      });
      expect(ingest.handovers[0]?.call.tenantId).toBe(TENANT_A);
    }),
  );

  const route = routeOf(TENANT_A);
  const other = routeOf(TENANT_B, { accountRef: 'account-y', routeKey: 'route-y' });

  suite.effect(
    'a webhook variable that is an unresolved deployment reference gives no route and is no broken list',
    () =>
      Effect.gen(function* unsetReference() {
        const ingest = recording();
        const request = yield* deliveryTo(route, delivered);
        const sink = diagnostics();
        const answer = yield* sink.capture(
          receiveResendCallback(request).pipe(
            Effect.flip,
            Effect.map(({ _tag }) => _tag),
            Effect.provideContext(ingest.context),
            configuredWith({
              ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS: ['$', '{migrator_ONTOS_COMMUNICATIONS_PROVIDER_WEBHOOKS}'].join(
                '',
              ),
            }),
          ),
        );
        expect(answer).toBe('ResendWebhookRouteUnknown');
        expect(sink.logs.join('\n')).not.toContain('PROVIDER_WEBHOOKS_UNREADABLE');
      }),
  );

  suite.effect.each([
    ['no webhook variable', [], 'ResendWebhookRouteUnknown'],
    ['another route key', [routeOf(TENANT_A, { routeKey: 'route-z' })], 'ResendWebhookRouteUnknown'],
    ['an entry without a secret', [{ ...route, signingSecrets: [] }], 'ResendWebhookRouteUnknown'],
    ['an unusable secret', [{ ...route, signingSecrets: ['not-a-secret'] }], 'ResendWebhookRouteUnknown'],
    ['an unknown setting', [{ ...route, trustAnyway: true }], 'ResendWebhookRouteUnknown'],
    ['a former ingest API key', [{ ...route, ingestApiKey: 'fictional' }], 'ResendWebhookRouteUnknown'],
    ['one route key twice', [route, { ...other, routeKey: route.routeKey }], 'ResendWebhookRouteUnknown'],
    [
      'one secret for two accounts',
      [route, { ...other, signingSecrets: route.signingSecrets }],
      'ResendWebhookRouteUnknown',
    ],
    [
      'the secret of another account',
      [{ ...route, signingSecrets: [freshSigningSecret()] }],
      'ResendCallbackRejected:SIGNATURE_INVALID',
    ],
  ] as const)('%s trusts nothing and hands over nothing', ([_case, routes, expected]) =>
    Effect.gen(function* refused() {
      const ingest = recording();
      const request = yield* deliveryTo(route, delivered);
      expect(yield* answerOf(routes, request, ingest)).toBe(expected);
      expect(ingest.handovers).toHaveLength(0);
    }),
  );

  suite.effect('one broken entry does not disable another route', () =>
    Effect.gen(function* isolated() {
      const ingest = recording();
      const request = yield* deliveryTo(route, delivered);
      const answer = yield* answerOf([{ ...other, signingSecrets: ['x'] }, route], request, ingest);
      expect(answer).toMatchObject({ kind: 'INGESTED' });
    }),
  );

  suite.effect('both secrets of a rotation are accepted by the one route', () =>
    Effect.gen(function* rotated() {
      const previous = routeOf(TENANT_A);
      const rotating = { ...previous, signingSecrets: [freshSigningSecret(), ...previous.signingSecrets] };
      const ingest = recording();
      const request = yield* deliveryTo(previous, delivered);
      expect(yield* answerOf([rotating], request, ingest)).toMatchObject({ kind: 'INGESTED' });
    }),
  );

  suite.effect.each([
    ['another Tenant in the tags', { ...delivered, tags: { ...tags, ontos_tenant: TENANT_B } }, 'FOREIGN_TENANT'],
    ['no tags', { ...delivered, tags: {} }, 'UNCORRELATED'],
    ['an event that proves nothing', { ...delivered, type: 'email.opened' }, 'UNSUPPORTED_EVENT'],
  ] as const)('%s is acknowledged and never handed over', ([_case, event, reason]) =>
    Effect.gen(function* ignored() {
      const ingest = recording();
      const request = yield* deliveryTo(route, event);
      expect(yield* answerOf([route], request, ingest)).toStrictEqual({ kind: 'IGNORED', reason });
      expect(ingest.handovers).toHaveLength(0);
    }),
  );
});

it.layer(NodeCrypto.layer)(
  'authentic evidence no outcome can say, and authentic events that cannot be read (T3-26, T3-28)',
  (suite) => {
    const route = routeOf(TENANT_A);

    suite.effect.each([
      ['a delayed delivery', { ...delivered, type: 'email.delivery_delayed' }, 'DELIVERY_DELAYED'],
      [
        'a failure of an unproven reason',
        { ...delivered, data: { failed: { reason: 'something_new' } }, type: 'email.failed' },
        'FAILURE_REASON_UNPROVEN',
      ],
    ] as const)(
      '%s is acknowledged, said as unqualified evidence of its attempt and never handed over',
      ([, event, reason]) =>
        Effect.gen(function* unqualified() {
          const ingest = recording();
          const request = yield* deliveryTo(route, event);
          const sink = diagnostics();
          expect(yield* sink.capture(answerOf([route], request, ingest))).toMatchObject({
            kind: 'UNQUALIFIED',
            reason,
          });
          expect(ingest.handovers).toHaveLength(0);
          const line = sink.logs.find((logged) => logged.includes('PROVIDER_EVIDENCE_UNQUALIFIED'));
          expect(line).toContain(tags.ontos_attempt);
          expect(line).toContain(event.type);
          expect(line).toContain(reason);
        }),
    );

    suite.effect('a failure whose reason proves a drop after acceptance is handed over as that drop', () =>
      Effect.gen(function* drop() {
        const ingest = recording();
        const event = { ...delivered, data: { failed: { reason: 'reached_daily_quota' } }, type: 'email.failed' };
        yield* receive([route], yield* deliveryTo(route, event), ingest);
        expect(ingest.handovers.map(({ observation }) => observation.evidence)).toStrictEqual([
          { basis: 'PROVIDER_EVENT', failureClass: 'DROPPED_BY_PROVIDER', kind: 'DELIVERY_FAILED' },
        ]);
      }),
    );

    suite.effect.each([
      ['not JSON', '{"to":"delivered@resend.dev"', undefined],
      [
        'a known type without its event time',
        '{"type":"email.delivered","data":{"to":"delivered@resend.dev"}}',
        'email.delivered',
      ],
    ] as const)(
      'an authentic event that is %s is acknowledged with a payload-free record, so it is never redelivered',
      ([, body, eventType]) =>
        Effect.gen(function* poison() {
          const ingest = recording();
          const request = yield* deliveryTo(route, delivered, body);
          const sink = diagnostics();
          expect(yield* sink.capture(answerOf([route], request, ingest))).toMatchObject({ kind: 'UNREADABLE' });
          expect(ingest.handovers).toHaveLength(0);
          const line = sink.logs.find((logged) => logged.includes('PROVIDER_CALLBACK_UNREADABLE')) ?? '';
          expect(line).toContain(route.routeKey);
          expect(line).toContain('recordedAt');
          if (eventType !== undefined) {
            expect(line).toContain(eventType);
          }
          expect(leaksIn(['delivered@resend.dev'], sink.logs)).toStrictEqual([]);
        }),
    );

    suite.effect('an unsigned or forged request is still refused', () =>
      Effect.gen(function* forged() {
        const ingest = recording();
        const request = yield* deliveryTo({ ...route, signingSecrets: [freshSigningSecret()] }, delivered, '{"to":"x"');
        expect(yield* answerOf([route], request, ingest)).toBe('ResendCallbackRejected:SIGNATURE_INVALID');
      }),
    );
  },
);

it.layer(NodeCrypto.layer)('one handover identity per content, and a truthful answer (#1655)', (suite) => {
  const route = routeOf(TENANT_A);

  suite.effect('the same evidence repeats its identity; other content of the same event gets its own', () =>
    Effect.gen(function* identities() {
      const ingest = recording();
      const send = (event: CallbackCase) =>
        deliveryTo(route, event).pipe(Effect.flatMap((request) => receive([route], request, ingest)));
      yield* send(delivered);
      // a later delivery of the same event: a new signature, the same content
      yield* send(delivered);
      yield* send({ ...delivered, stamp: '2026-11-30T10:00:01.000Z' });
      yield* send({ ...delivered, emailId: 'email-2' });
      yield* send({ ...delivered, type: 'email.sent' });
      const keys = ingest.handovers.map(({ call }) => call.idempotencyKey);
      expect(keys[1]).toBe(keys[0]);
      expect(new Set(keys).size).toBe(4);
      // the event identity D21 deduplicates by stays the provider's own
      expect(new Set(ingest.handovers.map(({ observation }) => observation.observationKey))).toStrictEqual(
        new Set(['msg_delivered_1']),
      );
    }),
  );

  suite.effect.each(['CONFLICT', 'DUPLICATE', 'NOT_SUBMITTED', 'PROVIDER_MISMATCH', 'RECORDED', 'UNBOUND'] as const)(
    'a committed %s is acknowledged',
    (outcome) =>
      Effect.gen(function* committed() {
        const ingest = ingestDouble(() => Effect.succeed({ kind: 'INGESTED', outcome }));
        const request = yield* deliveryTo(route, delivered);
        const sink = diagnostics();
        expect(yield* sink.capture(answerOf([route], request, ingest))).toStrictEqual({ kind: 'INGESTED', outcome });
        // a refusal that is acknowledged must be visible to an operator; a recorded or repeated fact needs no warning
        expect(sink.logs.some((line) => line.includes('PROVIDER_EVIDENCE_NOT_RECORDED'))).toBe(
          outcome !== 'DUPLICATE' && outcome !== 'RECORDED',
        );
      }),
  );

  suite.effect('an invocation committed before is acknowledged', () =>
    Effect.gen(function* alreadyCommitted() {
      const ingest = ingestDouble(() => Effect.succeed({ kind: 'ALREADY_COMMITTED' }));
      const request = yield* deliveryTo(route, delivered);
      expect(yield* answerOf([route], request, ingest)).toStrictEqual({ kind: 'ALREADY_COMMITTED' });
    }),
  );

  suite.effect.each([
    ['an unavailable owner', ingestDouble(() => Effect.fail(new ProviderEvidenceNotTakenOver({ step: 'INGEST' })))],
    ['a defect', ingestDouble(() => Effect.die(new Error('secret detail')))],
  ] as const)('%s is not acknowledged', ([_case, ingest]) =>
    Effect.gen(function* notTakenOver() {
      const request = yield* deliveryTo(route, delivered);
      expect(yield* answerOf([route], request, ingest)).toBe('ProviderEvidenceNotTakenOver');
    }),
  );

  suite.effect(
    'a refusal Core keeps for the principal is not acknowledged and is said apart from a retryable one',
    () =>
      Effect.gen(function* refusedForPrincipal() {
        const ingest = ingestDouble(() =>
          Effect.fail(new ProviderEvidenceNotTakenOver({ refusedForPrincipal: true, step: 'INGEST' })),
        );
        const request = yield* deliveryTo(route, delivered);
        const sink = diagnostics();
        expect(yield* sink.capture(answerOf([route], request, ingest))).toBe('ProviderEvidenceNotTakenOver');
        const logged = sink.logs.join('\n');
        expect(logged).toContain('PROVIDER_EVIDENCE_REFUSED_FOR_PRINCIPAL');
        expect(logged).toContain(ingest.handovers[0]?.observation.observationKey);
      }),
  );

  suite.effect('no log, span or failure shows a secret, a key, a signature, an address or the body', () =>
    Effect.gen(function* redacted() {
      const ingest = ingestDouble(() => Effect.die(new Error('boom delivered@resend.dev')));
      const request = yield* deliveryTo(route, delivered);
      const forged = yield* deliveryTo({ ...route, signingSecrets: [freshSigningSecret()] }, delivered);
      const unreadable = yield* deliveryTo(route, delivered, '{"to":"delivered@resend.dev"');
      const sink = diagnostics();
      const answers = yield* sink.capture(
        Effect.forEach([request, forged, unreadable], (one) => answerOf([route], one, ingest), { concurrency: 1 }),
      );
      const protectedTexts = [
        ...route.signingSecrets.map((secret) => secret.slice('whsec_'.length)),
        request.headers.signature.slice('v1,'.length),
        'delivered@resend.dev',
        'Sending this example',
      ];
      expect(sink.logs.join('\n')).toContain('PROVIDER_CALLBACK_REFUSED');
      expect(
        leaksIn(protectedTexts, [
          ...sink.logs,
          ...sink.spans,
          ...sink.output,
          ...answers.map((one) => inspect(one, { depth: 10 })),
        ]),
      ).toStrictEqual([]);
    }),
  );
});
