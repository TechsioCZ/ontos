import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import {
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  coreSearchStableJson,
  coreSearchStructuredGroupPageRequest,
  CoreSearchStructuredGroupPageRequestSchema,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchStructuredSearch } from '@app/core-runtime/search/structured/in-memory';
import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { discoveryDefaultsV1, discoveryDefaultsV2 } from '../../src/configuration/policy/defaults.ts';
import { ConfigurationScopeSchema, lexicalTierOrder } from '../../src/configuration/policy/schema.ts';
import { planGroupPages, presentGroupHits, releaseGroupHits } from '../../src/query/group-readers.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';
import { contentGroupUnit, productLane } from '../support/content-group-unit.ts';
import type { PublishedPage } from '../support/content-group-unit.ts';

/*
 * Content hits never name a hidden Product (#1609, #1627): the Content group is read beside the audience's own Product
 * page in one Core store, and a page whose title unit names a Product that page's generation does not hold is no
 * candidate of the read. Each answer of an audience that may not see the Product is compared with the answer of the
 * same audience over a Content unit in which the page does not exist: the same hits in the same order, the next page in
 * the withheld page's slot, and the same typo corrections.
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const legalEntityId = id(2);
const principalId = id(3);
const laneId = id(4);
const contentUnitId = '7c000000-0000-4000-8000-000000000002';
const storefrontAppId = 'tool-shop';
const languageTag = 'cs';
const scope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: id(7),
    authContextRef: 'unit:shop',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    correlationId: id(8),
    legalEntityId,
    principalId,
    tenantId,
    trustedStorefrontId: storefrontAppId,
  },
  'a'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'content-reference-test', principalId },
);
const product = (n: number): ProductRef => ({
  moduleId: 'commerce.catalog',
  resourceId: id(n),
  resourceType: 'commerce.catalog.product',
  tenantId,
});
/** A Product only some audiences' Product generations hold, and one every generation holds. */
const hidden = product(11);
const shown = product(12);
/** The effective options of a Tenant on each business defaults version; v2 searches Content's seo text too. */
const defaults = {
  v1: { ...discoveryDefaultsV1.options, morphologyEnabled: false },
  v2: { ...discoveryDefaultsV2.options, morphologyEnabled: false },
} as const;
type DefaultsVersion = keyof typeof defaults;
const configurationScope = Schema.decodeUnknownSync(ConfigurationScopeSchema)({
  languageTag,
  storefrontAppId,
  tenantId,
});

interface Audience {
  /** A Retail customer's approved Products within it (the read constraint); absent for a Guest or company lane. */
  readonly approved?: readonly ProductRef[];
  /** The Products of the audience's Product generation. */
  readonly lane: readonly ProductRef[];
}

/** The audience's Product lane and the Content unit, both in one in-memory Core store, built and activated. */
const stores = Effect.fnUntraced(function* stores(
  pages: readonly PublishedPage[],
  audience: Audience,
  version: DefaultsVersion,
) {
  const options = defaults[version];
  const lane = yield* productLane({ laneId, languageTag, options, storefrontAppId, tenantId });
  const content = yield* contentGroupUnit({ languageTag, options, storefrontAppId, tenantId, unitId: contentUnitId });
  const registrations = [lane.registration, content.registration];
  const memory = yield* makeInMemoryCoreSearchStructuredSearch(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
  yield* lane.publish(memory.projectionStore, audience.lane);
  yield* content.publish(memory.projectionStore, pages);
  return { content, memory, profile: lane.profile, unit: lane.unit };
});

/**
 * The released Content group of one read: Core's group page beside the audience's Product page, presented and
 * released through the owner check exactly as the storefront query does, Content confirming every page it publishes.
 */
const contentGroup = Effect.fnUntraced(function* contentGroup(
  pages: readonly PublishedPage[],
  audience: Audience,
  query: string,
  limit: number,
  version: DefaultsVersion = 'v1',
) {
  const options = defaults[version];
  const { content, memory, profile, unit } = yield* stores(pages, audience, version);
  const plan = yield* planLexical(
    query,
    { lexicon: [], options, protectedIdentityTerms: [], scope: configurationScope },
    { capability: { kind: 'not_installed' } },
  );
  if (plan.kind !== 'lexical') {
    return yield* Effect.die('Expected a lexical query');
  }
  const groupPlan = yield* planGroupPages({
    ask: { CONTENT: limit },
    binding: 'content-reference',
    groupUnits: { CONTENT: content.pointer },
    guest: { languageTag, storefrontAppId, tenantId },
    lexicalPlan: plan,
    options,
  });
  const request = {
    binding: 'content-reference',
    counts: [],
    filters: [],
    include: { matchedMembers: 0, total: false },
    lexical: { query: plan.query, request: plan.request },
    order: {
      adjustments: [],
      classWeights: options.classWeights,
      kind: 'relevance',
      priorities: lexicalTierOrder(options.tierOrder),
    },
    pageSize: 1,
    profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
    unit,
  } as const;
  const generation = yield* memory.projectionStore.readGeneration(unit, scope);
  const constraint =
    audience.approved === undefined
      ? undefined
      : {
          activeGenerationKey: generation.activeGenerationKey,
          activeRevision: generation.activeRevision,
          invalidationRevision: generation.invalidationRevision,
          publishedResourceIds: audience.lane.map(({ resourceId }) => resourceId),
          resourceIds: audience.approved.map(({ resourceId }) => resourceId),
        };
  const page = yield* memory.structuredStore.queryPage(request, scope, constraint, groupPlan.requests);
  const presented = yield* presentGroupHits(groupPlan, page.groups, tenantId);
  const released = releaseGroupHits(
    presented,
    {
      categories: null,
      categoryUnit: null,
      content: {
        hits: presented.content?.hits.map(({ publicationScope, useKey }) => ({ publicationScope, useKey })),
        oldestChangeAt: null,
        position: '1',
      },
      contentUnit: { nextEdgeMs: null, profileFingerprint: content.pointer.profileFingerprint },
    },
    { languageTag, now: DateTime.makeUnsafe(1_800_000_000_000), storefrontAppId, tenantId },
  );
  const hits = Option.getOrThrow(released).content ?? [];
  const [groupRequest] = groupPlan.requests;
  return {
    hits,
    readAsPage: Effect.flip(
      memory.structuredStore.queryPage(
        coreSearchStructuredGroupPageRequest(
          yield* Schema.decodeUnknownEffect(CoreSearchStructuredGroupPageRequestSchema)(groupRequest),
        ),
        scope,
      ),
    ),
    titles: hits.map(({ title }) => title),
  };
});

const page = (useKey: string, title: string, named: readonly ProductRef[] = []): PublishedPage => ({
  productIds: named.map(({ resourceId }) => resourceId),
  title,
  useKey,
});
/** The page about the hidden Product: its title equals the query, so it ranks first wherever it is a candidate. */
const about = page('about-hidden', 'Židle', [hidden]);
const visible = Array.from({ length: 30 }, (_, index) =>
  page(`chair-${String(index + 1)}`, `Židle ${String(index + 1).padStart(2, '0')}`),
);
const guest: Audience = { lane: [shown] };
const companyA: Audience = { lane: [hidden, shown] };

describe('Content hits never name a hidden Product', () => {
  it.effect('a page naming a hidden Product is no candidate: the next page takes its slot on every limit', () =>
    Effect.gen(function* slots() {
      // Full Search asks the Content group for its page size (24), which leaves Core's 24-hit group read no spare row.
      for (const limit of [24, 2]) {
        const withheld = yield* contentGroup([about, ...visible], guest, 'židle', limit);
        const absent = yield* contentGroup(visible, guest, 'židle', limit);
        expect(withheld.hits).toStrictEqual(absent.hits);
        expect(withheld.titles).toHaveLength(limit);
        expect(coreSearchStableJson(withheld.hits)).not.toContain('about-hidden');
        // The audience whose generation holds the Product finds the page first, in the same reads.
        const allowed = yield* contentGroup([about, ...visible], companyA, 'židle', limit);
        expect(allowed.titles[0]).toBe('Židle');
        expect(allowed.titles.slice(1)).toStrictEqual(absent.titles.slice(0, limit - 1));
      }
    }),
  );

  it.effect("a Retail customer's read holds only the approved Products, not every one its lane indexed", () =>
    Effect.gen(function* approved() {
      const retail = { approved: [shown], lane: [hidden, shown] };
      const absent = yield* contentGroup(visible, retail, 'židle', 24);
      expect((yield* contentGroup([about, ...visible], retail, 'židle', 24)).hits).toStrictEqual(absent.hits);
      const allowed = yield* contentGroup([about, ...visible], { ...retail, approved: [hidden, shown] }, 'židle', 24);
      expect(allowed.titles[0]).toBe('Židle');
    }),
  );

  it.effect('no word of a withheld page reaches the typo correction or displaces another page', () =>
    Effect.gen(function* vocabulary() {
      // Six visible pages one edit from `kabel`, and the hidden page one edit away too, first in term order: in a
      // shared vocabulary it would take one of the six typo terms and push `kabet` (and its page) out.
      const near = ['Kabek', 'Kabem', 'Kaben', 'Kaber', 'Kabes', 'Kabet'].map((title) =>
        page(title.toLowerCase(), title),
      );
      const secret = page('kabal', 'Kabal', [hidden]);
      const absent = yield* contentGroup(near, guest, 'kabel', 24);
      expect(absent.titles.toSorted()).toStrictEqual(['Kabek', 'Kabem', 'Kaben', 'Kaber', 'Kabes', 'Kabet']);
      expect((yield* contentGroup([secret, ...near], guest, 'kabel', 24)).hits).toStrictEqual(absent.hits);
      // A page whose readers differ shares no word with the vocabulary at all, so not even its audience is corrected
      // towards it; it is still found by its own words.
      expect((yield* contentGroup([secret, ...near], companyA, 'kabel', 24)).hits).toStrictEqual(absent.hits);
      expect((yield* contentGroup([secret, ...near], companyA, 'kabal', 24)).titles).toStrictEqual(['Kabal']);
    }),
  );

  it.effect('a page whose title unit names a Variant is not listed, since the storefront refuses it', () =>
    Effect.gen(function* variants() {
      const variantPage: PublishedPage = { productIds: [], title: 'Židle', useKey: 'variant', variantIds: [id(13)] };
      const absent = yield* contentGroup(visible, companyA, 'židle', 24);
      expect((yield* contentGroup([variantPage, ...visible], companyA, 'židle', 24)).hits).toStrictEqual(absent.hits);
    }),
  );

  it.effect('a v2 Tenant finds no page through the seo text of a page naming a hidden Product, nor a gap', () =>
    Effect.gen(function* textInTitleUnit() {
      // The title's subjects name the hidden Product; the seo description is public text a v2 Tenant searches.
      const named = { ...page('named-title', 'Lampa', [hidden]), texts: ['Návod k údržbě lampy'] };
      const others = ['Údržba stolu', 'Údržba židle'].map((title, index) => ({
        ...page(`care-${String(index)}`, title),
        texts: ['Návod k údržbě'],
      }));
      for (const query of ['udrzbe', 'lampa', 'lampy']) {
        const absent = yield* contentGroup(others, guest, query, 2, 'v2');
        expect((yield* contentGroup([named, ...others], guest, query, 2, 'v2')).hits).toStrictEqual(absent.hits);
      }
      // The audience that may see the Product finds the page by its title and by its seo text.
      expect((yield* contentGroup([named, ...others], companyA, 'lampy', 2, 'v2')).titles).toStrictEqual(['Lampa']);
      expect((yield* contentGroup([named, ...others], companyA, 'lampa', 2, 'v2')).titles).toStrictEqual(['Lampa']);
    }),
  );

  it.effect('a v2 Tenant finds a page by its public seo text alone, whatever Product its other seo entries named', () =>
    Effect.gen(function* namingSeoEntries() {
      // Content hands over neither an seo summary nor a description that names a Catalog record (its own search
      // documents read, `published-queries.test.ts`): what reaches Search is the page's title and its public entries,
      // and its title unit names no Product, so every audience gets the same answer.
      for (const [field, kept] of [
        ['summary', 'Veřejný popis'],
        ['description', 'Veřejné shrnutí'],
      ] as const) {
        const handedOver = { ...page(`named-${field}`, 'Zahrada'), texts: [kept] };
        for (const query of ['tajnost', 'verejny', 'verejne', 'zahrada']) {
          const guestAnswer = yield* contentGroup([handedOver], guest, query, 2, 'v2');
          expect((yield* contentGroup([handedOver], companyA, query, 2, 'v2')).hits).toStrictEqual(guestAnswer.hits);
        }
        expect((yield* contentGroup([handedOver], guest, 'tajnost', 2, 'v2')).titles).toStrictEqual([]);
        expect((yield* contentGroup([handedOver], guest, 'zahrada', 2, 'v2')).titles).toStrictEqual(['Zahrada']);
      }
    }),
  );

  it.effect('Core reads a Content unit only as a group beside a Product page', () =>
    Effect.gen(function* groupOnly() {
      const { readAsPage } = yield* contentGroup([about, ...visible], companyA, 'židle', 2);
      expect(Schema.is(CoreSearchProjectionInvalid)(yield* readAsPage)).toBe(true);
    }),
  );
});
