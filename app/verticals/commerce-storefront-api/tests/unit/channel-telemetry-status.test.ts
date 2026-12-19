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
import { ConfigProvider, Effect, Layer, Logger, Schema, Struct } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { channelRouteOwnerAttempts, channelRoutes } from '../../api/ingress/channel-routes.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { handOverEdgeModuleCredential } from './storefront-wire-edge.ts';

/*
 * The request record the edge writes states the status it answered (audit T3-24): an invitation create that finds a
 * pending invitation answers 200 and is recorded as 200, a created one answers 201 and is recorded as 201. The wire
 * itself is frozen; it is pinned by storefront-wire-characterization.test.ts, whose harness this one repeats with the
 * request record captured.
 */

const issuer = 'https://shell.example.test';
const shellBaseUrl = `${issuer}/shell-super-app-api`;
const portalBaseUrl = 'https://customer-context.example.test/commerce-customer-context-api';
const defaultDeadlineMillis = 20_000;
/** Epoch seconds of 1 January 2100: the credentials Shell issues here outlive every test. */
const delegationExpiresAt = 4_102_444_800;

const client = {
  principalId: '40000000-0000-4000-8000-000000000001',
  sellingLegalEntityId: '70000000-0000-4000-8000-000000000001',
  storefrontAppId: 'shop-a',
  tenantId: '50000000-0000-4000-8000-000000000001',
};

const portalSession = {
  authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
  providerSubjectId: 'portal-subject-1',
  sessionRef: 'better-auth-session:ontos.commerce.portal.better-auth.v1:session-1',
  subjectType: 'user',
};

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeAsk = Schema.decodeUnknownSync(Schema.Struct({ audience: Schema.optionalKey(Schema.String) }));

const json = (status: number, body: Schema.Json) =>
  Response.json(body, {
    headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
    status,
  });

/** What reached an owner: its path, method and the JSON body the edge sent. */
interface OwnerRequest {
  readonly body: unknown;
  readonly method: string;
  readonly pathname: string;
}

/** The owners of the test, answered by the path suffix of the call; nothing else is answered. */
type Owners = (request: OwnerRequest) => Response | undefined;

interface Sent {
  readonly body?: Schema.Json;
  readonly channel: 'B2B' | 'B2C';
  readonly headers?: Readonly<Record<string, string>>;
  readonly method: 'DELETE' | 'GET' | 'PATCH' | 'POST' | 'PUT';
  readonly path: string;
}

/** The answer of the edge as the storefront sees it. */
interface Wire {
  readonly etag: string | null;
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

const captureLogs = () => {
  const entries: ReturnType<typeof Logger.formatStructured.log>[] = [];
  const layer = Logger.layer([
    Logger.make((options) => {
      entries.push(Logger.formatStructured.log(options));
    }),
  ]);
  return { entries, layer };
};

/** The annotations of the request records among the log entries. */
const requestRecords = (entries: readonly ReturnType<typeof Logger.formatStructured.log>[]) =>
  entries
    .filter(({ message }) => String(message).includes('Commerce storefront request'))
    .map(({ annotations }) => annotations);

interface WireOptions {
  readonly deadlineMillis?: number;
  /** Every Shell delegation after this many never answers, until the edge stops waiting. */
  readonly delegationsBeforeHang?: number;
}

/** The real edge runtime over a signing Shell, the portal session read and the owners the test scripts. */
const makeWire = Effect.fnUntraced(function* makeWire(owners: Owners, options: WireOptions = {}) {
  yield* handOverEdgeModuleCredential;
  const logs = captureLogs();
  let delegations = 0;
  const composition = yield* makeApplicationCompositionSnapshotFixture(
    ['commerce-storefront-api'],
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
    // The edge writes its request record through the logger of its host dependencies, here the test's.
    logs.layer,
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
          trustedStorefrontResourceId: '80000000-0000-4000-8000-000000000001',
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
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    const text = await request.text();
    const body = text === '' ? undefined : decodeJson(text);
    if (pathname.endsWith('/gateway-context')) {
      delegations += 1;
      if (delegations > (options.delegationsBeforeHang ?? Number.POSITIVE_INFINITY)) {
        return await Promise.withResolvers<Response>().promise;
      }
      // Shell issues every credential, the workload's and the customer's, for the audience asked.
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
        allowedOrigins: [],
        effectiveInterval: { effectiveFrom: '2020-01-01T00:00:00.000Z' },
        lifecycle: 'ACTIVE',
        observedAt: asked.effectiveAt,
        outcome: 'CURRENT',
        ownerRevision: '1',
      });
    }
    const owner: OwnerRequest = { body, method: request.method, pathname };
    calls.push(owner);
    return owners(owner) ?? new Response('no owner answer scripted', { status: 599 });
  };

  const runtime = makeCommerceStorefrontApiApiRuntime(hostLive);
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
      const response = await web.handler(
        new Request(`https://edge.example.test/commerce-storefront-api-api/storefront/v1${sent.path}`, {
          body: sent.body === undefined ? null : JSON.stringify(sent.body),
          headers: {
            authorization: `Bearer ${bearer}`,
            'content-type': 'application/json',
            'ontos-channel': sent.channel,
            'ontos-customer-session': 'commerce-portal.session_token=portal-session-secret',
            ...sent.headers,
          },
          method: sent.method,
        }),
      );
      return {
        etag: response.headers.get('etag'),
        location: response.headers.get('location'),
        replayed: response.headers.get('idempotent-replayed'),
        status: response.status,
        text: await response.text(),
      };
    });
  return { calls, records: () => requestRecords(logs.entries), send };
});

const counterpartyId = '77777777-7777-4777-8777-777777777777';
const principalId = '66666666-6666-4666-8666-666666666666';
const invitationId = '88888888-8888-4888-8888-888888888888';
const contactPointId = 'abababab-abab-4bab-8bab-abababababab';
const { tenantId } = client;

const secret = 'fictional-claim-proof-secret';
const invitationFacts = (revision: number) => ({
  catalogVersion: '1',
  claimProofVersion: 'commerce-invitation-proof.v1',
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: counterpartyId,
    resourceType: 'party.registry.counterparty',
    tenantId,
  },
  createdAt: '2026-12-08T10:00:00.000Z',
  deliveryMethod: 'VERIFIED_CONTACT_POINT',
  deliveryReference: `${contactPointId}:2`,
  expiresAt: '2026-12-15T10:00:00.000Z',
  grantProgress: [],
  intendedPermissions: ['counterparty.profile.read'],
  invitationRef: {
    moduleId: 'commerce.customer-context',
    resourceId: invitationId,
    resourceType: 'commerce.customer-context.counterparty-access-invitation',
    tenantId,
  },
  invitedBy: { principalId, tenantId },
  reason: 'storefront-customer-request',
  revision,
  scope: { kind: 'counterparty' },
  secret,
  state: 'PENDING',
});
const invitationRead = (revision: number) =>
  json(200, { delivery: { state: 'NOT_OBSERVED' }, invitation: invitationFacts(revision) });
const invitationOwners =
  (action: string, answer: Response): Owners =>
  (owner) => {
    if (owner.pathname.endsWith(action)) {
      return answer.clone();
    }
    return owner.pathname.endsWith('/reads/counterparty-access-invitation-read') ? invitationRead(4) : undefined;
  };
const createdAnswer = (outcome: string) => json(200, { claimProof: secret, invitation: invitationFacts(1), outcome });

const createInvitation: Sent = {
  body: {
    contactPoint: { contactPointId, revision: 2 },
    expiresAt: '2026-12-15T10:00:00.000Z',
    permissions: ['counterparty.profile.read'],
    scope: 'COUNTERPARTY',
  },
  channel: 'B2B',
  headers: { 'idempotency-key': 'storefront intent #1' },
  method: 'POST',
  path: `/counterparties/${counterpartyId}/invitations`,
};
const deliverInvitation: Sent = {
  channel: 'B2B',
  headers: { 'idempotency-key': 'storefront intent #1', 'if-match': '"3"' },
  method: 'POST',
  path: `/counterparties/${counterpartyId}/invitations/${invitationId}/deliveries?scope=COUNTERPARTY`,
};
const revokeInvitation: Sent = {
  channel: 'B2B',
  headers: { 'idempotency-key': 'storefront intent #1', 'if-match': '"3"' },
  method: 'DELETE',
  path: `/counterparties/${counterpartyId}/invitations/${invitationId}?scope=COUNTERPARTY`,
};

describe('The status of the request record (T3-24)', () => {
  // One edge runtime per test: two of them in one test outlast its budget when the machine is busy.
  for (const [outcome, status] of [
    ['CREATED', 201],
    ['ALREADY_PENDING', 200],
  ] as const) {
    it.live(`is what the invitation create answered: ${status} for a ${outcome} invitation`, () =>
      Effect.gen(function* recordedStatus() {
        const wire = yield* makeWire(
          invitationOwners('/actions/create-counterparty-access-invitation', createdAnswer(outcome)),
        );
        const answered = yield* wire.send(createInvitation);
        expect(answered.status).toBe(status);
        expect(wire.records()).toMatchObject([{ routeKey: 'counterparty-invitation.create', status }]);
      }).pipe(Effect.scoped),
    );
  }

  it.live('is 201 for the delivery as it answered', () =>
    Effect.gen(function* recordedDelivery() {
      const delivered = yield* makeWire(
        invitationOwners('/actions/resend-counterparty-access-invitation', createdAnswer('RESENT')),
      );
      expect((yield* delivered.send(deliverInvitation)).status).toBe(201);
      expect(delivered.records()).toMatchObject([{ routeKey: 'counterparty-invitation.deliver', status: 201 }]);
    }).pipe(Effect.scoped),
  );

  it.live('is 204 for the revoke as it answered', () =>
    Effect.gen(function* recordedRevoke() {
      const revoked = yield* makeWire(
        invitationOwners(
          '/actions/revoke-counterparty-access-invitation',
          json(200, { invitation: { revision: 4, state: 'REVOKED' }, outcome: 'REVOKED' }),
        ),
      );
      expect((yield* revoked.send(revokeInvitation)).status).toBe(204);
      expect(revoked.records()).toMatchObject([{ routeKey: 'counterparty-invitation.revoke', status: 204 }]);
    }).pipe(Effect.scoped),
  );
});
