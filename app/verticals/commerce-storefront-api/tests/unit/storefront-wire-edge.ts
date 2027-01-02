import { isLocalizedResourceKey } from '@app/commerce-storefront-api-contracts/deployment';
import { ModuleStateGateLive, TenantModuleStateService } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { makeGatewayPrincipalVerifierLayer } from '@app/gateway-principal-verifier/server';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import {
  EXTERNAL_GATEWAY_ASSERTION_VERSION,
  GATEWAY_ASSERTION_TTL_SECONDS,
  STOREFRONT_ACCESS_TOKEN_USE,
} from '@app/shared-contracts';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { createEffectBffTestHandler, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { Clock, ConfigProvider, Effect, Layer, Redacted, Schema, Struct } from 'effect';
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
const collectorUrls = new Set(['logs', 'metrics', 'traces'].map((signal) => `http://127.0.0.1:4318/v1/${signal}`));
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

export const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
const decodeAsk = Schema.decodeUnknownSync(
  Schema.Struct({
    audience: Schema.optionalKey(Schema.String),
    legalEntityScope: Schema.optionalKey(Schema.String),
    subject: Schema.optionalKey(Schema.Struct({ sourceAssertion: Schema.String })),
  }),
);
const decodeAssertionTenant = Schema.decodeUnknownSync(
  Schema.Struct({ principal: Schema.Struct({ tenantId: Schema.String.pipe(Schema.brand('TenantId')) }) }),
);
const tenantOfAssertion = (assertion: string): string =>
  decodeAssertionTenant(decodeJson(Buffer.from(assertion.split('.')[1] ?? '', 'base64url').toString('utf-8'))).principal
    .tenantId;

export const json = (status: number, body: Schema.Json) =>
  Response.json(body, {
    headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
    status,
  });

/** Registry-confirmed application with no configured public addresses, for nonaddressable read fixtures. */
export const unroutedStorefront = (identity: Pick<typeof client, 'storefrontAppId' | 'tenantId'> = client) =>
  json(200, {
    hosts: [],
    lifecycle: 'ACTIVE',
    outcome: 'BOUND',
    storefrontApplicationId: '44444444-4444-4444-8444-444444444444',
    ...identity,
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

const routeLimitsOf = (deadlineMillis: number, addressAttempts?: number) =>
  JSON.stringify(
    Object.fromEntries(
      Struct.keys(channelRoutes).map((routeKey) => [
        routeKey,
        {
          deadlineMillis,
          maxBodyBytes: 65_536,
          maxOwnerAttempts: isLocalizedResourceKey(routeKey)
            ? (addressAttempts ?? 49)
            : channelRouteOwnerAttempts(routeKey),
        },
      ]),
    ),
  );

interface WireOptions {
  readonly addressAttempts?: number;
  readonly deadlineMillis?: number;
  /** More deployment configuration of the edge, beside the fixed one (an operator switch of a route). */
  readonly environment?: Readonly<Record<string, string>>;
  readonly exchange?: (audience: string, legalEntityScope: string | undefined) => Response | null;
  /** The storefront application the access token names; a Cart scope needs its Storefront id to be a UUID. */
  readonly holder?: typeof client;
  /** The Channels the Registry states as published to anyone; it states none by default. */
  readonly publicPublicationChannels?: readonly ('B2B' | 'B2C')[];
  /** The realm's own answer to the proof of a presented session, by the request's headers; a proven customer without. */
  readonly session?: (headers: Readonly<Record<string, string>>) => Response | null;
}

export const makeWireSigner = Effect.fnUntraced(function* makeWireSigner(compositionRevision: string) {
  const { privateKey, publicKey } = yield* Effect.promise(async () => await generateKeyPair('Ed25519'));
  const jwk = {
    ...(yield* Effect.promise(async () => await exportJWK(publicKey))),
    alg: 'EdDSA',
    kid: 'edge',
    use: 'sig',
  };
  const bearerFor = Effect.fnUntraced(function* bearerFor(holder: typeof client, jti: string) {
    // The verifier requires the exact TTL even if signing crosses a second boundary.
    const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    return yield* Effect.promise(
      async () =>
        await new SignJWT({
          compositionRevision,
          principal: {
            authBindingId: '30000000-0000-4000-8000-000000000001',
            authContextRef: 'storefront-key',
            authenticationNamespaceId: 'ontos.identity.better-auth.v1',
            authMethod: 'api_key',
            legalEntityId: holder.sellingLegalEntityId,
            principalId: holder.principalId,
            tenantId: holder.tenantId,
            trustedStorefrontId: holder.storefrontAppId,
            trustedStorefrontResourceId: '80000000-0000-4000-8000-000000000001',
          },
          targetBuildMarker: ultramodernApiMarker.buildMarker,
          tokenUse: STOREFRONT_ACCESS_TOKEN_USE,
          ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
        })
          .setProtectedHeader({ alg: 'EdDSA', kid: 'edge', typ: 'JWT' })
          .setIssuer(issuer)
          .setAudience('commerce-storefront-api')
          .setSubject(holder.principalId)
          .setIssuedAt(issuedAt)
          .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
          .setJti(jti)
          .sign(privateKey),
    );
  });
  return { bearerFor, jwk };
});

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
  const { bearerFor, jwk } = yield* makeWireSigner(composition.composition.revision);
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
  const bearer = yield* bearerFor(options.holder ?? client, '60000000-0000-4000-8000-000000000001');

  const calls: OwnerRequest[] = [];
  const telemetryBodies: string[] = [];
  /** Every credential the edge asked Shell for, as it asked. */
  const delegations: Schema.Json[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    const text = await request.text();
    // The BFF shares this transport with its exporter, including the final flush during disposal.
    if (request.method === 'POST' && collectorUrls.has(request.url)) {
      telemetryBodies.push(text);
      return json(200, {});
    }
    const body = text === '' ? undefined : decodeJson(text);
    if (pathname.endsWith('/gateway-context')) {
      delegations.push(body ?? null);
      const asked = decodeAsk(body);
      const audience = asked.audience ?? 'unknown';
      const failure = options.exchange?.(audience, asked.legalEntityScope) ?? null;
      if (failure !== null) {
        return failure;
      }
      // Shell binds a credential to the Tenant of the verified assertion it was asked about, as the real Shell does.
      const tenantId = asked.subject === undefined ? client.tenantId : tenantOfAssertion(asked.subject.sourceAssertion);
      return json(200, {
        apiBaseUrl: `/${audience}-api`,
        compositionRevision: composition.composition.revision,
        expiresAt: delegationExpiresAt,
        token: tenantId === client.tenantId ? 'delegated' : `delegated:${tenantId}`,
      });
    }
    if (pathname.endsWith('/api/portal-auth/get-session')) {
      return (
        options.session?.(Object.fromEntries(request.headers.entries())) ??
        json(200, { session: portalSession, state: 'authenticated' })
      );
    }
    // The Registry's own reads beside the Current application one are the test's owners to answer.
    if (pathname.startsWith('/storefront-registry-api') && pathname.endsWith('/reads/current-storefront-application')) {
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
        ...(options.publicPublicationChannels === undefined
          ? undefined
          : { publicPublicationChannels: options.publicPublicationChannels }),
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
    ...options.environment,
    ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: portalBaseUrl,
    ONTOS_SHELL_GATEWAY_BASE_URL: shellBaseUrl,
    ONTOS_STOREFRONT_CURSOR_KEY: Buffer.alloc(32, 9).toString('base64'),
    ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimitsOf(
      options.deadlineMillis ?? defaultDeadlineMillis,
      options.addressAttempts,
    ),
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
  return { bearer, bearerFor, calls, delegations, send, telemetryBodies };
});
