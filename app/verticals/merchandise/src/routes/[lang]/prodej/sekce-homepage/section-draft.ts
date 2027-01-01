// The editor's draft of one homepage section: plain form values, their checks and the settings they stand for.
import {
  HOMEPAGE_SECTION_DEFAULT_MAXIMUM_CARDS,
  HOMEPAGE_SECTION_DEFAULT_SALES_DAYS,
  HomepageSectionSettingsSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type {
  HomepageSection,
  HomepageSectionSettings,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import {
  CatalogCategoryIdSchema,
  ProductIdSchema,
  VariantIdSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { DateTime, Option, Schema } from 'effect';

/** The time zone the administration shows and reads every validity in. */
export const SECTION_TIME_ZONE = 'Europe/Prague';

/** A manual item; `position` is the text typed in combined mode and the running order in manual mode. */
export const ItemRowSchema = Schema.Struct({
  position: Schema.String,
  productId: ProductIdSchema,
  variantId: VariantIdSchema,
});
export type ItemRow = typeof ItemRowSchema.Encoded;

/** `key` tells the rows apart; `values` is a semicolon-separated list. */
export const ParameterRowSchema = Schema.Struct({
  key: Schema.Number,
  label: Schema.String,
  unit: Schema.String,
  values: Schema.String,
});
export type ParameterRow = typeof ParameterRowSchema.Type;

export const SectionDraftSchema = Schema.Struct({
  active: Schema.Boolean,
  /** One brand per line. */
  brands: Schema.String,
  categoryIds: Schema.Array(CatalogCategoryIdSchema),
  currency: Schema.String,
  days: Schema.String,
  domains: Schema.Array(Schema.String),
  flags: Schema.Array(Schema.String),
  items: Schema.Array(ItemRowSchema),
  maximumCards: Schema.String,
  maximumPrice: Schema.String,
  minimumPrice: Schema.String,
  minimumStock: Schema.String,
  mode: Schema.String,
  name: Schema.String,
  onSale: Schema.Boolean,
  parameters: Schema.Array(ParameterRowSchema),
  period: Schema.String,
  sort: Schema.String,
  /** `datetime-local` values in `SECTION_TIME_ZONE`; empty is unbounded. */
  validFromText: Schema.String,
  validUntilText: Schema.String,
});
export type SectionDraft = typeof SectionDraftSchema.Encoded;

/** What the first section starts from: bestsellers of the last 30 days, 8 cards, not shown until activated. */
export const NEW_SECTION: SectionDraft = {
  active: false,
  brands: '',
  categoryIds: [],
  currency: 'CZK',
  days: String(HOMEPAGE_SECTION_DEFAULT_SALES_DAYS),
  domains: [],
  flags: [],
  items: [],
  maximumCards: String(HOMEPAGE_SECTION_DEFAULT_MAXIMUM_CARDS),
  maximumPrice: '',
  minimumPrice: '',
  minimumStock: '',
  mode: 'automatic',
  name: '',
  onSale: false,
  parameters: [],
  period: 'last-days',
  sort: 'bestselling',
  validFromText: '',
  validUntilText: '',
};

/** `1 234,5` as a number; NaN for text that is none. */
const numberOf = (text: string): number => {
  const plain = text.replaceAll(/\s/gu, '').replace(',', '.');
  return /^\d+(?:\.\d+)?$/u.test(plain) ? Number(plain) : Number.NaN;
};

const wholeWithin = (text: string, maximum: number): boolean => {
  const value = numberOf(text);
  return Number.isInteger(value) && value >= 1 && value <= maximum;
};

const positive = (text: string): boolean => numberOf(text) > 0;

/** Minor units in one unit of the currency. */
const minorScale = (currency: string): number =>
  10 ** (new Intl.NumberFormat('en', { currency, style: 'currency' }).resolvedOptions().maximumFractionDigits ?? 2);

const priceText = (minor: number | undefined, currency: string): string =>
  minor === undefined ? '' : String(minor / minorScale(currency)).replace('.', ',');

/** A `datetime-local` value in the administration's time zone as an instant. */
const instantOf = (local: string): Option.Option<DateTime.Utc> =>
  DateTime.makeZoned(`${local}Z`, { adjustForTimeZone: true, timeZone: SECTION_TIME_ZONE }).pipe(
    Option.map(DateTime.toUtc),
  );

const localOf = (instant: DateTime.Utc | undefined): string =>
  instant === undefined
    ? ''
    : DateTime.setZoneNamedUnsafe(instant, SECTION_TIME_ZONE).pipe(DateTime.formatIsoZoned).slice(0, 16);

const listOf = (text: string, separator: RegExp | string): readonly string[] => [
  ...new Set(
    text
      .split(separator)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ''),
  ),
];

const sortKey = ({ position }: ItemRow): number => {
  const value = numberOf(position);
  return Number.isNaN(value) ? Number.MAX_SAFE_INTEGER : value;
};

/** The items by their position; a row without a readable position goes last. */
export const orderedItems = (items: readonly ItemRow[]): readonly ItemRow[] =>
  items.toSorted((left, right) => sortKey(left) - sortKey(right));

const numbered = (items: readonly ItemRow[]): readonly ItemRow[] =>
  items.map((item, index) => ({ ...item, position: String(index + 1) }));

/** `items` with the one at `from` moved to `to`. */
export const moved = <Item>(items: readonly Item[], from: number, to: number): readonly Item[] => {
  const item = items[from];
  return item === undefined || to < 0 || to >= items.length ? items : items.toSpliced(from, 1).toSpliced(to, 0, item);
};

export const moveItem = (items: readonly ItemRow[], from: number, to: number): readonly ItemRow[] =>
  numbered(moved(orderedItems(items), from, to));

/** A new item takes the lowest free position, so a pinned one never moves. */
export const addItem = (items: readonly ItemRow[], item: Omit<ItemRow, 'position'>): readonly ItemRow[] => {
  if (items.some(({ variantId }) => variantId === item.variantId)) {
    return items;
  }
  const taken = new Set(items.map(({ position }) => numberOf(position)));
  let position = 1;
  while (taken.has(position)) {
    position += 1;
  }
  return [...items, { ...item, position: String(position) }];
};

export const removeItem = (items: readonly ItemRow[], variantId: string): readonly ItemRow[] =>
  items.filter((item) => item.variantId !== variantId);

/** The problem of each field as a key under `editor.errors`; only fields the draft's mode sends are checked. */
export interface SectionErrors {
  readonly days?: 'days';
  readonly domains?: 'domains';
  readonly items?: 'positions';
  readonly maximumCards?: 'maximumCards';
  readonly maximumPrice?: 'price' | 'priceOrder';
  readonly minimumPrice?: 'price';
  readonly minimumStock?: 'minimumStock';
  readonly name?: 'nameRequired' | 'nameTooLong';
  readonly parameters?: 'parameters';
  readonly validFromText?: 'date';
  readonly validUntilText?: 'date' | 'dateOrder';
}

const pricesInvalid = ({ maximumPrice, minimumPrice }: SectionDraft): SectionErrors => {
  const [minimum, maximum] = [minimumPrice, maximumPrice].map((text) =>
    text.trim() === '' ? undefined : numberOf(text),
  );
  return {
    ...(Number.isNaN(minimum) && { minimumPrice: 'price' }),
    ...(Number.isNaN(maximum) && { maximumPrice: 'price' }),
    ...(minimum !== undefined && maximum !== undefined && minimum > maximum && { maximumPrice: 'priceOrder' }),
  };
};

const validityInvalid = ({ validFromText, validUntilText }: SectionDraft): SectionErrors => {
  const [from, until] = [validFromText, validUntilText].map((text) => (text === '' ? undefined : instantOf(text)));
  return {
    ...(from !== undefined && Option.isNone(from) && { validFromText: 'date' }),
    ...(until !== undefined && Option.isNone(until) && { validUntilText: 'date' }),
    ...(from !== undefined &&
      until !== undefined &&
      Option.isSome(from) &&
      Option.isSome(until) &&
      from.value.epochMilliseconds >= until.value.epochMilliseconds && { validUntilText: 'dateOrder' }),
  };
};

const positionsInvalid = ({ items, maximumCards }: SectionDraft): boolean =>
  items.some(({ position }) => !wholeWithin(position, numberOf(maximumCards))) ||
  new Set(items.map(({ position }) => numberOf(position))).size !== items.length;

const nameInvalid = (name: string): SectionErrors => {
  const { length } = name.trim();
  if (length === 0) {
    return { name: 'nameRequired' };
  }
  return length > 120 ? { name: 'nameTooLong' } : {};
};

export const sectionErrors = (draft: SectionDraft): SectionErrors => ({
  ...nameInvalid(draft.name),
  ...(draft.domains.length === 0 && { domains: 'domains' }),
  ...(!wholeWithin(draft.maximumCards, 48) && { maximumCards: 'maximumCards' }),
  ...(draft.minimumStock.trim() !== '' && !positive(draft.minimumStock) && { minimumStock: 'minimumStock' }),
  ...validityInvalid(draft),
  ...(draft.mode === 'combined' && positionsInvalid(draft) && { items: 'positions' }),
  ...(draft.mode !== 'manual' && {
    ...pricesInvalid(draft),
    ...(draft.sort === 'bestselling' &&
      draft.period === 'last-days' &&
      !wholeWithin(draft.days, 3650) && { days: 'days' }),
    ...(draft.parameters.some(({ label, values }) => label.trim() === '' || listOf(values, ';').length === 0) && {
      parameters: 'parameters',
    }),
  }),
});

const filtersOf = (draft: SectionDraft) => {
  const brands = listOf(draft.brands, '\n');
  const [minimum, maximum] = [draft.minimumPrice, draft.maximumPrice].map((text) =>
    text.trim() === '' ? undefined : Math.round(numberOf(text) * minorScale(draft.currency)),
  );
  return {
    ...(brands.length > 0 && { brands }),
    ...(draft.categoryIds.length > 0 && { categoryIds: draft.categoryIds }),
    ...(draft.flags.length > 0 && { flags: draft.flags }),
    ...(draft.onSale && { onSale: true }),
    ...(draft.parameters.length > 0 && {
      parameters: draft.parameters.map(({ label, unit, values }) => ({
        label: label.trim(),
        unit: unit.trim(),
        values: listOf(values, ';'),
      })),
    }),
    ...((minimum !== undefined || maximum !== undefined) && {
      priceRange: {
        currency: draft.currency,
        ...(minimum !== undefined && { minimumGrossMinor: minimum }),
        ...(maximum !== undefined && { maximumGrossMinor: maximum }),
      },
    }),
  };
};

const sortOf = ({ days, period, sort }: SectionDraft) =>
  sort === 'bestselling'
    ? {
        by: sort,
        salesPeriod: period === 'whole-history' ? { kind: period } : { days: numberOf(days), kind: 'last-days' },
      }
    : { by: sort };

const selectionOf = (draft: SectionDraft) => {
  const ordered = orderedItems(draft.items);
  const items = (draft.mode === 'manual' ? numbered(ordered) : ordered).map(({ position, productId, variantId }) => ({
    position: numberOf(position),
    variant: { productId, variantId },
  }));
  return {
    mode: draft.mode,
    ...(draft.mode !== 'automatic' && { items }),
    ...(draft.mode !== 'manual' && { automatic: { filters: filtersOf(draft), sort: sortOf(draft) } }),
  };
};

const instantText = (local: string): string | undefined =>
  local === '' ? undefined : Option.getOrUndefined(instantOf(local).pipe(Option.map(DateTime.formatIso)));

/** The settings the draft stands for; none while the contract would refuse them. */
export const settingsOf = (draft: SectionDraft): Option.Option<HomepageSectionSettings> => {
  const [validFrom, validUntil] = [instantText(draft.validFromText), instantText(draft.validUntilText)];
  return Schema.decodeUnknownOption(HomepageSectionSettingsSchema)({
    domains: draft.domains,
    maximumCards: numberOf(draft.maximumCards),
    ...(draft.minimumStock.trim() !== '' && { minimumStock: numberOf(draft.minimumStock) }),
    name: draft.name,
    selection: selectionOf(draft),
    validity: { ...(validFrom !== undefined && { validFrom }), ...(validUntil !== undefined && { validUntil }) },
  });
};

export const draftValid = (draft: SectionDraft): boolean =>
  Object.keys(sectionErrors(draft)).length === 0 && Option.isSome(settingsOf(draft));

const automaticDraftOf = ({ selection }: HomepageSectionSettings): Partial<SectionDraft> => {
  if (selection.mode === 'manual') {
    return {};
  }
  const { filters, sort } = selection.automatic;
  const currency = filters.priceRange?.currency ?? NEW_SECTION.currency;
  return {
    brands: (filters.brands ?? []).join('\n'),
    categoryIds: filters.categoryIds ?? [],
    currency,
    flags: filters.flags ?? [],
    maximumPrice: priceText(filters.priceRange?.maximumGrossMinor, currency),
    minimumPrice: priceText(filters.priceRange?.minimumGrossMinor, currency),
    onSale: filters.onSale ?? false,
    parameters: (filters.parameters ?? []).map(({ label, unit, values }, key) => ({
      key,
      label,
      unit,
      values: values.join('; '),
    })),
    sort: sort.by,
    ...(sort.by === 'bestselling' && {
      period: sort.salesPeriod.kind,
      ...(sort.salesPeriod.kind === 'last-days' && { days: String(sort.salesPeriod.days) }),
    }),
  };
};

/** The draft of a stored section. */
export const draftOf = ({ active, settings }: Pick<HomepageSection, 'active' | 'settings'>): SectionDraft => ({
  ...NEW_SECTION,
  ...automaticDraftOf(settings),
  active,
  domains: settings.domains,
  items:
    settings.selection.mode === 'automatic'
      ? []
      : settings.selection.items.map(({ position, variant }) => ({
          position: String(position),
          productId: variant.productId,
          variantId: variant.variantId,
        })),
  maximumCards: String(settings.maximumCards),
  minimumStock: settings.minimumStock === undefined ? '' : String(settings.minimumStock).replace('.', ','),
  mode: settings.selection.mode,
  name: settings.name,
  validFromText: localOf(settings.validity.validFrom),
  validUntilText: localOf(settings.validity.validUntil),
});
