import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import { StaffPreviewAuthorizeRequestSchema } from '@app/commerce-search-contracts/domain/preview';
import { NodeCrypto } from '@effect/platform-node';
import {
  CoreSearchProjectionStore,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { defineRelations } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, ConfigProvider, DateTime, Effect, Layer, Result, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { guestPreviewServices, runGuestPreview } from '../../api/preview-live.ts';
import type { PreviewQueryServices } from '../../api/preview-live.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { previewKeysLayer } from '../../api/preview-keys.ts';
import { issuePreviewAuthorization } from '../../src/query/preview-authorization.ts';
import { decodeFullSearch } from '../../src/query/request.ts';
import {
  CommerceSearchCapabilities,
  CommerceSearchCapabilitiesLive,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import type { DiscoveryContext } from '../../src/query/context.ts';
import { readPreviewProfile } from '../../src/query/slice-directory.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const fields = {
  authBindingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  authContextRef: 'unit:guest',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  legalEntityId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  principalId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  tenantId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  trustedStorefrontId: 'kitchen-shop',
} as const;
const verified = (
  authMethod: 'session' | 'api_key',
  appId = 'commerce-storefront-api',
  tenantId: string = fields.tenantId,
) =>
  trustVerifiedGatewayPrincipalContext({ ...fields, authMethod, tenantId }, 'a'.repeat(64), undefined, {
    appId,
    buildMarker: 'preview-test',
    principalId: fields.principalId,
  });
const calls = discoveryQueryCalls('commerce.search.api.guest-preview');
const unexpected = () => Effect.die('Unexpected query');
const execution = (profile: PreviewQueryServices['readPreviewProfile'] = unexpected) =>
  makeExecutionStandIn<PreviewQueryServices, typeof calls>(calls, {
    answers: {},
    operationAt: DateTime.makeUnsafe(0),
    services: () => ({
      configuration: {
        loadActive: unexpected,
        loadHead: unexpected,
        loadRetirements: unexpected,
        loadRevision: unexpected,
        loadSections: unexpected,
      },
      directory: { lookup: unexpected },
      readPreviewProfile: profile,
    }),
  });

const sliceId = '33333333-3333-4333-8333-333333333333';
const discovery: DiscoveryContext = {
  configurationGeneration: 1,
  guest: {
    channel: 'B2C',
    languageTag: 'cs',
    marketId: 'online-cz',
    sellingLegalEntityId: fields.legalEntityId,
    storefrontAppId: fields.trustedStorefrontId,
    tenantId: fields.tenantId,
  },
  lane: {
    analyzerIdentity: 'cs-text-v1',
    attributeRoleBindings: {},
    catalogBasis: {},
    classificationBasis: 'classifications-v1',
    coreActiveRevision: '1',
    coreInvalidationRevision: '0',
    coverageDigest: null,
    coverageSetId: null,
    laneId: '22222222-2222-4222-8222-222222222222',
    policyEpoch: '1',
    profileFingerprint: 'live',
    reclaimFailedAttempts: 0,
    reclaimFailure: null,
    reclaimRetryAt: null,
    reclamation: null,
    releaseDeadline: null,
    sealRevision: 1n,
    sliceBasisKey: null,
    sliceId,
    state: 'SERVING',
    successor: null,
    tenantId: fields.tenantId,
    validFrom: DateTime.makeUnsafe(0),
    validUntil: DateTime.makeUnsafe(2000),
  },
};
const withCapabilities = Effect.provideServiceEffect(
  CommerceSearchCapabilities,
  Layer.build(CommerceSearchCapabilitiesLive).pipe(Effect.map(Context.get(CommerceSearchCapabilities))),
);
const profileRead = Effect.fnUntraced(function* profileRead(rows: readonly unknown[][]) {
  yield* TestClock.setTime(1000);
  const scope = verified('api_key');
  const connection = testSqlConnection(() => Effect.succeed(rows));
  const db = yield* makeWithDefaults({ relations: defineRelations({}) }).pipe(
    Effect.provideContext(
      yield* Layer.build(scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer))),
    ),
  );
  const run = execution((input) => readPreviewProfile({ scope, select: db.select.bind(db) }, scope, input));
  const services = guestPreviewServices({ ...run, scope });
  const guest = services.context;
  const result = yield* guest.transaction((reads) => reads.readPreviewProfile(discovery)).pipe(Effect.result);
  expect(run.steps.map(({ kind }) => kind)).toEqual(['begin', 'end']);
  return result;
});

describe('Guest preview production composition', () => {
  it.effect(
    'rejects copied fields, sessions, foreign callers and mismatched targets before any owner or database work',
    () =>
      Effect.scopedWith((keyScope) =>
        Effect.gen(function* withPreviewKeys() {
          const previewServices = yield* Layer.buildWithScope(
            Layer.mergeAll(
              commerceSearchCapabilitiesLayer({
                ...commerceSearchCapabilityStates,
                'preview.guest-test-scope': { adapterRevision: 'test-v1', kind: 'installed' },
              }),
              EffectiveConfigurationCacheLive,
              NodeCrypto.layer,
              previewKeysLayer,
            ),
            keyScope,
          );
          return yield* Effect.gen(function* rejectForeign() {
            const run = execution();
            const staff = trustVerifiedGatewayPrincipalContext(
              { ...fields, authMethod: 'session', principalId: fields.authBindingId },
              'a'.repeat(64),
            );
            const decodeRequest = Schema.decodeUnknownEffect(StaffPreviewAuthorizeRequestSchema);
            const request = yield* decodeRequest({
              executionNonce: fields.authBindingId,
              intent: yield* decodeFullSearch({ languageTag: 'en', query: 'table' }),
              revisionId: fields.principalId,
              storefrontAppId: fields.trustedStorefrontId,
            });
            const receipt = yield* issuePreviewAuthorization(request, staff, false);
            const guest = verified('api_key');
            for (const [scope, target] of [
              [fields, request],
              [verified('session'), request],
              [verified('api_key', 'another-app'), request],
              [verified('api_key', undefined, fields.legalEntityId), request],
              [guest, yield* decodeRequest({ ...request, storefrontAppId: 'other-shop' })],
              [guest, yield* decodeRequest({ ...request, revisionId: fields.tenantId })],
            ] as const) {
              expect(yield* Effect.flip(runGuestPreview(target, receipt, { ...run, scope }))).toMatchObject({
                code: 'read_permission_denied',
              });
            }
            expect(run.steps).toEqual([]);
          }).pipe(
            Effect.provideService(GatewayAssertionRedemptionService, {
              consume: () => Effect.die('Unexpected receipt redemption'),
            }),
            Effect.provideContext(previewServices),
          );
        }),
      ).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            COMMERCE_SEARCH_PREVIEW_KEYS: JSON.stringify([{ id: 'test', key: 'A'.repeat(43) }]),
          }),
        ),
        Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore([])),
        Effect.provideService(DiscoveryReadStores, DiscoveryReadStores.of({ forLane: unexpected })),
      ),
  );
  it.effect('keeps the verified Guest owner calls and opens only its transaction', () =>
    Effect.gen(function* useGuest() {
      const run = execution();
      const scope = verified('api_key');
      const services = guestPreviewServices({ ...run, scope });
      const guest = services.context;
      expect(guest.scope).toBe(scope);
      expect(guest.call).toBe(run.call);
      expect(guest.transaction).toBe(run.transaction);
      yield* guest.transaction(() => Effect.void);
      expect(run.steps).toEqual([
        { kind: 'begin', sequence: 1 },
        { kind: 'end', sequence: 1 },
      ]);
    }).pipe(withCapabilities),
  );
  it.effect('fails closed when the serving pointer disappears or the planned layout is missing', () =>
    Effect.gen(function* missingLayout() {
      for (const rows of [[], [Array.from({ length: 10 }, () => null)]]) {
        const result = yield* profileRead(rows);
        expect(Result.isFailure(result) && result.failure).toMatchObject({ code: 'commerce_search_unavailable' });
      }
    }).pipe(withCapabilities),
  );
  it.effect('keeps the planned layout when the left join has no verified alternative', () =>
    Effect.gen(function* noCandidate() {
      const layout = { metricBindings: {}, metrics: [] };
      const result = yield* profileRead([[...Array.from({ length: 9 }, () => null), layout]]);
      expect(Result.getOrThrow(result)).toEqual({ candidates: [], metrics: [] });
    }).pipe(withCapabilities, withStandInDatabaseClock),
  );
  it.effect('returns only slim alternatives still valid before both exclusive deadlines', () =>
    Effect.gen(function* alternatives() {
      const row = (id: string, deadline: number | null, until: number) => [
        {},
        id,
        'draft',
        deadline === null ? null : new Date(deadline),
        sliceId,
        'VERIFIED',
        fields.tenantId,
        new Date(1000),
        new Date(until),
        { metricBindings: {}, metrics: [] },
      ];
      const result = yield* profileRead([
        row('expired', null, 1000),
        row('sealed', 1000, 2000),
        row('open', 1001, 2000),
      ]);
      expect(Result.getOrThrow(result)).toEqual({
        candidates: [
          {
            attributeRoleBindings: {},
            laneId: 'open',
            profileFingerprint: 'draft',
            releaseDeadline: DateTime.makeUnsafe(1001),
            sliceId,
            state: 'VERIFIED',
            tenantId: fields.tenantId,
            validFrom: DateTime.makeUnsafe(1000),
            validUntil: DateTime.makeUnsafe(2000),
          },
        ],
        metrics: [],
      });
    }).pipe(withCapabilities, withStandInDatabaseClock),
  );
});
