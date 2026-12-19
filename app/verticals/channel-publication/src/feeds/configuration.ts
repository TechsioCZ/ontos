import { Context, DateTime, Effect, Layer, Option, Schema, SchemaGetter } from 'effect';

import type { ConfigurationVersionSchema, PublicationTargetId } from '../domain/identifiers.ts';
import { RecipientRegistrationInvalid } from '../domain/registration.ts';
import type { RecipientRegistration } from '../domain/registration.ts';
import { isXmlRepresentable } from '../domain/xml-text.ts';
import type { HeldOfferKey } from '../offers/external-id.ts';
import { FeedStateRefused } from './feed-state-refused.ts';

/*
 * What a feed target is configured with (#1732) and the recipient keys it already holds (#1729). Both live in Channel
 * Publication's own database, so they are read through one D27-internal port and not through an owner port: the builder
 * stays free of persistence, and a build can be driven by a test implementation without a database. The worker binds the
 * database adapter (`refresh/feed-state.ts`); the shared port composition binds the unavailable implementation, which
 * fails closed, so nothing builds over state nobody can read.
 */

/** A recipient category as the Tenant maps it: text in the recipient's own taxonomy, kept as written. */
const recipientCategory = Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(500));

/** Whether a mapping of a Catalog category also applies to products that only inherit it through the hierarchy (#451). */
const CategoryScopeSchema = Schema.Literals(['DIRECT', 'DIRECT_AND_INHERITED']);

/** `subject_key` is the Catalog category id; the value is the Tenant's explicit choice for this target. */
export const CategoryMappingValueSchema = Schema.Struct({
  appliesTo: CategoryScopeSchema,
  recipientCategory,
});

/** `subject_key` is the item identity key; the value beats a category mapping for exactly this offer in this target. */
export const OfferOverrideValueSchema = Schema.Struct({ recipientCategory });

/** The subject of the one category list a target holds. */
export const RECIPIENT_CATEGORY_LIST_SUBJECT = 'RECIPIENT';

/** A calendar date the operator states, without a time or zone, kept exactly as written. */
const calendarDate = Schema.toEncoded(
  Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u),
    Schema.makeFilter(
      (value) =>
        Option.exists(DateTime.make(value), (date) => DateTime.formatIsoDateUtc(date) === value) ||
        'Expected a calendar date',
    ),
  ).pipe(
    Schema.decodeTo(Schema.toType(Schema.DateTimeUtc), {
      decode: SchemaGetter.transform(DateTime.makeUnsafe),
      encode: SchemaGetter.transform(DateTime.formatIsoDateUtc),
    }),
  ),
);

/**
 * The recipient's categories as the operator supplies them: where the list was taken from, the date it states and every
 * category text a mapping may use, exactly as written. No list is bundled with this module.
 */
export const RecipientCategoryListSchema = Schema.Struct({
  asOf: calendarDate,
  categories: Schema.Array(recipientCategory).check(Schema.isMinLength(1), Schema.isMaxLength(20_000)),
  source: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(500)),
});

export const CatalogCategoryIdSchema = Schema.String.check(Schema.isUUID(), Schema.isLowercased()).pipe(
  Schema.brand('PublicationCatalogCategoryId'),
);

export interface CategoryMapping {
  readonly appliesTo: typeof CategoryScopeSchema.Type;
  readonly recipientCategory: string;
}

/**
 * The Tenant's registration text lands in a recipient document (the Google channel title is the source key) and in the
 * canonical keys of the recipient namespace, so it has to be text XML 1.0 can carry: no control character and no lone
 * surrogate, which would also make `canonicalKey` throw. It is refused here, typed, and never repaired or stripped.
 */
export const requireRepresentableRegistration = (
  registration: RecipientRegistration,
): Effect.Effect<RecipientRegistration, RecipientRegistrationInvalid> => {
  const unusable = Object.entries(registration).find(([, value]) => !isXmlRepresentable(value));
  return unusable === undefined
    ? Effect.succeed(registration)
    : Effect.fail(
        new RecipientRegistrationInvalid({
          reason: `The registration ${unusable[0]} holds a character that XML 1.0 cannot carry`,
        }),
      );
};

/** The decoded configuration of one target at one configuration version. */
export interface FeedConfiguration {
  readonly categoryMappings: ReadonlyMap<string, CategoryMapping>;
  /** Item identity key to the recipient category of that offer. */
  readonly categoryOverrides: ReadonlyMap<string, string>;
  /**
   * The Selections the Tenant excluded from this target, as identity keys without their quantity (`selectionPartOfKey`).
   * Identities are kept; only the issuance stops.
   */
  readonly excluded: ReadonlySet<string>;
  /** The categories of the operator's list; without one no category can be checked and none is published. */
  readonly recipientCategories?: ReadonlySet<string> | undefined;
  readonly registration: RecipientRegistration;
  /** Identity keys of explicitly selected complete Product Configurations. No other configuration is exported. */
  readonly selectedConfigurations: ReadonlySet<string>;
}

export const ConfigurationKindSchema = Schema.Literals([
  'CATEGORY_LIST',
  'CATEGORY_MAPPING',
  'EXCLUSION',
  'OFFER_OVERRIDE',
  'PRODUCT_CONFIGURATION_SELECTION',
]);

/** An active `configuration_entry` row as the database adapter reads it. */
export interface ConfigurationEntryRow {
  readonly kind: typeof ConfigurationKindSchema.Type;
  readonly subjectKey: string;
  readonly value: unknown;
}

const EmptyValueSchema = Schema.Record(Schema.String, Schema.Never);
const decodeMapping = Schema.decodeUnknownEffect(CategoryMappingValueSchema);
const decodeOverride = Schema.decodeUnknownEffect(OfferOverrideValueSchema);
const decodeList = Schema.decodeUnknownEffect(RecipientCategoryListSchema);
const decodeEmpty = Schema.decodeUnknownEffect(EmptyValueSchema);
const decodeCategoryId = Schema.decodeUnknownEffect(CatalogCategoryIdSchema);

/** A value with a property the schema does not know is refused, not silently stripped. */
const STRICT = { onExcessProperty: 'error' } as const;

const invalid = (reason: string) => new FeedStateRefused({ cause: 'CONFIGURATION_INVALID', reason });

/** The pairs as a map; a second entry for the same subject refuses the whole configuration. */
const uniqueByKey = <V>(
  kind: string,
  pairs: readonly (readonly [key: string, value: V])[],
): Effect.Effect<ReadonlyMap<string, V>, FeedStateRefused> => {
  const map = new Map(pairs);
  return map.size === pairs.length
    ? Effect.succeed(map)
    : Effect.fail(invalid(`two active ${kind} entries name the same subject`));
};

/**
 * Builds the configuration from the active entries of one version. An entry that does not decode, or a second entry for
 * the same subject, refuses the whole configuration: a Tenant's mapping is never half applied.
 */
export const assembleFeedConfiguration = Effect.fn('FeedConfiguration.assemble')(function* assemble(
  registration: RecipientRegistration,
  entries: readonly ConfigurationEntryRow[],
) {
  yield* requireRepresentableRegistration(registration).pipe(Effect.mapError(({ reason }) => invalid(reason)));
  const decodeAll = <A>(
    kind: ConfigurationEntryRow['kind'],
    decode: (entry: ConfigurationEntryRow) => Effect.Effect<A, FeedStateRefused>,
  ) =>
    Effect.forEach(
      entries.filter((entry) => entry.kind === kind),
      decode,
      { concurrency: 4 },
    );
  const mappings = decodeAll('CATEGORY_MAPPING', (entry) =>
    Effect.all(
      [
        decodeCategoryId(entry.subjectKey).pipe(
          Effect.mapError((issue) => invalid(`a category mapping must name a Catalog category id (${issue.message})`)),
        ),
        decodeMapping(entry.value, STRICT).pipe(
          Effect.mapError((issue) =>
            invalid(`category mapping ${entry.subjectKey} has no valid value (${issue.message})`),
          ),
        ),
      ],
      { concurrency: 2 },
    ),
  ).pipe(Effect.flatMap((pairs) => uniqueByKey('CATEGORY_MAPPING', pairs)));
  const overrides = decodeAll('OFFER_OVERRIDE', (entry) =>
    decodeOverride(entry.value, STRICT).pipe(
      Effect.map((value) => [entry.subjectKey, value.recipientCategory] as const),
      Effect.mapError((issue) => invalid(`offer override ${entry.subjectKey} has no valid value (${issue.message})`)),
    ),
  ).pipe(Effect.flatMap((pairs) => uniqueByKey('OFFER_OVERRIDE', pairs)));
  const lists = decodeAll('CATEGORY_LIST', (entry) =>
    decodeList(entry.value, STRICT).pipe(
      Effect.map(({ categories }) => [entry.subjectKey, categories] as const),
      Effect.mapError((issue) => invalid(`the category list has no valid value (${issue.message})`)),
    ),
  ).pipe(Effect.flatMap((pairs) => uniqueByKey('CATEGORY_LIST', pairs)));
  const marks = (kind: 'EXCLUSION' | 'PRODUCT_CONFIGURATION_SELECTION') =>
    decodeAll(kind, (entry) =>
      decodeEmpty(entry.value, STRICT).pipe(
        Effect.map(() => [entry.subjectKey, true] as const),
        Effect.mapError((issue) => invalid(`${kind} ${entry.subjectKey} carries unexpected data (${issue.message})`)),
      ),
    ).pipe(Effect.flatMap((pairs) => uniqueByKey(kind, pairs)));
  const [categoryMappings, categoryOverrides, excluded, selected, categoryLists] = yield* Effect.all(
    [mappings, overrides, marks('EXCLUSION'), marks('PRODUCT_CONFIGURATION_SELECTION'), lists],
    { concurrency: 4 },
  );
  return {
    categoryMappings,
    categoryOverrides,
    excluded: new Set(excluded.keys()),
    recipientCategories: categoryLists.size === 0 ? undefined : new Set([...categoryLists.values()].flat()),
    registration,
    selectedConfigurations: new Set(selected.keys()),
  } satisfies FeedConfiguration;
});

export class FeedStatePort extends Context.Service<
  FeedStatePort,
  {
    /** The target's configuration at exactly this version; a version that is not the one asked is never answered. */
    readonly configuration: (
      targetId: PublicationTargetId,
      version: typeof ConfigurationVersionSchema.Type,
    ) => Effect.Effect<FeedConfiguration, FeedStateRefused>;
    /** Every offer key held in a recipient namespace by any target of the Tenant, and the item each is held for. */
    readonly heldOfferKeys: (namespace: string) => Effect.Effect<readonly HeldOfferKey[], FeedStateRefused>;
    /**
     * Every offer key this target holds in a namespace other than `namespace`. The registration of a target can change
     * between two documents; the rows of the old registration are then found here, and the change report is not read as
     * "every offer is new, none ended".
     */
    readonly heldOfferKeysOutside: (
      targetId: PublicationTargetId,
      namespace: string,
    ) => Effect.Effect<readonly HeldOfferKey[], FeedStateRefused>;
  }
>()('@app/channel-publication/feeds/configuration/FeedStatePort') {}

const stateUnavailable = () =>
  Effect.fail(
    new FeedStateRefused({ cause: 'STATE_UNAVAILABLE', reason: 'no database adapter is bound for the feed state' }),
  );

export const FeedStatePortUnavailable = Layer.succeed(FeedStatePort, {
  configuration: stateUnavailable,
  heldOfferKeys: stateUnavailable,
  heldOfferKeysOutside: stateUnavailable,
});
