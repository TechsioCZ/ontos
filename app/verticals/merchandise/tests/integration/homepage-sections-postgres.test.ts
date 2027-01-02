import { randomUUID } from 'node:crypto';
import {
  HomepageSectionIdSchema,
  HomepageSectionSettingsSchema,
  HomepageSectionVariantRefSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type { HomepageSection } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import { ManageHomepageSectionsPayloadSchema } from '@app/merchandise-storefront-contracts/homepage-sections/management';
import type { HomepageSectionVariantSummary } from '@app/merchandise-storefront-contracts/homepage-sections/management';
import { eq } from 'drizzle-orm';
import { Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { homepageSectionItems, products } from '../../src/database/schema.ts';
import { applyHomepageSectionsCommand } from '../../src/services/homepage-sections/store/commands.ts';
import {
  findHomepageSectionVariants,
  loadHomepageSections,
  loadHomepageSectionVariants,
} from '../../src/services/homepage-sections/store/index.ts';
import { lockHeadForWrite } from '../../src/services/merchandise-store.ts';
import { catalogState, withMerchandise } from './support/merchandise-database.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';

const decodeCommand = Schema.decodeUnknownEffect(ManageHomepageSectionsPayloadSchema);
const encodeSettings = Schema.encodeEffect(HomepageSectionSettingsSchema);
const refOf = Schema.decodeSync(HomepageSectionVariantRefSchema);
const newSectionId = () => HomepageSectionIdSchema.make(randomUUID());

const A = refOf({ productId: 'p1', variantId: 'v1' });
/** A product sold without variants is its own variant. */
const B = refOf({ productId: 'p2', variantId: 'p2' });
const C = refOf({ productId: 'p3', variantId: 'p3' });
const bestselling = { filters: {}, sort: { by: 'bestselling', salesPeriod: { days: 30, kind: 'last-days' } } };
type Settings = typeof HomepageSectionSettingsSchema.Encoded;
const manual = (name: string, ...variants: readonly (typeof A)[]): Settings => ({
  domains: ['akros-storefront', 'sroubshop-storefront'],
  maximumCards: 8,
  name,
  selection: { items: variants.map((variant, index) => ({ position: index + 1, variant })), mode: 'manual' },
  validity: {},
});

/** The commands and the stored state of one company, as the Action and the staff read use them. */
const sectionsOf = ({ db, scope }: MerchandiseFixture) => {
  const stored = loadHomepageSections(db, scope);
  return {
    named: (name: string) =>
      stored.pipe(Effect.flatMap((all) => Effect.fromNullishOr(all.find(({ settings }) => settings.name === name)))),
    order: stored.pipe(Effect.map((all) => all.map(({ settings }) => settings.name))),
    run: (command: (typeof ManageHomepageSectionsPayloadSchema.Encoded)['command']) =>
      decodeCommand({ command }).pipe(
        Effect.flatMap((payload) =>
          db.transaction((transaction) =>
            applyHomepageSectionsCommand(transaction, scope, payload.command, newSectionId()),
          ),
        ),
      ),
    stored,
  };
};
const codesOf = (found: readonly HomepageSectionVariantSummary[]) => found.map(({ variantCode }) => variantCode);
const at = ({ id, revision }: HomepageSection) => ({ expectedRevision: revision, sectionId: id });

it.live('gives a company the default section once, inactive, and never again after the operator deleted it', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* defaultSection() {
      const sections = sectionsOf(fixture);
      const [section, ...others] = yield* sections.stored;
      expect(others).toStrictEqual([]);
      expect(section).toMatchObject({ active: false, position: 1, revision: 1 });
      if (section === undefined) {
        return;
      }
      expect(yield* encodeSettings(section.settings)).toStrictEqual({
        domains: ['akros-storefront'],
        maximumCards: 8,
        name: 'Nejprodávanější',
        selection: { automatic: bestselling, mode: 'automatic' },
        validity: {},
      });
      expect(yield* sections.run({ _tag: 'DeleteHomepageSection', ...at(section) })).toStrictEqual({ sections: [] });
      yield* fixture.db.transaction((transaction) => lockHeadForWrite(transaction, fixture.scope));
      expect(yield* sections.stored).toStrictEqual([]);
    }),
  ),
);

it.live('creates a section last, keeps all its settings and refuses a variant outside the catalogue', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* create() {
      const sections = sectionsOf(fixture);
      const settings: Settings = {
        domains: ['sroubshop-storefront'],
        maximumCards: 3,
        minimumStock: 2.5,
        name: 'Výběr',
        selection: {
          automatic: {
            filters: {
              brands: ['Bossard'],
              categoryIds: ['c'],
              flags: ['sale', 'new'],
              onSale: true,
              parameters: [{ label: 'Závit', unit: '', values: ['M6', 'M8'] }],
              priceRange: { currency: 'CZK', maximumGrossMinor: 5000 },
            },
            sort: { by: 'price-asc' },
          },
          items: [{ position: 2, variant: A }],
          mode: 'combined',
        },
        validity: { validFrom: '2027-01-02T08:00:00.000Z' },
      };
      const result = yield* sections.run({ _tag: 'CreateHomepageSection', active: true, settings });
      const created = yield* sections.named('Výběr');
      expect(result.sections).toStrictEqual([{ active: true, id: created.id, position: 2, revision: 1 }]);
      expect(yield* encodeSettings(created.settings)).toStrictEqual(settings);

      for (const variant of [
        refOf({ productId: 'p1', variantId: 'p1' }),
        refOf({ productId: 'p2', variantId: 'v1' }),
        refOf({ productId: 'missing', variantId: 'missing' }),
      ]) {
        const refused = yield* sections
          .run({ _tag: 'CreateHomepageSection', active: true, settings: manual('Cizí', variant) })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ code: 'merchandise_reference_ineligible' });
      }
      expect(yield* sections.order).toStrictEqual(['Nejprodávanější', 'Výběr']);
    }),
  ),
);

it.live('edits under the revision it was prepared from and keeps a selected variant that left the catalogue', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* edit() {
      const sections = sectionsOf(fixture);
      yield* sections.run({ _tag: 'CreateHomepageSection', active: false, settings: manual('Tipy', A, B) });
      const created = yield* sections.named('Tipy');
      yield* fixture.db.update(products).set({ archived: true }).where(eq(products.id, B.productId));

      const settings = manual('Tipy', C, B, A);
      const edited = yield* sections.run({ _tag: 'EditHomepageSection', ...at(created), settings });
      expect(edited.sections).toStrictEqual([{ active: false, id: created.id, position: 2, revision: 2 }]);
      expect(yield* encodeSettings((yield* sections.named('Tipy')).settings)).toStrictEqual(settings);

      const stale = yield* sections
        .run({ _tag: 'EditHomepageSection', ...at(created), settings: manual('Pozdě', A) })
        .pipe(Effect.flip);
      expect(stale).toMatchObject({ code: 'merchandise_revision_conflict' });
      const missing = yield* sections
        .run({ _tag: 'DeleteHomepageSection', expectedRevision: 1, sectionId: randomUUID() })
        .pipe(Effect.flip);
      expect(missing).toMatchObject({ code: 'merchandise_not_found' });
      expect(yield* sections.order).toStrictEqual(['Nejprodávanější', 'Tipy']);
    }),
  ),
);

it.live('S10: a copy is inactive and independent, is ordered on its own, and its removal leaves the original', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* copies() {
      const sections = sectionsOf(fixture);
      yield* sections.run({ _tag: 'CreateHomepageSection', active: true, settings: manual('Tipy', A) });
      yield* sections.run({ _tag: 'CreateHomepageSection', active: true, settings: manual('Poslední', C) });
      const original = yield* sections.named('Tipy');

      const duplicated = yield* sections.run({ _tag: 'DuplicateHomepageSection', ...at(original), name: 'Výběr' });
      const copy = yield* sections.named('Výběr');
      const last = yield* sections.named('Poslední');
      expect(copy).toMatchObject({ active: false, position: 3, revision: 1 });
      expect(copy.settings).toStrictEqual({ ...original.settings, name: 'Výběr' });
      expect(duplicated.sections).toStrictEqual([
        { active: false, id: copy.id, position: 3, revision: 1 },
        { active: true, id: last.id, position: 4, revision: 2 },
      ]);

      yield* sections.run({ _tag: 'EditHomepageSection', ...at(copy), settings: manual('Výběr', B) });
      yield* sections.run({ _tag: 'ActivateHomepageSection', ...at(yield* sections.named('Výběr')) });
      expect(yield* sections.named('Tipy')).toStrictEqual(original);

      const ids = (yield* sections.stored).map(({ id }) => id);
      const [first = copy.id] = ids;
      const reordered = yield* sections.run({
        _tag: 'ReorderHomepageSections',
        sectionIds: [first, copy.id, original.id, last.id],
      });
      expect(reordered.sections.map(({ id, position }) => [id, position])).toStrictEqual([
        [copy.id, 2],
        [original.id, 3],
      ]);
      expect(yield* sections.order).toStrictEqual(['Nejprodávanější', 'Výběr', 'Tipy', 'Poslední']);
      for (const sectionIds of [
        [copy.id, original.id],
        [first, copy.id, original.id, original.id],
        [...ids, randomUUID()],
      ]) {
        const refused = yield* sections.run({ _tag: 'ReorderHomepageSections', sectionIds }).pipe(Effect.flip);
        expect(refused).toMatchObject({ code: 'merchandise_revision_conflict' });
      }

      yield* sections.run({ _tag: 'DeactivateHomepageSection', ...at(yield* sections.named('Výběr')) });
      expect((yield* sections.named('Výběr')).active).toBe(false);
      yield* sections.run({ _tag: 'ActivateHomepageSection', ...at(yield* sections.named('Výběr')) });
      expect((yield* sections.named('Výběr')).active).toBe(true);
      const kept = yield* sections.named('Tipy');
      yield* sections.run({ _tag: 'DeleteHomepageSection', ...at(yield* sections.named('Výběr')) });
      expect(yield* sections.named('Tipy')).toStrictEqual(kept);
      expect(kept.settings).toStrictEqual(original.settings);
      expect(yield* sections.order).toStrictEqual(['Nejprodávanější', 'Tipy', 'Poslední']);
    }),
  ),
);

it.live('S11: schedules each bound on its own, and activity changes leave the schedule alone', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* schedule() {
      const sections = sectionsOf(fixture);
      yield* sections.run({ _tag: 'CreateHomepageSection', active: true, settings: manual('Dnes', A) });
      const validFrom = '2027-01-01T08:00:00.000Z';
      const validUntil = '2027-01-01T16:00:00.000Z';
      for (const validity of [
        { validFrom, validUntil },
        { validFrom },
        { validUntil },
        {},
        { validFrom, validUntil },
      ]) {
        yield* sections.run({ _tag: 'ScheduleHomepageSection', ...at(yield* sections.named('Dnes')), validity });
        const { settings } = yield* sections.named('Dnes');
        expect(yield* encodeSettings(settings)).toStrictEqual({ ...manual('Dnes', A), validity });
      }
      for (const _tag of ['DeactivateHomepageSection', 'ActivateHomepageSection'] as const) {
        yield* sections.run({ _tag, ...at(yield* sections.named('Dnes')) });
      }
      const active = yield* sections.named('Dnes');
      expect(active.active).toBe(true);
      expect((yield* encodeSettings(active.settings)).validity).toStrictEqual({ validFrom, validUntil });
      // The end is the first moment outside, so a section that ends when it starts would never be shown.
      const empty = sections.run({
        _tag: 'ScheduleHomepageSection',
        ...at(active),
        validity: { validFrom, validUntil: validFrom },
      });
      expect(Exit.isFailure(yield* Effect.exit(empty))).toBe(true);
    }),
  ),
);

it.live('stores a variant and a position at most once in a section', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* uniqueItems() {
      const sections = sectionsOf(fixture);
      yield* sections.run({ _tag: 'CreateHomepageSection', active: true, settings: manual('Tipy', A) });
      const { id: sectionId } = yield* sections.named('Tipy');
      for (const item of [
        { ...A, position: 2 },
        { ...B, position: 1 },
      ]) {
        const inserted = fixture.db.insert(homepageSectionItems).values({ ...fixture.scope, ...item, sectionId });
        expect(Exit.isFailure(yield* Effect.exit(inserted))).toBe(true);
      }
    }),
  ),
);

it.live('finds variants by a part of their name or code with their parameters, an exact code first', () =>
  withMerchandise(catalogState, ({ db, scope }) =>
    Effect.gen(function* lookup() {
      const codes = (query: string) => findHomepageSectionVariants(db, scope, { query }).pipe(Effect.map(codesOf));
      expect(yield* findHomepageSectionVariants(db, scope, { query: 'p1-m8' })).toStrictEqual([
        {
          imageSrc: '/a.jpg',
          parameters: [],
          productName: 'Šroub zinkovaný',
          variant: A,
          variantCode: 'P1-M8',
          variantName: 'M8 × 20',
        },
      ]);
      expect(yield* codes('sroub m8x20')).toStrictEqual(['P1-M8']);
      expect(yield* codes('podlož')).toStrictEqual(['P2']);
      expect(yield* codes('P3')).toStrictEqual(['P3']);
      expect(yield* codes('100%')).toStrictEqual([]);
      expect(
        yield* loadHomepageSectionVariants(db, scope, [B, refOf({ productId: 'p1', variantId: 'p1' })]),
      ).toStrictEqual([{ parameters: [], productName: 'Podložka', variant: B, variantCode: 'P2' }]);
    }),
  ),
);
