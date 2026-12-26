import { randomUUID } from 'node:crypto';

import { RESEND_CALLBACK_MAXIMUM_BYTES } from '@app/messaging-adapter/resend-callback';
import { PROVIDER_WEBHOOKS_VARIABLE } from '@app/messaging-adapter/webhook-routes';
import { NodeCrypto } from '@effect/platform-node';
import { defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { ConfigProvider, Effect, Layer, Logger, References, Tracer } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { HttpApi, HttpApiBuilder } from 'effect/http-api';

import { makeCommunicationsApiRuntime } from '../../api/index.ts';
import { providerWebhookApiLive } from '../../api/provider-webhook/handlers.ts';
import {
  PROVIDER_WEBHOOK_ENABLED_VARIABLE,
  isProviderWebhookUrl,
  leaveProviderWebhookBodyToRoute,
  providerWebhookUntracedLive,
} from '../../api/provider-webhook/ingress.ts';
import { ProviderWebhookApi } from '../../shared/provider-webhook-api.ts';
import {
  ProviderEvidenceIngest,
  ProviderEvidenceNotTakenOver,
} from '../../src/integrations/resend/resend-evidence-ingest.ts';
import type { ProviderEvidenceIngestService } from '../../src/integrations/resend/resend-evidence-ingest.ts';
import { leaksIn, rendered } from '../support/diagnostics.ts';
import { deliveryTo, freshSigningSecret, routeOf, webhookVariables } from '../support/resend-callback-world.ts';
import type { CallbackCase } from '../support/resend-callback-world.ts';

/**
 * [#1651, D22 AD-10] The public provider webhook route behind the framework's own request handler, as the deployment
 * serves it: the framework hook that runs before the framework reads a body, the route's server tracing and its handler.
 * LABELLED doubles: the ingest (records every handover) and the request bodies (count every byte pulled from them). The
 * routes, secrets and events are FICTIONAL. No database is used.
 */

const TENANT = '0b0f0f5e-8f0a-4d7b-9a55-1f6f1b6b0a01';
const ORIGIN = 'http://webhook.test';
/** What a deployment passes on for a variable it references and nobody created (#2379). */
const UNRESOLVED_FLAG = ['$', '{migrator_', PROVIDER_WEBHOOK_ENABLED_VARIABLE, '}'].join('');
const CHUNK_BYTES = 16 * 1024;
const OVERSIZE_BYTES = 1024 * 1024;

const webhookApi = HttpApi.make('CommunicationsApi').addHttpApi(ProviderWebhookApi);

const delivered = (): CallbackCase => ({
  emailId: 'email-1',
  tags: { ontos_attempt: randomUUID(), ontos_intent: randomUUID(), ontos_tenant: TENANT },
  type: 'email.delivered',
});

/** TEST DOUBLE of the ingest. */
const ingestDouble = (answer: ProviderEvidenceIngestService['ingest']) => {
  const handovers: unknown[] = [];
  const layer = Layer.succeed(ProviderEvidenceIngest, {
    ingest: (observation, call) => {
      handovers.push(observation);
      return answer(observation, call);
    },
  });
  return { handovers, layer };
};
const recording = () => ingestDouble(() => Effect.succeed({ kind: 'INGESTED', outcome: 'RECORDED' } as const));

interface Served {
  /** The configuration of the deployment; the webhook flag is on unless a case says otherwise. */
  readonly configuration?: ConfigProvider.ConfigProvider;
  readonly ingest?: ReturnType<typeof ingestDouble>;
  /** Off only for a control: the framework without this module's request hook. */
  readonly intercepted?: boolean;
  /** Off only for a control: the framework's own server span for the route. */
  readonly untraced?: boolean;
}

const enabledWith = (variables: Readonly<Record<string, string>>) =>
  ConfigProvider.fromEnvRecord({ [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: 'true', ...variables });

/** The route as the framework serves it, with an in-memory span exporter and log sink behind it. */
const serve = ({ configuration, ingest = recording(), intercepted = true, untraced = true }: Served) => {
  const spans: string[] = [];
  const logs: string[] = [];
  const exporter = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        // everything an exporter that serializes error objects could keep: the span and its whole exit
        spans.push(rendered(span));
      };
      return span;
    },
  });
  const sink = Logger.make(({ fiber, message }) => {
    logs.push(`${rendered(message)} ${rendered(fiber.getRef(References.CurrentLogAnnotations))}`);
  });
  // as in production, the route is built under the deployment's loggers and configuration
  const layer = HttpApiBuilder.layer(webhookApi).pipe(
    Layer.provide(providerWebhookApiLive),
    Layer.provide(Layer.mergeAll(ingest.layer, NodeCrypto.layer, Logger.layer([sink]))),
    Layer.provide(ConfigProvider.layer(configuration ?? enabledWith({}))),
    Layer.merge(untraced ? providerWebhookUntracedLive : Layer.empty),
    Layer.merge(Layer.succeed(Tracer.Tracer, exporter)),
  );
  const runtime = intercepted
    ? defineEffectBff({ api: webhookApi, interceptRequest: leaveProviderWebhookBodyToRoute, layer }).createHandler()
    : defineEffectBff({ api: webhookApi, layer }).createHandler();
  return { handler: runtime.handler, ingest, logs, spans };
};

/** A body that counts the bytes pulled from it and whether it was cancelled; nothing is read ahead. */
const countedBody = (chunks: readonly Uint8Array<ArrayBuffer>[]) => {
  const counter = { cancelled: false, pulled: 0 };
  let next = 0;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      cancel() {
        counter.cancelled = true;
      },
      pull(controller) {
        const chunk = chunks[next];
        next += 1;
        if (chunk === undefined) {
          controller.close();
          return;
        }
        counter.pulled += chunk.length;
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  return { counter, stream };
};

const chunked = (bytes: Uint8Array<ArrayBuffer>, size = CHUNK_BYTES) =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) => bytes.slice(index * size, (index + 1) * size));
const spaces = (length: number) => new Uint8Array(length).fill(32);

type Signed = Effect.Success<ReturnType<typeof deliveryTo>>;

/** Node's fetch needs `duplex` for a streamed body; the DOM typing of `RequestInit` does not know it yet. */
interface StreamedRequestInit extends RequestInit {
  readonly duplex: 'half';
}

const post = (path: string, body: BodyInit, headers: Readonly<Record<string, string>>): Request => {
  const init: StreamedRequestInit = { body, duplex: 'half', headers, method: 'POST' };
  return new Request(`${ORIGIN}${path}`, init);
};

const signedHeaders = ({ headers }: Signed) => ({
  'content-type': 'application/json',
  'svix-id': headers.id,
  'svix-signature': headers.signature,
  'svix-timestamp': headers.timestamp,
});
const pathOf = (routeKey: string) => `/communications/provider-notifications/resend/${routeKey}`;

const answer = (served: ReturnType<typeof serve>, request: Request) =>
  Effect.promise(() => served.handler(request)).pipe(
    Effect.flatMap((response) =>
      Effect.promise(() => response.text()).pipe(Effect.map((body) => ({ body, status: response.status }))),
    ),
  );

describe('the cap holds before any body is buffered (#1651, T2-1)', () => {
  const route = routeOf(TENANT);
  const configuration = enabledWith(webhookVariables(route));

  it.live('a declared length over the cap is refused with 413 before one byte is read', () =>
    Effect.gen(function* declared() {
      const signed = yield* deliveryTo(route, delivered());
      const send = (served: ReturnType<typeof serve>) => {
        const body = countedBody(chunked(spaces(OVERSIZE_BYTES)));
        const request = post(pathOf(route.routeKey), body.stream, {
          ...signedHeaders(signed),
          'content-length': String(OVERSIZE_BYTES),
        });
        return answer(served, request).pipe(Effect.map(({ status }) => ({ pulled: body.counter.pulled, status })));
      };

      const served = serve({ configuration });
      expect(yield* send(served)).toStrictEqual({ pulled: 0, status: 413 });
      expect(served.ingest.handovers).toStrictEqual([]);
      // control: the framework alone reads the whole body into memory before the route can refuse it
      expect((yield* send(serve({ configuration, intercepted: false }))).pulled).toBe(OVERSIZE_BYTES);
    }),
  );

  it.live('a body of no declared length is cut off at the cap and refused, and the rest is never read', () =>
    Effect.gen(function* streamed() {
      const signed = yield* deliveryTo(route, delivered());
      const send = (served: ReturnType<typeof serve>) => {
        const body = countedBody(chunked(spaces(OVERSIZE_BYTES)));
        return answer(served, post(pathOf(route.routeKey), body.stream, signedHeaders(signed))).pipe(
          Effect.map(({ status }) => ({ ...body.counter, status })),
        );
      };

      const served = serve({ configuration });
      const refused = yield* send(served);
      expect(refused.status).toBe(413);
      expect(refused.pulled).toBeLessThanOrEqual(RESEND_CALLBACK_MAXIMUM_BYTES + CHUNK_BYTES);
      expect(served.ingest.handovers).toStrictEqual([]);
      // control: without the hook the framework pulls every byte before routing
      expect((yield* send(serve({ configuration, intercepted: false }))).pulled).toBe(OVERSIZE_BYTES);
    }),
  );

  it.live('a signed body within the cap, streamed or declared, verifies and is handed over as before', () =>
    Effect.gen(function* within() {
      const served = serve({ configuration });
      const signed = yield* deliveryTo(route, delivered());
      const body = countedBody(chunked(signed.rawBody, 64));
      expect((yield* answer(served, post(pathOf(route.routeKey), body.stream, signedHeaders(signed)))).status).toBe(
        200,
      );
      const declared = yield* deliveryTo(route, delivered());
      expect(
        (yield* answer(
          served,
          post(pathOf(route.routeKey), declared.rawBody, {
            ...signedHeaders(declared),
            'content-length': String(declared.rawBody.length),
          }),
        )).status,
      ).toBe(200);
      expect(served.ingest.handovers).toHaveLength(2);
    }),
  );

  it.live('another media type is refused, and a request that did not pass the hook is never read', () =>
    Effect.gen(function* mediaType() {
      const signed = yield* deliveryTo(route, delivered());
      const served = serve({ configuration });
      expect(
        yield* answer(
          served,
          post(pathOf(route.routeKey), signed.rawBody, { ...signedHeaders(signed), 'content-type': 'text/plain' }),
        ),
      ).toStrictEqual({ body: '', status: 415 });
      // a caller that names the hook's own header gains nothing: the hook drops it
      expect(
        (yield* answer(
          served,
          post(pathOf(route.routeKey), signed.rawBody, {
            ...signedHeaders(signed),
            'content-type': 'text/plain',
            'x-ontos-provider-webhook-media-type': 'application/json',
          }),
        )).status,
      ).toBe(415);
      // without the hook, a JSON body was already buffered by the framework: the route refuses it unread
      expect(
        (yield* answer(
          serve({ configuration, intercepted: false }),
          post(pathOf(route.routeKey), signed.rawBody, signedHeaders(signed)),
        )).status,
      ).toBe(415);
      expect(served.ingest.handovers).toStrictEqual([]);
    }),
  );
});

describe('the route is mounted only when the deployment turns it on (AD-10)', () => {
  const route = routeOf(TENANT);

  it.live.each([
    ['unset', {}],
    ['false', { [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: 'false' }],
    ['unreadable', { [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: 'maybe' }],
    ['yes', { [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: 'yes' }],
    ['1', { [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: '1' }],
    ['on', { [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: 'on' }],
    ['an unresolved reference', { [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: UNRESOLVED_FLAG }],
  ] as const)('with the flag %s the route is absent (404) and nothing is read', ([, flag]) =>
    Effect.gen(function* absent() {
      const served = serve({ configuration: ConfigProvider.fromEnvRecord({ ...webhookVariables(route), ...flag }) });
      const signed = yield* deliveryTo(route, delivered());
      const body = countedBody(chunked(signed.rawBody, 64));
      const { status } = yield* answer(served, post(pathOf(route.routeKey), body.stream, signedHeaders(signed)));
      expect([status, body.counter.pulled, served.ingest.handovers.length]).toStrictEqual([404, 0, 0]);
    }),
  );

  it.live.each([
    ['unset', {}, false],
    ['an unresolved reference', { [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: UNRESOLVED_FLAG }, false],
    ['a padded reference', { [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: ` ${UNRESOLVED_FLAG} ` }, false],
    ['padded true', { [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: ' true ' }, true],
    ['uppercase', { [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: 'TRUE' }, true],
    ['unreadable', { [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: 'maybe' }, true],
  ] as const)('a flag that is %s is reported as an error only when someone set it wrongly', ([, flag, reported]) =>
    Effect.gen(function* said() {
      const served = serve({ configuration: ConfigProvider.fromEnvRecord({ ...webhookVariables(route), ...flag }) });
      const signed = yield* deliveryTo(route, delivered());
      const body = countedBody(chunked(signed.rawBody, 64));
      const { status } = yield* answer(served, post(pathOf(route.routeKey), body.stream, signedHeaders(signed)));
      expect([status, body.counter.pulled, served.ingest.handovers.length]).toStrictEqual([404, 0, 0]);
      expect(served.logs.some((line) => line.includes('PROVIDER_WEBHOOK_FLAG_UNREADABLE'))).toBe(reported);
    }),
  );

  it.live('with the flag on the same signed request is acknowledged', () =>
    Effect.gen(function* present() {
      const served = serve({ configuration: enabledWith(webhookVariables(route)) });
      const signed = yield* deliveryTo(route, delivered());
      expect((yield* answer(served, post(pathOf(route.routeKey), signed.rawBody, signedHeaders(signed)))).status).toBe(
        200,
      );
      expect(served.ingest.handovers).toHaveLength(1);
    }),
  );
});

describe('an authentic event that can never be read is acknowledged, a forged one is not (T3-28)', () => {
  const route = routeOf(TENANT);

  it.live(
    'a signed unreadable body is answered 200 with nothing handed over; the same body forged is answered 400',
    () =>
      Effect.gen(function* poison() {
        const served = serve({ configuration: enabledWith(webhookVariables(route)) });
        const body = '{"to":"delivered@resend.dev"';
        const signed = yield* deliveryTo(route, delivered(), body);
        const forged = yield* deliveryTo({ ...route, signingSecrets: [freshSigningSecret()] }, delivered(), body);
        const authentic = yield* answer(served, post(pathOf(route.routeKey), signed.rawBody, signedHeaders(signed)));
        const refused = yield* answer(served, post(pathOf(route.routeKey), forged.rawBody, signedHeaders(forged)));
        expect([authentic.status, refused.status, served.ingest.handovers.length]).toStrictEqual([200, 400, 0]);
        expect(served.logs.some((line) => line.includes('PROVIDER_CALLBACK_UNREADABLE'))).toBe(true);
        expect(leaksIn(['delivered@resend.dev'], served.logs)).toStrictEqual([]);
      }),
  );
});

describe('refusals an anonymous caller causes do not fill the logs (#1651, T2-1)', () => {
  it.live('1000 refused requests say a bounded number of lines, each refusal reason once per window', () =>
    Effect.gen(function* flooded() {
      const route = routeOf(TENANT);
      const served = serve({ configuration: enabledWith(webhookVariables(route)) });
      const forged = yield* deliveryTo({ ...route, signingSecrets: [freshSigningSecret()] }, delivered());
      const statuses = new Set<number>();
      for (let index = 0; index < 1000; index += 1) {
        statuses.add(
          (yield* answer(served, post(pathOf(route.routeKey), forged.rawBody, signedHeaders(forged)))).status,
        );
      }
      expect([...statuses]).toStrictEqual([400]);
      const refusals = served.logs.filter((line) => line.includes('PROVIDER_CALLBACK_REFUSED'));
      expect(refusals).toHaveLength(1);
      // every line the route itself says is bounded, whatever the volume
      expect(served.logs.filter((line) => line.includes('PROVIDER_')).length).toBeLessThanOrEqual(2);
    }),
  );
});

/** The routes variable dies with a detail when read, so the route answers 503 for any request. */
const failingConfiguration = (variables: Readonly<Record<string, string>>) => {
  const values = enabledWith(variables);
  return ConfigProvider.make((path) =>
    path.includes(PROVIDER_WEBHOOKS_VARIABLE) ? Effect.die(new Error('CANARY-defect-detail')) : values.load(path),
  );
};

describe('a failed server span keeps no signature or body (#1651 AC5/F6, T2-2)', () => {
  const MARKER_SIGNATURE = `v1,CANARY-SIGNATURE-${randomUUID()}`;
  const MARKER_BODY = `CANARY-BODY-${randomUUID()}`;

  const canaryRequest = () =>
    post(pathOf('route-x'), new TextEncoder().encode(JSON.stringify({ marker: MARKER_BODY })), {
      'content-type': 'application/json',
      'svix-id': 'msg_canary',
      'svix-signature': MARKER_SIGNATURE,
      'svix-timestamp': '1764496800',
    });

  it.live('a 503 from a defect: no span of the route holds the marker signature or body', () =>
    Effect.gen(function* defect() {
      const served = serve({ configuration: failingConfiguration({}) });
      expect((yield* answer(served, canaryRequest())).status).toBe(503);
      // control: the route's own spans were exported
      expect(served.spans.some((span) => span.includes('ProviderWebhook.resend'))).toBe(true);
      expect(leaksIn([MARKER_SIGNATURE.slice('v1,'.length), MARKER_BODY], served.spans)).toStrictEqual([]);

      // control: the framework's own server span of the same 503 keeps the signature
      const traced = serve({ configuration: failingConfiguration({}), untraced: false });
      expect((yield* answer(traced, canaryRequest())).status).toBe(503);
      expect(leaksIn([MARKER_SIGNATURE.slice('v1,'.length)], traced.spans)).not.toStrictEqual([]);
    }),
  );

  it.live('a 503 for evidence not taken over: no span holds the signed request or its body', () =>
    Effect.gen(function* notTakenOver() {
      const route = routeOf(TENANT);
      const served = serve({
        configuration: enabledWith(webhookVariables(route)),
        ingest: ingestDouble(() => Effect.fail(new ProviderEvidenceNotTakenOver({ step: 'INGEST' }))),
      });
      const signed = yield* deliveryTo(route, delivered());
      expect((yield* answer(served, post(pathOf(route.routeKey), signed.rawBody, signedHeaders(signed)))).status).toBe(
        503,
      );
      expect(served.spans.length).toBeGreaterThan(0);
      expect(
        leaksIn(
          [signed.headers.signature.slice('v1,'.length), 'delivered@resend.dev', 'Sending this example'],
          served.spans,
        ),
      ).toStrictEqual([]);
    }),
  );
});

describe('the production assembly serves the route this way', () => {
  it('runs the webhook hook before the framework reads a body', () => {
    expect(makeCommunicationsApiRuntime().interceptRequest).toBe(leaveProviderWebhookBodyToRoute);
  });
});

describe('only the webhook route shape is the webhook path', () => {
  it.each([
    ['/api/communications/provider-notifications/resend/route-a', true],
    ['/api/communications/provider-notifications/resend/route-a/', true],
    ['/API//Communications/Provider-Notifications/Resend/route-a', true],
    ['/api/communications/provider-notifications/resend/route-a;x', true],
    ['/api/communications/provider-notifications/resend/route-a?x=1', true],
    ['/api/communications/provider-notifications/resend/r%6Fute-a', true],
    ['/api/other/x%2Fcommunications%2Fprovider-notifications%2Fresend%2Fr', false],
    ['/api/other/communications/provider-notifications/resend/route-a/more', false],
    ['/api/communications/provider-notifications/resend', false],
    ['/api/communications/provider-notifications/resend/a%2Fb', true],
  ])('%s is the webhook path: %s', (path, expected) => {
    expect(isProviderWebhookUrl(`https://bff.test${path}`)).toBe(expected);
  });
});
