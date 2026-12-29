import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { CommerceSearchContentHitSchema } from '@app/commerce-search-contracts/domain/identity';
import type {
  PublishedSearchScope,
  PublishedStorefrontDocumentRow,
} from '@app/content-contracts/published-search-documents';
import { resolveCoreSearchStructuredProfile } from '@app/core-runtime';
import type {
  CoreSearchProjectionRegistration,
  CoreSearchProjectionStoreService,
  CoreSearchProjectionUnit,
} from '@app/core-runtime';
import {
  coreSearchStableDigest,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { Effect, Option, Result, Schema } from 'effect';

import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import type { SearchOptions } from '../../src/configuration/policy/schema.ts';
import { facetMappingBinding } from '../../src/facets/evidence.ts';
import { facetKeyOf, facetTermOf } from '../../src/facets/model.ts';
import { contentGroupDocument } from '../../src/projection/groups/documents.ts';
import { GroupUnitIdSchema, groupRegistration } from '../../src/projection/groups/units.ts';
import { discoveryLexicalScope, facetOptionsOf, laneStructured } from '../../src/projection/lane-build/descriptor.ts';
import {
  discoveryProjectionUnit,
  discoveryProjectionWorker,
  discoveryReadRegistration,
} from '../../src/projection/run/registration.ts';
import type { DiscoveryGroupPointer } from '../../src/query/slice-directory.ts';
import type { ContentPageChoice } from '../../src/projection/groups/page-choice.ts';
import { pageChoiceOf, TEST_STOREFRONT_REGISTRATION } from './group-page-fakes.ts';

/*
 * A real Content group unit of one storefront and language, as the seller's runner builds it: the group profile the
 * configuration derives, the unit's own registration and documents made by `contentGroupDocument` from Content's
 * published-page rows. Registered in the same in-memory Core store as a Product lane, a group read beside that lane's
 * page runs Core's own checks, never a test's.
 */

/** The seller runner's delivery that writes a unit of the discovery projection. */
const runnerOf = (unit: CoreSearchProjectionUnit, claimId: string) =>
  attestOutboxWorkerHandlerContext({
    ...discoveryProjectionWorker,
    attemptNumber: 1,
    claimId,
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: unit.projection.writerModuleKey,
    deliveryId: claimId,
    domainEventId: claimId,
    legalEntityScope: 'required',
    messageId: claimId,
    tenantId: unit.tenantId,
    tenantSequenceNo: 1n,
  });

/** Begins, stages and activates one generation of `unit` holding exactly `documents`. */
const activateUnit = Effect.fnUntraced(function* activateUnit(
  projection: CoreSearchProjectionStoreService,
  unit: CoreSearchProjectionUnit,
  generationKey: string,
  documents: readonly unknown[],
) {
  const worker = runnerOf(unit, generationKey);
  const target = { ...unit, generationKey };
  const initial = { ...target, expectedActiveRevision: '0', expectedInvalidationRevision: '0' };
  yield* projection.rebuildGeneration({ ...initial, kind: 'begin', rebuildVersion: '1' }, worker);
  const staged = yield* projection.rebuildGeneration({ ...target, documents, kind: 'stage', page: 0 }, worker);
  yield* projection.rebuildGeneration(
    {
      ...initial,
      coverage: { current: true },
      expectedDigest: staged.digest,
      expectedDocumentCount: staged.documentCount,
      kind: 'activate',
    },
    worker,
  );
});

const laneCategory = (tenantId: string) =>
  ({
    categoryRef: {
      moduleId: 'commerce.catalog',
      resourceId: '00000000-0000-4000-8000-0000000000c1',
      resourceType: 'commerce.catalog.product-category',
      tenantId,
    },
    kind: 'category',
  }) as const;

/**
 * The Product lane of one audience a Content group is read beside: its read registration and the Products of its
 * generation, each titled `Stůl` in one Category.
 */
export const productLane = Effect.fnUntraced(function* productLane(input: {
  readonly laneId: string;
  readonly languageTag: 'cs' | 'en';
  readonly options: SearchOptions;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}) {
  const { laneId, languageTag, options, storefrontAppId, tenantId } = input;
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: languageTag,
    metrics: [],
    options,
  });
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
  const lexical = yield* discoveryLexicalScope({ language: languageTag, storefrontAppId, tenantId });
  const binding = facetMappingBinding(yield* facetOptionsOf(options));
  const registration: CoreSearchProjectionRegistration = {
    ...discoveryReadRegistration({
      ...laneStructured({ laneId, tenantId }, profile, lexical),
      facetDictionaryBinding: binding,
    }),
    validateCoverage: () => Effect.void,
  };
  const category = laneCategory(tenantId);
  const facet = facetKeyOf({ kind: category.kind });
  const term = facetTermOf(category);
  const publish = (projection: CoreSearchProjectionStoreService, products: readonly ProductRef[]) =>
    activateUnit(
      projection,
      unit,
      laneId,
      products.map((ref) => ({
        archived: false,
        facets: [],
        metadata: [],
        projectionVersion: '1',
        ref,
        searchableText: [],
        sourceRevision: '1',
        structured: {
          codes: [],
          facetDictionary: { binding, entries: [{ facet, payload: coreSearchStableJson(category), term }] },
          facets: [{ facet, values: [{ kind: 'term' as const, value: term }] }],
          fields: [{ role: 't', text: 'Stůl' }],
          members: [],
          metrics: [],
        },
        title: 'Stůl',
      })),
    );
  return { profile, profileFingerprint: coreSearchStructuredProfileFingerprint(profile), publish, registration, unit };
});

/**
 * One published page use as Content's runner read hands it over: its title, the Products and Variants its title unit
 * names, and its seo summary and description texts, of which Content leaves out every one that names a Catalog record.
 */
export interface PublishedPage {
  readonly productIds?: readonly string[];
  /** The exact target the page is determined at; the Tenant unless named. */
  readonly publicationScope?: PublishedSearchScope;
  readonly texts?: readonly string[];
  readonly title: string;
  readonly useKey: string;
  readonly variantIds?: readonly string[];
}

const pageId = (useKey: string, kind: number) => {
  let hash = 0;
  for (const point of useKey) {
    hash = (hash * 31 + (point.codePointAt(0) ?? 0)) % 1_000_000_000;
  }
  return `${String(kind).padStart(8, '0')}-0000-4000-8000-${String(hash).padStart(12, '0')}`;
};

/** The ids Content states for a page use, derived from its key so a page keeps them across publications. */
export const publishedPageIds = (useKey: string) => ({
  contentId: pageId(useKey, 71),
  revisionId: pageId(useKey, 73),
  variantId: pageId(useKey, 72),
});

/** The storefront a released Tenant page is asked for when a test names none. */
const GUEST_SHOP = { channel: 'B2C', storefrontAppId: '' } as const;

/** The exact target of a released page, for the test storefront `shop` on its channel. */
const releasedScope = (
  scope: PublishedSearchScope,
  shop: { readonly channel: string; readonly storefrontAppId: string },
) => {
  if (scope === 'TENANT') {
    return { kind: scope };
  }
  return scope === 'CHANNEL'
    ? { channel: shop.channel, kind: scope }
    : { channel: shop.channel, kind: scope, storefrontAppId: shop.storefrontAppId };
};

/** The Content hit Search releases for a published page: the identity Content's keyed check confirms. */
export const publishedContentHit = (
  tenantId: string,
  language: string,
  { publicationScope = 'TENANT', title, useKey }: PublishedPage,
  shop: { readonly channel: string; readonly storefrontAppId: string } = GUEST_SHOP,
) => {
  const { contentId, revisionId, variantId } = publishedPageIds(useKey);
  return Schema.decodeUnknownSync(CommerceSearchContentHitSchema)({
    identity: {
      contentRef: {
        moduleId: 'commerce.content',
        resourceId: contentId,
        resourceType: 'commerce.content.content',
        tenantId,
      },
      kind: 'content',
      language,
      pageUse: useKey,
      publicationRevision: revisionId,
      publicationScope: releasedScope(publicationScope, shop),
      representationId: variantId,
    },
    title,
  });
};

const rowOf = ({
  productIds = [],
  publicationScope = 'TENANT',
  texts = [],
  title,
  useKey,
  variantIds = [],
}: PublishedPage): PublishedStorefrontDocumentRow => ({
  ...publishedPageIds(useKey),
  namedCatalog: { productIds, variantIds },
  publicationScope,
  texts,
  title: Option.some(title),
  useKey,
});

export const contentGroupUnit = Effect.fnUntraced(function* contentGroupUnit(input: {
  readonly languageTag: 'cs' | 'en';
  readonly options: SearchOptions;
  /** The page choice whose pages the unit holds; the test storefront's B2C registration unless named. */
  readonly pageChoice?: ContentPageChoice;
  readonly storefrontAppId: string;
  readonly tenantId: string;
  readonly unitId: string;
}) {
  const { languageTag, options, storefrontAppId, tenantId } = input;
  const pageChoice = input.pageChoice ?? pageChoiceOf(TEST_STOREFRONT_REGISTRATION);
  const unitId = yield* Schema.decodeUnknownEffect(GroupUnitIdSchema)(input.unitId);
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'CONTENT',
    language: languageTag,
    metrics: [],
    options,
  });
  const { registration, unit } = yield* groupRegistration(
    { groupKind: 'CONTENT', languageTag, profile, storefrontAppId, unitId },
    tenantId,
  );
  const binding = Result.getOrThrow(resolveCoreSearchStructuredProfile(registration, unit));
  if (binding === undefined) {
    return yield* Effect.die('A Content group unit is structured');
  }
  const pointer: DiscoveryGroupPointer = {
    pageChoice: Option.some(pageChoice),
    profile,
    profileFingerprint: coreSearchStableDigest([
      coreSearchStructuredProfileFingerprint(profile),
      pageChoice.channel,
      pageChoice.storefrontApplicationId,
    ]),
    unitId,
  };
  /** Builds the unit from these pages and activates it; a page the builder skips is not indexed. */
  const publish = (projection: CoreSearchProjectionStoreService, pages: readonly PublishedPage[]) =>
    activateUnit(
      projection,
      unit,
      unitId,
      pages.flatMap((page) => {
        const outcome = contentGroupDocument(rowOf(page), { binding, projectionVersion: '1' });
        return outcome.kind === 'document' ? [outcome.document] : [];
      }),
    );
  const readRegistration: CoreSearchProjectionRegistration = { ...registration, validateCoverage: () => Effect.void };
  return { pointer, publish, registration: readRegistration, unit };
});
