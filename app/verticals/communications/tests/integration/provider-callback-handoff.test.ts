import { randomUUID } from 'node:crypto';

import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { RESEND_CALLBACK_MAXIMUM_BYTES } from '@app/messaging-adapter/resend-callback';
import { PROVIDER_WEBHOOKS_VARIABLE } from '@app/messaging-adapter/webhook-routes';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { sql } from 'drizzle-orm';
import {
  Cause,
  ConfigProvider,
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  Stream,
  Tracer,
} from 'effect';
import { describe, expect, it, rs } from 'effect-rstest';
import { exportJWK, generateKeyPair } from 'jose';
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpMiddleware,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from 'effect/http';
import { NetAddress } from 'effect/net';
import { Reactivity } from 'effect/reactivity';

import { loadSpiceDbConfig } from '../../../../packages/core-runtime/src/permissions/config.ts';
import { makeCommunicationsApiRuntime } from '../../api/index.ts';
import { PROVIDER_WEBHOOK_ENABLED_VARIABLE } from '../../api/provider-webhook/ingress.ts';
import { unavailableMessageHandoffLayer } from '../../src/domain/handoff/message-handoff.ts';
import type { MessageHandoff } from '../../src/domain/handoff/message-handoff.ts';
import type { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { processIntentHandoff } from '../../src/handoff/process-intent-handoff.ts';
import { diagnostics, leaksIn, rendered } from '../support/diagnostics.ts';
import { decideOne, scopedIn } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { intakeWorld } from '../support/intake-world.ts';
import { messagingAdapterOperator } from '../support/messaging-adapter-enrolment.spec.ts';
import { makeRuntimeDatabase, nativeServices } from '../support/persistence.fixture.ts';
import { activateCommunications, publishComposition } from '../support/production-composition.fixture.ts';
import {
  attemptsOf,
  conflictsOf,
  observationsOf,
  recoverableType,
  runnerFailingAt,
} from '../support/recovery-world.ts';
import { providerAnswering, resendAdapter, senderOf, sentText, variablesOf } from '../support/resend-adapter-world.ts';
import type { ProviderSide } from '../support/resend-adapter-world.ts';
import {
  callbackBody,
  deliveryTo,
  freshSigningSecret,
  routeOf,
  webhookVariables,
} from '../support/resend-callback-world.ts';
import type { CallbackCase } from '../support/resend-callback-world.ts';

/**
 * [#1651, #1652, #1653, #1655, #1622] A submission of the REAL Messaging Adapter and its signed callbacks, sent over
 * HTTP to the public webhook route of the PRODUCTION HTTP assembly of the module: the exact bytes, verification, the
 * ingest Action run in process under the system Principal Core's real enrolment Action created, Core workload gate,
 * Core idempotency, native PostgreSQL. LABELLED doubles: the provider's HTTP side and its signed callbacks (never
 * evidence of Resend), and the loopback Node server in front of the assembly (Modern's own server and the platform
 * ingress are not run).
 */

const WEBHOOK_PATH = '/communications/provider-notifications/resend';
const ADAPTER_WORKLOAD = 'communications.core.messaging-adapter';
const TagsSchema = Schema.fromJsonString(
  Schema.Struct({ tags: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) }),
);
const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);

const listening = Effect.fnUntraced(function* listening<Failure>(
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, Failure, HttpServerRequest.HttpServerRequest>,
) {
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  // the front server is the test's own: it keeps no span of what passes through it
  yield* server.serve(app).pipe(Effect.provideService(HttpMiddleware.TracerDisabledWhen, () => true));
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* Effect.die('The server must bind one loopback TCP address');
  }
  return `http://127.0.0.1:${server.address.port}`;
});

const serveComposition = (compositionDocument: string) =>
  listening(
    HttpServerRequest.HttpServerRequest.use((request) =>
      Effect.succeed(
        request.url === '/active'
          ? HttpServerResponse.text(compositionDocument, {
              contentType: 'application/json',
              headers: { 'cache-control': 'no-store' },
            })
          : HttpServerResponse.empty({ status: 404 }),
      ),
    ),
  ).pipe(Effect.map((origin) => `${origin}/active`));

type Signed = Effect.Success<ReturnType<typeof deliveryTo>>;

const signedHeaders = ({ headers }: Signed) => ({
  'svix-id': headers.id,
  'svix-signature': headers.signature,
  'svix-timestamp': headers.timestamp,
});

const requestOf = (signed: Signed, contentType = 'application/json') =>
  HttpClientRequest.post(`${WEBHOOK_PATH}/${signed.routeKey}`).pipe(
    HttpClientRequest.setHeaders(signedHeaders(signed)),
    HttpClientRequest.bodyUint8Array(signed.rawBody, contentType),
  );

// Observe the actual BFF tracer without replacing its OTLP spans or intercepting unrelated test runtimes.
const observeSpans = (tracer: Tracer.Tracer, spans: Tracer.Span[]) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const start = tracer.span.bind(tracer);
      return rs.spyOn(tracer, 'span').mockImplementation((options) => {
        const span = start(options);
        spans.push(span);
        return span;
      });
    }),
    (spy) => Effect.sync(() => spy.mockRestore()),
  );

const harness = Effect.fnUntraced(function* harness(spans?: Tracer.Span[]) {
  const { core, document, snapshot } = yield* publishComposition();
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const spiceDb = yield* loadSpiceDbConfig({ envPath: '/dev/null' });
  const tenant = yield* makeLiveOperationFixture({
    access: 'allowed',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    compositionRevision: snapshot.composition.revision,
    runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
  });
  yield* Effect.addFinalizer(() => tenant.close().pipe(Effect.orDie));
  yield* activateCommunications(core, tenant.tenantId);
  // the assembly verifies gateway assertions with this key; no callback carries one
  const { publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
  const publicJwk = {
    ...(yield* Effect.promise(() => exportJWK(publicKey))),
    alg: 'EdDSA',
    kid: 'callback',
    use: 'sig',
  };

  const route = routeOf(tenant.tenantId);
  const otherAccount = routeOf(tenant.tenantId, { accountRef: 'account-y', routeKey: 'route-y' });
  const sandbox = routeOf(tenant.tenantId, { environment: 'sandbox', routeKey: 'route-x-sandbox' });
  const values = ConfigProvider.fromUnknown({
    DATABASE_URL: connections.runtime.connectionString,
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: yield* serveComposition(document),
    ONTOS_GATEWAY_ISSUER: 'https://shell.provider-callback.test',
    ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
    SPICEDB_CA_CERT: Option.getOrThrow(Option.fromUndefinedOr(spiceDb.caCertificate)),
    SPICEDB_ENDPOINT: spiceDb.endpoint,
    SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
    // the deployment flag that mounts the public route (AD-10); it is off unless set
    [PROVIDER_WEBHOOK_ENABLED_VARIABLE]: 'true',
    ...webhookVariables(route, otherAccount, sandbox),
  });
  // a case can make the reading of the routes die with a detail no reply or log may repeat
  const fault = { webhooksDie: false };
  const configuration = ConfigProvider.make((path) =>
    fault.webhooksDie && path.includes(PROVIDER_WEBHOOKS_VARIABLE)
      ? Effect.die(new Error('FICTIONAL-defect-detail delivered@resend.dev'))
      : values.load(path),
  );
  const assemble = () => {
    const definition = makeCommunicationsApiRuntime(configuration);
    if (spans === undefined) {
      return definition.createHandler();
    }
    const layer = Layer.tap(definition.layer, (context) => observeSpans(Context.get(context, Tracer.Tracer), spans));
    return defineEffectBff({ ...definition, layer }).createHandler();
  };
  // one assembly serves at a time; `reassemble` ends it and builds the next from the same configuration
  let runtime = assemble();
  const stop = Effect.suspend(() => Effect.promise(() => runtime.dispose())).pipe(Effect.orDie);
  yield* Effect.addFinalizer(() => stop);
  // the same process, pool and provider double: only the API handler is built again, no worker or process is restarted
  const reassemble = stop.pipe(
    Effect.andThen(
      Effect.sync(() => {
        runtime = assemble();
      }),
    ),
  );
  const origin = yield* listening(
    HttpServerRequest.HttpServerRequest.use((request) =>
      HttpServerRequest.toWeb(request).pipe(
        Effect.flatMap((web) => Effect.promise(() => runtime.handler(web))),
        Effect.map(HttpServerResponse.fromWeb),
      ),
    ),
  );

  /** One request over the network, and the answer a provider would see. */
  const call = Effect.fnUntraced(
    function* call(request: HttpClientRequest.HttpClientRequest) {
      const response = yield* HttpClient.execute(request.pipe(HttpClientRequest.prependUrl(origin)));
      return { body: yield* response.text, headers: response.headers, status: response.status };
    },
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.orDie,
  );
  const deliver = (signed: Signed) => call(requestOf(signed)).pipe(Effect.map(({ status }) => status));
  /** The status, and what the process wrote while it answered. */
  const deliverSaying = Effect.fnUntraced(function* deliverSaying(signed: Signed) {
    const sink = diagnostics();
    const status = yield* sink.capture(deliver(signed));
    return { said: sink.output.join('\n'), status };
  });

  const operator = yield* messagingAdapterOperator(tenant.tenantId);
  const database = yield* makeRuntimeDatabase();
  const world = yield* intakeWorld(database, {
    recipients: ['customer-1'],
    tenantId: tenant.tenantId,
    types: [recoverableType()],
  });
  /** The self-outbox messages the ingest Action queued for this Tenant's own reconciliation worker. */
  const reconciliations = core
    .transaction((transaction) =>
      transaction.execute(
        sql`select outbox_message_id from core.outbox_messages
             where tenant_id = ${tenant.tenantId}::uuid
               and topic = 'communications.core.provider-observation-recorded.v1'`,
        'objects',
      ),
    )
    .pipe(Effect.map((rows) => rows.length));
  /** The Core invocations of the ingest Action in this Tenant: none while nothing was ever admitted. */
  const invocations = core
    .transaction((transaction) =>
      transaction.execute(
        sql`select principal_id from core.action_invocations
             where tenant_id = ${tenant.tenantId}::uuid and action_key = 'communications.core.ingest-provider-observation'`,
        'objects',
      ),
    )
    .pipe(Effect.map((rows) => rows.length));
  const moduleState = (state: 'active' | 'suspended') =>
    core.transaction((transaction) =>
      transaction.execute(
        sql`update core.tenant_module_states set state = ${state}
             where tenant_id = ${tenant.tenantId}::uuid and module_key = 'communications.core'`,
        'objects',
      ),
    );
  return {
    call,
    core,
    deliver,
    deliverSaying,
    fault,
    invocations,
    moduleState,
    operator,
    otherAccount,
    reassemble,
    reconciliations,
    route,
    sandbox,
    tenantId: tenant.tenantId,
    world,
  };
});

type Harness = Effect.Success<ReturnType<typeof harness>>;

const enrolled = Effect.fnUntraced(function* enrolledHarness(spans?: Tracer.Span[]) {
  const context = yield* harness(spans);
  yield* context.operator.enrol;
  return context;
});

const callbackOf = (
  request: HttpClientRequest.HttpClientRequest | undefined,
  emailId: string,
  event: Partial<CallbackCase> & Pick<CallbackCase, 'type'>,
) => {
  const { tags } = Schema.decodeUnknownSync(TagsSchema)(request === undefined ? '{"tags":[]}' : sentText(request));
  return {
    emailId,
    eventId: `msg_${randomUUID().replaceAll('-', '')}`,
    tags: Object.fromEntries(tags.map(({ name, value }) => [name, value])),
    ...event,
  } satisfies CallbackCase;
};

const stepOver = (world: World, handoff: Layer.Layer<MessageHandoff>, intentId: typeof MessageIntentIdSchema.Type) =>
  processIntentHandoff({ intentId, tenantId: world.tenantId }, scopedIn(world)).pipe(
    Effect.provide(Layer.mergeAll(world.portsFor(world.types), handoff, NodeCrypto.layer)),
  );

/** One message submitted by the real adapter, accepted by the provider double as `emailId`. */
const submitted = Effect.fnUntraced(function* submitted({ route, world }: Harness) {
  const emailId = randomUUID();
  const adapter = resendAdapter(providerAnswering(200, { id: emailId }));
  const { intentId } = yield* decideOne(world, 'customer-1', 'occurrence-1');
  yield* stepOver(world, adapter.deployed(variablesOf(senderOf(world.tenantId))), intentId);
  const event = (details: Partial<CallbackCase> & Pick<CallbackCase, 'type'>) =>
    callbackOf(adapter.requests[0], emailId, details);
  const request = (details: CallbackCase, body?: string) => deliveryTo(route, details, body);
  return { adapter, emailId, event, intentId, request };
});

const kindsOf = ({ world }: Harness, intentId: string) =>
  observationsOf(world, intentId).pipe(
    Effect.map((rows) =>
      rows
        .map(({ kind, providerKey }) => [kind, providerKey])
        .toSorted((left, right) => left.join('|').localeCompare(right.join('|'))),
    ),
  );

const ACCOUNT = 'resend:account-x:production';

const scenario = <Failure, Requirements>(program: Effect.Effect<void, Failure, Requirements>) =>
  Effect.scoped(program).pipe(Effect.provide(services), Effect.provide(nativeServices));

describe('a signed callback over HTTP reaches the history through the protected ingest (#1655, #1652, #1653)', () => {
  it.live(
    'delivery and a later bounce are recorded beside the acceptance; a repeated delivery changes nothing and nothing is sent again',
    () =>
      scenario(
        Effect.gen(function* recorded() {
          const context = yield* enrolled();
          const sent = yield* submitted(context);
          const delivered = sent.event({ type: 'email.delivered' });

          expect(yield* context.deliver(yield* sent.request(delivered))).toBe(200);
          // the same evidence again, as after an answer the provider never received: acknowledged, one effect
          expect(yield* context.deliver(yield* sent.request(delivered))).toBe(200);
          expect(yield* context.invocations).toBe(1);
          expect(
            yield* context.deliver(
              yield* sent.request(
                sent.event({ data: { bounce: { subType: 'General', type: 'Permanent' } }, type: 'email.bounced' }),
              ),
            ),
          ).toBe(200);

          expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([
            ['DELIVERY_FAILED', ACCOUNT],
            ['DELIVERY_PROVEN', ACCOUNT],
          ]);
          // the acceptance stays beside the failure, and neither started an attempt or a request
          expect((yield* attemptsOf(context.world, sent.intentId)).map(({ state }) => state)).toStrictEqual([
            'ACCEPTED',
          ]);
          expect(sent.adapter.requests).toHaveLength(1);
        }),
      ),
    240_000,
  );

  it.live(
    'the exact bytes are what is verified: spacing and characters no re-encoding would keep',
    () =>
      scenario(
        Effect.gen(function* exactBytes() {
          const context = yield* enrolled();
          const sent = yield* submitted(context);
          const event = sent.event({ data: { subject: 'Přihlášení – ✓' }, type: 'email.delivered' });
          const body = `\n  ${callbackBody(event).replaceAll(',"', ' ,\n\t"')}  \n`;

          expect(yield* context.deliver(yield* sent.request(event, body))).toBe(200);
          expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([['DELIVERY_PROVEN', ACCOUNT]]);
        }),
      ),
    240_000,
  );

  it.live(
    'a callback of forged origin is refused before the owner is asked and changes no evidence (#1679)',
    () =>
      scenario(
        Effect.gen(function* forged() {
          const context = yield* enrolled();
          const sent = yield* submitted(context);
          const bounced = sent.event({
            data: { bounce: { subType: 'General', type: 'Permanent' } },
            type: 'email.bounced',
          });
          const genuine = yield* sent.request(bounced);
          const attacker = { ...context.route, signingSecrets: [freshSigningSecret()] };
          const stale = String(Number(genuine.headers.timestamp) - 3600);

          const cases: readonly (readonly [number, Signed])[] = [
            // signed with a secret the route does not hold (never had, or revoked)
            [400, yield* deliveryTo(attacker, bounced)],
            // a genuine signature over another body
            [
              400,
              { ...genuine, rawBody: new TextEncoder().encode(callbackBody({ ...bounced, emailId: randomUUID() })) },
            ],
            // a genuine signature under another signed time
            [400, { ...genuine, headers: { ...genuine.headers, timestamp: stale } }],
            [400, { ...genuine, headers: { ...genuine.headers, signature: 'v1,not-a-signature' } }],
            [404, { ...genuine, routeKey: 'no-such-route' }],
            // the secret of one route does not open another
            [400, { ...genuine, routeKey: context.otherAccount.routeKey }],
          ];
          for (const [status, request] of cases) {
            expect(yield* context.deliver(request)).toBe(status);
          }
          const unsigned = yield* context.call(
            HttpClientRequest.post(`${WEBHOOK_PATH}/${context.route.routeKey}`).pipe(
              HttpClientRequest.bodyUint8Array(genuine.rawBody, 'application/json'),
            ),
          );
          expect(unsigned.status).toBe(400);
          expect(unsigned.headers['cache-control']).toBe('no-store');
          expect(
            leaksIn(['delivered@resend.dev', 'Sending this example', 'whsec_', genuine.headers.id], [unsigned.body]),
          ).toStrictEqual([]);
          // the ingest Action was never asked and the history is untouched
          expect(yield* context.invocations).toBe(0);
          expect(yield* observationsOf(context.world, sent.intentId)).toStrictEqual([]);
          expect(yield* conflictsOf(context.world, sent.intentId)).toStrictEqual([]);
          expect((yield* attemptsOf(context.world, sent.intentId)).map(({ state }) => state)).toStrictEqual([
            'ACCEPTED',
          ]);

          // control: the same evidence, authentically signed, is recorded
          expect(yield* context.deliver(genuine)).toBe(200);
          expect(sent.adapter.requests).toHaveLength(1);
        }),
      ),
    240_000,
  );

  it.live(
    'only POST of a JSON body within the cap is read; a signed body at the cap is, one byte more is not',
    () =>
      scenario(
        Effect.gen(function* bounds() {
          const context = yield* enrolled();
          const sent = yield* submitted(context);
          const event = sent.event({ type: 'email.delivered' });
          const path = `${WEBHOOK_PATH}/${context.route.routeKey}`;
          /** The event padded with trailing white space, which JSON allows, to exactly `length` bytes. */
          const sized = (length: number) => {
            const body = callbackBody(event);
            return sent.request(event, body + ' '.repeat(length - new TextEncoder().encode(body).length));
          };

          for (const request of [
            HttpClientRequest.get(path),
            HttpClientRequest.put(path),
            HttpClientRequest.delete(path),
          ]) {
            expect([404, 405]).toContain((yield* context.call(request)).status);
          }
          const genuine = yield* sent.request(event);
          const asText = yield* context.call(requestOf(genuine, 'text/plain; secret=FICTIONAL'));
          expect([asText.status, asText.body]).toStrictEqual([415, '']);

          const over = yield* sized(RESEND_CALLBACK_MAXIMUM_BYTES + 1);
          const declared = yield* context.call(requestOf(over));
          expect([declared.status, declared.body]).toStrictEqual([413, '']);
          // without a declared length, reading stops at the cap
          const streamed = yield* context.call(
            HttpClientRequest.post(path).pipe(
              HttpClientRequest.setHeaders(signedHeaders(over)),
              HttpClientRequest.bodyStream(Stream.make(over.rawBody.slice(0, 40_000), over.rawBody.slice(40_000)), {
                contentType: 'application/json',
              }),
            ),
          );
          expect(streamed.status).toBe(413);
          // a signed body that is no JSON is read by the route alone (the framework no longer parses it): authentic but
          // unreadable, it is acknowledged so it is not redelivered as a poison event (T3-28), and echoes nothing of it
          const broken = yield* context.call(requestOf(yield* sent.request(event, '{"to":"delivered@resend.dev"')));
          expect(broken.status).toBe(200);
          expect(leaksIn(['delivered@resend.dev'], [broken.body])).toStrictEqual([]);
          // the framework's batch endpoint carries reads only, so it cannot deliver a callback
          const batched = yield* context.call(
            HttpClientRequest.post('/_data/batch').pipe(
              HttpClientRequest.bodyUint8Array(
                new TextEncoder().encode(
                  JSON.stringify({
                    batchId: 'b1',
                    items: [{ id: 'i1', method: 'POST', path }],
                    protocolVersion: 2,
                    sentAt: 0,
                  }),
                ),
                'application/json',
              ),
            ),
          );
          expect(batched.body).toContain('"status":405');
          expect(yield* context.invocations).toBe(0);
          expect(yield* observationsOf(context.world, sent.intentId)).toStrictEqual([]);

          expect(yield* context.deliver(yield* sized(RESEND_CALLBACK_MAXIMUM_BYTES))).toBe(200);
          expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([['DELIVERY_PROVEN', ACCOUNT]]);
        }),
      ),
    240_000,
  );

  it.live(
    'each committed refusal of the owner is acknowledged and told apart, and no history but the named attempt changes',
    () =>
      scenario(
        Effect.gen(function* refusals() {
          const context = yield* enrolled();
          const sent = yield* submitted(context);
          const delivered = sent.event({ type: 'email.delivered' });
          expect(yield* context.deliver(yield* sent.request(delivered))).toBe(200);

          const refused = Effect.fnUntraced(function* refused(signed: Signed, outcome: string) {
            const { said, status } = yield* context.deliverSaying(signed);
            expect([outcome, status]).toStrictEqual([outcome, 200]);
            expect(said).toContain('PROVIDER_EVIDENCE_NOT_RECORDED');
            expect(said).toContain(outcome);
          });

          // the same provider event with other content is not swallowed by Core's replay: the owner keeps the conflict
          yield* refused(yield* sent.request({ ...delivered, stamp: '2026-11-30T10:00:05.000Z' }), 'CONFLICT');
          expect(yield* conflictsOf(context.world, sent.intentId)).toHaveLength(1);
          // another e-mail id than the accepted submission's is not this attempt's reference
          yield* refused(
            yield* sent.request(sent.event({ emailId: randomUUID(), type: 'email.delivered' })),
            'PROVIDER_MISMATCH',
          );
          // an attempt that does not belong to the intent
          yield* refused(
            yield* sent.request({ ...delivered, tags: { ...delivered.tags, ontos_attempt: randomUUID() } }),
            'UNBOUND',
          );
          // the same e-mail id reported by another account, or another environment, of the same Tenant (#1679)
          for (const route of [context.otherAccount, context.sandbox]) {
            yield* refused(yield* deliveryTo(route, sent.event({ type: 'email.delivered' })), 'PROVIDER_MISMATCH');
          }
          // an attempt that provably submitted nothing has nothing to observe
          const never = yield* decideOne(context.world, 'customer-1', 'occurrence-2');
          yield* stepOver(context.world, unavailableMessageHandoffLayer, never.intentId).pipe(Effect.ignore);
          const [skipped] = yield* attemptsOf(context.world, never.intentId);
          expect(skipped?.state).toBe('NOT_ATTEMPTED');
          yield* refused(
            yield* sent.request({
              ...delivered,
              eventId: `msg_${randomUUID().replaceAll('-', '')}`,
              tags: { ...delivered.tags, ontos_attempt: skipped?.attemptId ?? '', ontos_intent: never.intentId },
            }),
            'NOT_SUBMITTED',
          );

          expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([['DELIVERY_PROVEN', ACCOUNT]]);
          expect(yield* kindsOf(context, never.intentId)).toStrictEqual([]);
          expect(sent.adapter.requests).toHaveLength(1);
        }),
      ),
    240_000,
  );

  it.live(
    'a callback that beats the receipt is recorded for the attempt that is being called',
    () =>
      scenario(
        Effect.gen(function* beforeReceipt() {
          const context = yield* enrolled();
          const { intentId } = yield* decideOne(context.world, 'customer-1', 'occurrence-1');
          const emailId = randomUUID();
          const answers: number[] = [];
          const provider: ProviderSide = (request) =>
            deliveryTo(context.route, callbackOf(request, emailId, { type: 'email.sent' })).pipe(
              Effect.flatMap(context.deliver),
              Effect.map((status) => answers.push(status)),
              Effect.orDie,
              // the provider's answer to the submission is then lost
              Effect.andThen(
                Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({ cause: 'connection reset', request }),
                  }),
                ),
              ),
            );
          const adapter = resendAdapter(provider);
          yield* stepOver(context.world, adapter.deployed(variablesOf(senderOf(context.tenantId))), intentId).pipe(
            Effect.ignore,
          );

          expect(answers).toStrictEqual([200]);
          expect(yield* kindsOf(context, intentId)).toStrictEqual([['ACCEPTANCE_PROVEN', ACCOUNT]]);
          expect(adapter.requests).toHaveLength(1);
        }),
      ),
    240_000,
  );

  it.live(
    'a lost answer is settled by a callback that reaches a re-assembled API handler: one fact for that attempt, no new send (#1654)',
    () =>
      scenario(
        Effect.gen(function* lostAnswer() {
          const context = yield* enrolled();
          const { tenantId, world } = context;
          const adapter = resendAdapter((request) =>
            Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ cause: 'connection reset', request }),
              }),
            ),
          );
          const deployed = () => adapter.deployed(variablesOf(senderOf(tenantId)));
          const { intentId } = yield* decideOne(world, 'customer-1', 'occurrence-1');
          yield* stepOver(world, deployed(), intentId);
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toStrictEqual(['INDETERMINATE']);

          yield* context.reassemble;
          const accepted = callbackOf(adapter.requests[0], randomUUID(), { type: 'email.sent' });
          expect(yield* context.deliver(yield* deliveryTo(context.route, accepted))).toBe(200);
          expect(yield* kindsOf(context, intentId)).toStrictEqual([['ACCEPTANCE_PROVEN', ACCOUNT]]);
          expect(yield* context.reconciliations).toBe(1);

          // the provider repeats it to a handler built again, and the handoff delivery comes again: still one of each
          yield* context.reassemble;
          expect(yield* context.deliver(yield* deliveryTo(context.route, accepted))).toBe(200);
          yield* stepOver(world, deployed(), intentId);
          expect(yield* kindsOf(context, intentId)).toStrictEqual([['ACCEPTANCE_PROVEN', ACCOUNT]]);
          expect(yield* context.reconciliations).toBe(1);
          // the attempt keeps the unknown answer the lost response left; the later evidence is a fact beside it
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toStrictEqual(['INDETERMINATE']);
          expect(adapter.requests).toHaveLength(1);
        }),
      ),
    240_000,
  );

  it.live(
    'evidence not taken over is not acknowledged: a re-assembled API handler takes the redelivery for the attempt a failure injected after the call left open',
    () =>
      scenario(
        Effect.gen(function* afterCrash() {
          const context = yield* enrolled();
          const { tenantId, world } = context;
          const emailId = randomUUID();
          const adapter = resendAdapter(providerAnswering(200, { id: emailId }));
          const { intentId } = yield* decideOne(world, 'customer-1', 'occurrence-1');
          // a failure is injected after the provider call and before its answer is saved (#1654)
          const failed = yield* processIntentHandoff({ intentId, tenantId }, runnerFailingAt(world, 4)).pipe(
            Effect.provide(
              Layer.mergeAll(
                world.portsFor(world.types),
                adapter.deployed(variablesOf(senderOf(tenantId))),
                NodeCrypto.layer,
              ),
            ),
            Effect.exit,
          );
          expect(Exit.isFailure(failed)).toBe(true);
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toStrictEqual(['PREPARED']);
          const delivered = callbackOf(adapter.requests[0], emailId, { type: 'email.delivered' });

          // the owner cannot take it now: nothing is stored and the provider is asked to deliver it again
          yield* context.moduleState('suspended');
          expect(yield* context.deliver(yield* deliveryTo(context.route, delivered))).toBe(503);
          expect(yield* observationsOf(world, intentId)).toStrictEqual([]);
          yield* context.moduleState('active');

          yield* context.reassemble;
          expect(yield* context.deliver(yield* deliveryTo(context.route, delivered))).toBe(200);
          expect(yield* kindsOf(context, intentId)).toStrictEqual([['DELIVERY_PROVEN', ACCOUNT]]);
          yield* stepOver(world, adapter.deployed(variablesOf(senderOf(tenantId))), intentId);
          // nothing closed, retried or sent again: the attempt the injected failure left open is still the only one
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toStrictEqual(['PREPARED']);
          expect(adapter.requests).toHaveLength(1);
        }),
      ),
    240_000,
  );

  it.live(
    'only the enrolled system Principal takes evidence over, and it holds this workload alone (#1622)',
    () =>
      scenario(
        Effect.gen(function* enrolment() {
          const context = yield* harness();
          const sent = yield* submitted(context);
          const delivered = sent.event({ type: 'email.delivered' });

          // nothing enrolled: not acknowledged, and Core recorded no invocation it could keep refusing
          const unenrolled = yield* context.deliverSaying(yield* sent.request(delivered));
          expect(unenrolled.status).toBe(503);
          expect(unenrolled.said).toContain('PROVIDER_EVIDENCE_NOT_TAKEN_OVER');
          expect(yield* context.invocations).toBe(0);

          const answer = yield* context.operator.enrol;
          const holder = Predicate.isTagged(answer, 'ENROLLED') ? answer : undefined;
          expect(holder?.workloadKey).toBe(ADAPTER_WORKLOAD);
          const bindings = yield* context.core.transaction((transaction) =>
            transaction.execute(
              sql`select p.kind, b.workload_key, b.status from core.access_workload_bindings b
                    join core.principals p on p.tenant_id = b.tenant_id and p.principal_id = b.principal_id
                   where b.tenant_id = ${context.tenantId}::uuid and b.principal_id = ${holder?.principalId ?? ''}::uuid`,
              'objects',
            ),
          );
          expect(bindings).toStrictEqual([{ kind: 'system', status: 'active', workload_key: ADAPTER_WORKLOAD }]);

          // the provider's next delivery of the very same content is taken over
          expect(yield* context.deliver(yield* sent.request(delivered))).toBe(200);
          expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([['DELIVERY_PROVEN', ACCOUNT]]);

          // an ended enrolment takes nothing over; the next one is another Principal, whose repeat is a duplicate
          yield* context.operator.end;
          const bounced = sent.event({
            data: { bounce: { subType: 'General', type: 'Permanent' } },
            type: 'email.bounced',
          });
          expect(yield* context.deliver(yield* sent.request(bounced))).toBe(503);
          yield* context.operator.enrol;
          const again = yield* context.deliverSaying(yield* sent.request(delivered));
          expect(again.status).toBe(200);
          expect(again.said).not.toContain('PROVIDER_EVIDENCE_NOT_RECORDED');
          expect(yield* context.deliver(yield* sent.request(bounced))).toBe(200);
          expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([
            ['DELIVERY_FAILED', ACCOUNT],
            ['DELIVERY_PROVEN', ACCOUNT],
          ]);
          expect(sent.adapter.requests).toHaveLength(1);
        }),
      ),
    240_000,
  );

  it.live(
    'what is not committed or not understood is never acknowledged, and a defect says nothing',
    () =>
      scenario(
        Effect.gen(function* notTakenOver() {
          const context = yield* enrolled();
          const sent = yield* submitted(context);
          const delivered = sent.event({ type: 'email.delivered' });

          // the Tenant's module takes no writes: the provider is asked to come back
          yield* context.moduleState('suspended');
          expect(yield* context.deliver(yield* sent.request(delivered))).toBe(503);
          expect(yield* observationsOf(context.world, sent.intentId)).toStrictEqual([]);
          yield* context.moduleState('active');

          context.fault.webhooksDie = true;
          const sink = diagnostics();
          const defect = yield* sink.capture(context.call(requestOf(yield* sent.request(delivered))));
          context.fault.webhooksDie = false;
          expect(defect.status).toBe(503);
          expect(sink.output.join('\n')).toContain('PROVIDER_WEBHOOK_DEFECT');
          expect(
            leaksIn(['FICTIONAL-defect-detail', 'delivered@resend.dev'], [defect.body, ...sink.output]),
          ).toStrictEqual([]);

          // authentic, and evidence no closed outcome can say (T3-26): acknowledged, never recorded as an observation
          expect(yield* context.deliver(yield* sent.request(sent.event({ type: 'email.delivery_delayed' })))).toBe(200);
          expect(yield* observationsOf(context.world, sent.intentId)).toStrictEqual([]);

          // the same content after the owner could take it
          expect(yield* context.deliver(yield* sent.request(delivered))).toBe(200);
          expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([['DELIVERY_PROVEN', ACCOUNT]]);
          expect(sent.adapter.requests).toHaveLength(1);
        }),
      ),
    240_000,
  );

  it.live(
    'attempts of one intent stay apart across a switch of the provider account, under one e-mail id',
    () =>
      scenario(
        Effect.gen(function* attemptsApart() {
          const context = yield* enrolled();
          const { otherAccount, route, tenantId, world } = context;
          const { intentId } = yield* decideOne(world, 'customer-1', 'occurrence-1');
          const former = resendAdapter(providerAnswering(429, { name: 'rate_limit_exceeded' }));
          yield* stepOver(world, former.deployed(variablesOf(senderOf(tenantId))), intentId);
          const emailId = randomUUID();
          const current = resendAdapter(providerAnswering(200, { id: emailId }));
          const switched = senderOf(tenantId, { accountRef: 'account-y', apiKey: 're_fictional_y' });
          yield* stepOver(world, current.deployed(variablesOf(switched)), intentId);
          const [first, second] = yield* attemptsOf(world, intentId);
          expect([first?.state, second?.state]).toStrictEqual(['REJECTED', 'ACCEPTED']);

          const ofFirst = callbackOf(former.requests[0], emailId, { type: 'email.sent' });
          const ofSecond = callbackOf(current.requests[0], emailId, { type: 'email.sent' });
          // the later account's callback can prove nothing about the attempt bound to the former one
          expect((yield* context.deliverSaying(yield* deliveryTo(otherAccount, ofFirst))).said).toContain(
            'PROVIDER_MISMATCH',
          );
          // a late callback of the former account belongs to its own attempt, never to the newest one
          expect(yield* context.deliver(yield* deliveryTo(route, ofFirst))).toBe(200);
          expect(yield* context.deliver(yield* deliveryTo(otherAccount, ofSecond))).toBe(200);
          const observed = yield* observationsOf(world, intentId);
          expect(new Map(observed.map(({ attemptId, providerKey }) => [attemptId, providerKey]))).toStrictEqual(
            new Map([
              [first?.attemptId, ACCOUNT],
              [second?.attemptId, 'resend:account-y:production'],
            ]),
          );
          expect(former.requests).toHaveLength(1);
          expect(current.requests).toHaveLength(1);
        }),
      ),
    240_000,
  );

  it.live(
    'nothing of another Tenant changes or shows, though it holds the same recipient and e-mail id',
    () =>
      scenario(
        Effect.gen(function* foreignTenant() {
          const context = yield* enrolled();
          const sent = yield* submitted(context);
          const other = yield* intakeWorld(context.world.database, { recipients: ['customer-1'] });
          const { intentId } = yield* decideOne(other, 'customer-1', 'occurrence-1');
          const adapter = resendAdapter(providerAnswering(200, { id: sent.emailId }));
          yield* stepOver(other, adapter.deployed(variablesOf(senderOf(other.tenantId))), intentId);
          const theirs = callbackOf(adapter.requests[0], sent.emailId, { type: 'email.delivered' });

          // the route's Tenant decides: their own claim is ignored, and their identities under our claim bind nothing
          expect((yield* context.deliverSaying(yield* sent.request(theirs))).said).toContain('FOREIGN_TENANT');
          const claimed = { ...theirs, tags: { ...theirs.tags, ontos_tenant: context.tenantId } };
          expect((yield* context.deliverSaying(yield* sent.request(claimed))).said).toContain('UNBOUND');
          expect(yield* observationsOf(other, intentId)).toStrictEqual([]);
          expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([]);
        }),
      ),
    240_000,
  );

  it.live(
    'the served route shows no secret, signature or payload in a log or span',
    () =>
      scenario(
        Effect.gen(function* redacted() {
          const observed: Tracer.Span[] = [];
          const context = yield* enrolled(observed);
          const sent = yield* submitted(context);
          const accepted = yield* sent.request(sent.event({ type: 'email.delivered' }));
          const forged = yield* deliveryTo(
            { ...context.route, signingSecrets: [freshSigningSecret()] },
            sent.event({ type: 'email.delivered' }),
          );
          const unreadable = yield* sent.request(sent.event({ type: 'email.delivered' }), '"delivered@resend.dev"');
          const refusedByState = yield* sent.request(
            sent.event({ data: { bounce: { type: 'Transient' } }, type: 'email.bounced' }),
          );

          observed.length = 0;
          const sink = diagnostics();
          const statuses = yield* sink.capture(
            Effect.gen(function* everyAnswer() {
              const answered = [
                yield* context.deliver(accepted),
                yield* context.deliver(forged),
                yield* context.deliver(unreadable),
              ];
              // a 503 fails the server span, whose error could keep the whole request
              yield* context.moduleState('suspended');
              answered.push(yield* context.deliver(refusedByState));
              return answered;
            }),
          );
          // the forged one is refused; the authentic unreadable one is acknowledged (T3-28)
          expect(statuses).toStrictEqual([200, 400, 200, 503]);
          // What a span reports: its name, attributes, events and the printed failure. The route has no server span, whose
          // failure value on a 503 would be the whole request (Effect's HTTP tracer); the unit canary
          // `provider-webhook-ingress.test.ts` reads every exported span of a 503 as an exporter would.
          const spans = observed.map((span) => {
            const failure =
              Predicate.isTagged(span.status, 'Ended') && Exit.isFailure(span.status.exit)
                ? Cause.pretty(span.status.exit.cause)
                : '';
            const events = Predicate.hasProperty(span, 'events') ? span.events : undefined;
            expect(events).toBeDefined();
            return `${span.name} ${rendered([...span.attributes])} ${rendered(events)} ${failure}`;
          });
          // control: the spans of the program were captured; the route makes no server span, failed or not
          expect(spans.some((span) => span.startsWith('ResendWebhook.receive'))).toBe(true);
          expect(spans.some((span) => span.startsWith('POST '))).toBe(false);
          expect(
            leaksIn(
              [
                ...[context.route, context.otherAccount, context.sandbox].flatMap(({ signingSecrets }) =>
                  signingSecrets.map((secret) => secret.slice('whsec_'.length)),
                ),
                ...[accepted, forged, unreadable, refusedByState].map(({ headers }) =>
                  headers.signature.slice('v1,'.length),
                ),
                'delivered@resend.dev',
                'Sending this example',
              ],
              [...spans, ...sink.output],
            ),
          ).toStrictEqual([]);
        }),
      ),
    240_000,
  );
});
