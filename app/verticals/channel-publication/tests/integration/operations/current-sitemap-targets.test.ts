import { NodeCrypto } from '@effect/platform-node';
import { CurrentSitemapTargetsResponseSchema } from '@app/channel-publication-contracts/current-sitemap-targets';
import type { CurrentSitemapTargetsRequest } from '@app/channel-publication-contracts/current-sitemap-targets';
import { ReadHandlerUnavailable, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { inertAccessEnforcementPorts } from '@app/core-runtime/testing/access-gate';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { StorefrontSiteAreaSchema } from '@app/storefront-url-contracts';
import type { StorefrontApplicationIdentity, StorefrontSiteArea } from '@app/storefront-url-contracts';
import { ConfigProvider, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { CreateTargetPayloadSchema } from '../../../shared/operator-contracts.ts';
import {
  currentSitemapTargetCalls,
  currentSitemapTargetsRead,
  runCurrentSitemapTargets,
} from '../../../src/api/current-sitemap-targets.read.ts';
import { PublicKeyPort } from '../../../src/operations/public-key.ts';
import { sitemapCandidates } from '../../../src/operations/target-reads.ts';
import { PUBLIC_BASE_URL_VARIABLE } from '../../../src/serving/public-address.ts';
import { act, newApplication, OPERATOR } from '../../support/acceptance-world.fixture.ts';
import { makeLifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import { operatorOwners, testPublicKeyOf } from '../../support/operator-owners.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import { standInDatabaseClock } from '../../support/trusted-clock.ts';

const base = 'https://publication.example/channel-publication-api';
const area = Schema.decodeUnknownSync(StorefrontSiteAreaSchema);
const old = area({ host: 'shop.example', pathPrefix: '/shop' });
const moved = area({ host: 'next.example', pathPrefix: '/shop' });
const renamed = area({ host: 'next.example', pathPrefix: '/store' });
const neighbour = area({ host: 'next.example', pathPrefix: '/shopping' });
const withoutTarget = { evidence: { resultCount: 0 }, result: { _tag: 'NO_TARGET' } };
type Application = Effect.Success<typeof newApplication>;
/** What the Registry answers for an application that is not current. Only an outage and stale evidence leave it open. */
const otherOutcomes = {
  missing: { outcome: 'NOT_FOUND', reason: 'no such application' },
  outage: { outcome: 'UNAVAILABLE', reason: 'the Registry did not answer', retryable: true },
  'outside-validity': { outcome: 'UNVERIFIABLE', reason: 'no revision applies at this instant' },
  retired: { lifecycle: 'RETIRED', outcome: 'NOT_CURRENT', ownerRevision: 'registry:1', reason: 'retired' },
  stale: {
    observedAt: '2026-11-30T00:00:00.000Z',
    outcome: 'STALE',
    ownerRevision: 'registry:1',
    reason: 'old evidence',
  },
} as const;
interface Lookup {
  readonly admission?: Option.Option<boolean>;
  readonly application: Application;
  readonly areas: readonly StorefrontSiteArea[];
  readonly caller?: string;
  readonly channel?: 'B2B' | 'B2C';
  readonly host: StorefrontSiteArea['host'];
  readonly outcome?: keyof typeof otherOutcomes;
  readonly registry?: 'down' | 'foreign' | 'not-public' | 'not-indexable' | 'host-released' | 'revised';
  readonly tenantId: string;
}

const operationAt = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
const scopeOf = Effect.fnUntraced(function* scopeOf({
  application,
  caller,
  tenantId,
}: Pick<Lookup, 'application' | 'caller' | 'tenantId'>) {
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId: yield* uuid,
    authContextRef: 'sitemap-client',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    legalEntityId: yield* uuid,
    principalId: yield* uuid,
    tenantId,
    trustedStorefrontId: application.storefrontAppId,
    trustedStorefrontResourceId: application.storefrontApplicationId,
  });
  const trusted = trustVerifiedGatewayPrincipalContext(principal, 'c'.repeat(64), undefined, {
    appId: caller ?? 'commerce-storefront-api',
    buildMarker: 'sitemap-test',
    principalId: yield* uuid,
  });
  return preserveSystemPrincipalContextTrust(trusted, { ...trusted, correlationId: yield* uuid });
});

const accessScenario = Effect.gen(function* access() {
  const owner = { application: yield* newApplication, tenantId: yield* uuid };
  const { candidates, check, decisionLog, intent } = inertAccessEnforcementPorts();
  const { descriptor } = currentSitemapTargetsRead;
  const decide = Effect.fnUntraced(function* decide(caller: string, keys: readonly string[]) {
    const scope = yield* scopeOf({ ...owner, caller });
    const company = yield* Schema.decodeUnknownEffect(LegalEntityIdSchema)(scope.legalEntityId);
    const gate = makeAccessDecisionService({
      authorityFor: (requestScope) => ({
        ...intent.authorityFor(requestScope),
        readCompanyOwnership: ({ legalEntityId, tenantId }) =>
          Effect.succeed(tenantId === owner.tenantId && legalEntityId === company),
      }),
      check,
      decisionLog,
      legalEntities: candidates,
      principalKinds: { readKind: () => Effect.succeed(Option.some('integration')) },
      workloadBindings: {
        readWorkloadAuthority: () =>
          Effect.succeed({ activeCompanyIds: new Set([company]), workloadKeys: new Set(keys) }),
      },
    });
    const decision = yield* gate.decide({
      carrier: descriptor,
      legalEntityScope: descriptor.legalEntityScope,
      now: DateTime.toDateUtc(operationAt),
      scope,
    });
    return decision.outcome;
  });
  const client = ['commerce.storefront-client'];
  expect(yield* decide('commerce-storefront-api', client)).toBe('ALLOWED');
  expect(yield* decide('assortment', client)).toBe('DENIED');
  expect(yield* decide('commerce-storefront-api', [])).toBe('DENIED');
  expect(yield* decide('commerce-storefront-api', ['commerce.storefront-registry.address-reader'])).toBe('DENIED');
});

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect('Core admits only the storefront edge relaying its enrolled workload', () => accessScenario);
});

// Real targets and tenant transactions. The SDK stand-in supplies Core's workload decision and Registry answers.
const lookup = Effect.fnUntraced(function* lookup(world: LifecycleWorld, input: Lookup) {
  const { application, areas, channel = 'B2C', host, outcome, registry, tenantId } = input;
  const scope = yield* scopeOf(input);
  let applicationReads = 0;
  const standIn = makeExecutionStandIn(currentSitemapTargetCalls, {
    answers: {
      addresses: (request) =>
        Effect.succeed({
          _tag: 'Ok',
          value:
            registry === 'down'
              ? { _tag: 'UNAVAILABLE' }
              : {
                  _tag: 'PROFILE',
                  application: request.application,
                  hosts: registry === 'host-released' ? [] : [host],
                  profileRevision: 1,
                  revision: 1,
                  routing: { indexable: registry !== 'not-indexable', languages: [] },
                  siteScopes: areas,
                },
        }),
      application: (request) => {
        applicationReads += 1;
        if (outcome !== undefined) {
          return Effect.succeed({ _tag: 'Ok', value: { ...request, ...otherOutcomes[outcome] } });
        }
        return Effect.succeed({
          _tag: 'Ok',
          value: {
            ...request,
            allowedChannels: [channel],
            allowedOrigins: [],
            effectiveInterval: { effectiveFrom: request.effectiveAt },
            lifecycle: 'ACTIVE',
            observedAt: request.effectiveAt,
            outcome: 'CURRENT',
            ownerRevision: registry === 'revised' && applicationReads > 1 ? 'registry:2' : 'registry:1',
            publicPublicationChannels: registry === 'not-public' ? [] : [channel],
            storefrontApplicationId: registry === 'foreign' ? scope.principalId : application.storefrontApplicationId,
          },
        });
      },
    },
    operationAt,
    services: () => ({
      admission: input.admission ?? Option.some(true),
      candidates: (identity: StorefrontApplicationIdentity, request: CurrentSitemapTargetsRequest) =>
        world.inTenant(tenantId, (tx) => sitemapCandidates(tx, identity, request)).pipe(Effect.orDie),
    }),
  });
  const { evidence, result } = yield* runCurrentSitemapTargets({ channel, host }, { ...standIn, scope });
  return { evidence, result: yield* Schema.encodeEffect(CurrentSitemapTargetsResponseSchema)(result) };
});

it.layer(
  Layer.merge(
    Layer.mergeAll(
      Digest.layerWebCrypto,
      NodeCrypto.layer,
      operatorOwners,
      ConfigProvider.layer(ConfigProvider.fromUnknown({ [PUBLIC_BASE_URL_VARIABLE]: base })),
    ),
    standInDatabaseClock,
  ),
  { excludeTestServices: true },
)((suite) => {
  suite.effect(
    'rechecks host and exact prefix on every lookup, including before the first revision',
    () =>
      Effect.gen(function* currentSitemapTargets() {
        const world = yield* makeLifecycleWorld;
        const owner = { application: yield* newApplication, tenantId: yield* uuid };
        const prepare = Effect.fnUntraced(function* prepare(siteArea: StorefrontSiteArea) {
          const payload = yield* Schema.decodeUnknownEffect(CreateTargetPayloadSchema)({
            context: {
              _tag: 'SitemapContext',
              application: owner.application,
              audience: 'PUBLIC',
              channel: 'B2C',
              siteArea,
            },
          });
          const { targetId } = yield* act(world, owner.tenantId, (operations, collector) =>
            operations.createTarget({ collector, payload, principalId: OPERATOR }),
          );
          return testPublicKeyOf(owner.tenantId, targetId);
        });
        const first = yield* prepare(old);
        const second = yield* prepare(moved);
        const third = yield* prepare(renamed);
        const other = yield* prepare(neighbour);
        const initial = { ...owner, areas: [old], host: old.host };
        const document = (key: typeof first, scope: StorefrontSiteArea) => ({
          documentUrl: `${base}/channel-publication/public/${key}`,
          pathPrefix: scope.pathPrefix,
        });
        const read = (input: Lookup) => lookup(world, input);
        expect(yield* read(initial)).toEqual({
          evidence: { resultCount: 1 },
          result: {
            _tag: 'CURRENT',
            application: { ...owner.application, tenantId: owner.tenantId },
            channel: 'B2C',
            host: old.host,
            targets: [document(first, old)],
          },
        });
        // The old rows remain active throughout. Only the current Registry answer changes.
        const hostMove = { ...owner, areas: [moved, neighbour], host: moved.host };
        expect(yield* read({ ...hostMove, host: old.host })).toEqual(withoutTarget);
        expect(yield* read({ ...initial, registry: 'host-released' })).toEqual(withoutTarget);
        expect((yield* read(hostMove)).result).toMatchObject({
          targets: [document(second, moved), document(other, neighbour)],
        });
        const prefixMove = { ...hostMove, areas: [renamed, neighbour] };
        expect((yield* read(prefixMove)).result).toMatchObject({
          targets: [document(other, neighbour), document(third, renamed)],
        });
        expect((yield* read({ ...hostMove, areas: [neighbour] })).result).toMatchObject({
          targets: [document(other, neighbour)],
        });

        expect(yield* read({ ...initial, tenantId: yield* uuid })).toEqual(withoutTarget);
        expect(yield* read({ ...initial, application: yield* newApplication })).toEqual(withoutTarget);
        expect(
          yield* read({ ...initial, application: { ...owner.application, storefrontAppId: 'other-shop' } }),
        ).toEqual(withoutTarget);
        expect(yield* read({ ...initial, channel: 'B2B' })).toEqual(withoutTarget);
        for (const registry of ['not-public', 'not-indexable'] as const) {
          expect(yield* read({ ...initial, registry }), registry).toEqual(withoutTarget);
        }
        for (const outcome of ['missing', 'retired', 'outside-validity'] as const) {
          expect(yield* read({ ...initial, outcome }), outcome).toEqual(withoutTarget);
        }

        for (const input of [
          { ...initial, caller: 'assortment' },
          { ...initial, admission: Option.some(false) },
        ]) {
          expect(yield* Effect.flip(read(input))).toMatchObject({ code: 'read_permission_denied' });
        }
        const unavailable = { code: 'read_handler_unavailable' };
        for (const cause of [
          { registry: 'down' },
          { registry: 'foreign' },
          { registry: 'revised' },
          { outcome: 'outage' },
          { outcome: 'stale' },
        ] as const) {
          const refused = yield* read({ ...initial, ...cause }).pipe(
            Effect.match({ onFailure: Schema.is(ReadHandlerUnavailable), onSuccess: () => false }),
          );
          expect(refused, JSON.stringify(cause)).toBe(true);
        }
        expect(yield* Effect.flip(read({ ...initial, admission: Option.none() }))).toMatchObject(unavailable);
        expect(
          yield* read(initial).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
            Effect.flip,
          ),
        ).toMatchObject(unavailable);
        for (const key of [Option.none<typeof first>(), Option.some(first)]) {
          expect(
            yield* read(hostMove).pipe(
              Effect.provideService(PublicKeyPort, { keyFor: () => Effect.succeed(key) }),
              Effect.flip,
            ),
          ).toMatchObject(unavailable);
        }
      }),
    60_000,
  );
});
