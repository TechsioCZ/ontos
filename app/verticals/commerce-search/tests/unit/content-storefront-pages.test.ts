import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { CommerceSearchContentHit } from '@app/commerce-search-contracts/domain/identity';
import type { PublishedSearchScope } from '@app/content-contracts/published-search-documents';
import {
  CoreSearchProjectionStore,
  makeInMemoryCoreSearchProjectionStore,
  resolveCoreSearchStructuredProfile,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { coreSearchStructuredProfileFingerprint } from '@app/core-runtime/search/structured/contracts';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeInMemoryCoreSearchCatchUp } from '@app/core-runtime/testing/search-catch-up-in-memory';
import { StorefrontAddressesResponseSchema } from '@app/storefront-url-contracts/storefront-addresses';
import { DateTime, Duration, Effect, Layer, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { linkTargetOfContent } from '../../src/integrations/storefront-addresses/link-mapping.ts';
import { SearchConsumerCredential } from '../../src/integrations/storefront-addresses/search-consumer-credential.ts';
import {
  StorefrontAddressesLookupService,
  StorefrontAddressesLookupServiceLive,
  StorefrontLinkComposition,
  StorefrontLinkCorrelation,
} from '../../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';
import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { discoveryDefaultsV1, discoveryDefaultsV2 } from '../../src/configuration/policy/defaults.ts';
import { ConfigurationScopeSchema, lexicalTierOrder } from '../../src/configuration/policy/schema.ts';
import type { SearchOptions } from '../../src/configuration/policy/schema.ts';
import { buildGroupUnits } from '../../src/projection/groups/build.ts';
import type { GroupBuildPorts } from '../../src/projection/groups/build.ts';
import { catchUpGroupUnits } from '../../src/projection/groups/catch-up.ts';
import type { GroupCatchUpPorts } from '../../src/projection/groups/catch-up.ts';
import { contentPageChoice } from '../../src/projection/groups/page-choice.ts';
import type { ContentPageChoice } from '../../src/projection/groups/page-choice.ts';
import { groupRegistration, groupUnitsOfOptions, GroupUnitRowSchema } from '../../src/projection/groups/units.ts';
import type {
  ContentReadScope,
  GroupOwnerReads,
  GroupUnitRow,
  GroupUnitState,
} from '../../src/projection/groups/units.ts';
import {
  groupHitQuestion,
  planGroupPages,
  presentGroupHits,
  releaseGroupHits,
  wantedGroupPointers,
} from '../../src/query/group-readers.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';
import { productLane } from '../support/content-group-unit.ts';

/*
 * Content search follows each storefront's own page choice (D26 B4; #1674 F, #1694 F4): a storefront shows the pages
 * determined at the three exact Content targets its client reads (the Tenant, its channel, its own Storefront for the
 * registration the Shell verified) and nothing else. Here Content's storefront reads are emulated with exactly those
 * rules; the seller's runner builds and catches up one Content unit per storefront page choice with its production
 * build and catch-up over the in-memory Core store, and each storefront's question is planned, read, presented and
 * released by the production query steps, Content confirming each page at its own target.
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const tenantId = id(1);
const languageTag = 'cs';
const product: ProductRef = {
  moduleId: 'commerce.catalog',
  resourceId: id(9),
  resourceType: 'commerce.catalog.product',
  tenantId,
};
const options = {
  v1: { ...discoveryDefaultsV1.options, morphologyEnabled: false },
  v2: { ...discoveryDefaultsV2.options, morphologyEnabled: false },
} as const;
type DefaultsVersion = keyof typeof options;

/** Three storefronts of the Tenant on B2C, each with the registration the Shell verified its client for. */
const shops = {
  east: { laneId: id(41), registration: '5e000000-0000-4000-8000-0000000000e1', storefrontAppId: 'shop-east' },
  north: { laneId: id(43), registration: '5e000000-0000-4000-8000-0000000000f1', storefrontAppId: 'shop-north' },
  west: { laneId: id(42), registration: '5e000000-0000-4000-8000-0000000000a1', storefrontAppId: 'shop-west' },
} as const;
type ShopName = keyof typeof shops;
type Shop = (typeof shops)[ShopName];

const worker = attestOutboxWorkerHandlerContext({
  attemptNumber: 1,
  claimId: 'claim',
  compositionRevision: '0'.repeat(64),
  consumerModuleKey: 'commerce.search',
  deliveryId: 'delivery',
  domainEventId: 'event',
  legalEntityScope: 'required',
  messageId: 'message',
  producerModuleKey: 'commerce.search',
  tenantId,
  tenantSequenceNo: 1n,
  topic: 'commerce.search.projection-work-requested.v1',
  workerKey: 'commerce.search.run-search-projection-work',
});
const scope: OperationalScope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: id(7),
    authContextRef: 'better-auth-session:content-storefront-pages-test',
    authMethod: 'session',
    principalId: id(8),
    tenantId,
  }),
  correlationId: 'content-storefront-pages-test',
};

/* Content, as its storefront reads answer ------------------------------------------------------------------- */

/** The exact target a page is determined at: the Tenant, a channel, or one registration of one storefront. */
type Target =
  | { readonly kind: 'TENANT' }
  | { readonly channel: 'B2B' | 'B2C'; readonly kind: 'CHANNEL' }
  | { readonly kind: 'STOREFRONT'; readonly registration: string; readonly storefrontAppId: string };

interface Page {
  readonly texts?: readonly string[];
  readonly title: string;
}

interface Determination {
  readonly ids: { readonly contentId: string; readonly revisionId: string; readonly variantId: string };
  readonly page: Page;
  readonly target: Target;
  readonly useKey: string;
}

/** Content's rule: a storefront reads its Tenant, its channel and its own Storefront for its registration, no other. */
const serves = (read: ContentReadScope, target: Target) => {
  if (target.kind === 'TENANT') {
    return true;
  }
  if (target.kind === 'CHANNEL') {
    return target.channel === read.channel;
  }
  return target.storefrontAppId === read.storefrontAppId && target.registration === read.storefrontApplicationId;
};

/** Content's one determination per use and exact target: a channel or Storefront target is its own. */
const keyOf = (target: Target, useKey: string) => {
  if (target.kind === 'TENANT') {
    return `TENANT/${useKey}`;
  }
  return target.kind === 'CHANNEL'
    ? `CHANNEL:${target.channel}/${useKey}`
    : `STOREFRONT:${target.storefrontAppId}@${target.registration}/${useKey}`;
};

/** Whether an inventory page after a use key, or a keyed re-read of use keys, names the use. */
const inPage = (
  page: { readonly after: Option.Option<string>; readonly ids: Option.Option<readonly string[]> },
  useKey: string,
) => {
  if (Option.isSome(page.ids)) {
    return page.ids.value.includes(useKey);
  }
  return Option.isNone(page.after) || useKey > page.after.value;
};

const contentOwner = () => {
  const determinations = new Map<string, Determination>();
  const changes: { readonly position: number; readonly target: Target; readonly useKey: string }[] = [];
  let pageIds = 100;
  const position = () => String(changes.length);
  /** Determines `page` for the use at the target: a new publication of its own, and one change of that target. */
  const select = (target: Target, useKey: string, page: Page) => {
    pageIds += 1;
    determinations.set(keyOf(target, useKey), {
      ids: { contentId: id(pageIds), revisionId: id(pageIds + 1000), variantId: id(pageIds + 2000) },
      page,
      target,
      useKey,
    });
    changes.push({ position: changes.length + 1, target, useKey });
  };
  const unset = (target: Target, useKey: string) => {
    determinations.delete(keyOf(target, useKey));
    changes.push({ position: changes.length + 1, target, useKey });
  };
  const served = (read: ContentReadScope) =>
    [...determinations.values()]
      .filter(({ target }) => serves(read, target))
      .toSorted((left, right) =>
        left.useKey === right.useKey
          ? left.target.kind.localeCompare(right.target.kind)
          : left.useKey.localeCompare(right.useKey),
      );
  const rowOf = ({ ids, page, target, useKey }: Determination) => ({
    ...ids,
    namedCatalog: { productIds: [], variantIds: [] },
    publicationScope: target.kind,
    texts: page.texts ?? [],
    title: page.title,
    useKey,
  });
  /** Every storefront change read the runner made, by the storefront it was made for. */
  const changeReads: string[] = [];
  const owners: GroupOwnerReads = {
    categoryChanges: () => Effect.die('No Catalog read is expected'),
    categoryDocuments: () => Effect.die('No Catalog read is expected'),
    contentChanges: (read, after) =>
      Effect.sync(() => {
        changeReads.push(read.storefrontAppId);
        return {
          more: false,
          position: position(),
          restart: false,
          uses: changes.flatMap((change) =>
            change.position > Number(after) && serves(read, change.target)
              ? [{ language: languageTag, publicationScope: change.target.kind, useKey: change.useKey }]
              : [],
          ),
          watermark: position(),
        };
      }),
    contentDocuments: (read, _language, page) =>
      Effect.sync(() =>
        served(read)
          .filter(({ useKey }) => inPage(page, useKey))
          .map(rowOf),
      ),
  };
  /** Content's keyed hit check: the presented pages it still shows the storefront exactly so, at their target. */
  const hitsAnswer = (read: ContentReadScope, question: ReturnType<typeof groupHitQuestion>) => {
    const asked = question.content;
    if (asked === undefined) {
      return null;
    }
    const hits = asked.useKeys.flatMap((useKey, index) => {
      const publicationScope = asked.publicationScopes[index];
      const confirmed = served(read).some(
        ({ ids, target, useKey: shown }) =>
          shown === useKey &&
          target.kind === publicationScope &&
          ids.variantId === asked.variantIds[index] &&
          ids.revisionId === asked.revisionIds[index],
      );
      return confirmed ? [{ publicationScope, useKey }] : [];
    });
    return { hits, oldestChangeAt: null, position: position() };
  };
  return { changeReads, hitsAnswer, owners, select, unset };
};
type ContentOwner = ReturnType<typeof contentOwner>;

/* Search: one seller, its storefronts' units and the production build, catch-up and query steps ------------------ */

const readScopeOf = (shop: Shop): ContentReadScope =>
  Option.getOrThrow(
    Option.map(contentPageChoice('B2C', shop.registration), (choice) => ({
      ...choice,
      storefrontAppId: shop.storefrontAppId,
    })),
  );

const installed = {
  ...commerceSearchCapabilityStates,
  'content.publication': { adapterRevision: 'v1', kind: 'installed' },
} as const;

/** The Content unit the configuration wants for a storefront and registration, as the runner and the query derive it. */
const wantedUnit = Effect.fnUntraced(function* wantedUnit(
  shop: Shop,
  registration: string,
  searchOptions: SearchOptions,
) {
  const units = yield* groupUnitsOfOptions({
    analyzer: { kind: 'none' },
    installed,
    options: searchOptions,
    pageChoice: contentPageChoice('B2C', registration),
    scope: { languageTag, storefrontAppId: shop.storefrontAppId },
  });
  return units.filter(({ group }) => group === 'CONTENT');
});

const unexpected = () => Effect.die('Not part of these turns');

/** The seller's unit rows as the runner routines keep them, one per unit id. */
const sellerOf = (initial: readonly GroupUnitRow[]) => {
  const rows = new Map<string, GroupUnitRow>(initial.map((row) => [row.unitId, row]));
  const update = (unitId: string, change: (row: GroupUnitRow) => GroupUnitRow) => {
    const row = rows.get(unitId);
    if (row !== undefined) {
      rows.set(unitId, change(row));
    }
  };
  const state: GroupUnitState = {
    attachUnits: () => Effect.succeed([]),
    readUnits: () => Effect.sync(() => [...rows.values()]),
    rebuildUnits: unexpected,
    recordBuild: (unitId, build) => Effect.sync(() => update(unitId, (row) => ({ ...row, build }))),
    recordCatchUp: (unitId, coverage) =>
      Effect.sync(() =>
        update(unitId, (row) => ({
          ...row,
          coveredAtMs: Option.some(String(coverage.coveredAtMs)),
          coveredPosition: Option.some(coverage.coveredPosition),
        })),
      ),
    requestUnit: () => Effect.succeed(false),
    retireUnits: () => Effect.succeed([]),
    serveUnit: (unitId, coverage) =>
      Effect.sync(() =>
        update(unitId, (row) => ({
          ...row,
          build: Option.none(),
          coreActiveRevision: Option.some(coverage.coreActiveRevision),
          coreInvalidationRevision: Option.some(coverage.coreInvalidationRevision),
          coveredAtMs: Option.some(String(coverage.coveredAtMs)),
          coveredPosition: Option.some(coverage.coveredPosition),
          state: 'SERVING',
        })),
      ),
  };
  return { rows, state };
};

const unitIdOf = (index: number) => `7c000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

/** The REQUESTED row of the Content unit the runner requests for a storefront's page choice. */
const requestedRow = Effect.fnUntraced(function* requestedRow(
  shop: Shop,
  unitIndex: number,
  searchOptions: SearchOptions,
) {
  const [unit] = yield* wantedUnit(shop, shop.registration, searchOptions);
  if (unit === undefined) {
    return yield* Effect.die('The configuration answers Content');
  }
  const choice = Option.getOrThrow(unit.pageChoice);
  return yield* Schema.decodeUnknownEffect(GroupUnitRowSchema)({
    analyzerIdentity: unit.analyzerIdentity,
    build: {},
    channel: choice.channel,
    coreActiveRevision: null,
    coreInvalidationRevision: null,
    coveredAtMs: null,
    coveredPosition: null,
    groupKind: 'CONTENT',
    incarnation: null,
    languageTag,
    nextEdgeMs: null,
    profile: unit.profile,
    profileFingerprint: unit.profileFingerprint,
    skippedCount: 0,
    state: 'REQUESTED',
    storefrontAppId: shop.storefrontAppId,
    storefrontApplicationId: choice.storefrontApplicationId,
    unitId: unitIdOf(unitIndex),
  });
});

/**
 * One seller with a Product lane and a Content unit for each storefront over in-memory Core; the units are built by the
 * runner from `content` and caught up by it. `ask` runs one storefront's group question.
 */
const sellerWith = Effect.fnUntraced(function* sellerWith(content: ContentOwner, version: DefaultsVersion = 'v1') {
  const searchOptions = options[version];
  const names: readonly ShopName[] = ['east', 'west', 'north'];
  const sequential = { concurrency: 1 } as const;
  const rows = yield* Effect.forEach(
    names,
    (name, index) => requestedRow(shops[name], index + 1, searchOptions),
    sequential,
  );
  const registered = yield* Effect.forEach(rows, (row) => groupRegistration(row, tenantId), sequential);
  const lanes = yield* Effect.forEach(
    names,
    (name) =>
      productLane({
        laneId: shops[name].laneId,
        languageTag,
        options: searchOptions,
        storefrontAppId: shops[name].storefrontAppId,
        tenantId,
      }),
    sequential,
  );
  // Core keeps one registration per projection: each storefront's lane and Content unit are a store of their own.
  const cores = yield* Effect.forEach(
    names,
    (_name, index) => {
      const registrations = [registered[index]?.registration, lanes[index]?.registration].filter(
        (registration) => registration !== undefined,
      );
      return makeInMemoryCoreSearchCatchUp(registrations).pipe(
        Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
      );
    },
    sequential,
  );
  yield* Effect.forEach(
    names,
    (_name, index) => {
      const lane = lanes[index];
      const core = cores[index];
      return lane === undefined || core === undefined ? Effect.void : lane.publish(core.projectionStore, [product]);
    },
    sequential,
  );
  const seller = sellerOf(rows);
  const appliedTo: string[] = [];
  const recordApplied = (storefrontAppId: string) =>
    Effect.sync(() => {
      appliedTo.push(storefrontAppId);
    });
  let generations = 0;
  const storeFor = (row: GroupUnitRow) => {
    const index = rows.findIndex(({ unitId }) => unitId === row.unitId);
    const entry = registered[index];
    const core = cores[index];
    const binding =
      entry === undefined
        ? undefined
        : Result.getOrUndefined(resolveCoreSearchStructuredProfile(entry.registration, entry.unit));
    if (entry === undefined || core === undefined || binding === undefined) {
      return Effect.die('A unit of this seller');
    }
    return Effect.succeed({
      binding,
      catchUp: {
        applyCoveredChange: (...input: Parameters<typeof core.catchUpStore.applyCoveredChange>) =>
          core.catchUpStore.applyCoveredChange(...input).pipe(Effect.tap(() => recordApplied(row.storefrontAppId))),
      },
      projection: core.projectionStore,
      unit: entry.unit,
    });
  };
  const ports: GroupBuildPorts & GroupCatchUpPorts = {
    context: worker,
    leased: (work) => work({ owners: content.owners, state: seller.state }),
    newId: Effect.sync(() => {
      generations += 1;
      return `50000000-0000-4000-8000-${String(generations).padStart(12, '0')}`;
    }),
    storeFor,
  };
  yield* buildGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER, desired: [], generation: 0 });

  /**
   * One storefront's Content group for `query`, as the storefront asks it: the unit its slice points at is read only
   * when it is the one the configuration wants for the asking storefront's verified registration; Core reads the group
   * beside the storefront's Product page; Content confirms each presented page at its own target.
   */
  const releasedPages = Effect.fnUntraced(function* releasedPages(
    name: ShopName,
    query: string,
    limit: number,
    asked: {
      readonly pointedAt?: ShopName;
      readonly pointerChoice?: ReturnType<typeof contentPageChoice>;
      readonly registration?: string;
    } = {},
  ) {
    const shop = shops[name];
    const index = names.indexOf(asked.pointedAt ?? name);
    const row = seller.rows.get(unitIdOf(index + 1));
    const lane = lanes[names.indexOf(name)];
    const core = cores[names.indexOf(name)];
    if (row === undefined || lane === undefined || core === undefined) {
      return yield* Effect.die('A storefront of this seller');
    }
    const pointer = {
      pageChoice:
        asked.pointerChoice ??
        Option.all({ channel: row.channel, storefrontApplicationId: row.storefrontApplicationId }),
      profile: row.profile,
      profileFingerprint: row.profileFingerprint,
      unitId: row.unitId,
    };
    const wanted = yield* wantedUnit(shop, asked.registration ?? shop.registration, searchOptions);
    const configurationScope = yield* Schema.decodeUnknownEffect(ConfigurationScopeSchema)({
      languageTag,
      storefrontAppId: shop.storefrontAppId,
      tenantId,
    });
    const plan = yield* planLexical(
      query,
      { lexicon: [], options: searchOptions, protectedIdentityTerms: [], scope: configurationScope },
      { capability: { kind: 'not_installed' } },
    );
    if (plan.kind !== 'lexical') {
      return yield* Effect.die('Expected a lexical query');
    }
    const guest = { languageTag, storefrontAppId: shop.storefrontAppId, tenantId };
    const groupPlan = yield* planGroupPages({
      ask: { CONTENT: limit },
      binding: 'storefront-pages',
      groupUnits: wantedGroupPointers({ CONTENT: pointer }, wanted),
      guest,
      lexicalPlan: plan,
      options: searchOptions,
    });
    const page = yield* core.structuredStore.queryPage(
      {
        binding: 'storefront-pages',
        counts: [],
        filters: [],
        include: { matchedMembers: 0, total: false },
        lexical: { query: plan.query, request: plan.request },
        order: {
          adjustments: [],
          classWeights: searchOptions.classWeights,
          kind: 'relevance',
          priorities: lexicalTierOrder(searchOptions.tierOrder),
        },
        pageSize: 1,
        profileFingerprint: coreSearchStructuredProfileFingerprint(lane.profile),
        unit: lane.unit,
      },
      scope,
      undefined,
      groupPlan.requests,
    );
    const presented = yield* presentGroupHits(groupPlan, page.groups, tenantId);
    const released = releaseGroupHits(
      presented,
      {
        categories: null,
        categoryUnit: null,
        content: content.hitsAnswer(readScopeOf(shop), groupHitQuestion(presented, guest)),
        contentUnit: { nextEdgeMs: null, profileFingerprint: pointer.profileFingerprint },
      },
      { languageTag, now: DateTime.makeUnsafe(1_800_000_000_000), storefrontAppId: shop.storefrontAppId, tenantId },
    );
    return Option.getOrThrow(released).content ?? [];
  });
  const ask = Effect.fnUntraced(function* ask(...args: Parameters<typeof releasedPages>) {
    const hits = yield* releasedPages(...args);
    return hits.map(({ identity, title }) => ({
      scope: identity.publicationScope?.kind,
      title,
      use: identity.pageUse,
    }));
  });
  const catchUp = catchUpGroupUnits(ports, { deadlineMs: Number.MAX_SAFE_INTEGER });
  return { appliedTo, ask, catchUp, releasedPages, seller };
});

const link = (kind: string) => ({ state: 'available', url: `https://shop.example.test/${kind}/complaints` });

const registryLinks = StorefrontAddressesLookupServiceLive.pipe(
  Layer.provide(
    Layer.succeed(SearchConsumerCredential, {
      hasUniqueKey: () => true,
      read: ({ payload: { application, query } }) => {
        if (!('scopedContentUses' in query) || query.scopedContentUses === undefined) {
          return Effect.die('Expected exact LINKS');
        }
        const links = query.scopedContentUses.map((item) => ({
          ...item,
          url: `https://shop.example.test/${item.publicationScope.kind.toLowerCase()}/${item.useKey}`,
        }));
        return Effect.succeed(
          Schema.decodeUnknownSync(StorefrontAddressesResponseSchema)({
            _tag: 'CONTENT_LINKS',
            application,
            language: languageTag,
            links,
            profileRevision: 1,
            revision: 1,
          }),
        );
      },
    }),
  ),
);
const confirmedPages = Effect.fnUntraced(
  function* confirmedPages(shop: Shop, pages: readonly CommerceSearchContentHit[]) {
    const targets = pages.map((page) => Option.getOrThrow(linkTargetOfContent(tenantId, languageTag, page)));
    const service = yield* StorefrontAddressesLookupService;
    const links = yield* service.confirm({
      deadline: Duration.seconds(1),
      language: languageTag,
      market: { marketId: 'cz', sellingLegalEntityId: id(7) },
      storefrontAppId: shop.storefrontAppId,
      storefrontApplicationId: shop.registration,
      targets,
      tenantId,
    });
    return targets.map(({ reference }) => links.get(reference));
  },
  Effect.updateService(StorefrontLinkComposition, () => Option.some('b'.repeat(64))),
  Effect.updateService(StorefrontLinkCorrelation, () => Option.some(id(10))),
);

const tenant: Target = { kind: 'TENANT' };
const storefrontOf = (name: ShopName): Target => ({
  kind: 'STOREFRONT',
  registration: shops[name].registration,
  storefrontAppId: shops[name].storefrontAppId,
});
const hit = (scopeKind: PublishedSearchScope, title: string, use: string) => ({ scope: scopeKind, title, use });

/** The Tenant's warranty page, every B2C storefront's delivery page, and each storefront's own store page. */
const twoShops = () => {
  const content = contentOwner();
  content.select(tenant, 'warranty', { title: 'Záruka a reklamace' });
  content.select({ channel: 'B2C', kind: 'CHANNEL' }, 'delivery', { title: 'Doprava zboží' });
  content.select({ channel: 'B2B', kind: 'CHANNEL' }, 'delivery', { title: 'Doprava firmám' });
  content.select(storefrontOf('east'), 'store', { texts: ['Otevřeno denně'], title: 'Prodejna Brno' });
  content.select(storefrontOf('west'), 'store', { texts: ['Parkování zdarma'], title: 'Prodejna Ostrava' });
  content.select(storefrontOf('west'), 'sale', { title: 'Výprodej Ostrava' });
  return content;
};

it.layer(registryLinks)('Content search follows the storefront page choice', (suite) => {
  suite.effect.each(['v1', 'v2'] as const)(
    'each storefront finds exactly its own pages in Full Search and suggestions under defaults %s',
    (version) =>
      Effect.gen(function* ownPages() {
        const { ask } = yield* sellerWith(twoShops(), version);
        // Full Search (limit 5) and suggestions (limit 2): shop-east's own store page, never shop-west's.
        expect(yield* ask('east', 'prodejna', 5)).toEqual([hit('STOREFRONT', 'Prodejna Brno', 'store')]);
        expect(yield* ask('west', 'prodejna', 5)).toEqual([hit('STOREFRONT', 'Prodejna Ostrava', 'store')]);
        expect(yield* ask('east', 'prodejna', 2)).toEqual([hit('STOREFRONT', 'Prodejna Brno', 'store')]);
        expect(yield* ask('west', 'prodejna', 2)).toEqual([hit('STOREFRONT', 'Prodejna Ostrava', 'store')]);
        // Both show the Tenant's page and their B2C channel's page; no storefront shows the B2B channel's.
        for (const name of ['east', 'west'] as const) {
          expect(yield* ask(name, 'zaruka', 5)).toEqual([hit('TENANT', 'Záruka a reklamace', 'warranty')]);
          expect(yield* ask(name, 'doprava', 5)).toEqual([hit('CHANNEL', 'Doprava zboží', 'delivery')]);
        }
        // shop-west's second page fills its own limit only: shop-east has nothing more to show.
        expect(yield* ask('west', 'ostrava', 1)).toHaveLength(1);
        expect(yield* ask('west', 'ostrava', 5)).toHaveLength(2);
        expect(yield* ask('east', 'ostrava', 5)).toEqual([]);
        // The seo summary is searched under defaults v2 only, and only on the storefront that shows the page.
        expect(yield* ask('west', 'parkovani', 5)).toEqual(
          version === 'v2' ? [hit('STOREFRONT', 'Prodejna Ostrava', 'store')] : [],
        );
        expect(yield* ask('east', 'parkovani', 5)).toEqual([]);
      }),
  );

  suite.effect('lists a use determined at several of a storefront’s targets once per target, none standing in', () =>
    Effect.gen(function* everyTarget() {
      const content = contentOwner();
      // One use at the Tenant, the B2C channel, the B2B channel and shop-east's own Storefront; one at the Tenant alone
      // and one at shop-west's own Storefront alone.
      content.select(tenant, 'complaints', { title: 'Reklamační řád' });
      content.select({ channel: 'B2C', kind: 'CHANNEL' }, 'complaints', { title: 'Reklamační řád e-shopu' });
      content.select({ channel: 'B2B', kind: 'CHANNEL' }, 'complaints', { title: 'Reklamační řád pro firmy' });
      content.select(storefrontOf('east'), 'complaints', { title: 'Reklamační řád Brno' });
      content.select(tenant, 'returns', { title: 'Vrácení zboží' });
      content.select(storefrontOf('west'), 'pickup', { title: 'Výdejní místo Ostrava' });
      const { ask, releasedPages } = yield* sellerWith(content);
      const eastPages = yield* releasedPages('east', 'reklamacni', 5);
      const westPages = yield* releasedPages('west', 'reklamacni', 5);
      expect(yield* confirmedPages(shops.east, eastPages)).toEqual(
        expect.arrayContaining([link('tenant'), link('channel'), link('storefront')]),
      );
      expect(yield* confirmedPages(shops.west, westPages)).toEqual(
        expect.arrayContaining([link('tenant'), link('channel')]),
      );
      const shared = [
        hit('TENANT', 'Reklamační řád', 'complaints'),
        hit('CHANNEL', 'Reklamační řád e-shopu', 'complaints'),
      ];
      // Check the exact pages, including which channel supplied the title, without requiring a ranking.
      const east = yield* ask('east', 'reklamacni', 5);
      expect(east).toHaveLength(3);
      expect(east).toEqual(expect.arrayContaining([...shared, hit('STOREFRONT', 'Reklamační řád Brno', 'complaints')]));
      for (const name of ['west', 'north'] as const) {
        const pages = yield* ask(name, 'reklamacni', 5);
        expect(pages).toHaveLength(2);
        expect(pages).toEqual(expect.arrayContaining(shared));
      }
      // At one target: the Tenant's page for every storefront, a Storefront's own page for that storefront alone.
      for (const name of ['east', 'west', 'north'] as const) {
        expect(yield* ask(name, 'vraceni', 5)).toEqual([hit('TENANT', 'Vrácení zboží', 'returns')]);
      }
      expect(yield* ask('west', 'vydejni', 5)).toEqual([hit('STOREFRONT', 'Výdejní místo Ostrava', 'pickup')]);
      expect(yield* ask('east', 'vydejni', 5)).toEqual([]);
      expect(yield* ask('north', 'vydejni', 5)).toEqual([]);
    }),
  );

  suite.effect('corrects a typo only toward words of the asking storefront’s own pages', () =>
    Effect.gen(function* typos() {
      const { ask } = yield* sellerWith(twoShops());
      // "výprodej" is a word of shop-west's page alone: shop-east's vocabulary does not hold it.
      expect(yield* ask('west', 'vyprodaj', 5)).toEqual([hit('STOREFRONT', 'Výprodej Ostrava', 'sale')]);
      expect(yield* ask('east', 'vyprodaj', 5)).toEqual([]);
    }),
  );

  suite.effect('moves a page from one storefront to another within one catch-up, re-reading only theirs', () =>
    Effect.gen(function* moved() {
      const content = twoShops();
      const { appliedTo, ask, catchUp } = yield* sellerWith(content);
      expect(yield* ask('east', 'brno', 5)).toEqual([hit('STOREFRONT', 'Prodejna Brno', 'store')]);
      content.unset(storefrontOf('east'), 'store');
      content.select(storefrontOf('west'), 'branch', { title: 'Pobočka Brno' });
      yield* catchUp;
      expect(yield* ask('east', 'brno', 5)).toEqual([]);
      expect(yield* ask('west', 'brno', 5)).toEqual([hit('STOREFRONT', 'Pobočka Brno', 'branch')]);
      // shop-north shows neither page: its unit covers the new position without a covered change.
      expect(appliedTo.toSorted()).toEqual(['shop-east', 'shop-west']);
    }),
  );

  suite.effect('answers not ready, never another storefront’s or the Tenant’s pages, until its own unit serves', () =>
    Effect.gen(function* notReady() {
      const { ask } = yield* sellerWith(twoShops());
      // shop-north's slice still points at shop-east's unit: not the unit of its own page choice.
      const borrowed = yield* Effect.flip(ask('north', 'prodejna', 5, { pointedAt: 'east' }));
      expect(borrowed).toMatchObject({ code: 'commerce_search_unavailable' });
      // shop-east registered again: the unit of its earlier registration is not read for the new one.
      const reregistered = yield* Effect.flip(
        ask('east', 'zaruka', 5, { registration: '5e000000-0000-4000-8000-0000000000e2' }),
      );
      expect(reregistered).toMatchObject({ code: 'commerce_search_unavailable' });
    }),
  );

  suite.effect('refuses inconsistent Content pointers before reading even a matching Tenant page', () =>
    Effect.gen(function* inconsistentChoice() {
      const { ask } = yield* sellerWith(twoShops());
      for (const pointerChoice of [
        contentPageChoice('B2C', shops.west.registration),
        contentPageChoice('B2B', shops.east.registration),
        Option.none<ContentPageChoice>(),
      ]) {
        const refusal = yield* Effect.flip(ask('east', 'zaruka', 5, { pointerChoice }));
        expect(refusal).toMatchObject({ code: 'commerce_search_unavailable' });
        expect(refusal).not.toHaveProperty('hits');
        expect(refusal).not.toHaveProperty('total');
      }
      expect(yield* ask('east', 'ostrava', 5)).toEqual([]);
    }),
  );

  suite.effect('a Tenant with one storefront and Tenant pages finds the same pages in the same order as before', () =>
    Effect.gen(function* oneStorefront() {
      const content = contentOwner();
      for (const use of ['c-terms', 'a-terms', 'b-terms']) {
        content.select(tenant, use, { title: 'Obchodní podmínky' });
      }
      content.select(tenant, 'privacy', { title: 'Ochrana osobních údajů a podmínky' });
      const { ask } = yield* sellerWith(content);
      // Equal titles keep Core's identity tie order, the use key; the exact title before a longer one.
      expect(yield* ask('east', 'podminky', 5)).toEqual([
        hit('TENANT', 'Obchodní podmínky', 'a-terms'),
        hit('TENANT', 'Obchodní podmínky', 'b-terms'),
        hit('TENANT', 'Obchodní podmínky', 'c-terms'),
        hit('TENANT', 'Ochrana osobních údajů a podmínky', 'privacy'),
      ]);
    }),
  );
});
