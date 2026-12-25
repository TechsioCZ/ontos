import { randomUUID } from 'node:crypto';

import { AssortmentProductClassificationBatchV1ResponseSchema } from '@app/catalog/api/assortment-product-classification-batch-v1';
import type { AssortmentProductClassificationBatchV1Request } from '@app/catalog/api/assortment-product-classification-batch-v1';
import { SelectionStockMeaningResponseSchema } from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import type {
  SelectionStockMeaningAnswer,
  SelectionStockMeaningItem,
  SelectionStockMeaningRequest,
} from '@app/catalog-customer-product-contracts/selection-stock-meaning';
import { ResolveCommerceMarketResponseSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { ResolveCommerceMarketRequest } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { CallUnavailableSchema } from '@app/core-runtime/sdk';
import type { ReadServiceFactory } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { CurrentStorefrontApplicationRequest } from '@app/storefront-registry-contracts/current-storefront-application';
import { DateTime, Effect, Schema } from 'effect';

import { storefrontProductListingCalls } from '../../src/api/storefront-product-listing.read.ts';
import { storefrontPurchaseEligibilityCalls } from '../../src/api/storefront-purchase-eligibility.read.ts';
import { storefrontVisibilityServicesForTransaction } from '../../src/services/storefront-decision-source.ts';
import type { StorefrontVisibilityContext } from '../../src/services/storefront-decision-source.ts';
import { storefrontPurchaseServicesForTransaction } from '../../src/services/storefront-purchase-decision-source.ts';
import type { StorefrontPurchaseContext } from '../../src/services/storefront-purchase-decision-source.ts';
import type { GuestVisibilityFixture } from './guest-visibility-fixture.ts';

/** What Catalog knows of one Product: its direct categories, an unclassifiable state, or nothing. */
export type CatalogProductFact = 'ABSENT' | 'UNCLASSIFIABLE' | readonly string[];

/**
 * The three foreign owners of an anonymous visibility request, answering through their public contracts. A test
 * changes their facts between calls; the Assortment side stays the real owner on real PostgreSQL.
 */
export interface OwnerWorld {
  readonly applicationChannels: readonly ('B2B' | 'B2C')[];
  readonly applicationRevision: number;
  /** Child Category id to parent Category id. */
  readonly categoryParents: ReadonlyMap<string, string>;
  readonly categoryRevision: number;
  readonly classificationProven: boolean;
  readonly marketOutcome: 'MARKET_RESOLVED' | 'MARKET_SELECTION_REQUIRED' | 'MARKET_NOT_ACTIVE';
  readonly marketRevision: number;
  /** What Catalog states of the asked Selection, Unit and Quantity, and the revision a stated meaning rests on. */
  readonly meaning: 'SELECTION_NOT_CURRENT' | 'STATED';
  /** What Catalog states of one Variant of several, in place of the facts of all. */
  readonly meaningByVariant?: ReadonlyMap<
    string,
    Partial<Pick<OwnerWorld, 'meaning' | 'meaningRevision' | 'meaningTimes' | 'unavailable'>>
  >;
  readonly meaningId?: string;
  readonly meaningRevision: number;
  /** How Catalog fails a question about more than one item; it answers one about a single item. */
  readonly meaningSets?: 'INCOMPLETE' | 'REFUSED';
  readonly meaningSources?: readonly [string, ...string[]];
  readonly meaningTimes?: (
    now: DateTime.Utc,
  ) => Pick<Extract<SelectionStockMeaningAnswer, { outcome: 'STATED' }>, 'assessedAt' | 'validUntil'>;
  readonly products: ReadonlyMap<string, CatalogProductFact>;
  /** The Channels the application states as open to anyone for publication; it states none by default. */
  readonly publicChannels?: readonly ('B2B' | 'B2C')[];
  readonly unavailable?: 'application' | 'classification' | 'market' | 'meaning';
}

export const ownerWorld = (overrides: Partial<OwnerWorld> = {}): OwnerWorld => ({
  applicationChannels: ['B2C'],
  applicationRevision: 1,
  categoryParents: new Map(),
  categoryRevision: 1,
  classificationProven: true,
  marketOutcome: 'MARKET_RESOLVED',
  marketRevision: 1,
  meaning: 'STATED',
  meaningRevision: 1,
  products: new Map(),
  ...overrides,
});

/** What the owners' answers and the owner transaction need of a fixture, whether its database is real or scripted. */
export type StorefrontOwnerFixture = Pick<
  GuestVisibilityFixture,
  'asRuntime' | 'legalEntityId' | 'marketId' | 'scope' | 'storefrontApplicationId' | 'tenantId'
>;

const down = Effect.succeed(CallUnavailableSchema.make({ reason: 'owner unavailable', retryable: true }));

/** A provider answer decoded by its own public response schema, as Core's route decodes it. */
const answered = <A, I, Wire>(schema: Schema.Codec<A, I>, wire: Wire): Effect.Effect<CallOutcome<A>> =>
  Schema.decodeUnknownEffect(schema)(wire).pipe(
    Effect.orDie,
    Effect.map((value) => ({ _tag: 'Ok', value })),
  );

const applicationAnswer = (
  world: OwnerWorld,
  fixture: StorefrontOwnerFixture,
  request: CurrentStorefrontApplicationRequest,
) => {
  const identity = {
    effectiveAt: request.effectiveAt,
    requestedChannel: request.requestedChannel,
    storefrontAppId: request.storefrontAppId,
    tenantId: request.tenantId,
  };
  const ownerRevision = `storefront-application:${fixture.storefrontApplicationId}:r${world.applicationRevision}`;
  if (!world.applicationChannels.includes(request.requestedChannel)) {
    return answered(CurrentStorefrontApplicationResponseSchema, {
      ...identity,
      allowedChannels: world.applicationChannels,
      outcome: 'CHANNEL_NOT_ALLOWED',
      ownerRevision,
      reason: 'Channel not allowed',
    });
  }
  return answered(CurrentStorefrontApplicationResponseSchema, {
    ...identity,
    allowedChannels: world.applicationChannels,
    allowedOrigins: [],
    effectiveInterval: { effectiveFrom: '2020-01-01T00:00:00.000Z' },
    lifecycle: 'ACTIVE',
    observedAt: request.effectiveAt,
    outcome: 'CURRENT',
    ownerRevision,
    ...(world.publicChannels === undefined ? undefined : { publicPublicationChannels: world.publicChannels }),
    storefrontApplicationId: fixture.storefrontApplicationId,
  });
};

const compositionRevision = 'composition-revision-1';
const marketIds = { association: randomUUID(), definitionRevision: randomUUID() };

const marketAnswer = (world: OwnerWorld, fixture: StorefrontOwnerFixture, request: ResolveCommerceMarketRequest) => {
  const { tenantId } = fixture;
  const ref = (resourceType: string, resourceId: string) => ({
    moduleId: 'commerce.market-catalog' as const,
    resourceId,
    resourceType,
    tenantId,
  });
  const at = DateTime.formatIso(request.effectiveAt);
  const completenessEvidence = {
    observedAt: at,
    ownerRevision: `market-eligibility:v1:${world.marketRevision}`,
    scope: { kind: 'EXACT_PREDICATE' as const, predicateRef: 'market-eligibility:v1:guest-shop:B2C' },
  };
  if (world.marketOutcome === 'MARKET_NOT_ACTIVE') {
    return answered(ResolveCommerceMarketResponseSchema, { outcome: 'MARKET_NOT_ACTIVE', reason: 'Not active' });
  }
  const tuple = (marketId: string) => ({
    associationRef: ref('commerce.market-catalog.storefront-association', marketIds.association),
    associationRevision: 1,
    channel: request.channel,
    marketDefinitionRevisionRef: ref(
      'commerce.market-catalog.market-definition-revision',
      marketIds.definitionRevision,
    ),
    marketRef: ref('commerce.market-catalog.market', marketId),
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: fixture.legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
    supportedLocales: ['cs-CZ'],
  });
  const base = { completenessEvidence, effectiveAt: at, evaluatedAt: at };
  const response =
    world.marketOutcome === 'MARKET_SELECTION_REQUIRED'
      ? { ...base, choices: [tuple(fixture.marketId), tuple(randomUUID())], outcome: 'MARKET_SELECTION_REQUIRED' }
      : {
          ...base,
          associationRevision: 1,
          marketDefinitionRevisionRef: tuple(fixture.marketId).marketDefinitionRevisionRef,
          outcome: 'MARKET_RESOLVED',
          selectedTuple: tuple(fixture.marketId),
          selectionSource: 'SOLE_ELIGIBLE',
        };
  return answered(ResolveCommerceMarketResponseSchema, response);
};

export const classificationAnswer = (
  world: OwnerWorld,
  tenantId: string,
  { request }: AssortmentProductClassificationBatchV1Request,
) => {
  const ownerRevision = `assignments:${world.categoryRevision};hierarchy:1`;
  if (request.operation === 'VERIFY_CURRENT') {
    const { classification } = request.observation;
    const current =
      classification.state === 'PROVEN'
        ? classification.completeness.ownerRevision === ownerRevision
        : !world.classificationProven;
    return answered(AssortmentProductClassificationBatchV1ResponseSchema, {
      operation: 'VERIFY_CURRENT',
      status: current ? 'CURRENT' : 'STALE',
    });
  }
  const category = (resourceId: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.product-category',
    tenantId,
  });
  const chain = (id: string): readonly string[] => {
    const parent = world.categoryParents.get(id);
    return parent === undefined ? [] : [parent, ...chain(parent)];
  };
  const products = request.productIds.map((productId) => {
    const productRef = {
      moduleId: 'commerce.catalog',
      resourceId: productId,
      resourceType: 'commerce.catalog.product',
      tenantId,
    };
    const fact = world.products.get(productId) ?? [];
    if (fact === 'ABSENT') {
      return { productRef, status: 'NOT_FOUND' };
    }
    if (fact === 'UNCLASSIFIABLE' || !world.classificationProven) {
      return { productRef, status: 'UNAVAILABLE' };
    }
    const referenced = [...new Set(fact.flatMap((id) => [id, ...chain(id)]))];
    return {
      ancestries: referenced.map((id) => ({ ancestors: chain(id).map(category), categoryRef: category(id) })),
      directCategories: fact.map(category),
      productRef,
      status: 'CLASSIFIED',
    };
  });
  const at = DateTime.formatIso(request.effectiveAt);
  const classification = world.classificationProven
    ? {
        completeness: {
          observedAt: at,
          ownerRevision,
          scope: { declaredScopeRef: 'tenant', kind: 'SAFELY_BROADER_SCOPE', predicateRef: 'batch' },
        },
        revision: { assignments: world.categoryRevision, hierarchy: 1 },
        state: 'PROVEN',
      }
    : { state: 'UNPROVEN' };
  return answered(AssortmentProductClassificationBatchV1ResponseSchema, {
    observation: { classification, effectiveAt: at, observedAt: at, products },
    operation: 'OBSERVE',
  });
};

const itemMeaning = (
  world: OwnerWorld,
  { selection: { variantRef } }: SelectionStockMeaningItem,
  now: DateTime.Utc,
) => {
  const own = { ...world, ...world.meaningByVariant?.get(variantRef.resourceId) };
  if (own.unavailable === 'meaning') {
    return { outcome: 'UNAVAILABLE' };
  }
  return own.meaning === 'STATED'
    ? {
        ...(own.meaningTimes?.(now) ?? { assessedAt: DateTime.formatIso(now) }),
        exactSelectionMeaning: {
          id: own.meaningId ?? `catalog-variant:${variantRef.resourceId}`,
          kind: 'PRODUCT_VARIANT',
        },
        outcome: 'STATED',
        sourceRevisionRefs: own.meaningSources ?? [
          `commerce.catalog.variant:${variantRef.resourceId}@${own.meaningRevision}`,
        ],
      }
    : { outcome: own.meaning };
};

const meaningAnswer = (world: OwnerWorld, { items }: SelectionStockMeaningRequest) => {
  if (items.length > 1 && world.meaningSets === 'REFUSED') {
    return down;
  }
  const answering = items.length > 1 && world.meaningSets === 'INCOMPLETE' ? items.slice(1) : items;
  return DateTime.now.pipe(
    Effect.flatMap((now) =>
      answered(SelectionStockMeaningResponseSchema, {
        answers: answering.map((item) => itemMeaning(world, item, now)),
      }),
    ),
  );
};

export const OwnerCallSchema = Schema.Literals([
  'application',
  'classification-observe',
  'classification-verify',
  'market',
  'meaning',
]);
type OwnerCall = typeof OwnerCallSchema.Type;

export interface VisibilityContextOptions {
  /**
   * Called before each foreign call is answered, with the number of calls already answered for that owner and what the
   * call asks about: the Variants whose meaning is asked, or the Products to classify.
   */
  readonly onCall?: (owner: OwnerCall, previous: number, about: readonly string[]) => Effect.Effect<void>;
  /** The owners' facts; read again for every call so a test can change them mid-request. */
  readonly world: () => OwnerWorld;
}

/** One real transaction of the Assortment request login over the real Assortment owner services; a failed body rolls back. */
const ownerTransaction = <Services, A, E, R>(
  fixture: StorefrontOwnerFixture,
  factory: ReadServiceFactory<Services>,
  body: (services: Services) => Effect.Effect<A, E, R>,
) =>
  fixture
    .asRuntime((scoped) => factory(scoped, fixture.scope, compositionRevision).pipe(Effect.flatMap(body)))
    .pipe(Effect.catchTag(['SqlError', 'OperationContextUnavailable'], Effect.die));

/** The foreign owners' answers to one request, from their facts as they are at the moment of each call. */
const ownerAnswers = (fixture: StorefrontOwnerFixture, { onCall, world }: VisibilityContextOptions) => {
  const counts = new Map<string, number>();
  /** Runs the test's hook, then answers from the owners' facts as they are at that moment. */
  const owner = <A>(
    name: OwnerCall,
    outage: OwnerWorld['unavailable'],
    answer: () => Effect.Effect<CallOutcome<A>>,
    about: readonly string[] = [],
  ): Effect.Effect<CallOutcome<A>> => {
    const previous = counts.get(name) ?? 0;
    counts.set(name, previous + 1);
    const hook = onCall === undefined ? Effect.void : onCall(name, previous, about);
    return hook.pipe(Effect.andThen(Effect.suspend(() => (world().unavailable === outage ? down : answer()))));
  };
  return {
    application: (request: CurrentStorefrontApplicationRequest) =>
      owner('application', 'application', () => applicationAnswer(world(), fixture, request)),
    classification: (request: AssortmentProductClassificationBatchV1Request) =>
      owner(
        request.request.operation === 'OBSERVE' ? 'classification-observe' : 'classification-verify',
        'classification',
        () => classificationAnswer(world(), fixture.tenantId, request),
        request.request.operation === 'OBSERVE'
          ? request.request.productIds
          : request.request.observation.products.map(({ productRef }) => productRef.resourceId),
      ),
    market: (request: ResolveCommerceMarketRequest) =>
      owner('market', 'market', () => marketAnswer(world(), fixture, request)),
    selectionMeaning: (request: SelectionStockMeaningRequest) =>
      owner(
        'meaning',
        'meaning',
        () => meaningAnswer(world(), request),
        request.items.map(({ selection: { variantRef } }) => variantRef.resourceId),
      ),
  };
};

const operationAt = DateTime.makeUnsafe('2030-01-01T00:00:00.000Z');

/**
 * The read's capabilities: Core's own stand-in rules (no call inside a transaction, none undeclared) around real
 * transactions of the Assortment request login against the real Assortment owner services.
 */
export const visibilityContext = (
  fixture: StorefrontOwnerFixture,
  options: VisibilityContextOptions,
): StorefrontVisibilityContext => {
  const { application, classification, market } = ownerAnswers(fixture, options);
  const standIn = makeExecutionStandIn(storefrontProductListingCalls, {
    answers: { application, classification, market },
    operationAt,
    services: () => null,
  });
  return {
    call: standIn.call,
    scope: fixture.scope,
    transaction: (body) =>
      standIn.transaction((_none, facts) =>
        ownerTransaction(fixture, storefrontVisibilityServicesForTransaction, (services) => body(services, facts)),
      ),
  };
};

/** The same capabilities for the purchase decision, which also asks Catalog what exactly is selected. */
export const purchaseContext = (
  fixture: StorefrontOwnerFixture,
  options: VisibilityContextOptions,
): StorefrontPurchaseContext => {
  const standIn = makeExecutionStandIn(storefrontPurchaseEligibilityCalls, {
    answers: ownerAnswers(fixture, options),
    operationAt,
    services: () => null,
  });
  return {
    call: standIn.call,
    scope: fixture.scope,
    transaction: (body) =>
      standIn.transaction((_none, facts) =>
        ownerTransaction(fixture, storefrontPurchaseServicesForTransaction, (services) => body(services, facts)),
      ),
  };
};
