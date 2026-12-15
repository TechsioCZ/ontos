import { ModuleStateGateLive, TenantModuleStateService } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { makeGatewayPrincipalVerifierLayer } from '@app/gateway-principal-verifier/server';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, STOREFRONT_ACCESS_TOKEN_USE } from '@app/shared-contracts';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { createEffectBffTestHandler, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { ConfigProvider, Effect, Layer, Redacted, Schema, Struct } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { claimHostedModuleCredentials } from '../../../../packages/core-runtime/src/auth/hosted-module-credential-store.ts';
import type { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { channelRouteOwnerAttempts, channelRoutes } from '../../api/ingress/channel-routes.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';

/*
 * The real edge runtime over a signing Shell, the portal session read and the owners a test scripts (srar lane 08).
 * It is the harness of the storefront-wire-characterization test with two additions: a request may leave out any
 * header the harness would otherwise send (`null`), and its answer carries every header the test reads.
 */
export const issuer = 'https://shell.example.test';
/** The one browser origin the fixture registration admits. */
export const STOREFRONT_ORIGIN = 'https://shop.example.cz';
const shellBaseUrl = `${issuer}/shell-super-app-api`;
const portalBaseUrl = 'https://customer-context.example.test/commerce-customer-context-api';
const defaultDeadlineMillis = 20_000;
/** Epoch seconds of 1 January 2100: the credentials Shell issues here outlive every test. */
const delegationExpiresAt = 4_102_444_800;

const storefrontEdgeApp = 'commerce-storefront-api';

/**
 * The host hands the edge its own module credential once per process, as the Zerops host does before the edge serves;
 * the edge never reads a module key from its environment. A later harness in the same process finds the slot filled.
 */
export const handOverEdgeModuleCredential = claimHostedModuleCredentials([storefrontEdgeApp]).pipe(
  Effect.flatMap((receiver) =>
    receiver.accept({ credentials: { [storefrontEdgeApp]: Redacted.make('module-key') }, schemaVersion: 1 }),
  ),
  Effect.catchTag('HostedModuleCredentialsSealedError', () => Effect.void),
);

export const client = {
  principalId: '40000000-0000-4000-8000-000000000001',
  sellingLegalEntityId: '70000000-0000-4000-8000-000000000001',
  storefrontAppId: 'shop-a',
  tenantId: '50000000-0000-4000-8000-000000000001',
};

export const portalSession = {
  authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
  providerSubjectId: 'portal-subject-1',
  sessionRef: 'better-auth-session:ontos.commerce.portal.better-auth.v1:session-1',
  subjectType: 'user',
};

export const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeAsk = Schema.decodeUnknownSync(Schema.Struct({ audience: Schema.optionalKey(Schema.String) }));

export const json = (status: number, body: Schema.Json) =>
  Response.json(body, {
    headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
    status,
  });

/** What reached an owner: its path, method, headers and the JSON body the edge sent. */
export interface OwnerRequest {
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly method: string;
  readonly pathname: string;
}

/** The owners of the test, answered by the path suffix of the call; nothing else is answered. */
export type Owners = (request: OwnerRequest) => Response | undefined;

export interface Sent {
  readonly body?: Schema.Json;
  /** The `Ontos-Channel` the request states; `null` states none. */
  readonly channel: 'B2B' | 'B2C' | null;
  /** Headers over the defaults; `null` leaves a default header out. */
  readonly headers?: Readonly<Record<string, string | null>>;
  readonly method: 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT';
  readonly path: string;
}

/** The answer of the edge as the storefront sees it. */
export interface Wire {
  readonly etag: string | null;
  /** Every response header, by lower-case name. */
  readonly headers: Readonly<Record<string, string>>;
  readonly location: string | null;
  readonly replayed: string | null;
  readonly status: number;
  readonly text: string;
}

const routeLimitsOf = (deadlineMillis: number) =>
  JSON.stringify(
    Object.fromEntries(
      Struct.keys(channelRoutes).map((routeKey) => [
        routeKey,
        { deadlineMillis, maxBodyBytes: 65_536, maxOwnerAttempts: channelRouteOwnerAttempts(routeKey) },
      ]),
    ),
  );

interface WireOptions {
  readonly deadlineMillis?: number;
}

/** The real edge runtime over a signing Shell, the portal session read and the owners the test scripts. */
export const makeWire = Effect.fnUntraced(function* makeWire(
  makeRuntime: typeof makeCommerceStorefrontApiApiRuntime,
  owners: Owners,
  options: WireOptions = {},
) {
  yield* handOverEdgeModuleCredential;
  const composition = yield* makeApplicationCompositionSnapshotFixture(
    [storefrontEdgeApp],
    ultramodernApiMarker.buildMarker,
  );
  const { privateKey, publicKey } = yield* Effect.promise(async () => await generateKeyPair('Ed25519'));
  const jwk = {
    ...(yield* Effect.promise(async () => await exportJWK(publicKey))),
    alg: 'EdDSA',
    kid: 'edge',
    use: 'sig',
  };
  const hostLive = Layer.mergeAll(
    ModuleStateGateLive.pipe(
      Layer.provide(
        Layer.succeed(TenantModuleStateService, {
          getTenantModuleStates: () =>
            Effect.succeed([{ moduleKey: 'commerce.storefront-api', state: 'active' as const }]),
          listActiveTenantModules: () => Effect.die('not used'),
          listTenantModuleStates: () => Effect.die('not used'),
        }),
      ),
    ),
    Layer.succeed(
      ActiveApplicationCompositionService,
      makeActiveApplicationCompositionService(Effect.succeed(composition)),
    ),
    makeGatewayPrincipalVerifierLayer(
      ConfigProvider.fromUnknown({
        ONTOS_GATEWAY_ISSUER: issuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [jwk] }),
      }),
    ),
    nodeCryptoLayer,
  );
  const bearer = yield* Effect.promise(
    async () =>
      await new SignJWT({
        compositionRevision: composition.composition.revision,
        principal: {
          authBindingId: '30000000-0000-4000-8000-000000000001',
          authContextRef: 'storefront-key',
          authenticationNamespaceId: 'ontos.identity.better-auth.v1',
          authMethod: 'api_key',
          legalEntityId: client.sellingLegalEntityId,
          principalId: client.principalId,
          tenantId: client.tenantId,
          trustedStorefrontId: client.storefrontAppId,
        },
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        tokenUse: STOREFRONT_ACCESS_TOKEN_USE,
        ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid: 'edge', typ: 'JWT' })
        .setIssuer(issuer)
        .setAudience('commerce-storefront-api')
        .setSubject(client.principalId)
        .setIssuedAt()
        .setExpirationTime('5m')
        .setJti('60000000-0000-4000-8000-000000000001')
        .sign(privateKey),
  );

  const calls: OwnerRequest[] = [];
  /** Every credential the edge asked Shell for, as it asked. */
  const delegations: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    const text = await request.text();
    const body = text === '' ? undefined : decodeJson(text);
    if (pathname.endsWith('/gateway-context')) {
      // Shell issues every credential, the workload's and the customer's, for the audience asked.
      delegations.push(body);
      const audience = decodeAsk(body).audience ?? 'unknown';
      return json(200, {
        apiBaseUrl: `/${audience}-api`,
        compositionRevision: composition.composition.revision,
        expiresAt: delegationExpiresAt,
        token: 'delegated',
      });
    }
    if (pathname.endsWith('/api/portal-auth/get-session')) {
      return json(200, { session: portalSession, state: 'authenticated' });
    }
    if (pathname.startsWith('/storefront-registry-api')) {
      const asked = Schema.decodeUnknownSync(CurrentStorefrontApplicationRequestSchema)(body);
      return json(200, {
        ...asked,
        allowedChannels: ['B2C', 'B2B'],
        allowedOrigins: [STOREFRONT_ORIGIN],
        effectiveInterval: { effectiveFrom: '2020-01-01T00:00:00.000Z' },
        lifecycle: 'ACTIVE',
        observedAt: asked.effectiveAt,
        outcome: 'CURRENT',
        ownerRevision: '1',
      });
    }
    const owner: OwnerRequest = {
      body,
      headers: Object.fromEntries(request.headers),
      method: request.method,
      pathname,
    };
    calls.push(owner);
    return owners(owner) ?? new Response('no owner answer scripted', { status: 599 });
  };

  const runtime = makeRuntime(hostLive);
  const environment = ConfigProvider.fromUnknown({
    ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: portalBaseUrl,
    ONTOS_SHELL_GATEWAY_BASE_URL: shellBaseUrl,
    ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimitsOf(options.deadlineMillis ?? defaultDeadlineMillis),
  });
  const web = yield* Effect.acquireRelease(
    Effect.promise(
      async () =>
        await createEffectBffTestHandler({
          module: {
            default: defineEffectBff({
              ...runtime,
              layer: runtime.layer.pipe(
                Layer.provideMerge(ConfigProvider.layer(environment)),
                Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fetch)),
              ),
            }),
          },
          prefix: '/commerce-storefront-api-api',
        }),
    ),
    (resource) => Effect.promise(async () => await resource.dispose()),
  );

  const send = (sent: Sent) =>
    Effect.promise(async (): Promise<Wire> => {
      const defaults = {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        'ontos-channel': sent.channel,
        'ontos-customer-session': 'commerce-portal.session_token=portal-session-secret',
      } satisfies Readonly<Record<string, string | null>>;
      const headers = new Headers();
      for (const [name, value] of Object.entries({ ...defaults, ...sent.headers })) {
        if (value !== null) {
          headers.set(name, value);
        }
      }
      const response = await web.handler(
        new Request(`https://edge.example.test/commerce-storefront-api-api/storefront/v1${sent.path}`, {
          body: sent.body === undefined ? null : JSON.stringify(sent.body),
          headers,
          method: sent.method,
        }),
      );
      return {
        etag: response.headers.get('etag'),
        headers: Object.fromEntries(response.headers),
        location: response.headers.get('location'),
        replayed: response.headers.get('idempotent-replayed'),
        status: response.status,
        text: await response.text(),
      };
    });
  return { bearer, calls, delegations, send };
});
