import type { StorefrontAddressesResponseSchema } from '@app/storefront-url-contracts/storefront-addresses';
import { OpaqueCursorSchema } from '../../../src/ports/outcomes.ts';
import type { OpaqueCursor } from '../../../src/ports/outcomes.ts';
import { PublicationTenantIdSchema, SiteHostSchema, SitePathPrefixSchema } from '../../../src/domain/identifiers.ts';
import { SiteScopesPort, askOfferAddress } from '../../../src/ports/site-scopes.ts';
import { sellingScopeOf } from '../../../src/domain/context.ts';
import { OfferSelectionSchema } from '../../../src/domain/items.ts';
import type { ResolveCommerceMarketResponseSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime/outbox/worker';
import { GatewayDelegationSourceError } from '@app/shared-contracts/gateway-context-server';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Context, Layer, Effect, Option, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { OwnerReadAuthority } from '../../../src/owners/authority.ts';
import type { OwnerCallAcquirer } from '../../../src/owners/clients.ts';
import {
  registryAddressChangesWith,
  registrySiteScopesPortWith,
  storefrontContextPortWith,
} from '../../../src/owners/storefront/storefront-context.ts';
import { StorefrontContextPort } from '../../../src/ports/storefront-context.ts';
import { feedContext, legalEntity } from '../domain/fixtures.ts';
import { expectTagged } from '../../support/tagged.ts';
import { withStandInDatabaseClock } from '../../support/trusted-clock.ts';
/*
 * What the Storefront Registry and Market Catalog answers confirm (#1720, #1722). Every answer is encoded by the
 * owner's own schema. The same adapter runs against the real Reads in
 * `scripts/integration/channel-publication-owner-admission.test.mts`.
 */

const id = (digit: number) =>
  `${String(digit).repeat(8)}-${String(digit).repeat(4)}-4${String(digit).repeat(3)}-8${String(digit).repeat(3)}-${String(digit).repeat(12)}`;
const tenantId = id(6);
const PROFILE_POSITION_UNUSABLE = 'The Registry did not return a usable profile position';
const at = '2026-12-13T10:00:00.000Z';
const { application, channel, commercial } = feedContext();

const delivery: OutboxWorkerHandlerContext = {
  attemptNumber: 1,
  claimId: id(1),
  compositionRevision: 'composition',
  deliveryId: id(2),
  domainEventId: id(3),
  messageId: id(4),
  producerModuleKey: 'commerce.channel-publication',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'commerce.channel-publication.refresh-admitted.v1',
  workerKey: 'commerce.channel-publication.build-revision',
};

type RegistryAnswer = typeof CurrentStorefrontApplicationResponseSchema.Encoded;
type MarketAnswer = typeof ResolveCommerceMarketResponseSchema.Encoded;

const identity = {
  effectiveAt: at,
  requestedChannel: channel,
  storefrontAppId: application.storefrontAppId,
  tenantId,
};
type CurrentAnswer = Extract<RegistryAnswer, { readonly outcome: 'CURRENT' }>;
type CurrentOverride = Partial<CurrentAnswer>;

/** A current application that states no public publication. */
const unpublished = (override: CurrentOverride = {}): CurrentAnswer => ({
  ...identity,
  allowedChannels: ['B2C', 'B2B'],
  allowedOrigins: [],
  effectiveInterval: { effectiveFrom: '2026-01-01T00:00:00.000Z' },
  lifecycle: 'ACTIVE',
  observedAt: at,
  outcome: 'CURRENT',
  ownerRevision: 'storefront-application:1',
  storefrontApplicationId: application.storefrontApplicationId,
  ...override,
});
const current = (override: CurrentOverride = {}) => unpublished({ publicPublicationChannels: ['B2C'], ...override });
/** A current application the Registry does not name. */
const unnamed = () => {
  const { storefrontApplicationId: _identity, ...answer } = current();
  return answer;
};

const marketRef = (resourceId: string) => ({
  moduleId: 'commerce.market-catalog' as const,
  resourceId,
  resourceType: 'commerce.market-catalog.market' as const,
  tenantId,
});
const revisionRef = {
  moduleId: 'commerce.market-catalog' as const,
  resourceId: 'revision-1',
  resourceType: 'commerce.market-catalog.market-definition-revision' as const,
  tenantId,
};
const resolved = (sellingLegalEntityId: string): MarketAnswer => ({
  associationRevision: 2,
  completenessEvidence: {
    observedAt: at,
    ownerRevision: 'markets:1',
    scope: { kind: 'EXACT_PREDICATE', predicateRef: 'market-resolution' },
  },
  effectiveAt: at,
  evaluatedAt: at,
  marketDefinitionRevisionRef: revisionRef,
  outcome: 'MARKET_RESOLVED',
  selectedTuple: {
    associationRef: {
      moduleId: 'commerce.market-catalog',
      resourceId: 'association-1',
      resourceType: 'commerce.market-catalog.storefront-association',
      tenantId,
    },
    associationRevision: 2,
    channel,
    marketDefinitionRevisionRef: revisionRef,
    marketRef: marketRef(commercial.marketId),
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: sellingLegalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
    supportedLocales: ['cs'],
  },
  selectionSource: 'EXPLICIT',
});

/** Owners that answer with the given bodies in order, the last repeating; the delegation of each call is recorded. */
const owners = (...bodies: readonly unknown[]) => {
  const delegated: Parameters<OwnerCallAcquirer>[0][] = [];
  const acquire: OwnerCallAcquirer = (request) =>
    Effect.sync(() => {
      delegated.push(request);
      return {
        apiBaseUrl: 'https://owner.test/api',
        authorization: 'Bearer test' as const,
        compositionRevision: 'composition',
        expiresAt: 0,
      };
    });
  let answered = 0;
  const fetch: typeof globalThis.fetch = () => {
    answered += 1;
    return Promise.resolve(Response.json(bodies[Math.min(answered, bodies.length) - 1]));
  };
  return { acquire, delegated, fetch };
};

/** Registry answers, each of which the owner's schema accepts. */
const registry = (...answers: readonly RegistryAnswer[]) => {
  for (const answer of answers) {
    Schema.decodeUnknownSync(CurrentStorefrontApplicationResponseSchema)(answer);
  }
  return owners(...answers);
};

const ask = <A>(
  world: ReturnType<typeof owners>,
  question: (port: (typeof StorefrontContextPort)['Service']) => Effect.Effect<A>,
  acquire: OwnerCallAcquirer = world.acquire,
) =>
  Layer.build(storefrontContextPortWith(acquire)).pipe(
    Effect.map(Context.get(StorefrontContextPort)),
    Effect.flatMap(question),
    Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery' as const, context: delivery })),
    Effect.provideService(FetchHttpClient.Fetch, world.fetch),
  );

describe('Storefront context confirmations (#1720, #1722)', () => {
  it.effect('confirms the public audience only for a Channel the Registry states as published to anyone', () =>
    Effect.gen(function* publicAudience() {
      const published = yield* ask(registry(current()), (port) => port.confirmAudience(application, channel));
      expectTagged(published, 'Usable');
      expect(published).toMatchObject({ value: { dimension: 'AUDIENCE', verifiedValue: 'PUBLIC' } });
      for (const publicPublicationChannels of [[], ['B2B']] as const) {
        const unstated = yield* ask(registry(current({ publicPublicationChannels })), (port) =>
          port.confirmAudience(application, channel),
        );
        expectTagged(unstated, 'Absent', { reason: 'NOT_PUBLIC' });
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('confirms nothing from an answer about another application or another request', () =>
    Effect.gen(function* otherAnswer() {
      const cases = [
        [current({ storefrontApplicationId: id(9) }), 'OwnerRefused', 'SCOPE_MISMATCH'],
        [unnamed(), 'Unverifiable', 'INDETERMINATE'],
        [current({ tenantId: id(9) }), 'Unverifiable', 'OWNER_CONFLICT'],
        [current({ storefrontAppId: 'shop-sk' }), 'Unverifiable', 'OWNER_CONFLICT'],
      ] as const;
      for (const [answer, tag, reason] of cases) {
        const outcome = yield* ask(owners(answer), (port) => port.confirmChannel(application, channel));
        expectTagged(outcome, tag, { reason });
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('asks the other Channel for the application when the first one is refused', () =>
    Effect.gen(function* otherChannel() {
      const world = registry(
        {
          ...identity,
          allowedChannels: ['B2B'],
          outcome: 'CHANNEL_NOT_ALLOWED',
          ownerRevision: 'storefront-application:1',
          reason: 'not allowed',
        },
        unpublished({ allowedChannels: ['B2B'], requestedChannel: 'B2B' }),
      );
      const outcome = yield* ask(world, (port) => port.confirmApplication(application));
      expectTagged(outcome, 'Usable');
      expect(outcome).toMatchObject({ value: { dimension: 'STOREFRONT_APPLICATION' } });
      expect(world.delegated).toHaveLength(2);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('confirms the commercial scope asked inside its selling company, and no other scope', () =>
    Effect.gen(function* commercialScope() {
      const world = owners(resolved(legalEntity));
      const confirmed = yield* ask(world, (port) => port.confirmCommercialScope(application, channel, commercial));
      expectTagged(confirmed, 'Usable');
      expect(confirmed).toMatchObject({ value: { dimension: 'COMMERCIAL_SCOPE' } });
      expect(world.delegated).toMatchObject([{ legalEntityScope: 'subject', subject: { legalEntityId: legalEntity } }]);
      const other = yield* ask(owners(resolved(id(9))), (port) =>
        port.confirmCommercialScope(application, channel, commercial),
      );
      expectTagged(other, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
      const inactive = yield* ask(
        owners({ outcome: 'MARKET_NOT_ACTIVE', reason: 'the Market is not active' }),
        (port) => port.confirmCommercialScope(application, channel, commercial),
      );
      expectTagged(inactive, 'Absent', { reason: 'NOT_ELIGIBLE' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('states why no owner answered, and asks nobody without a caller', () =>
    Effect.gen(function* unanswered() {
      const world = registry(current());
      const refused = yield* ask(
        world,
        (port) => port.confirmChannel(application, channel),
        () => Effect.fail(new GatewayDelegationSourceError({ reason: 'no delegation' })),
      );
      expectTagged(refused, 'Unverifiable', { reason: 'NOT_ADMITTED' });
      const unreachable = yield* ask({ ...world, fetch: () => Promise.reject(new TypeError('unreachable')) }, (port) =>
        port.confirmChannel(application, channel),
      );
      expectTagged(unreachable, 'Unverifiable', { reason: 'OWNER_UNAVAILABLE' });
      const unattributed = yield* Layer.build(storefrontContextPortWith(world.acquire)).pipe(
        Effect.map(Context.get(StorefrontContextPort)),
        Effect.flatMap((port) => port.confirmChannel(application, channel)),
      );
      expectTagged(unattributed, 'Unverifiable', { reason: 'NOT_ADMITTED' });
      expect(world.delegated).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );
});

const addressProfile = (
  overrides: Partial<Extract<typeof StorefrontAddressesResponseSchema.Encoded, { readonly _tag: 'PROFILE' }>> = {},
) => ({
  _tag: 'PROFILE',
  application: { ...application, tenantId },
  hosts: ['shop.test'],
  profileRevision: 1,
  revision: 1,
  routing: {
    indexable: true,
    languages: [
      {
        catalogLocale: feedContext().language,
        enabled: true,
        language: feedContext().language,
        namespaces: { content: 'pages', product: 'products', productCategory: 'categories' },
        preferredHost: 'shop.test',
      },
    ],
  },
  siteScopes: [{ host: 'shop.test', pathPrefix: '/' }],
  ...overrides,
});
const askAddresses = <A>(
  world: ReturnType<typeof owners>,
  question: (port: typeof SiteScopesPort.Service) => Effect.Effect<A>,
) =>
  Layer.build(registrySiteScopesPortWith(world.acquire)).pipe(
    Effect.map(Context.get(SiteScopesPort)),
    Effect.flatMap(question),
    Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery' as const, context: delivery })),
    Effect.provideService(FetchHttpClient.Fetch, world.fetch),
  );

/** The one reference both confirmations of a build compare: a sitemap's site scope and a feed's language. */
const referenceAt = (profileRevision: number, revision: number) =>
  askAddresses(owners(addressProfile({ profileRevision, revision })), (port) =>
    Effect.all([
      port.siteScopes(application, channel),
      port.confirmLanguage(application, feedContext().language, channel),
    ]),
  ).pipe(
    Effect.map((answers) => {
      const stated = answers.map((answer) =>
        Predicate.isTagged(answer, 'Usable') ? answer.evidence.reference : answer._tag,
      );
      expect(new Set(stated).size).toBe(1);
      return stated.join(' ');
    }),
  );

describe('Registry address adapter', () => {
  it.effect('states another arrangement of addresses when only the profile changed', () =>
    Effect.gen(function* registryAdapterCase() {
      const first = yield* referenceAt(1, 1);
      expect(yield* referenceAt(1, 1)).toBe(first);
      expect(yield* referenceAt(2, 1)).not.toBe(first);
      expect(yield* referenceAt(1, 2)).not.toBe(first);
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('confirms only configured languages and site scopes', () =>
    Effect.gen(function* registryAdapterCase() {
      const confirmed = yield* askAddresses(owners(addressProfile()), (port) =>
        port.confirmLanguage(application, feedContext().language, channel),
      );
      expectTagged(confirmed, 'Usable');
      const foreign = yield* askAddresses(owners(addressProfile()), (port) =>
        port.confirmSiteScope(
          application,
          { host: SiteHostSchema.make('other.test'), pathPrefix: SitePathPrefixSchema.make('/') },
          channel,
        ),
      );
      expectTagged(foreign, 'Absent');
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('refuses a profile for another application', () =>
    Effect.gen(function* registryAdapterCase() {
      const answer = yield* askAddresses(
        owners(addressProfile({ application: { ...application, storefrontApplicationId: id(9), tenantId } })),
        (port) => port.siteScopes(application, channel),
      );
      expectTagged(answer, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
    }),
  );
  it.effect('keeps confirmed zero distinct from a concurrent inventory change', () =>
    Effect.gen(function* registryAdapterCase() {
      const area = {
        channel,
        host: SiteHostSchema.make('shop.test'),
        languages: [feedContext().language] as const,
        pathPrefix: SitePathPrefixSchema.make('/'),
      };
      const empty = { _tag: 'COMPLETE', addresses: [], revision: 1 };
      const complete = yield* askAddresses(owners(addressProfile(), empty, addressProfile()), (port) =>
        port.addressInventory(application, area),
      );
      expectTagged(complete, 'FinalPage');
      expect(complete).toMatchObject({ completeness: { _tag: 'SetComplete' }, items: [] });
      const changed = yield* askAddresses(owners(addressProfile(), empty, addressProfile({ revision: 2 })), (port) =>
        port.addressInventory(application, area),
      );
      expectTagged(changed, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('rejects a profile change between inventory pages before certifying completeness', () =>
    Effect.gen(function* registryAdapterCase() {
      const area = {
        channel,
        host: SiteHostSchema.make('shop.test'),
        languages: [feedContext().language] as const,
        pathPrefix: SitePathPrefixSchema.make('/'),
      };
      const first = yield* askAddresses(
        owners(
          addressProfile(),
          {
            _tag: 'PAGE',
            addresses: [],
            cursor: {
              after: '/page',
              application: { ...application, tenantId },
              area: { host: 'shop.test', pathPrefix: '/' },
              hostRevision: 1,
              profileRevision: 1,
              revision: 1,
            },
            revision: 1,
          },
          addressProfile(),
        ),
        (port) => port.addressInventory(application, area),
      );
      expectTagged(first, 'MorePages');
      if (!Predicate.isTagged(first, 'MorePages')) {
        yield* Effect.die('Expected an inventory continuation');
        return;
      }
      const changed = yield* askAddresses(owners(addressProfile({ profileRevision: 2 })), (port) =>
        port.addressInventory(application, area, first.next),
      );
      expectTagged(changed, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('refuses exact offer addresses without delegating a product lookup (#2386)', () =>
    Effect.gen(function* offerAddressFailsClosed() {
      const world = owners();
      for (const quantity of [
        { amount: '1', unit: 'piece' },
        { amount: '5', unit: 'piece' },
        { amount: '1', unit: 'pack' },
      ]) {
        const selection = yield* Schema.decodeUnknownEffect(OfferSelectionSchema)({
          productId: id(7),
          quantity,
          variantId: id(8),
        });
        const answer = yield* askAddresses(world, (port) =>
          askOfferAddress({ scope: sellingScopeOf(feedContext()), selection }, feedContext().language).pipe(
            Effect.provideService(SiteScopesPort, port),
          ),
        );
        expectTagged(answer, 'Unverifiable', { reason: 'CAPABILITY_MISSING' });
      }
      expect(world.delegated).toEqual([]);
    }),
  );
  it.effect('does not turn a dependency failure into an empty inventory', () =>
    Effect.gen(function* registryAdapterCase() {
      const answer = yield* askAddresses(owners({ _tag: 'UNAVAILABLE' }), (port) =>
        port.siteScopes(application, channel),
      );
      expectTagged(answer, 'Unverifiable', { reason: 'OWNER_UNAVAILABLE' });
    }),
  );
});

it.effect('refuses another Tenant even when the application identifiers match', () =>
  Effect.gen(function* registryAdapterCase() {
    const answer = yield* askAddresses(
      owners(addressProfile({ application: { ...application, tenantId: id(9) } })),
      (port) => port.siteScopes(application, channel),
    );
    expectTagged(answer, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
  }),
);

it.effect('resolves a canonical only at a stable current profile', () =>
  Effect.gen(function* registryAdapterCase() {
    const found = {
      _tag: 'FOUND',
      address: {
        disposition: 'CANONICAL',
        host: 'shop.test',
        language: feedContext().language,
        path: '/',
        revision: 1,
        target: { kind: 'HOMEPAGE' },
      },
      revision: 1,
    };
    const usable = yield* askAddresses(owners(addressProfile(), found, addressProfile()), (port) =>
      port.canonicalAddress(application, { _tag: 'HomepageRoute' }, feedContext().language, channel),
    );
    expectTagged(usable, 'Usable');
    expect(usable).toMatchObject({ value: { url: 'https://shop.test/' } });
    const changed = yield* askAddresses(
      owners(addressProfile(), found, addressProfile({ profileRevision: 2 })),
      (port) => port.canonicalAddress(application, { _tag: 'HomepageRoute' }, feedContext().language, channel),
    );
    expectTagged(changed, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
    const unknownAtAnotherRevision = yield* askAddresses(
      owners(addressProfile(), { _tag: 'UNKNOWN', revision: 2 }),
      (port) => port.canonicalAddress(application, { _tag: 'HomepageRoute' }, feedContext().language, channel),
    );
    expectTagged(unknownAtAnotherRevision, 'Unverifiable', { reason: 'OWNER_CONFLICT' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('polls Registry revisions without treating silence or a foreign cursor as proof', () =>
  Effect.gen(function* registryAdapterCase() {
    const read = {
      application,
      channel,
      owner: 'STOREFRONT_ADDRESSES' as const,
      scope: 'STOREFRONT' as const,
      tenantId: PublicationTenantIdSchema.make(tenantId),
    };
    const poll = (world: ReturnType<typeof owners>, position?: OpaqueCursor) =>
      registryAddressChangesWith(world.acquire)(read, position).pipe(
        Effect.provideService(OwnerReadAuthority, Option.some({ _tag: 'Delivery' as const, context: delivery })),
        Effect.provideService(FetchHttpClient.Fetch, world.fetch),
      );
    const first = yield* poll(owners(addressProfile()));
    expectTagged(first, 'Usable');
    if (!Predicate.isTagged(first, 'Usable')) {
      yield* Effect.die(PROFILE_POSITION_UNUSABLE);
      return;
    }
    expect(first.value.signals).toHaveLength(1);
    for (const signal of first.value.signals) {
      expectTagged(signal.scope, 'ChangedApplication');
    }
    const unchanged = yield* poll(owners(addressProfile()), first.value.resume);
    expectTagged(unchanged, 'Usable');
    if (!Predicate.isTagged(unchanged, 'Usable')) {
      yield* Effect.die(PROFILE_POSITION_UNUSABLE);
      return;
    }
    expect(unchanged.value.signals).toHaveLength(0);
    const changed = yield* poll(owners(addressProfile({ profileRevision: 2 })), first.value.resume);
    expectTagged(changed, 'Usable');
    if (!Predicate.isTagged(changed, 'Usable')) {
      yield* Effect.die(PROFILE_POSITION_UNUSABLE);
      return;
    }
    expect(changed.value.signals).toHaveLength(1);
    const foreign = yield* poll(owners(addressProfile()), OpaqueCursorSchema.make('foreign'));
    expectTagged(foreign, 'SignalPositionLost');
  }).pipe(withStandInDatabaseClock),
);
