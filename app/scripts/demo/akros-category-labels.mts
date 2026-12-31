import { Effect, Schema } from 'effect';
import {
  ManageCatalogPayloadSchema,
  ManageCatalogResultSchema,
} from '../../verticals/merchandise/shared/actions/manage-catalog.ts';
import { readCopyRecords } from './akros-playground-copy.mts';
import { DemoSeedError } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';

const fields = ['name', 'heading', 'imageAlt'] as const;
const labels = (name: string, heading = name) => ({ heading, imageAlt: name, name });
const corrections = [
  {
    corrected: labels('Kotevní technika, lepidla'),
    id: '34',
    original: labels('Kotevní technika,lepidla'),
    slug: 'kotevni-technikalepidla',
  },
  {
    corrected: labels('Lana, řetězy, panty, jacht. doplň.'),
    id: '35',
    original: labels('Lana,řetězy,panty,jacht.doplň.'),
    slug: 'lanaretezypantyjachtdopln',
  },
  {
    corrected: labels('Vruty s háčkem (okem)', 'Vruty s háčkem (okem) nerez'),
    id: '743',
    original: labels('Vruty s háčkem ( okem)', 'Vruty s háčkem ( okem) nerez'),
    slug: 'vruty-s-hackem-okem',
  },
];
const payload = Schema.toEncoded(ManageCatalogPayloadSchema);
const result = Schema.toEncoded(ManageCatalogResultSchema);

/** Counts categories, not fields. A dry run counts the same edits without submitting them. */
export const correctAkrosCategoryLabels = Effect.fn('Akros.correctCategoryLabels')(function* correctCategoryLabels(
  client: Pick<SeedClient, 'call'>,
  apply: boolean,
) {
  let changed = 0;
  for (const { corrected, id, original, slug } of corrections) {
    const read = () =>
      readCopyRecords(client, {
        categoryId: id,
        includeCategories: true,
        limit: 0,
        ordersLimit: 0,
        summary: true,
      }).pipe(
        Effect.map(({ categories, revision }) => {
          const matches = categories?.filter((row) => row.id === id);
          const category = matches?.length === 1 && matches[0]?.slug === slug ? matches[0] : undefined;
          return { category, revision };
        }),
      );
    const { category, revision } = yield* read();
    const edits = fields.filter((field) => category?.[field] === original[field]);
    if (edits.length === 0) {
      continue;
    }
    if (apply) {
      const patch: Partial<typeof corrected> = {};
      for (const field of edits) {
        patch[field] = corrected[field];
      }
      yield* client.call(
        'merchandise',
        '/merchandise/actions/manage-catalog',
        payload,
        { command: { _tag: 'UpdateCategory', id, patch }, expectedRevision: revision },
        result,
        true,
      );
      const saved = yield* read();
      if (edits.some((field) => saved.category?.[field] !== corrected[field])) {
        return yield* new DemoSeedError({ reason: `Category ${id} label correction did not save` });
      }
    }
    changed += 1;
  }
  return { changed, skipped: corrections.length - changed };
});
