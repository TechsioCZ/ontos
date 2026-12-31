import { ConfigProvider, Effect, Layer, Option } from 'effect';
import { Digest } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it, test } from 'effect-rstest';
import type { PlannedEmail } from '../../src/dispatcher/contract.ts';
import { deliveryIdempotencyKey, scheduleScopes, submitEmail } from '../../src/dispatcher/dispatch.ts';
import { EmailDeliveryService } from '@app/email-delivery/server';
import { parseDeliveryId } from '../../src/dispatcher/sources.ts';
import type { PendingDelivery } from '../../src/dispatcher/sources.ts';
import { emailTransport } from '../../src/transport.node.ts';
import type { EmailTransportRuntime } from '../../src/transport-runtime.ts';

const tenantA = '70000000-0000-4000-8000-00000000000a';
const tenantB = '70000000-0000-4000-8000-00000000000b';
const entityA = '71000000-0000-4000-8000-00000000000a';
const entityB = '71000000-0000-4000-8000-00000000000b';
const inA = (deliveryId: string): PendingDelivery => ({ deliveryId, legalEntityId: entityA, tenantId: tenantA });
const inB = (deliveryId: string): PendingDelivery => ({ deliveryId, legalEntityId: entityB, tenantId: tenantB });

describe('delivery ids', () => {
  test('name the source subject the scoped reader fetches', () => {
    expect(parseDeliveryId('person-invitation:invite-1')).toEqual({
      source: 'person-invitation',
      subjectId: 'invite-1',
    });
    expect(parseDeliveryId('b2b-request:task-1')).toEqual({ source: 'b2b-request', subjectId: 'task-1' });
    expect(parseDeliveryId('person-invitation:')).toBeNull();
    expect(parseDeliveryId('storefront-inquiry:task-1')).toEqual({ source: 'storefront-inquiry', subjectId: 'task-1' });
    expect(parseDeliveryId('storefront-withdrawal:withdrawal-1')).toEqual({
      source: 'storefront-withdrawal',
      subjectId: 'withdrawal-1',
    });
    expect(parseDeliveryId('rent-reminder:r-1')).toEqual({ source: 'rent-reminder', subjectId: 'r-1' });
    expect(parseDeliveryId('akros-order:o:1:SHIPPED')).toEqual({ source: 'akros-order', subjectId: 'o:1' });
    expect(parseDeliveryId('akros-order:o1:ERP_DOCUMENT:INVOICE:FV:12/2026')).toEqual({
      source: 'akros-order',
      subjectId: 'o1',
    });
    expect(parseDeliveryId('facility-agenda:p-1:2026-10-22T07:00:00.000Z')).toEqual({
      source: 'facility-agenda',
      subjectId: 'p-1',
    });
    for (const id of ['', 'rent-reminder:', 'akros-order:o', 'facility-agenda:p', 'other:x']) {
      expect(parseDeliveryId(id)).toBeNull();
    }
  });
});

describe('scope schedule', () => {
  test('groups by tenant + legal entity and never mixes their ids', () => {
    const work = scheduleScopes(
      [
        inA('rent-reminder:a1'),
        inB('rent-reminder:b1'),
        inA('akros-order:o1:ORDER_CREATED'),
        inA('akros-order:o1:SHIPPED'),
      ],
      10,
    );
    expect(work.map((w) => w.scope)).toEqual([
      { legalEntityId: entityA, tenantId: tenantA },
      { legalEntityId: entityB, tenantId: tenantB },
    ]);
    const [first, second] = work;
    if (first === undefined || second === undefined) {
      expect.unreachable('Missing scheduled scopes');
    }
    expect([...first.keys]).toEqual(['rent-reminder:a1', 'akros-order:o1:ORDER_CREATED', 'akros-order:o1:SHIPPED']);
    expect(first.subjects).toEqual({
      'akros-order': ['o1'],
      'b2b-request': [],
      'facility-agenda': [],
      'person-invitation': [],
      'rent-reminder': ['a1'],
      'storefront-inquiry': [],
      'storefront-withdrawal': [],
    });
    expect([...second.keys]).toEqual(['rent-reminder:b1']);
    expect(second.subjects['akros-order']).toEqual([]);
  });

  test('takes sources round-robin up to the batch size', () => {
    const orders = Array.from({ length: 5 }, (_, i) => inA(`akros-order:o${i}:ORDER_CREATED`));
    const work = scheduleScopes(
      [
        ...orders,
        inB('rent-reminder:b1'),
        inB('facility-agenda:p1:2026-10-22T07:00:00Z'),
        inB('person-invitation:invite-1'),
      ],
      4,
    );
    const keys = work.flatMap((w) => [...w.keys]);
    expect(keys).toHaveLength(4);
    expect(keys).toContain('rent-reminder:b1');
    expect(keys).toContain('facility-agenda:p1:2026-10-22T07:00:00Z');
    expect(keys).toContain('person-invitation:invite-1');
    expect(work.find((entry) => entry.scope.tenantId === tenantB)?.subjects['person-invitation']).toEqual(['invite-1']);
  });
});

/** SMTP-shaped transport that records the provider idempotency key of every submission. */
const recordingTransport = (keys: (string | undefined)[]): EmailTransportRuntime => ({
  kind: 'smtp',
  provider: { configured: true, label: 'recording transport' },
  providerLayer: () =>
    Layer.succeed(EmailDeliveryService, {
      send: (message: { readonly idempotencyKey?: string }) =>
        Effect.sync(() => {
          keys.push(message.idempotencyKey);
          return { accepted: true as const, id: `accepted-${keys.length}` };
        }),
    }),
  testSinkLayer: Option.none(),
});

describe('one person in two companies', () => {
  const agendaKey = 'facility-agenda:72000000-0000-4000-8000-000000000022:2026-10-21T09:00:00.000Z';
  const agendaEmail = (scope: { readonly legalEntityId: string; readonly tenantId: string }) =>
    ({
      ...scope,
      dedupeKey: agendaKey,
      event: 'AGENDA_NOTIFICATION',
      eventAt: '2026-10-21T09:00:00.000Z',
      eventLabel: 'Upozornění z agendy',
      from: 'OntOS <noreply@ontos.example.org>',
      html: '<p>Agenda</p>',
      recipient: 'jana.novakova@firma.cz',
      source: 'facility-agenda',
      subject: 'Upozornění z agendy',
      subjectId: '72000000-0000-4000-8000-000000000022:2026-10-21T09:00:00.000Z',
      subjectNumber: '',
      text: 'Agenda',
    }) satisfies PlannedEmail & { readonly from: string };

  test('schedules the same agenda batch key once in each company', () => {
    const work = scheduleScopes([inA(agendaKey), inB(agendaKey)], 10);
    expect(work.map((entry) => [entry.scope.tenantId, [...entry.keys]])).toEqual([
      [tenantA, [agendaKey]],
      [tenantB, [agendaKey]],
    ]);
  });

  it.layer(Digest.layerWebCrypto)((suite) => {
    suite.effect('Resend předává zprávu přes stejnou službu, s vlastním odesílatelem a bez druhého pokusu', () =>
      Effect.gen(function* resendSelection() {
        const transport = yield* emailTransport.pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              EMAIL_PROVIDER: 'resend',
              RESEND_API_KEY: 're_fixture',
              RESEND_FROM_EMAIL: 'AKROS <test@firma.cz>',
            }),
          ),
        );
        expect(transport.provider).toEqual({ configured: true, label: 'Resend' });
        const requests: Request[] = [];
        const gateway: typeof globalThis.fetch = (input, init) => {
          requests.push(new Request(input, init));
          return Promise.resolve(Response.json({ id: 'zkouska' }));
        };
        const planned = agendaEmail({ legalEntityId: entityA, tenantId: tenantA });
        const outcome = yield* submitEmail(planned, transport).pipe(
          Effect.provideService(FetchHttpClient.Fetch, gateway),
        );
        expect(outcome).toEqual({ messageId: 'zkouska', status: 'SENT' });
        expect(requests.map((request) => request.url)).toEqual(['https://api.resend.com/emails']);
        const [request] = requests;
        if (request === undefined) {
          expect.unreachable('Chybí požadavek na Resend');
        }
        expect(yield* Effect.promise(() => request.json())).toMatchObject({ from: 'AKROS <test@firma.cz>' });
        const missing = yield* emailTransport.pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ EMAIL_PROVIDER: 'resend', SMTP_HOST: 'mail.firma.cz' }),
          ),
        );
        expect(missing.provider.configured).toBe(false);
      }),
    );
    suite.effect('records an ambiguous Cloudflare answer as UNKNOWN, never RETRY', () =>
      Effect.gen(function* lostAnswer() {
        const transport = yield* emailTransport.pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({
              CLOUDFLARE_EMAIL_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
              CLOUDFLARE_EMAIL_API_TOKEN: 'cfut_fictional_token',
              EMAIL_PROVIDER: 'cloudflare-api',
            }),
          ),
        );
        const requests: Request[] = [];
        const gateway: typeof globalThis.fetch = (input, init) => {
          requests.push(new Request(input, init));
          return Promise.resolve(new Response(null, { status: 504 }));
        };
        const planned = agendaEmail({ legalEntityId: entityA, tenantId: tenantA });
        const outcome = yield* submitEmail(planned, transport).pipe(
          Effect.provideService(FetchHttpClient.Fetch, gateway),
        );
        expect(outcome).toEqual({ errorTag: 'EmailDeliveryAcceptanceIndeterminate', status: 'UNKNOWN' });
        expect(requests.map(({ method, redirect }) => [method, redirect])).toEqual([['POST', 'manual']]);
      }),
    );

    suite.effect('submits each company e-mail under its own provider idempotency key', () =>
      Effect.gen(function* submitBothCompanies() {
        const keys: (string | undefined)[] = [];
        const transport = recordingTransport(keys);
        const first = agendaEmail({ legalEntityId: entityA, tenantId: tenantA });
        const second = agendaEmail({ legalEntityId: entityB, tenantId: tenantB });
        yield* submitEmail(first, transport);
        yield* submitEmail(second, transport);
        const providerKey = /^ontos-delivery-v1:[0-9a-f]{64}$/u;
        const [firstKey, secondKey] = keys;
        expect(keys).toHaveLength(2);
        expect(firstKey).toMatch(providerKey);
        expect(secondKey).toMatch(providerKey);
        expect(firstKey).not.toBe(secondKey);
        expect(firstKey).toBe(yield* deliveryIdempotencyKey(first));
        expect(secondKey).toBe(yield* deliveryIdempotencyKey(second));
        // Another legal entity of the same tenant is another company.
        expect(yield* deliveryIdempotencyKey(agendaEmail({ legalEntityId: entityB, tenantId: tenantA }))).not.toBe(
          firstKey,
        );
        // Bounded for any dedupe key: the Resend adapter refuses keys over 256 characters.
        const long = yield* deliveryIdempotencyKey({ ...first, dedupeKey: `akros-order:${'x'.repeat(1000)}:SHIPPED` });
        expect(long).toMatch(providerKey);
        expect(long).toHaveLength(82);
      }),
    );
  });
});

const scopeA = { legalEntityId: entityA, tenantId: tenantA };

/** A transport whose provider and test sink record which of them each recipient reached. */
const recordingRoute = (reached: string[], route: string) => {
  const send = (message: { readonly to: string }) =>
    Effect.sync(() => {
      reached.push(`${route} ${message.to}`);
      return { accepted: true as const, id: `${route}-${reached.length}` };
    });
  const layer = Layer.succeed(EmailDeliveryService, { send });
  return () => layer;
};

const routingTransport = (reached: string[], sink: boolean): EmailTransportRuntime => {
  const recording = (route: string) => recordingRoute(reached, route);
  return {
    kind: 'cloudflare-api',
    provider: { configured: true, label: 'routing transport' },
    providerLayer: recording('provider'),
    testSinkLayer: sink ? Option.some(recording('sink')) : Option.none(),
  };
};

const routed = (recipient: string, sink: boolean) =>
  Effect.gen(function* routeOne() {
    const reached: string[] = [];
    const outcome = yield* submitEmail(
      {
        ...scopeA,
        dedupeKey: `rent-reminder:${recipient}`,
        event: 'PAYMENT_REMINDER',
        eventAt: '2026-10-21T09:00:00.000Z',
        eventLabel: 'Upomínka',
        from: 'OntOS <noreply@ontos.web-revolution.cz>',
        html: '<p>Upomínka</p>',
        recipient,
        source: 'rent-reminder',
        subject: 'Upomínka',
        subjectId: recipient,
        subjectNumber: '',
        text: 'Upomínka',
      },
      routingTransport(reached, sink),
    );
    return { outcome, reached };
  });

describe('recipient routing', () => {
  it.layer(Digest.layerWebCrypto)((suite) => {
    for (const recipient of ['martin.testa@firma.cz', 'contest@firma.cz', 'fakturace.audit@firma.cz']) {
      suite.effect(`${recipient} reaches the real provider even with a test sink configured`, () =>
        Effect.gen(function* realCustomer() {
          const { outcome, reached } = yield* routed(recipient, true);
          expect(outcome.status).toBe('SENT');
          expect(reached).toEqual([`provider ${recipient}`]);
        }),
      );
    }
    suite.effect('a reserved test domain reaches only the configured test sink', () =>
      Effect.gen(function* testSink() {
        const { outcome, reached } = yield* routed('x@akros-e2e.test', true);
        expect(outcome.status).toBe('SENT');
        expect(reached).toEqual(['sink x@akros-e2e.test']);
      }),
    );
    for (const recipient of [
      'x@akros-e2e.test',
      'zakaznik@example.com',
      'management@najempark.demo',
      'demo@test.com',
    ]) {
      suite.effect(`${recipient} is skipped when no test sink is configured`, () =>
        Effect.gen(function* noSink() {
          const { outcome, reached } = yield* routed(recipient, false);
          expect(outcome).toEqual({ errorTag: 'undeliverable_recipient', status: 'SKIPPED' });
          expect(reached).toEqual([]);
        }),
      );
    }
    suite.effect('an invalid address is skipped even with a test sink', () =>
      Effect.gen(function* invalid() {
        const { outcome, reached } = yield* routed('not-an-address', true);
        expect(outcome).toEqual({ errorTag: 'undeliverable_recipient', status: 'SKIPPED' });
        expect(reached).toEqual([]);
      }),
    );
  });
});
