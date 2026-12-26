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
import { ConfigProvider, Effect, Layer, Schema, Struct } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { channelRouteOwnerAttempts, channelRoutes } from '../../api/ingress/channel-routes.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';

/*
 * THESE TESTS PIN FROZEN BEHAVIOUR (srar lane 01, audit T3-27). The Storefront REST interface cannot change, so each
 * test states one wire answer of the real edge as it is today, including the answers the audit found deviating from
 * ADR-0037 (T2-2, T2-6, T2-9, T3-29, T3-30). A later REST change must edit the test on purpose; none of them says the
 * behaviour is right.
 *
 * Every request goes through the real runtime: signed storefront token, the boundary, the real route handler and the
 * generated HttpApi encoding, against Shell, the Customer Context session read and the owners answered by the test.
 *
 * Frozen answers that an existing test already pins are not repeated here (finding: where it is pinned):
 * - T2-3 preference set 422/412 and clear 204 decided by the edge before the owner is asked: content-and-change-routes
 *   'refuses a term the profile does not hold as 422 without forwarding', 'refuses a revision other than If-Match as
 *   412 without forwarding', 'answers 204 without a change when no preference is held, also on a repeat' (unit).
 * - T2-9 Idempotent-Replayed on the 16 lookup routes: change-semantics 'answers a committed change with the owner's
 *   saved reply, marked as replayed' (unit); composed commerce-storefront-actions, -counterparty, -api-context.
 *   On acceptance only for the owner's REPLAYED: invitation-acceptance-ingress 'forwards one acceptance...' (unit),
 *   composed commerce-storefront-invitation-acceptance. On a preference set by revision comparison:
 *   content-and-change-routes 'forwards a repeat of a committed set past the read revision and marks the saved reply
 *   as replayed', 'answers a term already preferred at the read revision UNCHANGED, never as a replay' (unit),
 *   composed commerce-storefront-payment-terms.
 * - T3-22 a stale If-Match answers 412 on the first send, 409 on the repeat of a recorded refusal: change-semantics
 *   'answers a stale If-Match as 412, and a stale revision stated otherwise as 409' (unit).
 * - T2-10 the Location of an invitation create and resend has no query: content-and-change-routes (unit headers
 *   `{ etag, location }`), composed commerce-storefront-invitations.
 * - T2-2 the consent ETag after a give at If-Match "0": composed commerce-storefront-consent (the tests below add the
 *   other revisions and the repeat).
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

interface WireOptions {
  readonly deadlineMillis?: number;
  /** Every Shell delegation after this many never answers, until the edge stops waiting. */
  readonly delegationsBeforeHang?: number;
}

/** The real edge runtime over a signing Shell, the portal session read and the owners the test scripts. */
const makeWire = Effect.fnUntraced(function* makeWire(owners: Owners, options: WireOptions = {}) {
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
    ONTOS_GATEWAY_MODULE_API_KEY: 'module-key',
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
  return { calls, send };
});

const profileId = '99999999-9999-4999-8999-999999999999';
const consentId = 'consent-0123456789abcdef0123456789abcdef01234567';
const noticeId = '12345678-1234-4234-8234-123456789abc';
const consentAction = '/privacy/actions/consent-self-service';

const privacyDecision = (decision: 'GRANTED' | 'WITHDRAWN') => ({
  decision: { decision, decisionId: 'decision-1', effectiveAt: '2026-12-09T10:00:00.000Z' },
});

const changeConsent = (ifMatch: string, state: 'GIVEN' | 'WITHDRAWN' = 'GIVEN'): Sent => ({
  body: state === 'GIVEN' ? { noticeId, state } : { state },
  channel: 'B2C',
  headers: { 'idempotency-key': 'storefront intent #1', 'if-match': ifMatch },
  method: 'PUT',
  path: `/retail-profiles/${profileId}/consents/${consentId}`,
});

describe('Retail consent change (frozen: T2-2, T3-29)', () => {
  it.live('answers the ETag as If-Match plus one, whatever revision Privacy holds, and never Idempotent-Replayed', () =>
    Effect.gen(function* consentEtag() {
      const wire = yield* makeWire((owner) =>
        owner.pathname.endsWith(consentAction) ? json(200, privacyDecision('GRANTED')) : undefined,
      );
      for (const [ifMatch, etag] of [
        ['"0"', '"1"'],
        ['"3"', '"4"'],
        ['"41"', '"42"'],
      ] as const) {
        const answered = yield* wire.send(changeConsent(ifMatch));
        expect(answered, ifMatch).toMatchObject({ etag, location: null, replayed: null, status: 200 });
        expect(decodeJson(answered.text), ifMatch).toStrictEqual({
          consentId,
          decisionId: 'decision-1',
          effectiveAt: '2026-12-09T10:00:00.000Z',
          state: 'GIVEN',
        });
      }
      // Privacy was asked once per request, at exactly the revision of If-Match: nothing of it is read back.
      expect(wire.calls.map(({ body }) => body)).toStrictEqual(
        ['0', '3', '41'].map((revision) =>
          expect.objectContaining({ consentId, expectedRevision: Number(revision), kind: 'OWN_RETAIL_PROFILE' }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.live('answers the same ETag and no Idempotent-Replayed for a repeat Privacy answers from its saved reply', () =>
    Effect.gen(function* consentRepeat() {
      const wire = yield* makeWire((owner) =>
        owner.pathname.endsWith(consentAction) ? json(200, privacyDecision('WITHDRAWN')) : undefined,
      );
      const first = yield* wire.send(changeConsent('"7"', 'WITHDRAWN'));
      const repeat = yield* wire.send(changeConsent('"7"', 'WITHDRAWN'));
      expect(repeat).toStrictEqual(first);
      expect(repeat).toMatchObject({ etag: '"8"', replayed: null, status: 200 });
      // The edge does not ask the owner whether the change is recorded: two sends, two Privacy calls.
      expect(wire.calls).toHaveLength(2);
    }).pipe(Effect.scoped),
  );
});

const counterpartyId = '77777777-7777-4777-8777-777777777777';
const grantId = '55555555-5555-4555-8555-555555555555';
const principalId = '66666666-6666-4666-8666-666666666666';
const invitationId = '88888888-8888-4888-8888-888888888888';
const contactPointId = 'abababab-abab-4bab-8bab-abababababab';
const { tenantId } = client;
const invocationId = '11111111-1111-4111-8111-111111111111';

const lookupPath = '/reads/customer-change-commit';
const ownerProblem = (tag: string, status: number, facts: Readonly<Record<string, string | number | boolean>> = {}) =>
  json(status, {
    _tag: tag,
    detail: 'refused',
    status,
    title: 'refused',
    type: 'https://ontos.dev/problems/owner',
    ...facts,
  });
/** What Customer Context recorded under the key: the owner's answer of the `customer-change-commit` Read. */
const recorded = (state: 'COMMITTED' | 'REJECTED' | 'UNRECORDED') =>
  state === 'UNRECORDED'
    ? ownerProblem('CustomerChangeCommitNotFoundProblem', 404)
    : json(200, state === 'REJECTED' ? { state } : { invocationId, state });

const ownerGrant = {
  grantRef: { resourceId: grantId },
  permission: 'counterparty.profile.read',
  recipient: { principalId },
  scope: { kind: 'counterparty' },
  state: 'ACTIVE',
};
const grantAccess: Sent = {
  body: { permission: 'counterparty.profile.read', principalId, scope: 'COUNTERPARTY' },
  channel: 'B2B',
  headers: { 'idempotency-key': 'storefront intent #1' },
  method: 'POST',
  path: `/counterparties/${counterpartyId}/access-grants`,
};

describe('Counterparty access grant (frozen: T2-6)', () => {
  it.live('answers 201 with Location for an applied grant, an already active one and a conflicting one alike', () =>
    Effect.gen(function* grantOutcomes() {
      for (const outcome of ['APPLIED', 'ALREADY_ACTIVE', 'CONFLICT']) {
        const wire = yield* makeWire((owner) => {
          if (owner.pathname.endsWith(lookupPath)) {
            return recorded('UNRECORDED');
          }
          return owner.pathname.endsWith('/actions/grant-counterparty-commerce-access')
            ? json(200, { grant: ownerGrant, outcome })
            : undefined;
        });
        const answered = yield* wire.send(grantAccess);
        // `Location` names a grant that only DELETE can address (T3-19); nothing was created for the last two.
        expect(answered, outcome).toMatchObject({
          etag: null,
          location: `/commerce-storefront-api-api/storefront/v1/counterparties/${counterpartyId}/access-grants/${grantId}`,
          replayed: null,
          status: 201,
        });
        expect(decodeJson(answered.text), outcome).toMatchObject({ grant: { grantId }, outcome });
      }
    }).pipe(Effect.scoped),
  );
});

const grantAction = '/actions/grant-counterparty-commerce-access';
const grantTag = 'GrantCounterpartyCommerceAccessAction';

describe('Idempotent-Replayed when a recorded change is forwarded and ends in a refusal (frozen: T3-30)', () => {
  const refusals = [
    {
      answer: () => ownerProblem(`${grantTag}RateLimitedProblem`, 429, { code: 'rate', retryAfterSeconds: 7 }),
      name: '429',
      status: 429,
    },
    {
      answer: () =>
        ownerProblem(`${grantTag}UnavailableProblem`, 503, {
          code: 'counterparty_access_unavailable',
          retryable: true,
        }),
      name: '503 unavailable',
      status: 503,
    },
    {
      answer: () => ownerProblem(`${grantTag}CommitIndeterminateProblem`, 503, { invocationId }),
      name: '503 unconfirmed',
      status: 503,
    },
  ] as const;

  it.live(
    'marks the refusal as a replay although nothing replayed, only after the lookup found the change recorded',
    () =>
      Effect.gen(function* markedRefusal() {
        for (const { answer, name, status } of refusals) {
          for (const [state, replayed] of [
            ['COMMITTED', 'true'],
            ['REJECTED', 'true'],
            ['UNRECORDED', null],
          ] as const) {
            const wire = yield* makeWire((owner) => {
              if (owner.pathname.endsWith(lookupPath)) {
                return recorded(state);
              }
              return owner.pathname.endsWith(grantAction) ? answer() : undefined;
            });
            expect(yield* wire.send(grantAccess), `${name} after ${state}`).toMatchObject({ replayed, status });
          }
        }
      }).pipe(Effect.scoped),
    // It runs a whole edge for each of the refusals and recorded states, which outlasts the package's 2.5 s default when
    // the recursive `pnpm test:unit` runs every project at once.
    30_000,
  );

  it.live('marks a 504 the edge answers before it forwards, once the lookup found the change recorded', () =>
    Effect.gen(function* markedDeadline() {
      // Shell issues the registry's and the lookup's credential and nothing after: the forward never starts in time.
      const wire = yield* makeWire(
        (owner) => (owner.pathname.endsWith(lookupPath) ? recorded('COMMITTED') : undefined),
        { deadlineMillis: 300, delegationsBeforeHang: 2 },
      );
      const answered = yield* wire.send(grantAccess);
      expect(answered).toMatchObject({ replayed: 'true', status: 504 });
      // The repeat with the same key is the recovery, yet the answer carries no `retryable`.
      expect(decodeJson(answered.text)).toMatchObject({ code: 'ACTION_SERVICE_UNAVAILABLE' });
      expect(decodeJson(answered.text)).not.toHaveProperty('retryable');
      expect(wire.calls.map(({ pathname }) => pathname.split('/').pop())).toStrictEqual(['customer-change-commit']);
    }).pipe(Effect.scoped),
  );
});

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
const invitationLocation = `/commerce-storefront-api-api/storefront/v1/counterparties/${counterpartyId}/invitations/${invitationId}`;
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

describe('Counterparty invitation changes (frozen: T2-9, T2-10, T4-7)', () => {
  it.live(
    'answers 201 for a created invitation and 200 for a pending one, Location without the required scope query',
    () =>
      Effect.gen(function* createdInvitation() {
        for (const [outcome, status, etag] of [
          ['CREATED', 201, '"1"'],
          ['ALREADY_PENDING', 200, '"1"'],
        ] as const) {
          const wire = yield* makeWire(
            invitationOwners('/actions/create-counterparty-access-invitation', createdAnswer(outcome)),
          );
          const answered = yield* wire.send(createInvitation);
          expect(answered, outcome).toMatchObject({ etag, location: invitationLocation, replayed: null, status });
          // Following it is a read of the invitation, which requires `scope` (T2-10): the edge names no query.
          expect(answered.location, outcome).not.toContain('?');
        }
      }).pipe(Effect.scoped),
  );

  it.live(
    'answers the Location of a new delivery as the invitation, with the new revision, and never Idempotent-Replayed',
    () =>
      Effect.gen(function* delivered() {
        const wire = yield* makeWire(
          invitationOwners('/actions/resend-counterparty-access-invitation', createdAnswer('RESENT')),
        );
        const first = yield* wire.send(deliverInvitation);
        const repeat = yield* wire.send(deliverInvitation);
        expect(first).toMatchObject({ etag: '"1"', location: invitationLocation, replayed: null, status: 201 });
        expect(repeat).toMatchObject({ replayed: null, status: 201 });
      }).pipe(Effect.scoped),
  );

  it.live('answers 204 and never Idempotent-Replayed for a revoke, a repeat and an invitation already revoked', () =>
    Effect.gen(function* revoked() {
      for (const outcome of ['REVOKED', 'ALREADY_REVOKED']) {
        const wire = yield* makeWire(
          invitationOwners(
            '/actions/revoke-counterparty-access-invitation',
            json(200, { invitation: { revision: 4, state: 'REVOKED' }, outcome }),
          ),
        );
        const first = yield* wire.send(revokeInvitation);
        const repeat = yield* wire.send(revokeInvitation);
        expect(first, outcome).toMatchObject({ etag: null, replayed: null, status: 204, text: '' });
        expect(repeat, outcome).toStrictEqual(first);
      }
    }).pipe(Effect.scoped),
  );

  it.live('never marks a create as replayed, also when the owner answers the repeat with its saved reply', () =>
    Effect.gen(function* createdTwice() {
      const wire = yield* makeWire(
        invitationOwners('/actions/create-counterparty-access-invitation', createdAnswer('CREATED')),
      );
      const first = yield* wire.send(createInvitation);
      const repeat = yield* wire.send(createInvitation);
      expect(repeat).toStrictEqual(first);
      expect(repeat.replayed).toBeNull();
    }).pipe(Effect.scoped),
  );
});

const preferenceClear: Sent = {
  channel: 'B2C',
  headers: { 'idempotency-key': 'storefront intent #1', 'if-match': '"3"' },
  method: 'DELETE',
  path: `/retail-profiles/${profileId}/payment-term-preference`,
};
const heldTerms = (revision: number, preference: boolean) => {
  const terms = { _tag: 'CUSTOMER_PAYMENT_TERMS', currentEntitlements: [], state: { revision } };
  const currentPreference = {
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    paymentTermRef: { resourceId: invocationId },
  };
  return json(200, preference ? { ...terms, currentPreference } : terms);
};

describe('Retail payment term preference clear (frozen: T2-3, T2-9)', () => {
  it.live(
    'answers 204 without Idempotent-Replayed for a clear, and for a clear repeated once no preference is held',
    () =>
      Effect.gen(function* cleared() {
        const entitlementRead = '/reads/customer-payment-term-entitlement-read';
        const held = yield* makeWire((owner) => {
          if (owner.pathname.endsWith(entitlementRead)) {
            return heldTerms(3, true);
          }
          return owner.pathname.endsWith('/actions/change-retail-payment-term-preference')
            ? json(200, { changed: true, state: { preferences: [], revision: 4 } })
            : undefined;
        });
        expect(yield* held.send(preferenceClear)).toMatchObject({ replayed: null, status: 204, text: '' });
        // The repeat reads no preference any more, so the edge answers 204 itself and never asks the owner (T2-3).
        const repeated = yield* makeWire((owner) =>
          owner.pathname.endsWith(entitlementRead) ? heldTerms(4, false) : undefined,
        );
        expect(yield* repeated.send(preferenceClear)).toMatchObject({ replayed: null, status: 204, text: '' });
        expect(repeated.calls.map(({ pathname }) => pathname.split('/').pop())).toStrictEqual([
          'customer-payment-term-entitlement-read',
        ]);
      }).pipe(Effect.scoped),
  );
});
