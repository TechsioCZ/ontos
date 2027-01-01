// @rstest-environment node
/*
 * The Shell calls itself and the modules on behalf of a person. One test per hop: the receiving request carries the
 * person's address, browser and device cookie, and no session cookie, bearer or API key of the inbound request.
 */
import type { TrustedPrincipalContext } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { ConfigProvider, Context, Effect, Fiber, Layer, Schema } from 'effect';
import { Headers as HttpHeaders, HttpRouter, HttpServerResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { callModuleAs } from '../../api/agent-platform/module-call.ts';
import { AgentReadRequestIdentity } from '../../api/auth/agent-request-identity.ts';
import { GatewayIssuer } from '../../api/auth/gateway-issuer.ts';
import { currencyFetch, currencyOrigin } from '../../api/market-currency/relay.ts';
import { makeOwnerRecordGateway } from '../../api/modules/owner-record-gateway.ts';
import { makeModuleSearchProviderGateway } from '../../api/modules/shell-search-provider-gateway.ts';
import { ResourceRefSchema } from '../../api/modules/shell-resources.ts';
import { currentSession } from '../../src/api/auth-client.ts';
import { clientHeadersOf, deviceCookieOf } from '../../src/module-api/client-description.ts';
import { dispatchModuleApiRequest, ModuleApiTransportLive } from '../../src/module-api/transport.ts';
import { shellAuthenticationClientOptionsFromRequest } from '../../src/routes/shell-authentication-client-options.ts';
import { makeCompositionSnapshot, sealComposition } from '../fixtures/application-composition.ts';
import { startNativeHttpServer } from '../support/native-http-server.ts';
import { deviceCookie, expectPerson, personHeaders, personRequest } from '../support/person-request.ts';

const APP_ID = 'merchandise';
const MODULE_ID = 'commerce.merchandise';
const RELEASE = `/module-api/${APP_ID}/build/${APP_ID}-api`;
const READ = `${RELEASE}/reads/records`;
const OWNER_ASSERTION = 'Bearer owner-assertion';

/** One admitted owner release behind the Shell's native transport; it records the headers it receives. */
const makeOwner = Effect.gen(function* makeRecordingOwner() {
  const received: Headers[] = [];
  const server = yield* startNativeHttpServer((request) => {
    received.push(request.headers);
    return Promise.resolve(
      Response.json({ revision: 7 }, { headers: { 'set-cookie': `${deviceCookie(1)}; Path=/; Secure; HttpOnly` } }),
    );
  });
  const original = yield* makeCompositionSnapshot([
    makeModuleContractFixture({ appId: APP_ID, buildMarker: 'build', moduleId: MODULE_ID }),
  ]);
  const snapshot = {
    ...original,
    composition: sealComposition({
      ...original.composition,
      modules: original.composition.modules.map((module) => ({
        ...module,
        backend: { baseUrl: `${server.origin}/`, transport: 'node-http' as const },
      })),
    }),
  };
  const [module] = snapshot.composition.modules;
  if (module === undefined) {
    return yield* Effect.die('The fixture composition admits the owner');
  }
  return {
    composition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    module,
    received,
    revision: snapshot.composition.revision,
  };
});

/** Serves `requests` at once through a real Shell router whose route is `routes`. */
const serve = (routes: Layer.Layer<never, never, HttpRouter.HttpRouter>, ...requests: readonly Request[]) =>
  Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
    (handler) => Effect.promise(() => handler.dispose()),
  ).pipe(
    Effect.flatMap((web) =>
      Effect.forEach(requests, (request) => Effect.promise(() => web.handler(request, Context.empty())), {
        concurrency: 'unbounded',
      }),
    ),
  );

/** Runs one Shell call inside the person's request, as a handler does. */
const whileServing = <Value, Failure>(call: Effect.Effect<Value, Failure>, ...requests: readonly Request[]) =>
  serve(
    HttpRouter.add('POST', '/person', call.pipe(Effect.as(HttpServerResponse.empty()), Effect.orDie)),
    ...(requests.length === 0 ? [personRequest()] : requests),
  ).pipe(
    Effect.tap((responses) =>
      Effect.sync(() => expect(new Set(responses.map(({ status }) => status))).toEqual(new Set([204]))),
    ),
  );

const ownerRead = (revision: string) =>
  new Request(`https://shell.invalid${READ}`, {
    body: '{}',
    headers: { authorization: OWNER_ASSERTION, 'x-ontos-composition-revision': revision },
    method: 'POST',
  });

it.live('server rendering sends the visitor client and only the cookies it already sent', () =>
  Effect.gen(function* serverRendering() {
    const received: Headers[] = [];
    const shell = yield* startNativeHttpServer((request) => {
      received.push(request.headers);
      return Promise.resolve(Response.json({ state: 'anonymous' }));
    });
    const document = personRequest();
    const options = yield* shellAuthenticationClientOptionsFromRequest(document).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_SHELL_RENDER_API_URL: `${shell.origin}/shell-super-app-api` }),
      ),
    );
    yield* Effect.exit(currentSession(options));
    yield* Effect.exit(currentSession({ ...options, locale: 'en' }));
    const [headers, localized] = received;
    expect(Object.fromEntries(headers ?? [])).toMatchObject(personHeaders(7));
    // The BFF authenticates the visitor by this cookie header, unchanged; the device cookie is in it.
    expect(headers?.get('cookie')).toBe(document.headers.get('cookie'));
    for (const name of ['authorization', 'x-api-key', 'x-arbitrary']) {
      expect(headers?.get(name)).toBeNull();
    }
    expect(localized?.get('accept-language')).toBe('en');
  }),
);

it.live('the record view and search gateways describe the person to the owner', () =>
  Effect.gen(function* providerGateways() {
    const received: Headers[] = [];
    const transport = (request: Request) =>
      Effect.sync(() => {
        received.push(request.headers);
        return Response.json([]);
      });
    const owner = yield* makeOwner;
    const { module } = owner;
    const input = { appId: APP_ID, authorization: OWNER_ASSERTION, correlationId: 'person', module };
    const tenantId = '00000000-0000-4000-8000-000000000001';
    yield* whileServing(
      makeOwnerRecordGateway(transport).detail({
        ...input,
        apiKey: `${MODULE_ID}.record`,
        ref: yield* Schema.decodeUnknownEffect(ResourceRefSchema)({
          moduleId: MODULE_ID,
          resourceId: 'record-1',
          resourceType: `${MODULE_ID}.record`,
          tenantId,
        }),
        tenantId,
        view: { request: {} },
      }),
    );
    yield* whileServing(
      makeModuleSearchProviderGateway(transport).search({ ...input, query: 'x', searchKey: `${MODULE_ID}.record` }),
    );
    expect(received).toHaveLength(2);
    for (const headers of received) {
      expectPerson(headers);
      expect(headers.get('authorization')).toBe(OWNER_ASSERTION);
    }
  }),
);

const principal: TrustedPrincipalContext = {
  authBindingId: '00000000-0000-4000-8000-000000000004',
  authContextRef: 'session:client-description',
  authMethod: 'session',
  principalId: '00000000-0000-4000-8000-000000000003',
  tenantId: '00000000-0000-4000-8000-000000000001',
};

it.live('an agent platform module call describes the person to the owner', () =>
  Effect.gen(function* agentPlatformCall() {
    const owner = yield* makeOwner;
    const services = yield* Layer.build(
      Layer.mock(GatewayIssuer, {
        issue: () =>
          Effect.succeed({
            apiBaseUrl: `/shell-super-app-api${RELEASE}`,
            compositionRevision: owner.revision,
            expiresAt: 0,
            token: 'owner-assertion',
          }),
      }),
    );
    yield* whileServing(
      callModuleAs(principal, APP_ID, '/reads/records', {}).pipe(
        Effect.provideContext(services),
        Effect.provideService(ActiveApplicationCompositionService, owner.composition),
        Effect.provideService(AgentReadRequestIdentity, { correlationId: 'person' }),
      ),
    );
    expectPerson(owner.received[0]);
    expect(owner.received[0]?.get('authorization')).toBe(OWNER_ASSERTION);
  }),
);

it.live('an in-process dispatch, as the API-key read relay makes, describes the caller without its key', () =>
  Effect.gen(function* apiKeyReadRelay() {
    const owner = yield* makeOwner;
    yield* whileServing(
      dispatchModuleApiRequest(ownerRead(owner.revision)).pipe(
        Effect.provideService(ActiveApplicationCompositionService, owner.composition),
      ),
    );
    expectPerson(owner.received[0]);
    expect(owner.received[0]?.get('authorization')).toBe(OWNER_ASSERTION);
  }),
);

it.live('the currency relay keeps the person across its separate runtime', () =>
  Effect.gen(function* currencyRelay() {
    const owner = yield* makeOwner;
    yield* whileServing(
      currencyFetch.pipe(
        Effect.flatMap((relay) =>
          Effect.promise(() => relay(new Request(`${currencyOrigin}${READ}`, ownerRead(owner.revision)))),
        ),
        Effect.provideService(ActiveApplicationCompositionService, owner.composition),
      ),
    );
    expectPerson(owner.received[0]);
  }),
);

it.live('the browser relay keeps the device cookie and returns none of it', () =>
  Effect.gen(function* browserRelay() {
    const owner = yield* makeOwner;
    const inbound = personRequest(7, READ, '{}');
    // The browser client itself sends the owner assertion here; its session and other cookies stay in the Shell.
    inbound.headers.set('authorization', OWNER_ASSERTION);
    inbound.headers.delete('x-api-key');
    inbound.headers.delete('x-arbitrary');
    inbound.headers.set('x-ontos-composition-revision', owner.revision);
    const [response] = yield* serve(
      ModuleApiTransportLive.pipe(Layer.provide(Layer.succeed(ActiveApplicationCompositionService, owner.composition))),
      inbound,
    );
    expect(response?.status).toBe(200);
    expectPerson(owner.received[0]);
    expect(JSON.stringify([...(response?.headers ?? [])])).not.toContain('ontos-device');
  }),
);

it.live('concurrent requests keep their own person, also in forked fibers', () =>
  Effect.gen(function* concurrentPersons() {
    const owner = yield* makeOwner;
    const devices = Array.from({ length: 12 }, (_, index) => index + 1);
    yield* whileServing(
      Effect.yieldNow.pipe(
        Effect.andThen(Effect.suspend(() => dispatchModuleApiRequest(ownerRead(owner.revision)))),
        Effect.forkChild,
        Effect.flatMap(Fiber.join),
        Effect.provideService(ActiveApplicationCompositionService, owner.composition),
      ),
      ...devices.map((device) => personRequest(device)),
    );
    const byDevice = new Map(owner.received.map((headers) => [headers.get('cookie'), headers]));
    expect(byDevice.size).toBe(devices.length);
    for (const device of devices) {
      expectPerson(byDevice.get(deviceCookie(device)), device);
    }
  }),
);

it.live('work that serves no request describes nobody', () =>
  Effect.gen(function* backgroundWork() {
    const owner = yield* makeOwner;
    yield* dispatchModuleApiRequest(ownerRead(owner.revision)).pipe(
      Effect.provideService(ActiveApplicationCompositionService, owner.composition),
    );
    expect(Object.keys(clientHeadersOf(HttpHeaders.fromInput(owner.received[0])))).toEqual([]);
    expect(owner.received[0]?.get('cookie')).toBeNull();
  }),
);

it('selects the device cookie by its exact name', () => {
  expect(deviceCookieOf('a=1; __Host-ontos-device=old; ontos-device=own')).toBe('ontos-device=own');
  expect(deviceCookieOf('ontos-device=local; b=2')).toBe('ontos-device=local');
  expect(deviceCookieOf('x-ontos-device=1; ontos-device-other=2; session=ontos-device=3')).toBeUndefined();
  expect(deviceCookieOf()).toBeUndefined();
});
