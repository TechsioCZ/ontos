// Which variant cards each homepage section shows one customer on one domain, and why a manual item has none (#2466).
// The storefront and the staff preview share every rule here; only what they report differs.
import type {
  HomepageSection,
  HomepageSectionAutomaticRules,
  HomepageSectionFilters,
  HomepageSectionManualItem,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type { HomepageSectionVariantSummary } from '@app/merchandise-storefront-contracts/homepage-sections/management';
import { homepageSectionVariantPath } from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import type {
  HomepageSectionCard,
  HomepageSectionContext,
  HomepageSectionOmission,
  HomepageSectionOmittedItem,
  HomepageSectionPreview,
  HomepageSectionsPreviewRequest,
  HomepageSectionsPreviewResponse,
  ResolvedHomepageSection,
  ResolvedHomepageSectionsRequest,
  ResolvedHomepageSectionsResponse,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import type { VariantId } from '@app/merchandise-storefront-contracts/merchandise-model';
import { Array as EffectArray, DateTime, Effect, Match, Option, Random, Stream, Struct } from 'effect';

import type { MerchandiseStoreFailure } from '../../merchandise-store.ts';
import type {
  HomepageCandidateOrder,
  HomepageCardPrice,
  HomepageSectionPriceRange,
  HomepageSectionResolverPorts,
  HomepageSectionStore,
  HomepageSectionStoreError,
  HomepageStockCoverage,
  HomepageVariant,
} from './ports.ts';

/** How many times one section asks the owners about its next automatic candidates. */
const CANDIDATE_ROUNDS = 4;
/** Variants one section reads before it stops turning pages: what its rounds of the largest batch can check. */
const CANDIDATES_READ = 120;
const CANDIDATE_PAGES = 3;
/** Sections that ask the owners at the same time. */
const SECTIONS_AT_ONCE = 4;

type Prices = ReadonlyMap<VariantId, HomepageCardPrice>;
type Judgement =
  | { readonly card: HomepageSectionCard; readonly eligible: true }
  | { readonly eligible: false; readonly omission: HomepageSectionOmission };

const notVisible: HomepageSectionOmission = { reason: 'not-visible-on-domain' };
const unknownAvailability: HomepageSectionOmission = { reason: 'availability-unknown' };
const refused = (omission: HomepageSectionOmission): Judgement => ({ eligible: false, omission });
const idOf = ({ variant }: HomepageVariant) => variant.variantId;

const cardOf = (
  variant: HomepageVariant,
  productSlug: string,
  price: HomepageCardPrice | undefined,
): HomepageSectionCard => {
  const card = {
    ...Struct.pick(variant, [
      'catalogVariantId',
      'imageAlt',
      'imageSrc',
      'localizedProductName',
      'localizedVariantName',
      'parameters',
      'productName',
      'variant',
      'variantCode',
      'variantName',
    ]),
    detailPath: homepageSectionVariantPath(productSlug, variant.variant),
  };
  return price === undefined ? card : { ...card, price };
};

/** Every rule a card must pass, on the exact variants: visible and sellable here, priced, and wholly in stock. */
const judge = Effect.fn('HomepageSections.judge')(function* judge(
  ports: HomepageSectionResolverPorts,
  context: HomepageSectionContext,
  minimumStock: number,
  variants: readonly HomepageVariant[],
) {
  const offered = variants.filter(({ productSlug }) => productSlug !== undefined);
  if (offered.length === 0) {
    return new Map<VariantId, Judgement>();
  }
  const [access, shown] = yield* Effect.all(
    [ports.access.decide(context, offered), ports.prices.read(context, offered)],
    { concurrency: 1 },
  );
  const sellable = offered.filter(
    (variant) =>
      access.get(idOf(variant)) === 'allowed' && (shown.status === 'not-shown' || shown.prices.has(idOf(variant))),
  );
  const requiredOf = (variant: HomepageVariant) => Math.max(variant.minimumOrderableQuantity, minimumStock);
  const coverage =
    sellable.length === 0
      ? undefined
      : yield* ports.stock.cover(
          context,
          sellable.map((variant) => ({ requiredQuantity: requiredOf(variant), variant })),
        );
  const judgementOf = (variant: HomepageVariant): Judgement => {
    const { productSlug } = variant;
    const decision = access.get(idOf(variant)) ?? 'unverifiable';
    if (decision === 'unverifiable') {
      return refused(unknownAvailability);
    }
    const price = shown.status === 'shown' ? shown.prices.get(idOf(variant)) : undefined;
    if (productSlug === undefined || decision === 'refused' || (shown.status === 'shown' && price === undefined)) {
      return refused(notVisible);
    }
    return Match.value<HomepageStockCoverage>(coverage?.get(idOf(variant)) ?? 'unverifiable').pipe(
      Match.withReturnType<Judgement>(),
      Match.when('covered', () => ({ card: cardOf(variant, productSlug, price), eligible: true })),
      Match.when('insufficient', () =>
        refused({ neededQuantity: requiredOf(variant), reason: 'insufficient-stock', unit: variant.unit }),
      ),
      Match.when('not-offered', () => refused(notVisible)),
      Match.whenOr('on-demand-only', 'sold-out', () => refused({ reason: 'sold-out' })),
      Match.when('unverifiable', () => refused(unknownAvailability)),
      Match.exhaustive,
    );
  };
  return new Map(offered.map((variant) => [idOf(variant), judgementOf(variant)] as const));
});

const discountOf = ({ grossMinor, originalGrossMinor }: HomepageCardPrice) =>
  originalGrossMinor === undefined || originalGrossMinor <= grossMinor
    ? 0
    : (originalGrossMinor - grossMinor) / originalGrossMinor;

const holdsParameter = (
  { inheritedParameters, parameters }: HomepageVariant,
  { label, unit, values }: NonNullable<HomepageSectionFilters['parameters']>[number],
) =>
  [...parameters, ...inheritedParameters].some(
    (parameter) => parameter.label === label && parameter.unit === unit && values.includes(parameter.value),
  );

/** All groups must hold, one value of a group is enough. A rule about a price never selects a variant without one. */
const matches = (
  filters: HomepageSectionFilters,
  range: Option.Option<HomepageSectionPriceRange>,
  variant: HomepageVariant,
  price: HomepageCardPrice | undefined,
) =>
  (filters.brands === undefined || (variant.brand !== undefined && filters.brands.includes(variant.brand))) &&
  (filters.categoryIds === undefined || filters.categoryIds.some((id) => variant.categoryIds.includes(id))) &&
  (filters.flags === undefined || filters.flags.some((flag) => variant.flags.includes(flag))) &&
  (filters.parameters ?? []).every((parameter) => holdsParameter(variant, parameter)) &&
  (filters.onSale === undefined || (price !== undefined && discountOf(price) > 0)) &&
  (filters.priceRange === undefined ||
    Option.exists(
      range,
      ({ currency, maximumGrossMinor, minimumGrossMinor }) =>
        price?.currency === currency &&
        price.grossMinor >= (minimumGrossMinor ?? 0) &&
        price.grossMinor <= (maximumGrossMinor ?? Number.POSITIVE_INFINITY),
    ));

const compareText = (left: string, right: string) => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};
const byCodeThenId = (
  left: { readonly variantCode: string; readonly variantId: string },
  right: { readonly variantCode: string; readonly variantId: string },
) => compareText(left.variantCode, right.variantCode) || compareText(left.variantId, right.variantId);

type DirectSort = Exclude<HomepageSectionAutomaticRules['sort']['by'], 'bestselling'>;

interface PricedVariant {
  readonly price: HomepageCardPrice | undefined;
  readonly variant: HomepageVariant;
}

/** The lower rank comes first; a variant without a price has no place in an order by price. */
const rankOf = (by: Exclude<DirectSort, 'random'>, { price, variant }: PricedVariant): number | undefined => {
  if (by === 'newest') {
    return -DateTime.toEpochMillis(variant.createdAt);
  }
  if (price === undefined) {
    return undefined;
  }
  if (by === 'discount-desc') {
    return -discountOf(price);
  }
  return by === 'price-asc' ? price.grossMinor : -price.grossMinor;
};

const sorted = (by: DirectSort, candidates: readonly PricedVariant[]) =>
  by === 'random'
    ? Random.shuffle(candidates.map(({ variant }) => variant))
    : Effect.succeed(
        candidates
          .flatMap((candidate) => {
            const rank = rankOf(by, candidate);
            const { variant } = candidate;
            return rank === undefined
              ? []
              : [{ rank, variant, variantCode: variant.variantCode, variantId: idOf(variant) }];
          })
          .toSorted((left, right) => left.rank - right.rank || byCodeThenId(left, right))
          .map(({ variant }) => variant),
      );

/** What one section needs from this company's rows, read before any other owner is asked. */
interface SectionRows {
  readonly automatic?: {
    /** Unfiltered and, but for the best sellers, unsorted. */
    readonly candidates: readonly HomepageVariant[];
    readonly priceRange: Option.Option<HomepageSectionPriceRange>;
    readonly salesData?: NonNullable<HomepageSectionPreview['salesData']>;
  };
  /** The manual variants still in the catalogue. */
  readonly manual: readonly HomepageVariant[];
}

const readCandidates = Effect.fn('HomepageSections.readCandidates')(function* readCandidates(
  { catalogue }: HomepageSectionStore,
  filters: HomepageSectionFilters,
  order: HomepageCandidateOrder,
) {
  const wanted = order.by === 'bestselling' ? new Set(order.variantIds) : undefined;
  const read = yield* Stream.paginate({ count: 0, offset: 0, page: 1 }, ({ count, offset, page }) =>
    catalogue.candidates(filters, offset, order).pipe(
      Effect.map(({ nextOffset, variants }) => {
        const kept = variants.filter((variant) => wanted === undefined || wanted.has(idOf(variant)));
        const total = count + kept.length;
        return [
          kept,
          nextOffset === undefined || page === CANDIDATE_PAGES || total >= CANDIDATES_READ
            ? Option.none()
            : Option.some({ count: total, offset: nextOffset, page: page + 1 }),
        ] as const;
      }),
    ),
  ).pipe(Stream.runCollect);
  const found = new Map(read.map((variant) => [idOf(variant), variant] as const));
  return order.by === 'bestselling' ? order.variantIds.flatMap((id) => found.get(id) ?? []) : [...found.values()];
});

const readAutomatic = Effect.fn('HomepageSections.readAutomatic')(function* readAutomatic(
  store: HomepageSectionStore,
  { domain }: HomepageSectionContext,
  { filters, sort }: HomepageSectionAutomaticRules,
): Effect.fn.Return<NonNullable<SectionRows['automatic']>, MerchandiseStoreFailure> {
  const priceRange =
    filters.priceRange === undefined
      ? Option.none<HomepageSectionPriceRange>()
      : yield* store.catalogue.priceRange(filters.priceRange);
  const narrowing = Option.match(priceRange, {
    onNone: () => filters,
    onSome: (converted) => ({ ...filters, priceRange: converted }),
  });
  /** A range that cannot be compared in this market selects nothing. */
  const selectsNothing = filters.priceRange !== undefined && Option.isNone(priceRange);
  if (sort.by !== 'bestselling') {
    return { candidates: selectsNothing ? [] : yield* readCandidates(store, narrowing, sort), priceRange };
  }
  const sales = yield* store.sales.rank({ domain, period: sort.salesPeriod });
  if (sales.status === 'unavailable') {
    return { candidates: [], priceRange, salesData: 'unavailable' };
  }
  const ranked = sales.ranking
    .toSorted((left, right) => right.distinctOrders - left.distinctOrders || byCodeThenId(left, right))
    .map(({ variantId }) => variantId);
  const variantIds = [...new Set(ranked)];
  return {
    candidates:
      selectsNothing || variantIds.length === 0
        ? []
        : yield* readCandidates(store, narrowing, { by: 'bestselling', variantIds }),
    priceRange,
    salesData: variantIds.length === 0 ? 'no-sales' : 'available',
  };
});

const readSection = Effect.fn('HomepageSections.readSection')(function* readSection(
  store: HomepageSectionStore,
  context: HomepageSectionContext,
  { settings: { selection } }: HomepageSection,
): Effect.fn.Return<SectionRows, MerchandiseStoreFailure> {
  const manual =
    selection.mode === 'automatic' || selection.items.length === 0
      ? []
      : yield* store.catalogue.byIds([...new Set(selection.items.map(({ variant }) => variant.variantId))]);
  return selection.mode === 'manual'
    ? { manual }
    : { automatic: yield* readAutomatic(store, context, selection.automatic), manual };
});

/** The stored sections and, of the `wanted` ones, the rows their content is decided from: one short transaction. */
const readSections = (
  ports: HomepageSectionResolverPorts,
  context: HomepageSectionContext,
  wanted: (section: HomepageSection) => boolean,
) =>
  ports.inStore(
    context,
    Effect.fnUntraced(function* readStored(store) {
      const stored = yield* store.sections.list;
      const read = yield* Effect.forEach(
        stored.filter(wanted),
        (section) => readSection(store, context, section).pipe(Effect.map((rows) => ({ rows, section }))),
        { concurrency: 1 },
      );
      return { read, stored };
    }),
  );

/** The candidates that pass the filters, in order; the eligibility is not checked yet. */
const candidatesOf = Effect.fn('HomepageSections.candidates')(function* candidatesOf(
  ports: HomepageSectionResolverPorts,
  context: HomepageSectionContext,
  { filters, sort }: HomepageSectionAutomaticRules,
  { candidates, priceRange }: NonNullable<SectionRows['automatic']>,
) {
  const answer = yield* ports.prices.read(context, candidates);
  const prices: Prices = answer.status === 'shown' ? answer.prices : new Map();
  const matching = candidates.flatMap((variant) => {
    const price = prices.get(idOf(variant));
    return matches(filters, priceRange, variant, price) ? [{ price, variant }] : [];
  });
  return sort.by === 'bestselling' ? matching.map(({ variant }) => variant) : yield* sorted(sort.by, matching);
});

/**
 * The first `limit` eligible candidates outside `placed`; a refused candidate only makes room for the next one, for as
 * many rounds as one section may ask.
 */
const automaticCards = (
  ports: HomepageSectionResolverPorts,
  context: HomepageSectionContext,
  minimumStock: number,
  candidates: readonly HomepageVariant[],
  limit: number,
  placed: ReadonlySet<VariantId>,
) =>
  limit === 0
    ? Effect.succeed([])
    : Stream.fromIterable(
        EffectArray.chunksOf(
          candidates.filter((variant) => !placed.has(idOf(variant))),
          ports.stock.batchSize,
        ).slice(0, CANDIDATE_ROUNDS),
      ).pipe(
        Stream.mapEffect(
          (batch) =>
            judge(ports, context, minimumStock, batch).pipe(
              Effect.map((judgements) =>
                batch.flatMap((variant) => {
                  const judgement = judgements.get(idOf(variant));
                  return judgement?.eligible === true ? [judgement.card] : [];
                }),
              ),
            ),
          { concurrency: 1 },
        ),
        Stream.flattenIterable,
        Stream.take(limit),
        Stream.runCollect,
      );

const summaryOf = (variant: HomepageVariant): HomepageSectionVariantSummary =>
  Struct.pick(variant, ['imageSrc', 'parameters', 'productName', 'variant', 'variantCode', 'variantName']);

interface JudgedItem {
  readonly item: HomepageSectionManualItem;
  readonly judgement: Judgement;
  readonly known: HomepageVariant | undefined;
}

/** The manual items by position, each variant once, with the verdict of this context. */
const judgedItems = Effect.fn('HomepageSections.judgedItems')(function* judgedItems(
  ports: HomepageSectionResolverPorts,
  context: HomepageSectionContext,
  minimumStock: number,
  items: readonly HomepageSectionManualItem[],
  found: readonly HomepageVariant[],
) {
  const byVariant = new Map<VariantId, HomepageSectionManualItem>();
  for (const item of items.toSorted((left, right) => left.position - right.position)) {
    if (!byVariant.has(item.variant.variantId)) {
      byVariant.set(item.variant.variantId, item);
    }
  }
  const known = new Map(
    found.flatMap((variant) =>
      byVariant.get(idOf(variant))?.variant.productId === variant.variant.productId
        ? [[idOf(variant), variant] as const]
        : [],
    ),
  );
  const judgements = yield* judge(ports, context, minimumStock, [...known.values()]);
  return [...byVariant].map(([id, item]): JudgedItem => ({
    item,
    judgement: judgements.get(id) ?? { eligible: false, omission: notVisible },
    known: known.get(id),
  }));
});

const omittedItem = ({ item, known }: JudgedItem, omission: HomepageSectionOmission): HomepageSectionOmittedItem => {
  const omitted = { omission, position: item.position, variant: item.variant };
  return known === undefined ? omitted : { ...omitted, summary: summaryOf(known) };
};

type SectionContent = Pick<HomepageSectionPreview, 'cards' | 'omittedItems' | 'salesData'>;

const contentOf = Effect.fn('HomepageSections.content')(function* contentOf(
  ports: HomepageSectionResolverPorts,
  context: HomepageSectionContext,
  { settings: { maximumCards, minimumStock = 0, selection } }: HomepageSection,
  { automatic: rows, manual }: SectionRows,
): Effect.fn.Return<SectionContent> {
  const judged =
    selection.mode === 'automatic' ? [] : yield* judgedItems(ports, context, minimumStock, selection.items, manual);
  if (selection.mode === 'manual') {
    const cards: HomepageSectionCard[] = [];
    const omittedItems: HomepageSectionOmittedItem[] = [];
    for (const entry of judged) {
      if (!entry.judgement.eligible) {
        omittedItems.push(omittedItem(entry, entry.judgement.omission));
      } else if (cards.length < maximumCards) {
        cards.push(entry.judgement.card);
      } else {
        omittedItems.push(omittedItem(entry, { reason: 'over-limit' }));
      }
    }
    return { cards, omittedItems };
  }
  // Every eligible pinned variant takes its own slot first, later slots included; the rest is filled left to right.
  const pinned = new Map<number, HomepageSectionCard>();
  const omittedItems: HomepageSectionOmittedItem[] = [];
  for (const entry of judged) {
    if (entry.judgement.eligible) {
      pinned.set(entry.item.position, entry.judgement.card);
    } else {
      omittedItems.push(omittedItem(entry, entry.judgement.omission));
    }
  }
  const candidates = rows === undefined ? [] : yield* candidatesOf(ports, context, selection.automatic, rows);
  const automatic = (yield* automaticCards(
    ports,
    context,
    minimumStock,
    candidates,
    maximumCards - pinned.size,
    new Set(judged.map(({ item }) => item.variant.variantId)),
  )).values();
  const cards = Array.from(
    { length: maximumCards },
    (_, index) => pinned.get(index + 1) ?? automatic.next().value,
  ).filter((card) => card !== undefined);
  return rows?.salesData === undefined ? { cards, omittedItems } : { cards, omittedItems, salesData: rows.salesData };
});

/** Why the section is not shown before its content is known. The start is included, the end is not. */
const scheduleOf = (
  { active, settings: { domains, validity } }: HomepageSection,
  domain: HomepageSectionContext['domain'],
  now: DateTime.Utc,
): Exclude<HomepageSectionPreview['visibility'], 'empty'> => {
  if (!active) {
    return 'inactive';
  }
  if (!domains.includes(domain)) {
    return 'not-on-domain';
  }
  if (validity.validFrom !== undefined && DateTime.isLessThan(now, validity.validFrom)) {
    return 'not-started';
  }
  return validity.validUntil !== undefined && !DateTime.isLessThan(now, validity.validUntil) ? 'expired' : 'shown';
};

const nextScheduleChange = (
  sections: readonly HomepageSection[],
  domain: HomepageSectionContext['domain'],
  now: DateTime.Utc,
) =>
  sections
    .flatMap(({ active, settings: { domains, validity } }) =>
      active && domains.includes(domain)
        ? [validity.validFrom, validity.validUntil].flatMap((bound) =>
            bound !== undefined && DateTime.isGreaterThan(bound, now) ? [bound] : [],
          )
        : [],
    )
    .toSorted((left, right) => DateTime.toEpochMillis(left) - DateTime.toEpochMillis(right))
    .at(0);

/** The sections one domain shows one customer now: in their order, none without cards. */
export const resolveForStorefront = Effect.fn('HomepageSections.resolveForStorefront')(function* resolveForStorefront(
  context: ResolvedHomepageSectionsRequest,
  ports: HomepageSectionResolverPorts,
): Effect.fn.Return<ResolvedHomepageSectionsResponse, HomepageSectionStoreError> {
  const now = yield* DateTime.now;
  const { read, stored } = yield* readSections(
    ports,
    context,
    (section) => scheduleOf(section, context.domain, now) === 'shown',
  );
  const resolvedSections = yield* Effect.forEach(
    read,
    ({ rows, section }) =>
      contentOf(ports, context, section, rows).pipe(
        Effect.map(({ cards }): ResolvedHomepageSection => ({ cards, id: section.id, name: section.settings.name })),
      ),
    { concurrency: SECTIONS_AT_ONCE },
  );
  const nextScheduleChangeAt = nextScheduleChange(stored, context.domain, now);
  const resolved = {
    configured: stored.some(({ active, settings }) => active && settings.domains.includes(context.domain)),
    resolvedAt: now,
    sections: resolvedSections.filter(({ cards }) => cards.length > 0),
  };
  return nextScheduleChangeAt === undefined ? resolved : { ...resolved, nextScheduleChangeAt };
});

/** The same answer for staff, with the sections and manual items a customer does not see and why. */
export const resolveForPreview = Effect.fn('HomepageSections.resolveForPreview')(function* resolveForPreview(
  { at, context, sectionId }: HomepageSectionsPreviewRequest,
  ports: HomepageSectionResolverPorts,
): Effect.fn.Return<HomepageSectionsPreviewResponse, HomepageSectionStoreError> {
  const now = at ?? (yield* DateTime.now);
  const { read } = yield* readSections(ports, context, ({ id, settings }) =>
    sectionId === undefined ? settings.domains.includes(context.domain) : id === sectionId,
  );
  const sections = yield* Effect.forEach(
    read,
    ({ rows, section }) =>
      contentOf(ports, context, section, rows).pipe(
        Effect.map((content): HomepageSectionPreview => {
          const schedule = scheduleOf(section, context.domain, now);
          return {
            ...content,
            id: section.id,
            name: section.settings.name,
            visibility: schedule === 'shown' && content.cards.length === 0 ? 'empty' : schedule,
          };
        }),
      ),
    { concurrency: SECTIONS_AT_ONCE },
  );
  return { resolvedAt: now, sections };
});
