import { Effect, Layer, Match, Option, Result, Schema } from 'effect';
import { Digest } from 'effect/crypto';

import { FeedContextSchema } from '../../src/domain/context.ts';
import type { FeedContext, SitemapContext } from '../../src/domain/context.ts';
import {
  GenerationAttemptIdSchema,
  LanguageTagSchema,
  PublicationTenantIdSchema,
  PublicHttpsUrlSchema,
} from '../../src/domain/identifiers.ts';
import { OfferSelectionSchema } from '../../src/domain/items.ts';
import type { OfferSelection } from '../../src/domain/items.ts';
import type { RecipientRegistration } from '../../src/domain/registration.ts';
import { buildFeed } from '../../src/feeds/build.ts';
import type { BuiltFeed } from '../../src/feeds/build.ts';
import { CatalogCategoriesPort } from '../../src/feeds/categories.ts';
import { CatalogCategoryIdSchema, FeedStatePort, assembleFeedConfiguration } from '../../src/feeds/configuration.ts';
import type { ConfigurationEntryRow, FeedConfiguration } from '../../src/feeds/configuration.ts';
import { FeedStateRefused } from '../../src/feeds/feed-state-refused.ts';
import type { OfferExclusion } from '../../src/offers/exclusion.ts';
import type { HeldOfferKey } from '../../src/offers/external-id.ts';
import type { OfferWithheld } from '../../src/offers/offer-withheld.ts';
import type { OutputStopped } from '../../src/offers/output-stopped.ts';
import { OpaqueCursorSchema } from '../../src/ports/outcomes.ts';
import { PublicPriceReductionSchema } from '../../src/ports/public-price.ts';
import type { OwnerEvidence } from '../../src/ports/outcomes.ts';
import type { CatalogOffersPort } from '../../src/ports/catalog-offers.ts';
import { encodedFeedContext, epoch, invalidations, target, version } from '../unit/domain/fixtures.ts';
import { testEvidence, testOwnerPorts } from './owner-ports.fixture.ts';

/*
 * TEST-ONLY owners for end-to-end builds of the feed layer. Every answer here is written by the test, none comes from a
 * real Catalog, Pricing, Tax, Availability, Dispatch, Core Media or Storefront Addresses. A build that passes against
 * this world proves that D27's own layer (identity, projection, mapping, validation, reconciliation) is right for the
 * facts it is given. It is never an integrated PASS and says nothing about whether any owner can state these facts today.
 */

/** A branded type whose schema the port does not export: the test states the value, the owner would. */
const unbranded = Schema.decodeUnknownSync(Schema.Any);

export const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The owner is down: it answers `Unverifiable`, which stops the output. */
export const OUTAGE = Symbol('test owner outage');
/** The owner confirms that there is no such usable thing: it withholds the one offer. */
export const ABSENT = Symbol('test owner absence');

type Stated<T> = T | typeof ABSENT | typeof OUTAGE;

/** What a test owner says about one offer. */
export interface WorldOffer {
  readonly address?: Stated<string>;
  /** The feed description the application approved; none when not given. */
  readonly approvedText?: Stated<string>;
  readonly availability?: typeof OUTAGE | 'AVAILABLE' | 'INDETERMINATE' | 'UNAVAILABLE';
  readonly categories?:
    | typeof OUTAGE
    | readonly { readonly categoryId: string; readonly kind: 'DIRECT' | 'INHERITED' }[];
  readonly description?: Stated<{
    readonly brandName?: string;
    readonly condition?: 'NEW' | 'REFURBISHED' | 'USED' | 'UNDETERMINED';
    readonly description?: string;
    readonly gtin?: string;
    readonly mediaRepresentation?: 'EXACT_VARIANT' | 'ILLUSTRATIVE_PRODUCT';
    readonly name: string;
    readonly packDefinedBy?: 'MANUFACTURER' | 'MERCHANT';
    readonly packItemCount?: number;
    readonly packName?: string;
    readonly setDefinedBy?: 'MANUFACTURER' | 'MERCHANT';
    readonly sku?: string;
  }>;
  /** The language the Catalog says its text is in; the target's language when not given. */
  readonly descriptionLanguage?: string;
  readonly disclosed?: typeof OUTAGE | boolean;
  readonly dispatch?: Stated<number>;
  readonly image?: Stated<string>;
  /** False for a Selection the Catalog never enumerates, as a real configured Selection is. */
  readonly listed?: false;
  /** The smallest permitted quantity; the listed quantity when not given. */
  readonly minimum?: typeof OUTAGE | { readonly amount: string; readonly unit: string };
  /** Further published images after `image`. */
  readonly moreImages?: readonly string[];
  /** Gross amount as the owner writes it. */
  readonly price?: Stated<string>;
  /** A reduction the price owner establishes for `price`, its instants as ISO text. */
  readonly reduction?: typeof PublicPriceReductionSchema.Encoded;
  readonly selection: OfferSelection;
}

export const selectionOf = (patch: Partial<typeof OfferSelectionSchema.Encoded> = {}): OfferSelection =>
  Schema.decodeUnknownSync(OfferSelectionSchema)({
    productId: uuid(1),
    quantity: { amount: '1', unit: 'piece' },
    variantId: uuid(11),
    ...patch,
  });

type ConfigurationChoice = NonNullable<typeof OfferSelectionSchema.Encoded.configuration>['choices'][number];

/**
 * The configuration fields of a Selection: the definition revision it was validated against (evidence), the revision the
 * Catalog attests its meaning from (identity) and the choices.
 */
export const configurationOf = (
  definition: number,
  choices: readonly ConfigurationChoice[] = [{ choiceKey: 'engraving', value: 'initials' }],
  meaning = definition,
) => ({
  configuration: { choices, meaningRevisionId: uuid(meaning) },
  configurationRevisionId: uuid(definition),
});

/** A complete, sellable, disclosed offer; a test changes exactly the fact it is about. */
export const offer = (selection: OfferSelection, patch: Partial<WorldOffer> = {}): WorldOffer => ({
  address: `https://obchod.cz/p/${selection.variantId}`,
  availability: 'AVAILABLE',
  description: { brandName: 'Acme', description: 'A sturdy thing.', name: `Thing ${selection.variantId.slice(-2)}` },
  disclosed: true,
  dispatch: 1,
  image: `https://cdn.obchod.cz/i/${selection.variantId}.jpg`,
  price: '120.00',
  selection,
  ...patch,
});

/** The exact thing an owner is asked about: the Selection and the Quantity with its Unit. Nothing less is the same offer. */
const questionKey = (selection: OfferSelection, quantity: OfferSelection['quantity']): string =>
  JSON.stringify([
    selection.productId,
    selection.variantId,
    selection.packageOptionRevisionId ?? '',
    selection.setCompositionRevisionId ?? '',
    selection.configurationRevisionId ?? '',
    selection.configuration ?? '',
    quantity.amount,
    quantity.unit,
  ]);

const indexOffers = (offers: readonly WorldOffer[], keyOf: (offer: WorldOffer) => string) => {
  const index = new Map<string, WorldOffer>();
  for (const item of offers) {
    const key = keyOf(item);
    if (index.has(key)) {
      throw new Error(`the test world states one offer twice: ${key}`);
    }
    index.set(key, item);
  }
  return index;
};

/**
 * What the test owners know. The minimum quantity is asked about the listed Quantity, every other fact about the smallest
 * permitted one; a question about any other Quantity or Unit finds nothing and the owner answers as if it were down.
 */
const knowledgeOf = (offers: readonly WorldOffer[]) => {
  const listed = indexOffers(offers, ({ selection }) => questionKey(selection, selection.quantity));
  const exported = indexOffers(offers, ({ minimum, selection }) =>
    questionKey(selection, minimum === undefined || minimum === OUTAGE ? selection.quantity : minimum),
  );
  return {
    ofExported: (selection: OfferSelection) => exported.get(questionKey(selection, selection.quantity)),
    ofListed: (selection: OfferSelection) => listed.get(questionKey(selection, selection.quantity)),
  };
};

const down = { _tag: 'Unverifiable', reason: 'OWNER_UNAVAILABLE' } as const;

export interface WorldOptions {
  /** What the final page says about completeness. */
  readonly completeness?: 'complete' | 'not-established';
  /** How many times a change overtakes the traversal at its second page. */
  readonly expiries?: number;
  /** The Variants the Catalog names as not established, on its final page. */
  readonly notEstablished?: readonly { readonly productId: string; readonly variantId: string }[];
  /** Pages of the Catalog traversal; one final page when not given. */
  readonly pageSize?: number;
  /** A scripted traversal for failures or uncertainty on a particular page. */
  readonly sellableSelections?: (typeof CatalogOffersPort.Service)['sellableSelections'];
  /** A traversal that cannot be finished. */
  readonly traversal?: 'down' | 'incomplete' | 'refused';
}

const evidenceOf = (owner: OwnerEvidence['owner']): OwnerEvidence => testEvidence(owner);

const usable = <R, A>(owner: OwnerEvidence['owner'], request: R, fact: A) =>
  ({ _tag: 'Usable', evidence: evidenceOf(owner), value: { answeredFor: request, fact } }) as const;

const absent = (owner: OwnerEvidence['owner'], reason: 'NOT_FOUND' | 'NOT_PUBLIC' | 'NOT_SELLABLE' = 'NOT_FOUND') =>
  ({ _tag: 'Absent', evidence: evidenceOf(owner), reason }) as const;

const cursorOf = (n: number) => Schema.decodeUnknownSync(OpaqueCursorSchema)(`page-${String(n)}`);

/** The answer of an owner to a question about one stated value: an outage, an absence, or what it states. */
const answerAbout = <T, A, U>(
  value: Stated<T> | undefined,
  whenAbsent: A,
  whenStated: (stated: T) => U,
): A | U | typeof down => {
  if (value === undefined || value === OUTAGE) {
    return down;
  }
  return value === ABSENT ? whenAbsent : whenStated(value);
};

export type SellablePage = Effect.Success<ReturnType<(typeof CatalogOffersPort)['Service']['sellableSelections']>>;

const unfinished = (mode: NonNullable<WorldOptions['traversal']>): SellablePage => {
  if (mode === 'down') {
    return down;
  }
  return mode === 'incomplete'
    ? { _tag: 'IncompleteTraversal', evidence: evidenceOf('CATALOG'), reason: 'COVERAGE_GAP' }
    : { _tag: 'OwnerRefused', evidence: evidenceOf('CATALOG'), reason: 'CONTEXT_NOT_ELIGIBLE' };
};

/** The owner ports answering from a list of offers. */
export const feedWorld = (offers: readonly WorldOffer[], options: WorldOptions = {}) => {
  const { ofExported: lookup, ofListed } = knowledgeOf(offers);

  let expiries = options.expiries ?? 0;
  const pageOf = (cursor: string | undefined): SellablePage => {
    if (options.traversal !== undefined) {
      return unfinished(options.traversal);
    }
    if (cursor !== undefined && expiries > 0) {
      expiries -= 1;
      return { _tag: 'IncompleteTraversal', evidence: evidenceOf('CATALOG'), reason: 'CURSOR_EXPIRED' };
    }
    const size = options.pageSize ?? offers.length + 1;
    const start = cursor === undefined ? 0 : Number(cursor.slice('page-'.length));
    const end = start + size;
    const items = offers
      .slice(start, end)
      .filter((item) => item.listed !== false)
      .map((item) => item.selection);
    if (end < offers.length) {
      return { _tag: 'MorePages', evidence: evidenceOf('CATALOG'), items, next: cursorOf(end) };
    }
    return {
      _tag: 'FinalPage',
      completeness:
        options.completeness === 'not-established'
          ? { _tag: 'SetNotEstablished' }
          : { _tag: 'SetComplete', evidence: evidenceOf('CATALOG') },
      evidence: evidenceOf('CATALOG'),
      items,
      notEstablished: options.notEstablished ?? [],
    };
  };

  return testOwnerPorts({
    availability: {
      availability: (request) => {
        const value = lookup(request.selection)?.availability;
        return Effect.succeed(
          value === undefined || value === OUTAGE ? down : usable('AVAILABILITY', request, { state: value }),
        );
      },
    },
    catalog: {
      describeSelection: (selection, language) =>
        Effect.succeed(
          answerAbout(lookup(selection)?.description, absent('CATALOG'), (stated) => ({
            _tag: 'Usable',
            evidence: evidenceOf('CATALOG'),
            value: {
              ...stated,
              language: LanguageTagSchema.make(lookup(selection)?.descriptionLanguage ?? language),
              selection,
            },
          })),
        ),
      sellableSelections: options.sellableSelections ?? ((_scope, _language, cursor) => Effect.succeed(pageOf(cursor))),
    },
    disclosure: {
      discloseSelection: (_context, selection) => {
        const value = lookup(selection)?.disclosed;
        if (value === undefined || value === OUTAGE) {
          return Effect.succeed(down);
        }
        return Effect.succeed(
          value
            ? ({ _tag: 'Usable', evidence: evidenceOf('ASSORTMENT'), value: 'DISCLOSED' } as const)
            : absent('ASSORTMENT', 'NOT_PUBLIC'),
        );
      },
    },
    dispatch: {
      dispatch: (request) =>
        Effect.succeed(
          answerAbout(lookup(request.selection)?.dispatch, absent('DISPATCH'), (days) =>
            usable('DISPATCH', request, { dispatchDays: days }),
          ),
        ),
    },
    media: {
      publicImage: (request) =>
        Effect.succeed(
          answerAbout(lookup(request.selection)?.image, absent('CORE_MEDIA', 'NOT_PUBLIC'), (url) =>
            usable('CORE_MEDIA', request, {
              additionalUrls: (lookup(request.selection)?.moreImages ?? []).map((more) =>
                PublicHttpsUrlSchema.make(more),
              ),
              url: PublicHttpsUrlSchema.make(url),
            }),
          ),
        ),
    },
    minimumQuantity: {
      minimumQuantity: (request) => {
        const found = ofListed(request.selection);
        if (found === undefined || found.minimum === OUTAGE) {
          return Effect.succeed(down);
        }
        return Effect.succeed(usable('COMMERCE_CUSTOMER_CONTEXT', request, found.minimum ?? found.selection.quantity));
      },
    },
    price: {
      publicPrice: (request) => {
        const found = lookup(request.selection);
        return Effect.succeed(
          answerAbout(found?.price, absent('PRICING', 'NOT_SELLABLE'), (gross) =>
            usable('PRICING', request, {
              currency: 'CZK',
              grossAmount: gross,
              ...(found?.reduction === undefined
                ? undefined
                : { reduction: Schema.decodeSync(PublicPriceReductionSchema)(found.reduction) }),
            }),
          ),
        );
      },
    },
    siteScopes: {
      offerAddress: (request, language) =>
        Effect.succeed(
          answerAbout(lookup(request.selection)?.address, absent('STOREFRONT_ADDRESSES', 'NOT_PUBLIC'), (url) =>
            usable('STOREFRONT_ADDRESSES', request, {
              language,
              revision: unbranded(1),
              url: PublicHttpsUrlSchema.make(url),
            }),
          ),
        ),
    },
    text: {
      approvedText: (request) =>
        Effect.succeed(
          answerAbout(lookup(request.selection)?.approvedText ?? ABSENT, absent('CONTENT', 'NOT_FOUND'), (text) => ({
            _tag: 'Usable' as const,
            evidence: evidenceOf('CONTENT'),
            value: { text },
          })),
        ),
    },
  });
};

export const worldCategories = (offers: readonly WorldOffer[]) => {
  const { ofExported } = knowledgeOf(offers);
  return Layer.succeed(CatalogCategoriesPort, {
    categoriesOf: (request) => {
      const value = ofExported(request.selection)?.categories;
      if (value === undefined || value === OUTAGE) {
        return Effect.succeed(down);
      }
      return Effect.succeed(
        usable('CATALOG', request, {
          assignments: value.map((entry) => ({ ...entry, categoryId: CatalogCategoryIdSchema.make(entry.categoryId) })),
        }),
      );
    },
  });
};

export const registrationOf = (
  output: FeedContext['output'],
  patch: Readonly<Record<string, string>> = {},
): RecipientRegistration => {
  const base = { accountKey: 'acct-1', sourceKey: 'main-source', targetCountry: 'CZ' };
  return unbranded(output === 'GOOGLE_MERCHANT' ? { ...base, feedLabel: 'CZ', ...patch } : { ...base, ...patch });
};

/** The operator's category list entry, as a configuration holds it. */
export const categoryListEntryOf = (categories: readonly string[]): ConfigurationEntryRow => ({
  kind: 'CATEGORY_LIST',
  subjectKey: 'RECIPIENT',
  value: { asOf: '2026-12-01', categories: [...categories], source: 'test recipient list' },
});

const CategoryValueSchema = Schema.Struct({ recipientCategory: Schema.String });

/** Unless the entries state a list of their own, one that holds every category they name. */
const withCategoryList = (entries: readonly ConfigurationEntryRow[]): readonly ConfigurationEntryRow[] => {
  const named = entries.flatMap(({ value }) =>
    Option.toArray(
      Option.map(Schema.decodeUnknownOption(CategoryValueSchema)(value), (held) => held.recipientCategory),
    ),
  );
  return named.length === 0 || entries.some(({ kind }) => kind === 'CATEGORY_LIST')
    ? entries
    : [...entries, categoryListEntryOf([...new Set(named)])];
};

/** The configuration of a target as the database adapter would assemble it from the active entries. */
export const feedConfigurationOf = (
  output: FeedContext['output'],
  entries: readonly ConfigurationEntryRow[] = [],
  registration: RecipientRegistration = registrationOf(output),
): Effect.Effect<FeedConfiguration, FeedStateRefused> =>
  assembleFeedConfiguration(registration, withCategoryList(entries));

export const feedStateOf = (
  configuration: FeedConfiguration,
  held: readonly HeldOfferKey[] = [],
  heldElsewhere: readonly HeldOfferKey[] = [],
) =>
  Layer.succeed(FeedStatePort, {
    configuration: () => Effect.succeed(configuration),
    heldOfferKeys: () => Effect.succeed(held),
    heldOfferKeysOutside: () => Effect.succeed(heldElsewhere),
  });

const stateOutage = () => Effect.fail(new FeedStateRefused({ cause: 'STATE_UNAVAILABLE', reason: 'test outage' }));

export const feedStateDown = Layer.succeed(FeedStatePort, {
  configuration: stateOutage,
  heldOfferKeys: stateOutage,
  heldOfferKeysOutside: stateOutage,
});

export const digestLayer = Digest.layerWebCrypto;

export const contextOf = (
  output: FeedContext['output'],
  patch: Partial<typeof FeedContextSchema.Encoded> = {},
): FeedContext => Schema.decodeUnknownSync(FeedContextSchema)(encodedFeedContext({ output, ...patch }));

/** Everything a feed build reads, answered from one world and one configuration. */
export const feedBuildLayer = (
  offers: readonly WorldOffer[],
  configuration: FeedConfiguration,
  setup: Pick<FeedSetup, 'held' | 'heldElsewhere' | 'world'> = {},
) =>
  Layer.mergeAll(
    feedWorld(offers, setup.world),
    worldCategories(offers),
    feedStateOf(configuration, setup.held, setup.heldElsewhere),
    digestLayer,
  );

export const buildRequestFor = (context: FeedContext | SitemapContext, targetId = target) => ({
  activationEpoch: epoch(1),
  attemptId: GenerationAttemptIdSchema.make('88888888-8888-4888-8888-888888888888'),
  configurationVersion: version(1),
  context,
  invalidationSequenceSeen: invalidations(0),
  targetId,
  tenantId: PublicationTenantIdSchema.make('99999999-9999-4999-8999-999999999999'),
});

/** What a test changes about one build: the Tenant's entries and registration, the held keys and the owners' traversal. */
export interface FeedSetup {
  readonly entries?: readonly ConfigurationEntryRow[];
  /** The keys held in the recipient namespace of the registration, by any target. */
  readonly held?: readonly HeldOfferKey[];
  /** The keys the built target holds in a namespace of another registration. */
  readonly heldElsewhere?: readonly HeldOfferKey[];
  readonly registration?: RecipientRegistration;
  readonly world?: WorldOptions;
}

/** One feed build of `offers` for `context`, against the test world, as a result: a built feed or why there is none. */
export const runFeed = (
  context: FeedContext,
  offers: readonly WorldOffer[],
  setup: FeedSetup = {},
): Effect.Effect<Result.Result<BuiltFeed, OutputStopped>> =>
  Effect.gen(function* run() {
    const configuration = yield* feedConfigurationOf(context.output, setup.entries, setup.registration);
    return yield* buildFeed(buildRequestFor(context)).pipe(
      Effect.provide(feedBuildLayer(offers, configuration, setup)),
      Effect.result,
    );
  }).pipe(Effect.orDie);

/** The built feed, or a failure of the test that says why there is none. */
export const builtOf = (result: Result.Result<BuiltFeed, OutputStopped>): BuiltFeed =>
  Result.match(result, {
    onFailure: (stopped) => {
      throw new Error(`not built: ${stopped.reason} ${stopped.cause}`);
    },
    onSuccess: (built) => built,
  });

/** Why there is no feed, or a failure of the test that says what was built instead. */
export const stoppedOf = (result: Result.Result<BuiltFeed, OutputStopped>): OutputStopped =>
  Result.match(result, {
    onFailure: (stopped) => stopped,
    onSuccess: (built) => {
      throw new Error(`built ${String(built.outcome.itemCount)} offers where none was expected`);
    },
  });

export const documentOf = (result: Result.Result<BuiltFeed, OutputStopped>): string => {
  const [artifact] = builtOf(result).outcome.artifacts;
  return new TextDecoder().decode(artifact.bytes);
};

/** A short label of a confirmed exclusion, so a test compares text and never the tag of a union. */
export const exclusionLabel = (exclusion: OfferExclusion): string =>
  Match.valueTags(exclusion, {
    CatalogEntriesDisagree: () => 'CATALOG_ENTRIES_DISAGREE',
    DescriptionLanguageMismatch: () => 'DESCRIPTION_LANGUAGE_MISMATCH',
    ExplicitConfigurationNotSelected: () => 'CONFIGURATION_NOT_SELECTED',
    FormatRefused: ({ reason }) => `FORMAT_REFUSED:${reason}`,
    LinkRefused: ({ fact, refusal }) => `LINK_REFUSED:${fact}:${refusal}`,
    OwnerAbsent: ({ fact }) => `OWNER_ABSENT:${fact}`,
    TenantExcluded: () => 'TENANT_EXCLUDED',
  });

/** What became of one offer's reading, as text: read, withheld for a reason, or the output stopped. */
export const outcomeLabel = <A>(result: Result.Result<A, OfferWithheld | OutputStopped>): string =>
  Result.match(result, {
    onFailure: (failure) =>
      Match.valueTags(failure, {
        OfferWithheld: ({ exclusion }) => `WITHHELD ${exclusionLabel(exclusion)}`,
        OutputStopped: ({ reason }) => `STOPPED ${reason}`,
      }),
    onSuccess: () => 'READ',
  });
