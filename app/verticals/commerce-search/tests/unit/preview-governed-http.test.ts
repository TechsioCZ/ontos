import { PreviewKeys } from '../../src/query/preview-authorization.ts';
import { previewKeysLayer } from '../../api/preview-keys.ts';
import {
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
  guestStorefrontDiscoveryContextOperation,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import {
  CoreSearchProjectionStore,
  defineTenantModuleEntrypoint,
  makeInMemoryCoreSearchProjectionStore,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  projectOntosModuleOperationContracts,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import {
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
} from '@app/core-runtime/auth/gateway-assertion-redemption';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  ActiveApplicationCompositionSnapshotSchema,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSource } from '@app/core-runtime/testing/application-composition-source';
import {
  makeModuleContractFixture,
  makePublishedApplicationCompositionSnapshotFixture,
} from '@app/core-runtime/testing/module-contract';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import {
  GATEWAY_ASSERTION_TTL_SECONDS,
  STOREFRONT_SEARCH_READ_USE,
  STOREFRONT_SEARCH_READ_TTL_SECONDS,
} from '@app/shared-contracts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { NodeCrypto } from '@effect/platform-node';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { ConfigProvider, Context, DateTime, Effect, Layer, Redacted, Ref, Schema } from 'effect';
import { Base64Url } from 'effect/encoding';
import { expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { guestPreviewReadApiLive } from '../../api/guest-preview-read-server.ts';
import { staffPreviewAuthorizeReadApiLive } from '../../api/staff-preview-authorize-read-server.ts';
import { commerceSearchApi } from '../../shared/api.ts';
import { guestPreviewOperation } from '@app/commerce-search-contracts/guest-preview';
import { staffPreviewAuthorizeOperation } from '../../shared/apis/staff-preview-authorize.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { commerceSearchCapabilitiesLayer, commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import { StorefrontFastPathMemoLive } from '../../src/query/fast-path.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { commerceSearchManifest } from '../../vertical.manifest.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const correlationId = id(3);
const storefrontAppId = 'kitchen-shop';
const issuer = 'https://shell.preview.test';
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const staff = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: id(4),
  authContextRef: 'better-auth-session:preview',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session',
  legalEntityId,
  principalId: id(5),
  tenantId,
});
const client = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: id(6),
  authContextRef: 'api-key:preview',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  legalEntityId,
  principalId: id(7),
  tenantId,
  trustedStorefrontId: storefrontAppId,
});
const edge = makeModuleContractFixture({ appId: 'commerce-storefront-api', moduleId: 'commerce.storefront-api' });
const search = makeModuleContractFixture({
  appId: 'commerce-search',
  buildMarker: ultramodernApiMarker.buildMarker,
  moduleId: commerceSearchManifest.module.id,
});
const operations = projectOntosModuleOperationContracts(commerceSearchManifest);
const { requirements } = commerceSearchManifest;
if (requirements === undefined) {
  throw new Error('Preview requires the Guest owner');
}
const providers = (
  [
    ['commerce-customer-context', guestDiscoveryOwner],
    ['assortment', 'commerce.assortment'],
    ['catalog', 'commerce.catalog'],
  ] as const
).map(([appId, moduleId]) => {
  const provider = makeModuleContractFixture({ appId, moduleId });
  const apiKey = `${moduleId}.current`;
  const targets = new Map(
    requirements.operations
      .filter((item) => item.provider.moduleId === moduleId)
      .map(({ provider: target }) => [target.entrypointKey, target]),
  );
  const operationContracts = [...targets.values()].map(({ entrypointKey, schemaVersion }) => ({
    apiKey,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey,
      moduleKey: moduleId,
      role: 'api',
    }),
    operationKey: entrypointKey,
    schemaVersion,
  }));
  return {
    ...provider,
    manifest: {
      ...provider.manifest,
      publicSurface: {
        ...provider.manifest.publicSurface,
        api: [{ key: apiKey, operationKeys: operationContracts.map((item) => item.operationKey) }],
        operationContracts,
      },
    },
  };
});
const receiverDeployment = { appId: 'shell-super-app', buildMarker: 'preview-shell' } as const;
const composition = makePublishedApplicationCompositionSnapshotFixture({
  contractInputs: [
    edge,
    ...providers,
    {
      ...search,
      manifest: {
        ...search.manifest,
        publicSurface: {
          ...search.manifest.publicSurface,
          api: operations.map(({ apiKey, operationKey }) => ({ key: apiKey, operationKeys: [operationKey] })),
          operationContracts: operations,
        },
        requirements,
      },
    },
  ],
  publishedShellRuntime: {
    document: json({
      contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
      coreCapabilities: requirements.coreCapabilities,
      deployment: receiverDeployment,
      schemaVersion: '2',
    }),
    receiverDeployment,
  },
  validityMs: 300_000,
});
const api = HttpApi.make('CommerceSearchApi')
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .add(commerceSearchApi.groups.staffPreviewAuthorize)
  .add(commerceSearchApi.groups.guestPreview);
const guestInput = { channel: 'B2C', languageTag: 'en', storefrontAppId, tenantId };
const basis = `v1:${'a'.repeat(64)}`;

it.live('binds a single staff grant to one exact storefront execution before admitting even a blank search', () =>
  Effect.scoped(
    Effect.gen(function* previewHttp() {
      const snapshot = yield* composition;
      const { revision } = snapshot.composition;
      const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
      const jwk = { ...(yield* Effect.promise(() => exportJWK(publicKey))), alg: 'EdDSA', kid: 'preview', use: 'sig' };
      const configuration = Layer.mergeAll(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            COMMERCE_SEARCH_PREVIEW_KEYS: json([{ id: 'current', key: Base64Url.encode(new Uint8Array(32).fill(17)) }]),
            ONTOS_GATEWAY_ISSUER: issuer,
            ONTOS_GATEWAY_PUBLIC_JWKS: json({ keys: [jwk] }),
          }),
        ),
        Layer.succeed(ActiveApplicationCompositionSource, {
          load: Effect.succeed(
            yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(snapshot),
          ),
        }),
      );
      const redeemed = yield* Ref.make<ReadonlySet<string>>(new Set());
      const receipts = yield* Ref.make<readonly string[]>([]);
      const ledger = Layer.succeed(GatewayAssertionRedemptionService, {
        consume: ({ audience, issuer: source, jti }) =>
          Effect.gen(function* consume() {
            if (source === 'commerce.search.guest-preview.v2') {
              expect(audience).toBe('commerce-search');
              yield* Ref.update(receipts, (items) => [...items, jti]);
            }
            const key = json([source, audience, jti]);
            const fresh = yield* Ref.modify(redeemed, (seen) =>
              seen.has(key) ? [false, seen] : [true, new Set([...seen, key])],
            );
            if (!fresh) {
              yield* new GatewayAssertionReplayError({ reason: 'Already redeemed' });
            }
          }),
      });
      const crypto = yield* Layer.build(NodeCrypto.layer);
      // Each harness models one registered gateway binding. Only the composition, signing keys and ledger are shared.
      const mount = Effect.fnUntraced(function* mount(
        principal: typeof staff,
        access: NonNullable<Parameters<typeof makeReadTestHarness>[0]['access']>,
        preview: 'installed' | 'not_installed' = 'installed',
      ) {
        const installed = preview === 'installed';
        const delegated = principal.authMethod === 'api_key';
        const harness = yield* makeReadTestHarness({
          access,
          applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
          compositionRevision: revision,
          executeOwnerQuery: () => Effect.die('Blank preview must not read Search storage'),
          expectedDeployment: ultramodernApiMarker,
          moduleCallRoute: {
            send: () =>
              Effect.succeed({
                _tag: 'Answered',
                encoded: {
                  context: {
                    ...guestInput,
                    evaluatedAt: DateTime.formatIso(snapshot.observedAt),
                    guestEvidence: {
                      evidenceRef: {
                        moduleId: guestDiscoveryOwner,
                        resourceId: basis,
                        resourceType: guestDiscoveryEvidenceType,
                        tenantId,
                      },
                      ownerModuleId: guestDiscoveryOwner,
                    },
                    marketId: 'online',
                    sellingLegalEntityId: legalEntityId,
                    subject: { kind: 'GUEST', subjectRef: basis },
                  },
                  outcome: 'ADMITTED',
                },
              }),
          },
          operationTime: DateTime.toDateUtc(snapshot.observedAt),
          ownerAuthorizationDecision: 'allowed',
          ownerRegistration: commerceSearchRegistration,
          scope: { ...principal, correlationId },
          selectedWorkloads: delegated ? ['commerce.storefront-client'] : [],
        }).pipe(Effect.provideContext(crypto));
        const services = Layer.mergeAll(
          harness.layer,
          installed
            ? previewKeysLayer
            : Layer.succeed(PreviewKeys, { open: Effect.die('Disabled preview must not load keys') }),
          ledger,
          NodeCrypto.layer,
          HttpServer.layerServices,
          EffectiveConfigurationCacheLive,
          StorefrontFastPathMemoLive,
          Layer.succeed(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore()),
          Layer.succeed(DiscoveryReadStores, { forLane: () => Effect.die('Unexpected preview lane') }),
          commerceSearchCapabilitiesLayer({
            ...commerceSearchCapabilityStates,
            'preview.guest-test-scope': installed
              ? { adapterRevision: 'test', kind: 'installed' }
              : { kind: 'not_installed' },
          }),
        );
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              HttpApiBuilder.layer(api).pipe(
                Layer.provide(Layer.mergeAll(staffPreviewAuthorizeReadApiLive, guestPreviewReadApiLive)),
                Layer.provideMerge(RequestSchemaProblemLive),
                Layer.provideMerge(ActionPrincipalVerifierLive),
                Layer.provideMerge(services),
                Layer.provideMerge(configuration),
              ),
              { disableLogger: true },
            ),
          ),
          (resource) => Effect.promise(() => resource.dispose()),
        );
        const post = Effect.fnUntraced(function* post(
          index: number,
          body: string,
          correlation = correlationId,
          readUse?: typeof STOREFRONT_SEARCH_READ_USE,
        ) {
          const issuedAt = DateTime.toEpochSeconds(snapshot.observedAt);
          const token = yield* Effect.promise(() =>
            new SignJWT({
              compositionRevision: revision,
              principal,
              readUse,
              targetBuildMarker: ultramodernApiMarker.buildMarker,
              ...(delegated ? { act: { ...edge.deployment, principalId: id(8) }, ver: 3 } : { ver: 2 }),
            })
              .setProtectedHeader({ alg: 'EdDSA', kid: jwk.kid, typ: 'JWT' })
              .setIssuer(issuer)
              .setAudience('commerce-search')
              .setSubject(principal.principalId)
              .setIssuedAt(issuedAt)
              .setExpirationTime(
                issuedAt + (readUse === undefined ? GATEWAY_ASSERTION_TTL_SECONDS : STOREFRONT_SEARCH_READ_TTL_SECONDS),
              )
              .setJti(id(index))
              .sign(privateKey),
          );
          const path = delegated ? '/reads/guest-preview' : '/reads/staff-preview-authorize';
          return yield* Effect.promise(() =>
            server.handler(
              new Request(`https://search.test${path}`, {
                body,
                headers: {
                  authorization: `Bearer ${token}`,
                  'content-type': 'application/json',
                  'x-correlation-id': correlation,
                },
                method: 'POST',
              }),
              Context.empty(),
            ),
          );
        });
        return { post, snapshot: harness.snapshot };
      });
      const request = yield* Schema.decodeUnknownEffect(staffPreviewAuthorizeOperation.request)({
        executionNonce: id(9),
        intent: { kind: 'full_search', languageTag: 'en', pageSize: 12, purpose: 'empty_query', query: ' ' },
        revisionId: id(10),
        storefrontAppId,
      });
      const body = yield* Schema.encodeEffect(Schema.fromJsonString(staffPreviewAuthorizeOperation.request))(request);
      const refused = yield* mount(staff, 'denied');
      expect((yield* refused.post(11, body)).status).toBe(403);
      expect(refused.snapshot().gateTransactions).toHaveLength(1);
      // Explain is the same governed read: without the preview grant it is refused exactly like a comparison.
      const explainBody = yield* Schema.encodeEffect(Schema.fromJsonString(staffPreviewAuthorizeOperation.request))({
        ...request,
        explain: {
          moduleId: 'commerce.catalog',
          resourceId: id(26),
          resourceType: 'commerce.catalog.product',
          tenantId,
        },
      });
      expect((yield* refused.post(25, explainBody)).status).toBe(403);
      expect(refused.snapshot().gateTransactions).toHaveLength(2);
      const disabled = yield* mount(staff, 'allowed', 'not_installed');
      expect((yield* disabled.post(22, body)).status).toBe(503);
      // The grant also asks the gate whether the staff member may manage the merchandising rules Explain would name:
      // a denial still issues the receipt (without the rules), an unanswered question issues none.
      const previewOnly = { 'commerce.search.preview.authorize': 'allowed' } as const;
      const withoutRules = yield* mount(staff, previewOnly);
      expect((yield* withoutRules.post(26, body)).status).toBe(200);
      const unanswered = yield* mount(staff, {
        ...previewOnly,
        'commerce.search.tenant-search-merchandising-draft.save': 'unavailable',
      });
      expect((yield* unanswered.post(27, body)).status).toBe(503);
      const authorizer = yield* mount(staff, 'allowed');
      expect((yield* authorizer.post(23, json({ ...request, legalEntityId }))).status).toBe(400);
      const issued = yield* authorizer.post(12, body);
      expect(issued.status).toBe(200);
      expect(authorizer.snapshot().routedCalls).toEqual([]);
      const wire = yield* Effect.promise(() => issued.text());
      const proof = yield* Schema.decodeEffect(Schema.fromJsonString(staffPreviewAuthorizeOperation.response))(wire);
      expect(Redacted.isRedacted(proof)).toBe(true);
      expect(Redacted.value(proof).startsWith('current.')).toBe(true);
      const encode = Schema.encodeEffect(Schema.fromJsonString(guestPreviewOperation.request));
      const payload = yield* encode({ proof, request });
      expect(payload.includes(wire)).toBe(true);
      const guest = yield* mount(client, 'allowed');
      expect(
        (yield* guest.post(24, json({ principalId: staff.principalId, proof: Redacted.value(proof), request }))).status,
      ).toBe(400);
      const other = yield* mount(
        yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({ ...client, legalEntityId: id(13) }),
        'allowed',
      );
      expect((yield* guest.post(21, payload, correlationId, STOREFRONT_SEARCH_READ_USE)).status).toBe(403);
      expect((yield* other.post(14, payload)).status).toBe(403);
      expect(other.snapshot().routedCalls).toEqual([]);
      expect(
        (yield* guest.post(17, yield* encode({ proof, request: { ...request, executionNonce: id(18) } }))).status,
      ).toBe(403);
      expect(guest.snapshot().routedCalls).toEqual([]);
      expect(yield* Ref.get(receipts)).toEqual([]);
      // The edge asks under a correlation id of its own: the receipt is sealed to the request, not to a correlation.
      const answer = yield* guest.post(19, payload, id(16));
      expect(answer.status).toBe(200);
      expect(yield* Effect.promise(() => answer.json())).toStrictEqual({ kind: 'empty_query' });
      const consumed = yield* Ref.get(receipts);
      expect(consumed).toHaveLength(1);
      // A fresh gateway assertion distinguishes proof replay from replay of the transport credential.
      expect((yield* guest.post(20, payload)).status).toBe(403);
      expect(yield* Ref.get(receipts)).toEqual([...consumed, ...consumed]);
      const { routedCalls } = guest.snapshot();
      expect(routedCalls).toHaveLength(1);
      expect(routedCalls[0]?.operation.provider).toEqual(guestStorefrontDiscoveryContextOperation.provider);
      expect(routedCalls[0]?.encodedInput).toStrictEqual(guestInput);
      expect(routedCalls[0]?.execution.scope).toMatchObject({ ...client, correlationId: id(16) });
    }),
  ),
);
