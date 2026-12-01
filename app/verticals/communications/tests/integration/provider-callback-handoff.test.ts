import { randomUUID } from 'node:crypto';

import {
  ActiveApplicationCompositionService,
  loadDatabaseConnectionPair,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { ConfigProvider, Context, DateTime, Effect, Layer, Option, Redacted, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpClientError, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import type { HttpClientRequest } from 'effect/http';
import { NetAddress } from 'effect/net';
import { Reactivity } from 'effect/reactivity';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { loadSpiceDbConfig } from '../../../../packages/core-runtime/src/permissions/config.ts';
import { makeCommunicationsApiRuntime } from '../../api/index.ts';
import { ingestProviderObservationActionProblem } from '../../api/ingest-provider-observation-action-problems.ts';
import { unavailableMessageHandoffLayer } from '../../src/domain/handoff/message-handoff.ts';
import type { MessageHandoff } from '../../src/domain/handoff/message-handoff.ts';
import type { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { processIntentHandoff } from '../../src/handoff/process-intent-handoff.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { ProviderEvidenceIngestLive } from '../../src/integrations/resend/resend-evidence-ingest.ts';
import { receiveResendCallback } from '../../src/integrations/resend/resend-webhook.service.ts';
import type { ResendWebhookRequest } from '../../src/integrations/resend/resend-webhook.service.ts';
import { diagnostics, leaksIn } from '../support/diagnostics.ts';
import { decideOne, scopedIn } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativeServices } from '../support/persistence.fixture.ts';
import { activateCommunications, publishComposition } from '../support/production-composition.fixture.ts';
import { attemptsOf, conflictsOf, observationsOf, recoverableType } from '../support/recovery-world.ts';
import { providerAnswering, resendAdapter, senderOf, sentText, variablesOf } from '../support/resend-adapter-world.ts';
import type { ProviderSide } from '../support/resend-adapter-world.ts';
import {
  callbackBody,
  configuredWith,
  deliveryTo,
  freshSigningSecret,
  routeOf,
  webhookVariables,
} from '../support/resend-callback-world.ts';
import type { CallbackCase, RouteCase } from '../support/resend-callback-world.ts';

/**
 * [#1651, #1652, #1653, #1655] A submission of the REAL Messaging Adapter and the webhook program that receives its
 * callbacks, through the REAL ingest client, the PRODUCTION HTTP assembly of the module (gateway assertion, redemption,
 * Core workload gate, Core idempotency) and native PostgreSQL. LABELLED doubles: the provider's HTTP side and its signed
 * callbacks (never evidence of Resend), and the Shell turning the integration principal's API key into an assertion.
 * No inbound route exists (D22 OD-2): the program is called directly.
 */

const ORIGIN = 'http://communications.provider-callback.test';
const SHELL = 'http://shell.provider-callback.test/shell-super-app-api';
const ISSUER = 'https://shell.provider-callback.test';
const KEY_ID = 'provider-callback';
const ADAPTER_WORKLOAD = 'communications.core.messaging-adapter';
const TagsSchema = Schema.fromJsonString(
  Schema.Struct({ tags: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) }),
);
const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);

const serveComposition = Effect.fnUntraced(function* serveComposition(compositionDocument: string) {
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  yield* server.serve(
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
  );
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* Effect.die('The composition source must bind one loopback TCP server');
  }
  return `http://127.0.0.1:${server.address.port}/active`;
});

/** What a case makes the network do, and what the network saw. */
interface Network {
  answer: Option.Option<Response>;
  ingestRequests: number;
  lose: number;
  readonly tokens: string[];
}

/** The integration principals the Shell double knows by API key, as the Shell's own key resolution would. */
interface KeyHolder {
  readonly authBindingId: string;
  readonly principalId: string;
  readonly tenantId: string;
}

const harness = Effect.fnUntraced(function* harness() {
  const { core, document, snapshot } = yield* publishComposition();
  const compositionRevision = snapshot.composition.revision;
  const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
  const publicJwk = { ...(yield* Effect.promise(() => exportJWK(publicKey))), alg: 'EdDSA', kid: KEY_ID, use: 'sig' };
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const spiceDb = yield* loadSpiceDbConfig({ envPath: '/dev/null' });
  const assembled = makeCommunicationsApiRuntime(
    ConfigProvider.fromUnknown({
      DATABASE_URL: connections.runtime.connectionString,
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: yield* serveComposition(document),
      ONTOS_GATEWAY_ISSUER: ISSUER,
      ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
      SPICEDB_CA_CERT: Option.getOrThrow(Option.fromUndefinedOr(spiceDb.caCertificate)),
      SPICEDB_ENDPOINT: spiceDb.endpoint,
      SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
    }),
  );
  const runtime = yield* Effect.acquireRelease(
    Effect.sync(() => assembled.createHandler()),
    (handler) => Effect.promise(() => handler.dispose()).pipe(Effect.orDie),
  );
  const tenant = yield* makeLiveOperationFixture({
    access: 'allowed',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    compositionRevision,
    runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
  });
  yield* Effect.addFinalizer(() => tenant.close().pipe(Effect.orDie));
  yield* activateCommunications(core, tenant.tenantId);

  const keys = new Map<string, KeyHolder>();
  const bind = (principalId: string) =>
    core.transaction((transaction) =>
      transaction.execute(
        sql`insert into core.access_workload_bindings (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
            values (${randomUUID()}::uuid, ${tenant.tenantId}::uuid, ${principalId}::uuid, ${ADAPTER_WORKLOAD},
              ${randomUUID()}::uuid, 'active')`,
        'objects',
      ),
    );
  /** One integration principal of the Tenant that holds `apiKey`; bound to the adapter workload unless the case says not. */
  const integration = Effect.fnUntraced(function* integration(apiKey: string, bound: boolean) {
    const principalId = randomUUID();
    const authBindingId = randomUUID();
    yield* core.transaction((transaction) =>
      Effect.gen(function* insertPrincipal() {
        yield* transaction.execute(
          sql`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
              values (${principalId}::uuid, ${tenant.tenantId}::uuid, 'integration', 'FICTIONAL messaging adapter', 'active')`,
          'objects',
        );
        yield* transaction.execute(
          sql`insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id,
                authentication_namespace_id, provider, subject_type, provider_subject_id, status)
              values (${authBindingId}::uuid, ${tenant.tenantId}::uuid, ${principalId}::uuid,
                ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth', 'api_key', ${randomUUID()}, 'active')`,
          'objects',
        );
      }),
    );
    if (bound) {
      yield* bind(principalId);
    }
    keys.set(apiKey, { authBindingId, principalId, tenantId: tenant.tenantId });
    return principalId;
  });

  const assertionOf = ({ authBindingId, principalId, tenantId }: KeyHolder, issuedAt: number) =>
    new SignJWT({
      compositionRevision,
      principal: {
        authBindingId,
        authContextRef: 'api-key:fictional-messaging-adapter',
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'api_key',
        principalId,
        tenantId,
      },
      targetBuildMarker: ultramodernApiMarker.buildMarker,
      ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID, typ: 'JWT' })
      .setIssuer(ISSUER)
      .setAudience('communications')
      .setSubject(principalId)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
      .setJti(randomUUID())
      .sign(privateKey);

  /** What the network does to the next ingest answers: `lost` commits and then drops the response. */
  // `answer`: what the owner answers instead of running; `tokens`: every assertion the Shell double issued
  const network: Network = { answer: Option.none(), ingestRequests: 0, lose: 0, tokens: [] };
  const transportAt =
    (issuedAt: number): typeof globalThis.fetch =>
    async (input, init) => {
      const request = new Request(input, init);
      if (request.url.startsWith(SHELL)) {
        const holder = keys.get(request.headers.get('x-api-key') ?? '');
        if (holder === undefined) {
          return new Response(null, { status: 401 });
        }
        const token = await assertionOf(holder, issuedAt);
        network.tokens.push(token);
        return Response.json({
          apiBaseUrl: '/communications-api',
          compositionRevision,
          expiresAt: issuedAt + GATEWAY_ASSERTION_TTL_SECONDS,
          token,
        });
      }
      network.ingestRequests += 1;
      if (Option.isSome(network.answer)) {
        return network.answer.value.clone();
      }
      const response = await runtime.handler(request);
      if (network.lose > 0) {
        network.lose -= 1;
        throw new TypeError('connection reset');
      }
      return response;
    };

  const ingest = ProviderEvidenceIngestLive.pipe(
    Layer.provide(
      Layer.succeed(
        ActiveApplicationCompositionService,
        makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      ),
    ),
  );

  /** The webhook program as a route would call it, answering what the route would. */
  const deliver = (routes: readonly RouteCase[], request: ResendWebhookRequest) =>
    DateTime.nowAsDate.pipe(
      Effect.flatMap((now) =>
        receiveResendCallback(request).pipe(
          Effect.provide(Layer.mergeAll(ingest, NodeCrypto.layer)),
          Effect.provideService(FetchHttpClient.Fetch, transportAt(Math.floor(now.getTime() / 1000))),
        ),
      ),
      // the deployment of the receiving process: its webhook routes and the two addresses the handover calls
      configuredWith({
        ...webhookVariables(...routes),
        ONTOS_COMMUNICATIONS_API_BASE_URL: ORIGIN,
        ONTOS_SHELL_GATEWAY_BASE_URL: SHELL,
      }),
      Effect.result,
      Effect.map(
        Result.match({
          onFailure: (failure) => ('step' in failure ? `${failure._tag}:${failure.step}` : failure._tag),
          onSuccess: (answer) => (answer.kind === 'INGESTED' ? answer.outcome : answer.kind),
        }),
      ),
    );

  const database = yield* makeRuntimeDatabase();
  const world = yield* intakeWorld(database, {
    recipients: ['customer-1'],
    tenantId: tenant.tenantId,
    types: [recoverableType()],
  });
  const apiKey = `fictional-ingest-${randomUUID()}`;
  yield* integration(apiKey, true);
  const route = routeOf(tenant.tenantId, { ingestApiKey: apiKey });
  return { bind, deliver, integration, network, route, tenantId: tenant.tenantId, world };
});

type Harness = Effect.Success<ReturnType<typeof harness>>;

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
  const request = (details: CallbackCase) => deliveryTo(route, details);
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

describe('a callback of a real submission reaches the history through the protected ingest (#1655, #1652, #1653)', () => {
  it.live(
    'delivery and a later bounce are recorded beside the acceptance; a repeated delivery changes nothing and nothing is sent again',
    () =>
      Effect.scoped(
        Effect.gen(function* recorded() {
          const context = yield* harness();
          const sent = yield* submitted(context);
          const delivered = sent.event({ type: 'email.delivered' });

          expect(yield* context.deliver([context.route], yield* sent.request(delivered))).toBe('RECORDED');
          // the same invocation again: Core answers the committed reply, and the handler does not run a second time
          expect(yield* context.deliver([context.route], yield* sent.request(delivered))).toBe('RECORDED');
          expect(
            yield* context.deliver(
              [context.route],
              yield* sent.request(
                sent.event({ data: { bounce: { subType: 'General', type: 'Permanent' } }, type: 'email.bounced' }),
              ),
            ),
          ).toBe('RECORDED');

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
      ).pipe(Effect.provide(services), Effect.provide(nativeServices)),
  );

  it.live('a lost answer is not acknowledged, and handing the same evidence again has one effect', () =>
    Effect.scoped(
      Effect.gen(function* lostAnswer() {
        const context = yield* harness();
        const sent = yield* submitted(context);
        const delivered = sent.event({ type: 'email.delivered' });

        context.network.lose = 1;
        expect(yield* context.deliver([context.route], yield* sent.request(delivered))).toBe(
          'ProviderEvidenceNotTakenOver:INGEST',
        );
        // the committed invocation answers; nothing is written twice
        expect(yield* context.deliver([context.route], yield* sent.request(delivered))).toBe('RECORDED');
        expect(context.network.ingestRequests).toBe(2);
        expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([['DELIVERY_PROVEN', ACCOUNT]]);
        expect(sent.adapter.requests).toHaveLength(1);
      }),
    ).pipe(Effect.provide(services), Effect.provide(nativeServices)),
  );

  it.live('a callback of forged origin is refused before the owner is asked and changes no evidence (#1679)', () =>
    Effect.scoped(
      Effect.gen(function* forged() {
        const context = yield* harness();
        const sent = yield* submitted(context);
        const bounced = sent.event({
          data: { bounce: { subType: 'General', type: 'Permanent' } },
          type: 'email.bounced',
        });
        const genuine = yield* sent.request(bounced);
        const attacker = { ...context.route, signingSecrets: [freshSigningSecret()] };

        const cases = [
          // signed with a secret the route does not hold (never had, or revoked)
          ['ResendCallbackRejected', yield* deliveryTo(attacker, bounced)],
          // a genuine signature over another body
          [
            'ResendCallbackRejected',
            { ...genuine, rawBody: new TextEncoder().encode(callbackBody({ ...bounced, emailId: randomUUID() })) },
          ],
          ['ResendWebhookRouteUnknown', { ...genuine, routeKey: 'no-such-route' }],
        ] as const;
        for (const [refusal, request] of cases) {
          expect(yield* context.deliver([context.route], request)).toBe(refusal);
        }
        // no assertion was asked, the ingest Action was never reached and the history is untouched
        expect([context.network.tokens, context.network.ingestRequests]).toStrictEqual([[], 0]);
        expect(yield* observationsOf(context.world, sent.intentId)).toStrictEqual([]);
        expect(yield* conflictsOf(context.world, sent.intentId)).toStrictEqual([]);
        expect((yield* attemptsOf(context.world, sent.intentId)).map(({ state }) => state)).toStrictEqual(['ACCEPTED']);

        // control: the same evidence, authentically signed, is recorded
        expect(yield* context.deliver([context.route], genuine)).toBe('RECORDED');
        expect(sent.adapter.requests).toHaveLength(1);
      }),
    ).pipe(Effect.provide(services), Effect.provide(nativeServices)),
  );

  it.live('the same account in another environment cannot speak of this attempt (#1679)', () =>
    Effect.scoped(
      Effect.gen(function* otherEnvironment() {
        const context = yield* harness();
        const sent = yield* submitted(context);
        // the same Tenant, account and ingest principal, and a validly signed callback of the sandbox route
        const sandbox = routeOf(context.tenantId, {
          environment: 'sandbox',
          ingestApiKey: context.route.ingestApiKey,
          routeKey: 'route-x-sandbox',
        });
        const delivered = sent.event({ type: 'email.delivered' });
        const routes = [context.route, sandbox];

        expect(yield* context.deliver(routes, yield* deliveryTo(sandbox, delivered))).toBe('PROVIDER_MISMATCH');
        expect(yield* observationsOf(context.world, sent.intentId)).toStrictEqual([]);
        expect(yield* conflictsOf(context.world, sent.intentId)).toStrictEqual([]);

        // control: the same event through the route of the environment that was called
        expect(yield* context.deliver(routes, yield* sent.request(delivered))).toBe('RECORDED');
        expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([['DELIVERY_PROVEN', ACCOUNT]]);
        expect(sent.adapter.requests).toHaveLength(1);
      }),
    ).pipe(Effect.provide(services), Effect.provide(nativeServices)),
  );

  it.live('each committed refusal of the owner is told apart, and no history but the named attempt changes', () =>
    Effect.scoped(
      Effect.gen(function* refusals() {
        const context = yield* harness();
        const sent = yield* submitted(context);
        const delivered = sent.event({ type: 'email.delivered' });
        expect(yield* context.deliver([context.route], yield* sent.request(delivered))).toBe('RECORDED');

        // the same provider event with other content is not swallowed by Core's replay: the owner keeps the conflict
        const changed = { ...delivered, stamp: '2026-11-30T10:00:05.000Z' };
        expect(yield* context.deliver([context.route], yield* sent.request(changed))).toBe('CONFLICT');
        expect(yield* conflictsOf(context.world, sent.intentId)).toHaveLength(1);

        // another invocation of identical evidence (another integration principal) is the owner's DUPLICATE
        const otherKey = `fictional-ingest-${randomUUID()}`;
        yield* context.integration(otherKey, true);
        const rekeyed = { ...context.route, ingestApiKey: otherKey };
        expect(yield* context.deliver([rekeyed], yield* sent.request(delivered))).toBe('DUPLICATE');

        // another e-mail id than the accepted submission's is not this attempt's reference
        const otherReference = sent.event({ emailId: randomUUID(), type: 'email.delivered' });
        expect(yield* context.deliver([context.route], yield* sent.request(otherReference))).toBe('PROVIDER_MISMATCH');

        // an attempt that does not belong to the intent
        const foreign = { ...delivered, tags: { ...delivered.tags, ontos_attempt: randomUUID() } };
        expect(yield* context.deliver([context.route], yield* sent.request(foreign))).toBe('UNBOUND');

        // the same e-mail id reported by another account of the same Tenant is not this attempt's binding
        const otherAccount = routeOf(context.tenantId, {
          accountRef: 'account-y',
          ingestApiKey: context.route.ingestApiKey,
          routeKey: 'route-y',
        });
        expect(
          yield* context.deliver(
            [context.route, otherAccount],
            yield* deliveryTo(otherAccount, sent.event({ type: 'email.delivered' })),
          ),
        ).toBe('PROVIDER_MISMATCH');

        // an attempt that provably submitted nothing has nothing to observe
        const never = yield* decideOne(context.world, 'customer-1', 'occurrence-2');
        yield* stepOver(context.world, unavailableMessageHandoffLayer, never.intentId).pipe(Effect.ignore);
        const [skipped] = yield* attemptsOf(context.world, never.intentId);
        expect(skipped?.state).toBe('NOT_ATTEMPTED');
        const unsubmitted = {
          ...delivered,
          eventId: `msg_${randomUUID().replaceAll('-', '')}`,
          tags: { ...delivered.tags, ontos_attempt: skipped?.attemptId ?? '', ontos_intent: never.intentId },
        };
        expect(yield* context.deliver([context.route], yield* sent.request(unsubmitted))).toBe('NOT_SUBMITTED');

        expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([['DELIVERY_PROVEN', ACCOUNT]]);
        expect(yield* kindsOf(context, never.intentId)).toStrictEqual([]);
        expect(sent.adapter.requests).toHaveLength(1);
      }),
    ).pipe(Effect.provide(services), Effect.provide(nativeServices)),
  );

  it.live('a callback that beats the receipt is recorded for the attempt that is being called', () =>
    Effect.scoped(
      Effect.gen(function* beforeReceipt() {
        const context = yield* harness();
        const { intentId } = yield* decideOne(context.world, 'customer-1', 'occurrence-1');
        const emailId = randomUUID();
        const answers: string[] = [];
        const provider: ProviderSide = (request) =>
          deliveryTo(
            context.route,
            callbackOf(request, emailId, {
              type: 'email.sent',
            }),
          ).pipe(
            Effect.flatMap((signed) => context.deliver([context.route], signed)),
            Effect.map((answer) => answers.push(answer)),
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

        expect(answers).toStrictEqual(['RECORDED']);
        expect(yield* kindsOf(context, intentId)).toStrictEqual([['ACCEPTANCE_PROVEN', ACCOUNT]]);
        expect(adapter.requests).toHaveLength(1);
      }),
    ).pipe(Effect.provide(services), Effect.provide(nativeServices)),
  );

  it.live('without the workload binding nothing is admitted and the callback stays unacknowledged', () =>
    Effect.scoped(
      Effect.gen(function* unbound() {
        const context = yield* harness();
        const sent = yield* submitted(context);
        const apiKey = `fictional-ingest-${randomUUID()}`;
        const principalId = yield* context.integration(apiKey, false);
        const route = { ...context.route, ingestApiKey: apiKey };
        const delivered = sent.event({ type: 'email.delivered' });

        const sink = diagnostics();
        expect(yield* sink.capture(context.deliver([route], yield* sent.request(delivered)))).toBe(
          'ProviderEvidenceNotTakenOver:INGEST',
        );
        expect(sink.logs.join('\n')).toContain('PROVIDER_EVIDENCE_REFUSED_FOR_PRINCIPAL');
        expect(
          yield* context.deliver([{ ...route, ingestApiKey: 'unknown-key' }], yield* sent.request(delivered)),
        ).toBe('ProviderEvidenceNotTakenOver:ASSERTION');
        expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([]);

        // Core keeps its refusal of this invocation: binding the same principal later does not reopen it ...
        yield* context.bind(principalId);
        expect(yield* context.deliver([route], yield* sent.request(delivered))).toBe(
          'ProviderEvidenceNotTakenOver:INGEST',
        );
        expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([]);
        // ... so the provider's next delivery is taken over only under another, bound integration principal
        expect(yield* context.deliver([context.route], yield* sent.request(delivered))).toBe('RECORDED');
        expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([['DELIVERY_PROVEN', ACCOUNT]]);
      }),
    ).pipe(Effect.provide(services), Effect.provide(nativeServices)),
  );

  it.live('attempts of one intent stay apart across a switch of the provider account, under one e-mail id', () =>
    Effect.scoped(
      Effect.gen(function* attemptsApart() {
        const context = yield* harness();
        const { route, tenantId, world } = context;
        const { intentId } = yield* decideOne(world, 'customer-1', 'occurrence-1');
        const former = resendAdapter(providerAnswering(429, { name: 'rate_limit_exceeded' }));
        yield* stepOver(world, former.deployed(variablesOf(senderOf(tenantId))), intentId);
        const emailId = randomUUID();
        const current = resendAdapter(providerAnswering(200, { id: emailId }));
        const switched = senderOf(tenantId, { accountRef: 'account-y', apiKey: 're_fictional_y' });
        yield* stepOver(world, current.deployed(variablesOf(switched)), intentId);
        const [first, second] = yield* attemptsOf(world, intentId);
        expect([first?.state, second?.state]).toStrictEqual(['REJECTED', 'ACCEPTED']);

        const currentRoute = routeOf(tenantId, {
          accountRef: 'account-y',
          ingestApiKey: route.ingestApiKey,
          routeKey: 'route-y',
        });
        const routes = [route, currentRoute];
        const ofFirst = callbackOf(former.requests[0], emailId, { type: 'email.sent' });
        const ofSecond = callbackOf(current.requests[0], emailId, { type: 'email.sent' });
        // the later account's callback can prove nothing about the attempt bound to the former one
        expect(yield* context.deliver(routes, yield* deliveryTo(currentRoute, ofFirst))).toBe('PROVIDER_MISMATCH');
        // a late callback of the former account belongs to its own attempt, never to the newest one
        expect(yield* context.deliver(routes, yield* deliveryTo(route, ofFirst))).toBe('RECORDED');
        expect(yield* context.deliver(routes, yield* deliveryTo(currentRoute, ofSecond))).toBe('RECORDED');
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
    ).pipe(Effect.provide(services), Effect.provide(nativeServices)),
  );

  it.live('nothing of another Tenant changes or shows, though it holds the same recipient and e-mail id', () =>
    Effect.scoped(
      Effect.gen(function* foreignTenant() {
        const context = yield* harness();
        const sent = yield* submitted(context);
        const other = yield* intakeWorld(context.world.database, { recipients: ['customer-1'] });
        const { intentId } = yield* decideOne(other, 'customer-1', 'occurrence-1');
        const adapter = resendAdapter(providerAnswering(200, { id: sent.emailId }));
        yield* stepOver(other, adapter.deployed(variablesOf(senderOf(other.tenantId))), intentId);
        const theirs = callbackOf(adapter.requests[0], sent.emailId, { type: 'email.delivered' });

        // the route's Tenant decides: their own claim is ignored, and their identities under our claim bind nothing
        expect(yield* context.deliver([context.route], yield* sent.request(theirs))).toBe('IGNORED');
        const claimed = { ...theirs, tags: { ...theirs.tags, ontos_tenant: context.tenantId } };
        expect(yield* context.deliver([context.route], yield* sent.request(claimed))).toBe('UNBOUND');
        expect(yield* observationsOf(other, intentId)).toStrictEqual([]);
        expect(yield* kindsOf(context, sent.intentId)).toStrictEqual([]);
      }),
    ).pipe(Effect.provide(services), Effect.provide(nativeServices)),
  );

  it.live('only a committed answer of the owner is acknowledged', () =>
    Effect.scoped(
      Effect.gen(function* ownerAnswers() {
        const context = yield* harness();
        const sent = yield* submitted(context);
        const delivered = sent.event({ type: 'email.delivered' });
        const unknownCommit = {
          _tag: 'IngestProviderObservationActionCommitIndeterminateProblem',
          detail: 'The Action commit is uncertain.',
          invocationId: randomUUID(),
          resolution: 'RESOLVE_COMMIT',
          retryCommand: false,
          status: 503,
          title: 'Action commit uncertain',
          type: 'https://ontos.dev/problems/action-commit-indeterminate',
        };
        const committed = {
          _tag: 'IngestProviderObservationActionAlreadyCommittedProblem',
          code: 'action_already_committed',
          detail: 'This Action is already committed.',
          invocationId: randomUUID(),
          resolution: 'REFRESH_GOVERNED_READS',
          retryCommand: false,
          status: 409,
          title: 'Action already committed',
          type: 'https://ontos.dev/problems/action-already-committed',
        };
        const answered = Effect.fnUntraced(function* answered(problem: { readonly status: number }) {
          context.network.answer = Option.some(
            Response.json(problem, {
              headers: { 'content-type': 'application/problem+json' },
              status: problem.status,
            }),
          );
          return yield* context.deliver([context.route], yield* sent.request(delivered));
        });

        for (const problem of [
          unknownCommit,
          ingestProviderObservationActionProblem.conflict('action_request_hash_conflict'),
          ingestProviderObservationActionProblem.forbidden('module_state_denied'),
          ingestProviderObservationActionProblem.unavailable('module_state_check_unavailable'),
          ingestProviderObservationActionProblem.internal(),
        ]) {
          expect(yield* answered(problem), problem._tag).toBe('ProviderEvidenceNotTakenOver:INGEST');
        }
        expect(yield* answered(committed)).toBe('ALREADY_COMMITTED');
        expect(sent.adapter.requests).toHaveLength(1);
      }),
    ).pipe(Effect.provide(services), Effect.provide(nativeServices)),
  );

  it.live('the real client path shows no secret, key, assertion, signature or payload in a log or span', () =>
    Effect.scoped(
      Effect.gen(function* redacted() {
        const context = yield* harness();
        const sent = yield* submitted(context);
        const request = yield* sent.request(sent.event({ type: 'email.delivered' }));
        const sink = diagnostics();
        expect(yield* sink.capture(context.deliver([context.route], request))).toBe('RECORDED');
        expect(context.network.tokens).toHaveLength(1);
        expect(sink.spans.length).toBeGreaterThan(0);
        expect(
          leaksIn(
            [
              ...context.route.signingSecrets.map((secret) => secret.slice('whsec_'.length)),
              context.route.ingestApiKey,
              ...context.network.tokens,
              request.headers.signature.slice('v1,'.length),
              'delivered@resend.dev',
              'Sending this example',
            ],
            [...sink.logs, ...sink.spans, ...sink.output],
          ),
        ).toStrictEqual([]);
      }),
    ).pipe(Effect.provide(services), Effect.provide(nativeServices)),
  );
});
