import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { storefrontGroupRoutineReads } from '../../src/query/group-readers.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const categoryId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const contentId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const revisionId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const variantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

/** A scoped transaction whose owner routines answer `rows` by routine name and record what they were asked. */
const transactionAnswering = (rows: Readonly<Record<string, readonly unknown[]>>) => {
  const asked: (readonly [string, readonly unknown[]])[] = [];
  const transaction = {
    invoke: <RowSchema extends Schema.ConstraintDecoder<object>>(
      routine: { readonly name: string; readonly resultSchema: RowSchema },
      values: readonly unknown[],
    ) =>
      Effect.sync(() => asked.push([routine.name, values])).pipe(
        Effect.andThen(Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(rows[routine.name] ?? [])),
        Effect.orDie,
      ),
    scope: { tenantId },
  };
  return { asked, reads: storefrontGroupRoutineReads(transaction) };
};

it.effect('reads the Category group through Catalog’s published routine, capped at its owner limit', () =>
  Effect.gen(function* check() {
    const { asked, reads } = transactionAnswering({
      public_category_search: [{ categoryId, title: 'Židle' }],
    });
    const hits = yield* reads.categories({ languageTag: 'cs', limit: 50, query: '  zidl ', wordPrefix: true });
    expect(asked).toStrictEqual([['public_category_search', ['cs', 'zidl', true, 24]]]);
    expect(hits).toStrictEqual([
      {
        identity: {
          categoryRef: {
            moduleId: 'commerce.catalog',
            resourceId: categoryId,
            resourceType: 'commerce.catalog.product-category',
            tenantId,
          },
          kind: 'category',
        },
        title: 'Židle',
      },
    ]);
  }),
);

it.effect('reads the Content group through Content’s published routine with the query as folded tokens', () =>
  Effect.gen(function* check() {
    const { asked, reads } = transactionAnswering({
      published_content_search: [{ contentId, revisionId, title: 'Židle zahradní', useKey: 'garden', variantId }],
    });
    const hits = yield* reads.content({ languageTag: 'cs', limit: 5, query: 'Židle Zahradní', wordPrefix: false });
    expect(asked).toStrictEqual([['published_content_search', ['cs', ['zidle', 'zahradni'], false, 5]]]);
    expect(hits).toStrictEqual([
      {
        identity: {
          contentRef: {
            moduleId: 'commerce.content',
            resourceId: contentId,
            resourceType: 'commerce.content.content',
            tenantId,
          },
          kind: 'content',
          language: 'cs',
          pageUse: 'garden',
          publicationRevision: revisionId,
          publicationScope: 'TENANT',
          representationId: variantId,
        },
        title: 'Židle zahradní',
      },
    ]);
  }),
);

it.effect('answers a question its owner would refuse as unavailable without running the routine', () =>
  Effect.gen(function* check() {
    const { asked, reads } = transactionAnswering({});
    const failure = yield* Effect.flip(
      reads.categories({ languageTag: 'cs', limit: 5, query: 'x'.repeat(201), wordPrefix: false }),
    );
    expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
    expect(asked).toStrictEqual([]);
  }),
);
