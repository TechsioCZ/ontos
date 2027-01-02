// The rows of homepage sections and the sections they hold. Every statement is company-scoped.
import { HomepageSectionSchema } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type {
  HomepageSection,
  HomepageSectionId,
  HomepageSectionSettings,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import { and, asc, eq } from 'drizzle-orm';
import { DateTime, Effect, Predicate, Record, Schema } from 'effect';
import { homepageSectionDomains, homepageSectionItems, homepageSections } from '../../../database/schema.ts';
import { query, whereScope } from '../../merchandise-store.ts';
import type { MerchandiseDb, MerchandiseStoreFailure, StoreScope } from '../../merchandise-store.ts';

const NOT_WRITTEN = 'Homepage sections could not be written';
const decodeSections = Schema.decodeUnknownEffect(Schema.Array(HomepageSectionSchema));

type SectionRow = typeof homepageSections.$inferSelect;
type DomainRow = typeof homepageSectionDomains.$inferSelect;
type ItemRow = typeof homepageSectionItems.$inferSelect;

/** What a null column leaves out. */
export const present = Record.filter(Predicate.isNotNull);

const encodedSection = (row: SectionRow, domains: readonly DomainRow[], items: readonly ItemRow[]) => ({
  active: row.active,
  createdAt: row.createdAt.toISOString(),
  id: row.id,
  position: row.position,
  revision: row.revision,
  settings: present({
    domains: domains.map(({ domain }) => domain),
    maximumCards: row.maximumCards,
    minimumStock: row.minimumStock,
    name: row.name,
    selection: present({
      automatic: row.automatic,
      items:
        row.mode === 'automatic'
          ? null
          : items.map(({ position, productId, variantId }) => ({ position, variant: { productId, variantId } })),
      mode: row.mode,
    }),
    validity: present({
      validFrom: row.validFrom?.toISOString() ?? null,
      validUntil: row.validUntil?.toISOString() ?? null,
    }),
  }),
  updatedAt: row.updatedAt.toISOString(),
});

/** Every section of the company in `position` order, inactive and expired ones included. */
export const loadHomepageSections = Effect.fn('HomepageSectionStore.load')(function* loadHomepageSections(
  db: MerchandiseDb,
  scope: StoreScope,
): Effect.fn.Return<readonly HomepageSection[], MerchandiseStoreFailure> {
  const [rows, domains, items] = yield* query(
    Effect.all(
      [
        db
          .select()
          .from(homepageSections)
          .where(whereScope(homepageSections, scope))
          .orderBy(asc(homepageSections.position), asc(homepageSections.id)),
        db
          .select()
          .from(homepageSectionDomains)
          .where(whereScope(homepageSectionDomains, scope))
          .orderBy(asc(homepageSectionDomains.domain)),
        db
          .select()
          .from(homepageSectionItems)
          .where(whereScope(homepageSectionItems, scope))
          .orderBy(asc(homepageSectionItems.position)),
      ],
      { concurrency: 1 },
    ),
    'Homepage sections could not be read',
  );
  const domainsOf = Map.groupBy(domains, ({ sectionId }) => sectionId);
  const itemsOf = Map.groupBy(items, ({ sectionId }) => sectionId);
  return yield* query(
    decodeSections(rows.map((row) => encodedSection(row, domainsOf.get(row.id) ?? [], itemsOf.get(row.id) ?? []))),
    'Stored homepage sections do not decode',
  );
});

/** Writes the whole section, new or changed, in place of its stored rows. */
export const writeHomepageSection = Effect.fn('HomepageSectionStore.write')(function* writeHomepageSection(
  db: MerchandiseDb,
  scope: StoreScope,
  section: HomepageSection,
): Effect.fn.Return<void, MerchandiseStoreFailure> {
  const { domains, maximumCards, minimumStock, name, selection, validity } = section.settings;
  const set = {
    active: section.active,
    automatic: selection.mode === 'manual' ? null : selection.automatic,
    maximumCards,
    minimumStock: minimumStock ?? null,
    mode: selection.mode,
    name,
    position: section.position,
    revision: section.revision,
    updatedAt: DateTime.toDateUtc(section.updatedAt),
    validFrom: validity.validFrom === undefined ? null : DateTime.toDateUtc(validity.validFrom),
    validUntil: validity.validUntil === undefined ? null : DateTime.toDateUtc(validity.validUntil),
  };
  yield* query(
    db
      .insert(homepageSections)
      .values({ ...scope, ...set, createdAt: DateTime.toDateUtc(section.createdAt), id: section.id })
      .onConflictDoUpdate({
        set,
        target: [homepageSections.tenantId, homepageSections.legalEntityId, homepageSections.id],
      }),
    NOT_WRITTEN,
  );
  yield* Effect.forEach(
    [homepageSectionDomains, homepageSectionItems],
    (table) =>
      query(db.delete(table).where(and(whereScope(table, scope), eq(table.sectionId, section.id))), NOT_WRITTEN),
    { concurrency: 1, discard: true },
  );
  yield* query(
    db.insert(homepageSectionDomains).values(domains.map((domain) => ({ ...scope, domain, sectionId: section.id }))),
    NOT_WRITTEN,
  );
  if (selection.mode !== 'automatic' && selection.items.length > 0) {
    yield* query(
      db
        .insert(homepageSectionItems)
        .values(
          selection.items.map(({ position, variant }) => ({ ...scope, ...variant, position, sectionId: section.id })),
        ),
      NOT_WRITTEN,
    );
  }
});

/** Its domains and items leave with it. */
export const deleteHomepageSection = (db: MerchandiseDb, scope: StoreScope, id: HomepageSectionId) =>
  query(
    db.delete(homepageSections).where(and(whereScope(homepageSections, scope), eq(homepageSections.id, id))),
    NOT_WRITTEN,
  );

/** The variants a selection names itself. */
export const manualVariantsOf = ({ selection }: HomepageSectionSettings) =>
  selection.mode === 'automatic' ? [] : selection.items.map(({ variant }) => variant);
