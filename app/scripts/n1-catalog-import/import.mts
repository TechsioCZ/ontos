import { Array as Arr, Console, DateTime, Effect } from 'effect';
import { categoriesFor, currentProducts, matchProducts, syncProduct, unitsFor } from './catalog.mts';
import { commerce, price, stock, quantityTiers } from './commerce.mts';
import type { Target } from './commerce.mts';
import { checkImages, media } from './media.mts';
import { fail } from './owner.mts';
import type { Owners } from './owner.mts';
import { forms } from './source.mts';
import type { snapshot } from './source.mts';

type Input = Effect.Success<ReturnType<typeof snapshot>>;
export interface Imported {
  readonly productId: string;
  readonly variants: ReadonlyMap<string, string>;
}
const batchSize = 24;
/** The cursor belongs to one ordered source snapshot and one destination, never just a line number. */
export const resumeToken = (api: Owners, target: Target, input: Input, count: number) =>
  `${count}:${api.id([target.marketId, target.customerConfigurationId, target.locationId, input.revision, input.products.length, input.products[count - 1]?.id].join(':'))}`;

const checkResume = (api: Owners, target: Target, input: Input, resume?: string) =>
  Effect.gen(function* checkResumeProgram() {
    const offset = resume === undefined ? 0 : Number(resume.split(':')[0]);
    if (
      resume !== undefined &&
      (!api.apply ||
        !Number.isSafeInteger(offset) ||
        offset <= 0 ||
        offset > input.products.length ||
        resumeToken(api, target, input, offset) !== resume)
    ) {
      return yield* fail(
        'Checkpoint does not match the Merchandise revision or import target. Repeat without --resume.',
      );
    }
    return offset;
  });
export const importCatalog = (
  api: Owners,
  target: Target,
  imageHosts: ReadonlySet<string>,
  input: Input,
  resume?: string,
) =>
  Effect.gen(function* importProgram() {
    const offset = yield* checkResume(api, target, input, resume);
    const known = yield* currentProducts(api);
    const imported = new Map<string, Imported>();
    for (const row of input.products.slice(0, offset)) {
      const current = known.get(row.id);
      if (
        current?.product.catalogReady !== true ||
        forms(row).some(
          (item) => !current.variantSources.some((link) => link.source.recordId === item.key && link.sku === item.sku),
        )
      ) {
        return yield* fail(`Missing completed Catalog product ${row.id}; repeat without --resume.`);
      }
      imported.set(row.id, {
        productId: current.product.productRef.resourceId,
        variants: new Map(current.variantSources.map((link) => [link.source.recordId, link.variantId])),
      });
    }
    const remaining = input.products.slice(offset);
    const retained = yield* matchProducts(api, remaining, known);
    const pending = remaining.filter((row) => !retained.has(row.id));
    let untracked = 0;
    const categoryRefs = new Map<string, string>();
    if (pending.length || offset) {
      yield* checkImages(pending, imageHosts);
      const context = yield* commerce(api, target);
      const categories = yield* categoriesFor(api, input.categories);
      for (const [key, ref] of categories) {
        categoryRefs.set(key, ref.resourceId);
      }
      const units = yield* unitsFor(api, pending);
      let completed = offset;
      for (const batch of Arr.chunksOf(pending, batchSize)) {
        if (completed > offset) {
          yield* Effect.sleep('1 second');
        }
        const batchContext = { ...context, observedAt: DateTime.formatIso(yield* DateTime.now) };
        for (const row of batch) {
          const current = known.get(row.id);
          const { productRef, selections } = yield* syncProduct(api, row, current, categories, units);
          yield* media(api, row, productRef, imageHosts, current !== undefined);
          for (const item of selections) {
            yield* price(api, batchContext, item, row.updatedAt, !!item.old);
            yield* quantityTiers(api, batchContext, item, !!item.old);
            if (row.stockTracked === false) {
              untracked += 1;
            } else {
              yield* stock(api, context, item, !!item.old);
            }
          }
          imported.set(row.id, {
            productId: productRef.resourceId,
            variants: new Map(selections.map(({ item, selection }) => [item.key, selection.variantRef.resourceId])),
          });
        }
        completed += batch.length;
        if (api.apply && !retained.size) {
          yield* Console.log({ completed, resume: resumeToken(api, target, input, completed) });
        }
      }
    }
    return {
      actions: Object.fromEntries(api.actions),
      categories: categoryRefs.size,
      categoryRefs,
      imported,
      mode: api.apply ? 'applied' : 'dry run',
      products: input.products.length,
      retained: retained.size,
      revision: input.revision,
      sourceRows: input.total,
      untracked,
      variants: input.variants,
    };
  });
