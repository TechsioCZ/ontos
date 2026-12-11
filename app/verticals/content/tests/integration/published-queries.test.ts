import { ContentDocumentSchema } from '@app/content-contracts/document';
import { ContentIdSchema } from '@app/content-contracts/identity';
import {
  publishedContentSearchArguments,
  publishedContentSearchRoutine,
} from '@app/content-contracts/published-content-search-routine';
import { ReadHandlerNotFound, ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Schema } from 'effect';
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
import { contentModel, draftPayload, storefrontAnswers, storefrontConfirms } from '../support/model.fixture.ts';
import type { StorefrontConfirmation } from '../../src/integrations/storefront-context-verifier.ts';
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
  ) => model.actions.run(saveRevisionAction, draftPayload(target, encodedDocument(document), expectedHeadRevisionId));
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
  return { ...model, inTenant, publishing, queried, saveDocument };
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

describe('the statements of the published reads', () => {
  it.live(
    'matches and limits only current tenant page titles in one statement',
    () =>
      Effect.gen(function* publishedSearch() {
        const model = yield* newModel();
        const exact = yield* model.publishing(text('Židle'));
        const leading = yield* model.publishing(text('Židle zahradní'));
        const unordered = yield* model.publishing(text('Zahradní židle'));
        const block = yield* model.publishing(text('Židle'), { kind: 'NAMED_BLOCK' });
        const foreignLanguage = yield* model.publishing(text('Židle'), { language: 'en' });
        const nonmatch = yield* model.publishing(text('Stůl'));
        yield* model.saveDocument(nonmatch, text('Židle'), nonmatch.revisionId);
        // Not selected for any use.
        yield* model.publishing(text('Židle'));
        for (const [useKey, page] of [
          ['exact-page', exact],
          ['leading-page', leading],
          ['unordered-page', unordered],
          ['search-block', block],
          ['search-nonmatch', nonmatch],
        ] as const) {
          yield* model.select({ choice: 'VARIANT', useKey, variantId: page.variantId });
        }
        yield* model.select({
          choice: 'VARIANT',
          language: 'en',
          useKey: 'foreign-page',
          variantId: foreignLanguage.variantId,
        });
        const search = (query: string, wordPrefix: boolean, limit: number) =>
          model.queried((services) => services.searchablePages({ language: 'cs', limit, query, wordPrefix }));
        const shortened = yield* search('zidl', true, 1);
        expect(shortened.statements).toBe(1);
        expect(shortened.value.map(({ revisionId, title }) => ({ revisionId, title }))).toEqual([
          { revisionId: exact.revisionId, title: 'Židle' },
        ]);
        const whole = yield* search('zidle', false, 24);
        expect(whole.statements).toBe(1);
        expect(whole.value.map(({ useKey }) => useKey)).toEqual(['exact-page', 'leading-page', 'unordered-page']);
        expect((yield* search('zidl', false, 24)).value).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    'the published_content_search routine answers exactly what the published page search answers',
    () =>
      Effect.gen(function* publishedSearchRoutineDifferential() {
        const model = yield* newModel();
        const pages = [
          ['exact-page', yield* model.publishing(text('Židle'))],
          ['leading-page', yield* model.publishing(text('Židle zahradní'))],
          ['unordered-page', yield* model.publishing(text('Zahradní židle'))],
          ['quoted-page', yield* model.publishing(text(String.raw`Židle O'Brien \ kancelářská`))],
          ['search-block', yield* model.publishing(text('Židle'), { kind: 'NAMED_BLOCK' })],
        ] as const;
        for (const [useKey, page] of pages) {
          yield* model.select({ choice: 'VARIANT', useKey, variantId: page.variantId });
        }
        // The same page under a second use is a second hit; a later draft never replaces the published title.
        yield* model.select({ choice: 'VARIANT', useKey: 'exact-again', variantId: pages[0][1].variantId });
        yield* model.saveDocument(pages[1][1], text('Stůl'), pages[1][1].revisionId);
        // Just withdrawn: a page selected for a use but no longer published.
        const withdrawn = yield* model.publishing(text('Židle stará'));
        yield* model.select({ choice: 'VARIANT', useKey: 'withdrawn-page', variantId: withdrawn.variantId });
        yield* model.withdraw(withdrawn, 1);
        const requests = [
          ['zidl', true, 24],
          ['zidl', false, 24],
          ['židle', false, 24],
          ['Židle', true, 2],
          ['zahradni zidle', true, 24],
          ["o'brien", false, 24],
          ['\\', true, 24],
          ['stul', false, 24],
          ['---', true, 24],
        ] as const;
        const answers = yield* model.inTenant((transaction) =>
          Effect.gen(function* compare() {
            const services = yield* publishedContentQueryServiceForScope(transaction, {
              ...transaction.scope,
              authContextRef: 'job:content-published-queries:routine:1',
              authMethod: 'system',
              correlationId: 'content-published-queries',
              principalId: model.actions.principalId,
            });
            return yield* Effect.forEach(
              requests,
              ([query, wordPrefix, limit]) => {
                const request = { language: 'cs', limit, query, wordPrefix } as const;
                return Effect.all(
                  [
                    services.searchablePages(request),
                    transaction.invoke(publishedContentSearchRoutine, publishedContentSearchArguments(request)),
                  ],
                  { concurrency: 1 },
                );
              },
              { concurrency: 1 },
            );
          }),
        );
        for (const [owner, routine] of answers) {
          expect(routine).toEqual(owner);
        }
        expect(answers.some(([owner]) => owner.length > 1)).toBe(true);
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
        const eligible = { verification: 'ELIGIBLE' } as const;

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
});
