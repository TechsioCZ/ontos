import { randomUUID } from 'node:crypto';

import { ContentDocumentSchema } from '@app/content-contracts/document';
import { ContentIdSchema } from '@app/content-contracts/identity';
import {
  publishedContentSearchArguments,
  publishedContentSearchRoutine,
} from '@app/content-contracts/published-content-search-routine';
import {
  PublishedPageHitsRowSchema,
  PublishedSearchChangesRowSchema,
  PublishedSearchDocumentRowSchema,
  publishedSearchDocumentsRoutine,
} from '@app/content-contracts/published-search-documents';
import { ReadHandlerNotFound, ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';

import {
  linkTo,
  paragraph,
  toUrl,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { saveRevisionAction } from '../../src/actions/save-revision.action.ts';
import { contentChangesRead } from '../../src/api/content-changes.read.ts';
import { answerPublishedContentSet, publishedContentSetRead } from '../../src/api/published-content-set.read.ts';
import { answerPublishedContent } from '../../src/api/published-content.read.ts';
import { publishedContentQueryServiceForScope } from '../../src/services/published-content-query.service.ts';
import type { PublishedContentQueries } from '../../src/services/published-content-query.service.ts';
import { makeContentActions } from '../support/actions.fixture.ts';
import {
  contentModel,
  draftPayload,
  savedRevision,
  STOREFRONT_REGISTRATION,
  storefrontAnswers,
  storefrontConfirms,
} from '../support/model.fixture.ts';
import type { StorefrontConfirmation } from '../../src/integrations/storefront-context-verifier.ts';
import { explainFunctionBody } from '../../../../packages/core-runtime/tests/support/function-body-plan.ts';
import { makeContentDatabase, nativeServices } from '../support/persistence.fixture.ts';
import type { ContentTestDatabase } from '../support/persistence.fixture.ts';

/*
 * The published reads' statements on native PostgreSQL as the runtime role: how many an answer takes whatever the text
 * holds, and that a publication committed between two of them never mixes two moments into one answer. Admission and
 * permission are proved over HTTP.
 */

const encodedDocument = Schema.decodeUnknownSync(Schema.toEncoded(ContentDocumentSchema));

/** The executor with a count of the statements taken from it: every one a published read issues starts `select`. */
const counted = (transaction: ScopedTransactionExecutor) => {
  let statements = 0;
  const executor: ScopedTransactionExecutor = {
    ...transaction,
    get select() {
      statements += 1;
      return transaction.select;
    },
  };
  return { executor, statements: () => statements };
};

/** Runs `program` with the reads' service in one transaction, counting the statements it issues. */
const queriedBy =
  (database: ContentTestDatabase, model: ReturnType<typeof contentModel>) =>
  <Value, Failure, Requirements>(
    program: (services: PublishedContentQueries) => Effect.Effect<Value, Failure, Requirements>,
  ) =>
    database.inTenant(model.tenantId, (transaction) =>
      Effect.gen(function* run() {
        const { executor, statements } = counted(transaction);
        const scope = {
          ...transaction.scope,
          authContextRef: 'job:content-published-queries:run:1',
          authMethod: 'system' as const,
          correlationId: 'content-published-queries',
          principalId: model.actions.principalId,
        };
        const value = yield* program(yield* publishedContentQueryServiceForScope(executor, scope));
        return { statements: statements(), value };
      }),
    );

const newModel = Effect.fnUntraced(function* newModel() {
  const database = yield* makeContentDatabase();
  const model = contentModel(yield* makeContentActions(), database);
  const queried = queriedBy(database, model);
  const saveDocument = <Document>(
    target: { readonly contentId: string; readonly variantId: string },
    document: Document,
    expectedHeadRevisionId?: string,
  ) =>
    model.actions
      .run(saveRevisionAction, draftPayload(target, encodedDocument(document), expectedHeadRevisionId))
      .pipe(Effect.map(savedRevision));
  /** A variant publishing exactly this document. */
  const publishing = Effect.fnUntraced(function* publishing<Document>(
    document: Document,
    options: Parameters<typeof model.variantOf>[0] = {},
  ) {
    const variant = yield* model.variantOf(options);
    const { revisionId } = yield* saveDocument(variant, document);
    yield* model.publish(variant, revisionId);
    return { ...variant, revisionId };
  });
  /** One transaction of the runtime role with the Tenant's scope installed. */
  const inTenant = <Value, Failure, Requirements>(
    work: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
  ) => database.inTenant(model.tenantId, work);
  return { ...model, database, inTenant, publishing, queried, saveDocument };
});

type Model = Effect.Success<ReturnType<typeof newModel>>;

const expecting = (model: Model, contentId: string) => ({
  moduleId: 'commerce.content' as const,
  resourceId: Schema.decodeSync(ContentIdSchema)(contentId),
  resourceType: 'commerce.content.content' as const,
  tenantId: Schema.decodeSync(ContentIdSchema)(model.tenantId),
});

const asked = (model: Model, expectedContentId?: string) => {
  const input = { context: {}, language: 'cs', use: { useKey: 'about-us' } };
  return {
    input:
      expectedContentId === undefined ? input : { ...input, expectedContentRef: expecting(model, expectedContentId) },
    target: { kind: 'TENANT' as const },
    tenantId: model.tenantId,
  };
};

/** The whole set as asked for the Tenant context. */
const tenantSet = (model: Model) => ({
  input: { context: {} },
  predicateRef: 'p',
  target: { kind: 'TENANT' as const },
  tenantId: model.tenantId,
});

const place = (model: Model, blockId: string, variantId: string) => ({
  blockId,
  blockVariantRef: {
    moduleId: 'commerce.content' as const,
    resourceId: variantId,
    resourceType: 'commerce.content.content-variant' as const,
    tenantId: model.tenantId,
  },
  type: 'blockReference' as const,
});

const text = (title: string) => ({ blocks: [paragraph('p', words(title))], title });
/** Random text does not compress, so the published document is stored out of line, in the TOAST relation. */
const stored = (title: string) => ({
  blocks: Array.from({ length: 4 }, (_ignored, index) =>
    paragraph(`p${index}`, words(Array.from({ length: 100 }, () => randomUUID()).join(' '))),
  ),
  title,
});

const titlesOf = <Response>(response: Response) =>
  Schema.decodeUnknownSync(
    Schema.Struct({
      blocks: Schema.Array(Schema.Struct({ content: Schema.Struct({ title: Schema.String }) })),
      changePosition: Schema.Finite,
    }),
  )(response);

/**
 * A published page placing one published block, with another editor whose work commits on its own connection while a
 * read is under way.
 */
const editedPage = Effect.fnUntraced(function* editedPage(model: Model) {
  const block = yield* model.publishing(text('Block 1'), { kind: 'NAMED_BLOCK' });
  const page = yield* model.publishing({ blocks: [place(model, 'block', block.variantId)], title: 'Page' });
  yield* model.select({ choice: 'VARIANT', variantId: page.variantId });
  const actionServices = yield* Effect.context<SecureRandom.SecureRandom>();
  let head = block.revisionId;
  let publications = 1;
  const within = (work: Effect.Effect<void, never, SecureRandom.SecureRandom>) =>
    work.pipe(Effect.provideContext(actionServices));
  const published = ({ publicationVersion }: { readonly publicationVersion: number }) => {
    publications = publicationVersion;
  };
  const republish = Effect.fnUntraced(function* republish() {
    const saved = yield* model.saveDocument(block, text(`Block ${publications + 1}`), head);
    head = saved.revisionId;
    published(yield* model.publish(block, head, publications));
  });
  return { editor: { republishBlock: within(Effect.orDie(republish())), within }, page };
});

/** The read's services, each attempt's block statement preceded by the next piece of the editor's work. */
const overtakenBy = (services: PublishedContentQueries, work: readonly Effect.Effect<void>[]) => {
  const pending = [...work];
  return {
    ...services,
    blockVariants: (variantIds: readonly string[]) =>
      Effect.suspend(() => pending.shift() ?? Effect.void).pipe(Effect.andThen(services.blockVariants(variantIds))),
  };
};

const NULL_TEXTS = sql`null::text[]`;
const textArray = (values: readonly string[] | null) =>
  values === null
    ? NULL_TEXTS
    : sql`array[${sql.join(
        values.map((value) => sql`${value}::text`),
        sql`, `,
      )}]::text[]`;
/** The tuples this transaction has read from use_selection and its indexes so far. */
const useSelectionTuples = sql`select coalesce(sum(pg_stat_get_xact_tuples_returned(r.oid)), 0)::integer as value
  from (select 'content.use_selection'::regclass::oid as oid
    union all select i.indexrelid from pg_index i where i.indrelid = 'content.use_selection'::regclass) r`;

const uuidArray = (values: readonly string[]) =>
  sql`array[${sql.join(
    values.map((value) => sql`${value}::uuid`),
    sql`, `,
  )}]::uuid[]`;
/** Seo entries: only `description` and `summary` are search text, in document order. */
const searchSeo = {
  entries: [
    { field: 'title', text: 'Not search text' },
    { field: 'description', text: 'Popis' },
    { field: 'shareTitle', text: 'Not search text either' },
    { field: 'summary', text: 'Shrnutí' },
  ],
};

describe('the statements of the published reads', () => {
  it.live(
    'the published_content_search routine matches and limits only current tenant page titles',
    () =>
      Effect.gen(function* publishedSearch() {
        const model = yield* newModel();
        const exact = yield* model.publishing(text('Židle'));
        const leading = yield* model.publishing(text('Židle zahradní'));
        const unordered = yield* model.publishing(text('Zahradní židle'));
        const block = yield* model.publishing(text('Židle'), { kind: 'NAMED_BLOCK' });
        const foreignLanguage = yield* model.publishing(text('Židle'), { language: 'en' });
        const nonmatch = yield* model.publishing(text('Stůl'));
        // A later draft never replaces the published title.
        yield* model.saveDocument(nonmatch, text('Židle'), nonmatch.revisionId);
        // Just withdrawn: selected for a use but no longer published.
        const withdrawn = yield* model.publishing(text('Židle stará'));
        // Not selected for any use.
        yield* model.publishing(text('Židle'));
        for (const [useKey, page] of [
          ['exact-page', exact],
          ['leading-page', leading],
          ['unordered-page', unordered],
          ['search-block', block],
          ['search-nonmatch', nonmatch],
          ['withdrawn-page', withdrawn],
        ] as const) {
          yield* model.select({ choice: 'VARIANT', useKey, variantId: page.variantId });
        }
        yield* model.withdraw(withdrawn, 1);
        yield* model.select({
          choice: 'VARIANT',
          language: 'en',
          useKey: 'foreign-page',
          variantId: foreignLanguage.variantId,
        });
        const search = (query: string, wordPrefix: boolean, limit: number) =>
          model.inTenant((transaction) =>
            transaction.invoke(
              publishedContentSearchRoutine,
              publishedContentSearchArguments({ language: 'cs', limit, query, wordPrefix }),
            ),
          );
        const shortened = yield* search('zidl', true, 1);
        expect(shortened.map(({ revisionId, title }) => ({ revisionId, title }))).toEqual([
          { revisionId: exact.revisionId, title: 'Židle' },
        ]);
        const whole = yield* search('zidle', false, 24);
        expect(whole.map(({ useKey }) => useKey)).toEqual(['exact-page', 'leading-page', 'unordered-page']);
        expect(yield* search('zidl', false, 24)).toEqual([]);
        // A query with no word token matches nothing.
        expect(yield* search('---', true, 24)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    'Search Content reads hand over no Collection ProductRef or Media from a published page',
    () =>
      Effect.gen(function* refsAndMedia() {
        const model = yield* newModel();
        const product = {
          moduleId: 'commerce.catalog' as const,
          resourceId: randomUUID(),
          resourceType: 'commerce.catalog.product' as const,
          tenantId: model.tenantId,
        };
        const asset = {
          moduleId: 'core.media' as const,
          resourceId: randomUUID(),
          resourceType: 'core.media.asset' as const,
          tenantId: model.tenantId,
        };
        // A searchable page links a Product and places Media; a Collection states a Product as its pick.
        const page = yield* model.publishing({
          blocks: [
            paragraph('body', words('Péče o stůl'), linkTo({ productRef: product, type: 'product' })),
            { alt: 'Stůl', assetRef: asset, blockId: 'photo', type: 'mediaPlacement' },
          ],
          seo: searchSeo,
          title: 'Stůl',
        });
        const collection = yield* model.publishing(
          {
            blocks: [{ blockId: 'pick', target: { productRef: product, type: 'product' }, type: 'collectionItem' }],
            title: 'Stůl výběr',
          },
          { kind: 'COLLECTION' },
        );
        yield* model.select({ choice: 'VARIANT', useKey: 'article', variantId: page.variantId });
        yield* model.select({ choice: 'VARIANT', useKey: 'collection', variantId: collection.variantId });

        const documents = yield* model.inTenant((transaction) =>
          transaction.invoke(publishedSearchDocumentsRoutine, ['cs', null, null, 100]),
        );
        const rows = documents.map((row) => Schema.decodeUnknownSync(PublishedSearchDocumentRowSchema)(row));
        const hits = yield* model.inTenant((transaction) =>
          transaction.invoke(
            publishedContentSearchRoutine,
            publishedContentSearchArguments({ language: 'cs', limit: 24, query: 'Stůl', wordPrefix: false }),
          ),
        );

        // Search gets the public title and seo search text only, from the searchable page; never the Collection.
        expect(rows).toEqual([
          {
            contentId: page.contentId,
            revisionId: page.revisionId,
            texts: ['Popis', 'Shrnutí'],
            title: Option.some('Stůl'),
            useKey: 'article',
            variantId: page.variantId,
          },
        ]);
        expect(hits.map(({ title, useKey }) => ({ title, useKey }))).toEqual([{ title: 'Stůl', useKey: 'article' }]);
        const handedOver = JSON.stringify({ hits, rows });
        expect(handedOver).not.toContain(product.resourceId);
        expect(handedOver).not.toContain(asset.resourceId);
        expect(handedOver).not.toContain('productRef');
        expect(handedOver).not.toContain('assetRef');
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    'Content hands Search published page texts by page or key, the uses changed since a position, and keyed hits',
    () =>
      Effect.gen(function* publishedSearchDocuments() {
        const model = yield* newModel();
        /** One statement answering one row with one column, `value`, decoded with `schema`. */
        const read = <Value, Encoded>(schema: Schema.Codec<Value, Encoded>, statement: ReturnType<typeof sql>) =>
          model.database
            .inTenant(model.tenantId, (_scoped, raw) => raw.execute<{ value: unknown }>(statement, 'objects'))
            .pipe(Effect.flatMap(([row]) => Schema.decodeUnknownEffect(schema)(row?.value)));
        const documents = (after: string | null, useKeys: readonly string[] | null, limit: number) =>
          read(
            Schema.Array(PublishedSearchDocumentRowSchema),
            sql`select coalesce(jsonb_agg(to_jsonb(d) order by d."useKey" collate "C"), '[]'::jsonb) as value
              from content.published_search_documents(${model.tenantId}::uuid, 'cs', ${after}::text,
                ${textArray(useKeys)}, ${limit}::integer) d`,
          );
        const changesSince = (position: string, limit = 1000) =>
          read(
            PublishedSearchChangesRowSchema,
            sql`select content.published_search_changes(${model.tenantId}::uuid, ${position}::bigint, ${limit}::integer) as value`,
          );
        const hitsOf = (
          presented: readonly { readonly revisionId: string; readonly useKey: string; readonly variantId: string }[],
          covered: string,
        ) =>
          read(
            PublishedPageHitsRowSchema,
            sql`select content.published_page_hits('cs', ${textArray(presented.map(({ useKey }) => useKey))},
              ${uuidArray(presented.map(({ variantId }) => variantId))},
              ${uuidArray(presented.map(({ revisionId }) => revisionId))}, ${covered}::bigint) as value`,
          );
        const start = (yield* changesSince('0')).position;

        const article = yield* model.publishing({ ...text('Židle'), seo: searchSeo });
        const plain = yield* model.publishing(text('Stůl'));
        const block = yield* model.publishing(text('Blok'), { kind: 'NAMED_BLOCK' });
        const english = yield* model.publishing(text('Chair'), { language: 'en' });
        const channelOnly = yield* model.publishing(text('Kanál'));
        const withdrawn = yield* model.publishing(text('Stará'));
        // A later draft never replaces the published title.
        yield* model.saveDocument(plain, text('Koncept'), plain.revisionId);
        for (const [useKey, page] of [
          ['article', article],
          ['plain', plain],
          ['block', block],
          ['withdrawn', withdrawn],
        ] as const) {
          yield* model.select({ choice: 'VARIANT', useKey, variantId: page.variantId });
        }
        yield* model.select({ choice: 'VARIANT', language: 'en', useKey: 'english', variantId: english.variantId });
        yield* model.select({
          choice: 'VARIANT',
          target: { channel: 'B2C', kind: 'CHANNEL' },
          useKey: 'channel-only',
          variantId: channelOnly.variantId,
        });
        yield* model.withdraw(withdrawn, 1);

        const articleRow = {
          contentId: article.contentId,
          revisionId: article.revisionId,
          texts: ['Popis', 'Shrnutí'],
          title: Option.some('Židle'),
          useKey: 'article',
          variantId: article.variantId,
        };
        const plainRow = {
          contentId: plain.contentId,
          revisionId: plain.revisionId,
          texts: [],
          title: Option.some('Stůl'),
          useKey: 'plain',
          variantId: plain.variantId,
        };
        // Only Tenant-wide, published pages of a searchable kind in the exact language, by use key.
        expect(yield* documents(null, null, 100)).toEqual([articleRow, plainRow]);
        expect(yield* documents(null, null, 1)).toEqual([articleRow]);
        expect(yield* documents('article', null, 1)).toEqual([plainRow]);
        expect(yield* documents(null, ['plain', 'withdrawn', 'block', 'english', 'channel-only'], 100)).toEqual([
          plainRow,
        ]);

        // Every Tenant-wide use in the language whose page may have changed, by language and use key.
        const changed = yield* changesSince(start);
        expect(changed).toMatchObject({ more: false, restart: false });
        expect(changed.watermark).toBe(changed.position);
        expect(changed.uses).toEqual([
          { language: 'cs', useKey: 'article' },
          { language: 'cs', useKey: 'block' },
          { language: 'cs', useKey: 'plain' },
          { language: 'cs', useKey: 'withdrawn' },
          { language: 'en', useKey: 'english' },
        ]);
        expect((yield* changesSince(start, 1)).more).toBe(true);
        // The position probe a rebuild starts from: a limit of 0 covers nothing and still answers the position.
        const probe = yield* changesSince(start, 0);
        expect(probe).toMatchObject({ more: true, position: changed.position, uses: [], watermark: start });
        expect((yield* changesSince(String(BigInt(changed.position) + 3n))).restart).toBe(true);

        // Keyed hits read no document: only the presented uses still published exactly as indexed.
        const presented = [
          { revisionId: article.revisionId, useKey: 'article', variantId: article.variantId },
          { revisionId: plain.revisionId, useKey: 'plain', variantId: article.variantId },
          { revisionId: withdrawn.revisionId, useKey: 'withdrawn', variantId: withdrawn.variantId },
          { revisionId: plain.revisionId, useKey: 'plain', variantId: plain.variantId },
        ];
        expect(yield* hitsOf(presented, changed.position)).toEqual({
          oldestChangeAt: Option.none(),
          position: changed.position,
          useKeys: ['article', 'plain'],
        });

        // Withdrawing a page names its use; its hit is gone and the oldest unapplied change is reported.
        yield* model.withdraw(article, 1);
        const afterWithdrawal = yield* changesSince(changed.position);
        expect(afterWithdrawal.uses).toEqual([{ language: 'cs', useKey: 'article' }]);
        expect(yield* documents(null, ['article'], 100)).toEqual([]);
        const hits = yield* hitsOf(presented, changed.position);
        expect(hits.useKeys).toEqual(['plain']);
        expect(Option.isSome(hits.oldestChangeAt)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    'an inventory page reads the documents of the rows it returns only, and keyed hits read no document',
    () =>
      Effect.gen(function* documentReads() {
        const model = yield* newModel();
        const useKeys = ['page-a', 'page-b', 'page-c', 'page-d', 'page-e', 'page-f'];
        const pages = yield* Effect.forEach(
          useKeys,
          (useKey) =>
            Effect.gen(function* publishedPage() {
              const page = yield* model.publishing(stored(useKey));
              yield* model.select({ choice: 'VARIANT', useKey, variantId: page.variantId });
              return { revisionId: page.revisionId, useKey, variantId: page.variantId };
            }),
          { concurrency: 1 },
        );
        // Blocks of the document TOAST relation one statement fetches, from this transaction's own counters.
        const documentBlocks = sql`select pg_stat_get_xact_blocks_fetched(c.reltoastrelid)::integer as value
          from pg_class c where c.oid = 'content.content_revision'::regclass`;
        const reads = yield* model.database.inTenant(model.tenantId, (_scoped, raw) =>
          Effect.gen(function* measured() {
            const blocks = raw
              .execute<{ value: number }>(documentBlocks, 'objects')
              .pipe(Effect.map(([row]) => row?.value ?? Number.NaN));
            const fetchedBy = Effect.fnUntraced(function* fetchedBy(statement: ReturnType<typeof sql>) {
              const before = yield* blocks;
              const rows = yield* raw.execute(statement, 'objects');
              return { blocks: (yield* blocks) - before, rows: rows.length };
            });
            return {
              hits: yield* fetchedBy(sql`select content.published_page_hits('cs', ${textArray(useKeys)},
                ${uuidArray(pages.map(({ variantId }) => variantId))},
                ${uuidArray(pages.map(({ revisionId }) => revisionId))}, 0::bigint)`),
              keyed: yield* fetchedBy(
                sql`select * from content.published_search_documents(${model.tenantId}::uuid, 'cs', null, ${textArray(['page-b'])}, 100)`,
              ),
              page: yield* fetchedBy(
                sql`select * from content.published_search_documents(${model.tenantId}::uuid, 'cs', 'page-a', null, 1)`,
              ),
              // The plan of the keyed hit check's own body for one presented use (explaining the call shows nothing),
              // planned as for a large Tenant: without whole-table scans and hashes of the tiny test tables.
              plan: yield* Effect.forEach(
                ['enable_seqscan', 'enable_hashjoin', 'enable_mergejoin'],
                (setting) => raw.execute(sql.raw(`set local ${setting} = off`), 'objects'),
                { concurrency: 1, discard: true },
              ).pipe(
                Effect.andThen(
                  explainFunctionBody((statement) => raw.execute(statement, 'objects'), {
                    literals: [
                      "'cs'",
                      "array['page-b']::text[]",
                      `array['${pages[1]?.variantId ?? ''}']::uuid[]`,
                      `array['${pages[1]?.revisionId ?? ''}']::uuid[]`,
                      '0::bigint',
                    ],
                    parameters: [
                      ['p_language', 'text'],
                      ['p_use_keys', 'text[]'],
                      ['p_variant_ids', 'uuid[]'],
                      ['p_revision_ids', 'uuid[]'],
                      ['p_covered_position', 'bigint'],
                    ],
                    signature: 'content.published_page_hits(text,text[],uuid[],uuid[],bigint)',
                  }),
                ),
              ),
            };
          }),
        );
        // One document read is what the gate measures: the documents really are stored out of line.
        expect(reads.keyed.rows).toBe(1);
        expect(reads.keyed.blocks).toBeGreaterThan(0);
        // A page of one row after the first reads one document, not the five after the cursor.
        expect(reads.page.rows).toBe(1);
        expect(reads.page.blocks).toBeLessThan(2 * reads.keyed.blocks);
        expect(reads.hits.blocks).toBe(0);
        // The keyed check probes the one presented use among six; the TOAST counter above shows it reads no document.
        const selections = reads.plan.filter(({ relation }) => relation === 'use_selection');
        expect(selections.length).toBeGreaterThan(0);
        expect(selections.map(({ rows }) => rows)).toEqual(selections.map(() => 1));
        expect(reads.plan.filter(({ type }) => type === 'Seq Scan').map(({ relation }) => relation)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R2 answers a page of many blocks and links with the same few statements as any other',
    () =>
      Effect.gen(function* worstCase() {
        const model = yield* newModel();
        const plain = yield* model.publishing(text('Plain'));
        yield* model.select({ choice: 'VARIANT', variantId: plain.variantId });
        const least = yield* model.queried((services) => answerPublishedContent(asked(model), services));

        const blocks = yield* Effect.forEach(
          Array.from({ length: 20 }, (_ignored, index) => index),
          (index) => model.publishing(text(`Block ${index}`), { kind: 'NAMED_BLOCK' }),
          { concurrency: 4 },
        );
        const linked = yield* model.publishing(text('Linked'));
        const links = Array.from({ length: 50 }, (_ignored, index) =>
          linkTo({
            contentRef: {
              moduleId: 'commerce.content' as const,
              resourceId: linked.contentId,
              resourceType: 'commerce.content.content' as const,
              tenantId: model.tenantId,
            },
            type: 'content' as const,
            useKey: `use-${index}`,
          }),
        );
        const hosts = Array.from({ length: 100 }, (_ignored, index) => linkTo(toUrl(`https://host-${index}.example/`)));
        const page = yield* model.publishing({
          blocks: [
            paragraph('links', ...links, ...hosts),
            ...blocks.map((block, index) => place(model, `block-${index}`, block.variantId)),
          ],
          title: 'Everything',
        });
        yield* model.select({ choice: 'VARIANT', expectedVersion: 1, variantId: page.variantId });

        const most = yield* model.queried((services) => answerPublishedContent(asked(model, page.contentId), services));
        // Position twice, determinations and the page; then languages, blocks, their texts, link determinations,
        // link languages and hosts, each once however many there are.
        expect(least.statements).toBe(4);
        expect(most.statements).toBe(10);
        expect(most.value).toMatchObject({ outcome: 'PUBLISHED' });

        for (const [index, block] of blocks.slice(0, 5).entries()) {
          yield* model.select({ choice: 'VARIANT', useKey: `listed-${index}`, variantId: block.variantId });
        }
        yield* model.select({ choice: 'VARIANT', useKey: 'listed-page', variantId: page.variantId });
        const whole = yield* model.queried((services) => answerPublishedContentSet(tenantSet(model), services));
        // Position twice, the rows, the page texts, their placed blocks and those texts.
        expect(whole.statements).toBe(6);
        expect(whole.value.entries).toHaveLength(7);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-S11 rebuilds an answer a publication overtook, and answers none while it keeps moving',
    () =>
      Effect.gen(function* overtaken() {
        const model = yield* newModel();
        const { editor, page } = yield* editedPage(model);

        const once = yield* model.queried((services) =>
          answerPublishedContent(asked(model), overtakenBy(services, [editor.republishBlock])),
        );
        const { blocks, changePosition } = titlesOf(once.value);
        expect(blocks.map(({ content }) => content.title)).toEqual(['Block 2']);
        const published = yield* model.queried((services) => services.position());
        expect(changePosition).toBe(published.value);

        // A withdrawal committed under way answers as withdrawn, not with the text read before it.
        const withdrawal = model.withdraw(page, 1).pipe(Effect.orDie, Effect.asVoid);
        const withdrawnUnderWay = yield* model.queried((services) =>
          answerPublishedContent(asked(model), overtakenBy(services, [editor.within(withdrawal)])),
        );
        expect(withdrawnUnderWay.value).toMatchObject({ outcome: 'SELECTED_WITHDRAWN' });
        yield* model.publish(page, page.revisionId, 2);

        const keeps = [editor.republishBlock, editor.republishBlock];
        const twice = yield* model.queried((services) =>
          Effect.flip(answerPublishedContent(asked(model), overtakenBy(services, keeps))),
        );
        expect(Schema.is(ReadHandlerUnavailable)(twice.value)).toBe(true);

        // A draft saved under way moves nothing a reader sees.
        const draft = model.saveDocument(page, text('Draft'), page.revisionId).pipe(Effect.orDie, Effect.asVoid);
        const drafted = yield* model.queried((services) =>
          answerPublishedContent(asked(model), overtakenBy(services, [editor.within(draft)])),
        );
        expect(drafted.value).toMatchObject({ outcome: 'PUBLISHED', title: 'Page' });
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-S11/R5 rebuilds a set page a publication overtook, and answers none while it keeps moving',
    () =>
      Effect.gen(function* overtakenPage() {
        const model = yield* newModel();
        const { editor, page } = yield* editedPage(model);
        const set = (work: readonly Effect.Effect<void>[]) =>
          model.queried((services) => answerPublishedContentSet(tenantSet(model), overtakenBy(services, work)));
        const position = model.queried((services) => services.position()).pipe(Effect.map(({ value }) => value));

        // The page, its entries and its proof all come from the moment after the publication.
        const { value: once } = yield* set([editor.republishBlock]);
        const published = yield* position;
        expect(once.changePosition).toBe(published);
        expect(once.completeness?.ownerRevision).toBe(`commerce.content.published:v1:position:${published}`);

        const withdrawal = model.withdraw(page, 1).pipe(Effect.orDie, Effect.asVoid);
        const { value: withdrawn } = yield* set([editor.within(withdrawal)]);
        expect(withdrawn.entries).toMatchObject([{ outcome: 'SELECTED_WITHDRAWN' }]);
        expect(withdrawn.changePosition).toBe(yield* position);
        yield* model.publish(page, page.revisionId, 2);

        const { value: moving } = yield* model.queried((services) =>
          Effect.flip(
            answerPublishedContentSet(
              tenantSet(model),
              overtakenBy(services, [editor.republishBlock, editor.republishBlock]),
            ),
          ),
        );
        expect(Schema.is(ReadHandlerUnavailable)(moving)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R3/R4 answers a Storefront context only while its owner confirms it, and bounds its proof by what it states',
    () =>
      Effect.gen(function* storefrontContexts() {
        const model = yield* newModel();
        const context = { channel: 'B2C' as const, storefrontAppId: 'shop-cz' };
        const set = (confirmation: StorefrontConfirmation) =>
          model.actions
            .read(publishedContentSetRead, { context })
            .pipe(Effect.provide(storefrontConfirms(confirmation)));
        const feed = (confirmation: StorefrontConfirmation) =>
          model.actions
            .read(contentChangesRead, { after: 0, context })
            .pipe(Effect.provide(storefrontConfirms(confirmation)));
        const eligible = { storefrontApplicationId: STOREFRONT_REGISTRATION, verification: 'ELIGIBLE' } as const;

        // A Storefront the owner does not confirm for the channel is no context of the set or of the feed.
        const notEligible = { verification: 'NOT_ELIGIBLE' } as const;
        const refused = yield* Effect.all([Effect.flip(set(notEligible)), Effect.flip(feed(notEligible))], {
          concurrency: 1,
        });
        expect(refused.map((failure) => Schema.is(ReadHandlerNotFound)(failure))).toEqual([true, true]);
        const notPermitted = yield* Effect.flip(set({ verification: 'NOT_PERMITTED' }));
        expect(Schema.is(ReadPermissionDenied)(notPermitted)).toBe(true);
        expect(yield* feed(eligible)).toMatchObject({ complete: true });

        const unbounded = yield* set(eligible);
        expect(unbounded).toMatchObject({ entries: [], traversalFinished: true });
        expect(unbounded.completeness).toBeDefined();
        expect(unbounded.completeness).not.toHaveProperty('nextApplicabilityBoundary');
        // The proof holds no longer than the owner says its confirmation does, and none outlives that moment.
        const boundary = '2999-01-01T00:00:00.000Z';
        const bounded = yield* set({ ...eligible, nextApplicabilityBoundary: boundary });
        expect(bounded.completeness?.nextApplicabilityBoundary).toEqual(DateTime.makeUnsafe(boundary));
        const passed = yield* Effect.flip(set({ ...eligible, nextApplicabilityBoundary: '2000-01-01T00:00:00.000Z' }));
        expect(Schema.is(ReadHandlerUnavailable)(passed)).toBe(true);

        const tenantWide = model.actions
          .read(publishedContentSetRead, { context: {} })
          .pipe(Effect.provide(storefrontAnswers('OWNER_UNAVAILABLE')));
        expect((yield* tenantWide).completeness).not.toHaveProperty('nextApplicabilityBoundary');
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R4 ends a set page where the texts its placed blocks would load pass the budget',
    () =>
      Effect.gen(function* heavyBlocks() {
        const model = yield* newModel();
        const long = {
          blocks: Array.from({ length: 45 }, (_ignored, index) => paragraph(`p${index}`, words('x'.repeat(10_000)))),
          title: 'Long',
        };
        // Two pages of a few hundred bytes, each placing about 2.25 MB of its own blocks: together past 4 MiB.
        for (const useKey of ['first', 'second']) {
          const blocks = yield* Effect.forEach(
            Array.from({ length: 5 }, (_ignored, index) => index),
            () => model.publishing(long, { kind: 'NAMED_BLOCK' }),
            { concurrency: 1 },
          );
          const page = yield* model.publishing({
            blocks: blocks.map((block, index) => place(model, `block-${index}`, block.variantId)),
            title: useKey,
          });
          yield* model.select({ choice: 'VARIANT', useKey, variantId: page.variantId });
        }

        const { value } = yield* model.queried((services) => answerPublishedContentSet(tenantSet(model), services));

        expect(value.entries.map(({ use }) => use.useKey)).toEqual(['first']);
        expect(value).toMatchObject({ nextCursor: { useKey: 'first' }, traversalFinished: false });
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  /*
   * The keyed reads Search runs every turn, on a Tenant whose uses outnumber the presented and changed ones by three
   * thousand to one, analysed so the planner knows it. Each measure runs twice: with index plans forced, as the plan
   * gates above, and with PostgreSQL's own settings, so the gate also fails when PostgreSQL would not choose the keyed
   * plan by itself. Only use_selection is measured: it is the population that grows per Tenant here; the variant,
   * revision and Content rows each read joins by primary key are one per hit.
   */
  it.live(
    "keyed hits and change reads read the presented and changed uses only, also with the planner's own settings",
    () =>
      Effect.gen(function* realisticReads() {
        const model = yield* newModel();
        const changed = yield* model.publishing(text('Měněná stránka'));
        yield* model.select({ choice: 'VARIANT', useKey: 'changed-page', variantId: changed.variantId });
        const popular = yield* model.publishing(text('Oblíbená stránka'));
        yield* model.select({ choice: 'VARIANT', useKey: 'popular-page', variantId: popular.variantId });
        const population = 3000;
        yield* model.database.ownerStatement(sql`insert into content.use_selection
          (id, tenant_id, use_key, subject_key, language, target_kind, choice, variant_id)
          select gen_random_uuid(), ${model.tenantId}::uuid, 'bulk-' || n, '', 'cs', 'TENANT', 'VARIANT',
            ${popular.variantId}::uuid
          from generate_series(1, ${population}::integer) as n`);
        yield* model.database.ownerStatement(sql`analyze content.use_selection`);
        const [committed] = yield* model.database.ownerStatement(
          sql`select "position"::text as value from content.change_position where tenant_id = ${model.tenantId}::uuid`,
        );
        const before = Schema.decodeUnknownSync(Schema.String)(committed?.['value']);
        yield* model.withdraw(changed, 1);

        const statements = [
          {
            allowed: 4,
            name: 'published_page_hits',
            statement: sql`select content.published_page_hits('cs', array['changed-page']::text[],
              ${uuidArray([changed.variantId])}, ${uuidArray([changed.revisionId])}, 0::bigint) as value`,
          },
          {
            allowed: 4,
            name: 'published_search_changes',
            statement: sql`select content.published_search_changes(${model.tenantId}::uuid, ${before}::bigint, 1000)
              as value`,
          },
        ];
        for (const planner of ['forced index plans', "the planner's own settings"] as const) {
          for (const { allowed, name, statement } of statements) {
            const { tuples, value } = yield* model.database.inTenant(model.tenantId, (_scoped, raw) =>
              Effect.gen(function* measured() {
                if (planner === 'forced index plans') {
                  yield* Effect.forEach(
                    ['enable_seqscan', 'enable_hashjoin', 'enable_mergejoin'],
                    (setting) => raw.execute(sql.raw(`set local ${setting} = off`), 'objects'),
                    { concurrency: 1, discard: true },
                  );
                }
                const read = raw.execute<{ value: number }>(useSelectionTuples, 'objects');
                const [start] = yield* read;
                const [row] = yield* raw.execute<{ value: unknown }>(statement, 'objects');
                const [end] = yield* read;
                return { tuples: (end?.value ?? Number.NaN) - (start?.value ?? Number.NaN), value: row?.value };
              }),
            );
            expect(
              tuples,
              `${name} read ${String(tuples)} use_selection tuples with ${planner}; allowed ${String(allowed)} of ${String(population + 2)}`,
            ).toBeLessThanOrEqual(allowed);
            expect(value, name).toMatchObject(
              name === 'published_page_hits' ? { useKeys: [] } : { uses: [{ language: 'cs', useKey: 'changed-page' }] },
            );
          }
        }
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );
});
