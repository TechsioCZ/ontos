import type { SaveRevisionPayloadSchema } from '../../shared/action-contracts.ts';
import { savedRevision, draftPayload } from '../support/model.fixture.ts';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import type { ContentKind } from '@app/content-contracts/content';
import type { ContentScope } from '@app/content-contracts/scope';
import { asc, eq } from 'drizzle-orm';
import { Layer, Effect, Logger, References, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { inspect } from 'node:util';

import { contentChanges, contentRevisions, contentVariants } from '../../src/database/schema.ts';
import {
  ContentKindNotAllowed,
  ContentRecordNotFound,
  ContentReferenceRejected,
  ContentUnavailable,
  ForeignTenantReference,
  StaleRevision,
} from '../../shared/content-errors.ts';
import { createContentAction } from '../../src/actions/create-content.action.ts';
import { createVariantAction } from '../../src/actions/create-variant.action.ts';
import { saveRevisionAction } from '../../src/actions/save-revision.action.ts';
import { auditsWithOutcome, makeContentActions } from '../support/actions.fixture.ts';
import type { DraftTarget } from '../support/model.fixture.ts';
import {
  authoringServicesIn,
  makeContentDatabase,
  nativeServices,
  nextId,
  principalId,
} from '../support/persistence.fixture.ts';

type Document = typeof SaveRevisionPayloadSchema.Encoded.document;
type Block = Document['blocks'][number];

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const tenantScope: ContentScope = { kind: 'TENANT' };

const text = (value: string) => ({ text: value, type: 'text' as const });
const paragraph = (blockId: string, value: string): Block => ({ blockId, spans: [text(value)], type: 'paragraph' });
const documentOf = (title: string, ...blocks: readonly Block[]): Document => ({ blocks: [...blocks], title });

const setup = Effect.fn('RevisionSaveTest.setup')(function* revisionSetup() {
  const actions = yield* makeContentActions();
  const database = yield* makeContentDatabase();
  const { tenantId } = actions;
  /** A new Content with one variant. */
  const variantOf = Effect.fn('RevisionSaveTest.variantOf')(function* newVariant(
    kind: ContentKind = 'PAGE',
    language = 'cs',
    scope: ContentScope = tenantScope,
  ) {
    const content = { internalName: `${kind} ${language}`, kind };
    const subject = {
      moduleId: 'commerce.catalog',
      resourceId: yield* nextId,
      resourceType: 'commerce.catalog.product',
      tenantId,
    } as const;
    const { contentId } = yield* actions.run(
      createContentAction,
      kind === 'MARKETING_COPY' ? { ...content, subject } : content,
    );
    const { variantId } = yield* actions.run(createVariantAction, { contentId, language, scope });
    return { contentId, variantId };
  });
  const save = (target: DraftTarget, document: Document, expectedHeadRevisionId?: string, idempotencyKey?: string) =>
    actions
      .run(saveRevisionAction, draftPayload(target, document, expectedHeadRevisionId), idempotencyKey)
      .pipe(Effect.map(savedRevision));
  const revisionsOf = (variantId: string) =>
    database.inTenant(tenantId, (transaction) =>
      transaction
        .select()
        .from(contentRevisions)
        .where(eq(contentRevisions.variantId, variantId))
        .orderBy(asc(contentRevisions.sequence)),
    );
  const variantRow = (variantId: string) =>
    database.inTenant(tenantId, (transaction) =>
      transaction
        .select()
        .from(contentVariants)
        .where(eq(contentVariants.id, variantId))
        .pipe(Effect.map(([row]) => row)),
    );
  const feed = database.inTenant(tenantId, (transaction) =>
    transaction.select().from(contentChanges).where(eq(contentChanges.tenantId, tenantId)),
  );
  const contentRef = (contentId: string, tenant = tenantId) => ({
    moduleId: 'commerce.content' as const,
    resourceId: contentId,
    resourceType: 'commerce.content.content' as const,
    tenantId: tenant,
  });
  const blockReference = (blockId: string, variantId: string): Block => ({
    blockId,
    blockVariantRef: {
      moduleId: 'commerce.content',
      resourceId: variantId,
      resourceType: 'commerce.content.content-variant',
      tenantId,
    },
    type: 'blockReference',
  });
  const linkTo = (blockId: string, contentId: string): Block => ({
    blockId,
    spans: [
      {
        link: { target: { contentRef: contentRef(contentId), type: 'content', useKey: 'about-us' }, text: 'About' },
        type: 'link',
      },
    ],
    type: 'paragraph',
  });
  return { actions, blockReference, database, feed, linkTo, revisionsOf, save, tenantId, variantOf, variantRow };
});

/** A procedure, a table whose columns are products and headings: order and bindings are meaning. */
const structured = (tenantId: string, productId: string): Document => {
  const productRef = {
    moduleId: 'commerce.catalog' as const,
    resourceId: productId,
    resourceType: 'commerce.catalog.product' as const,
    tenantId,
  };
  return {
    blocks: [
      { blockId: 'how-to', level: 2, text: 'Jak na to', type: 'heading' },
      {
        blockId: 'steps',
        steps: [{ spans: [text('Nejprve')] }, { spans: [text('Potom')] }, { spans: [text('Nakonec')] }],
        type: 'procedure',
      },
      { blockId: 'comparison', level: 3, text: 'Srovnání', type: 'heading' },
      {
        blockId: 'table',
        columns: [
          { header: 'Hmotnost', key: 'weight', unit: 'kg' },
          { header: 'Délka', key: 'length', unit: 'cm' },
        ],
        rows: [
          {
            cells: { length: [text('120')], weight: [text('4,2')] },
            label: 'Model A',
            rowId: 'model-a',
            subject: productRef,
          },
          { cells: { weight: [text('5')] }, label: 'Model B', rowId: 'model-b' },
        ],
        type: 'comparisonTable',
      },
    ],
    title: 'Montáž',
  };
};

describe('save revision on native PostgreSQL', () => {
  it.layer(nativeServices, { excludeTestServices: true })((suite) => {
    suite.effect('appends each draft over the stated head and keeps every revision and its structure as written', () =>
      Effect.gen(function* history() {
        const { actions, feed, revisionsOf, save, tenantId, variantOf, variantRow } = yield* setup();
        const target = yield* variantOf();
        const original = structured(tenantId, yield* nextId);
        const first = yield* actions
          .run(saveRevisionAction, {
            ...draftPayload(target, original),
            editorialNote: 'zkontrolovat s právníkem',
          })
          .pipe(Effect.map(savedRevision));
        expect(first).toEqual({ ...target, revisionId: first.revisionId, sequence: 1 });
        const second = yield* save(target, documentOf('Montáž 2', paragraph('intro', 'Nový text')), first.revisionId);
        expect(second.sequence).toBe(2);

        const stored = yield* revisionsOf(target.variantId);
        expect(
          stored.map(({ baseRevisionId, editorialNote, id, sequence }) => ({
            baseRevisionId,
            editorialNote,
            id,
            sequence,
          })),
        ).toEqual([
          { baseRevisionId: null, editorialNote: 'zkontrolovat s právníkem', id: first.revisionId, sequence: 1 },
          { baseRevisionId: first.revisionId, editorialNote: null, id: second.revisionId, sequence: 2 },
        ]);
        // Step order, table headers, units, row and Product binding and the heading before each section survive.
        expect(stored[0]?.document).toEqual(original);
        // A draft is not a publication: nothing public moves and no signal is recorded.
        expect(yield* variantRow(target.variantId)).toMatchObject({
          headRevisionId: second.revisionId,
          publicationState: 'NEVER_PUBLISHED',
          publicationVersion: 0,
          publishedRevisionId: null,
        });
        expect(yield* feed).toEqual([]);
        const evidence = yield* actions.evidence;
        expect(evidence.events).toEqual([]);
        expect(evidence.outbox).toEqual([]);
        const recorded = encodeJson([evidence.audits, evidence.invocations, evidence.accesses]);
        expect(recorded).toContain(second.revisionId);
        for (const written of ['Montáž', 'Nový text', 'právníkem']) {
          expect(recorded).not.toContain(written);
        }
      }),
    );

    suite.effect('refuses a draft written over another head and overwrites nothing', () =>
      Effect.gen(function* stale() {
        const { actions, revisionsOf, save, variantOf, variantRow } = yield* setup();
        const target = yield* variantOf();
        const first = yield* save(target, documentOf('První', paragraph('intro', 'a')));
        const second = yield* save(target, documentOf('Druhý', paragraph('intro', 'b')), first.revisionId);

        const failures = [
          yield* Effect.flip(save(target, documentOf('Ztracená úprava'), first.revisionId)),
          yield* Effect.flip(save(target, documentOf('Ztracená první'))),
        ];

        expect(failures.map((failure) => Schema.is(StaleRevision)(failure))).toEqual([true, true]);
        expect(encodeJson(failures)).not.toContain('Ztracená');
        expect(yield* revisionsOf(target.variantId)).toHaveLength(2);
        expect((yield* variantRow(target.variantId))?.headRevisionId).toBe(second.revisionId);
        const { audits } = yield* actions.evidence;
        expect(auditsWithOutcome(audits, 'STALE')).toHaveLength(2);
        expect(encodeJson(audits)).not.toContain('Ztracená');
      }),
    );

    suite.effect('lets only one of two concurrent drafts over the same head in', () =>
      Effect.gen(function* race() {
        const { revisionsOf, save, variantOf } = yield* setup();
        const target = yield* variantOf();
        const outcomes = yield* Effect.all(
          ['Jedna', 'Druhá'].map((title) => Effect.result(save(target, documentOf(title)))),
          { concurrency: 2 },
        );
        expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
        expect(outcomes.filter(Result.isFailure).map(({ failure }) => Schema.is(StaleRevision)(failure))).toEqual([
          true,
        ]);
        expect(yield* revisionsOf(target.variantId)).toHaveLength(1);
      }),
    );

    suite.effect('replays a retried save instead of appending twice', () =>
      Effect.gen(function* retry() {
        const { revisionsOf, save, variantOf } = yield* setup();
        const target = yield* variantOf();
        const key = yield* nextId;
        const document = documentOf('Stránka', paragraph('intro', 'a'));
        const saved = yield* save(target, document, undefined, key);
        expect(yield* save(target, document, undefined, key)).toEqual(saved);
        expect(yield* revisionsOf(target.variantId)).toHaveLength(1);
      }),
    );

    suite.effect('answers a variant outside the named Content exactly like a missing one', () =>
      Effect.gen(function* binding() {
        const { revisionsOf, save, variantOf } = yield* setup();
        const mine = yield* variantOf();
        const theirs = yield* variantOf();
        const document = documentOf('Stránka');
        const crossed = yield* Effect.flip(save({ contentId: mine.contentId, variantId: theirs.variantId }, document));
        const missing = yield* Effect.flip(save({ contentId: mine.contentId, variantId: yield* nextId }, document));
        expect(Schema.is(ContentRecordNotFound)(crossed)).toBe(true);
        expect(crossed).toEqual(missing);
        expect(yield* revisionsOf(theirs.variantId)).toEqual([]);
      }),
    );

    suite.effect('stores only what the Content kind may hold and only references of its own Tenant', () =>
      Effect.gen(function* kinds() {
        const { revisionsOf, save, tenantId, variantOf } = yield* setup();
        const page = yield* variantOf();
        const legal = yield* variantOf('LEGAL_PAGE');
        const banner: Block = { blockId: 'banner', headline: 'Sleva', type: 'banner' };
        const withLegal: Document = { ...documentOf('Podmínky'), legal: { purpose: 'Smlouva' } };

        const wrongBlock = yield* Effect.flip(save(page, documentOf('Stránka', banner)));
        const wrongLegal = yield* Effect.flip(save(page, withLegal));
        expect(
          [wrongBlock, wrongLegal].map((failure) => Schema.is(ContentKindNotAllowed)(failure) && failure.code),
        ).toEqual(['block_not_allowed_for_kind', 'legal_not_allowed_for_kind']);
        expect((yield* save(legal, withLegal)).sequence).toBe(1);

        const foreign = structured(tenantId, yield* nextId);
        const elsewhere = structured(yield* nextId, yield* nextId);
        const refusal = yield* Effect.flip(save(page, elsewhere));
        expect(Schema.is(ForeignTenantReference)(refusal)).toBe(true);
        expect(yield* revisionsOf(page.variantId)).toEqual([]);
        expect((yield* save(page, foreign)).sequence).toBe(1);
      }),
    );

    suite.effect(
      'places only a named block of the same language whose scope covers the page, and keeps the pair traceable',
      () =>
        Effect.gen(function* blocks() {
          const { blockReference, revisionsOf, save, variantOf } = yield* setup();
          const channel: ContentScope = { channel: 'B2C', kind: 'CHANNEL' };
          const page = yield* variantOf('PAGE', 'cs', channel);
          const block = yield* variantOf('NAMED_BLOCK');
          const channelBlock = yield* variantOf('NAMED_BLOCK', 'cs', channel);
          const otherLanguage = yield* variantOf('NAMED_BLOCK', 'de');
          const otherChannel = yield* variantOf('NAMED_BLOCK', 'cs', { channel: 'B2B', kind: 'CHANNEL' });
          const narrower = yield* variantOf('NAMED_BLOCK', 'cs', {
            channel: 'B2C',
            kind: 'STOREFRONT',
            storefrontAppId: StorefrontApplicationIdSchema.make('shop-cz'),
          });
          const notABlock = yield* variantOf('PAGE');

          const refused = yield* Effect.forEach(
            [otherLanguage.variantId, otherChannel.variantId, narrower.variantId, notABlock.variantId, yield* nextId],
            (variantId) => Effect.flip(save(page, documentOf('Stránka', blockReference('shared', variantId)))),
          );
          expect(refused.map((failure) => Schema.is(ContentReferenceRejected)(failure) && failure.code)).toEqual(
            Array.from({ length: 5 }, () => 'named_block_not_usable'),
          );
          expect(yield* revisionsOf(page.variantId)).toEqual([]);

          // The block keeps its own revisions; the page revision names which block variant it places.
          yield* save(block, documentOf('Doprava', paragraph('terms', 'Doprava zdarma')));
          const saved = yield* save(
            page,
            documentOf(
              'Stránka',
              paragraph('own', 'Vlastní text'),
              blockReference('shared', block.variantId),
              blockReference('channel', channelBlock.variantId),
            ),
          );
          const [revision] = yield* revisionsOf(page.variantId);
          expect(revision?.id).toBe(saved.revisionId);
          expect(revision?.document).toMatchObject({
            blocks: [
              { blockId: 'own', type: 'paragraph' },
              { blockId: 'shared', blockVariantRef: { resourceId: block.variantId }, type: 'blockReference' },
              { blockId: 'channel', blockVariantRef: { resourceId: channelBlock.variantId }, type: 'blockReference' },
            ],
          });
          expect(encodeJson(revision?.document)).not.toContain('Doprava zdarma');
        }),
    );

    suite.effect('1455-R2/R5 links only an existing Content of the Tenant whose kind has a page of its own', () =>
      Effect.gen(function* links() {
        const { linkTo, revisionsOf, save, variantOf } = yield* setup();
        const page = yield* variantOf();
        // A banner, a collection, a named block and marketing copy are shown inside a page and have none of their own.
        const withoutPage = yield* Effect.forEach(
          ['BANNER', 'COLLECTION', 'NAMED_BLOCK', 'MARKETING_COPY'] as const,
          (kind) => variantOf(kind),
          { concurrency: 1 },
        );
        const refused = yield* Effect.forEach(
          [...withoutPage.map(({ contentId }) => contentId), yield* nextId],
          (contentId) => Effect.flip(save(page, documentOf('Stránka', linkTo('link', contentId)))),
          { concurrency: 1 },
        );
        expect(refused.map((failure) => Schema.is(ContentReferenceRejected)(failure) && failure.code)).toEqual(
          Array.from({ length: 5 }, () => 'content_link_not_usable'),
        );
        expect(yield* revisionsOf(page.variantId)).toEqual([]);

        const withPage = yield* Effect.forEach(
          ['PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE'] as const,
          (kind) => variantOf(kind),
          { concurrency: 1 },
        );
        const linked = withPage.map(({ contentId }, index) => linkTo(`link-${index}`, contentId));
        expect((yield* save(page, documentOf('Stránka', ...linked))).sequence).toBe(1);
      }),
    );
  });

  it.layer(Layer.mergeAll(nativeServices, UnrecordedStaffWritersLive), { excludeTestServices: true })((suite) => {
    suite.effect('lets no text of a failed revision insert reach the error or the log', () =>
      Effect.gen(function* hygiene() {
        const { database, save, tenantId, variantOf } = yield* setup();
        const target = yield* variantOf();
        const saved = yield* save(target, documentOf('Stránka'));
        const sentinel = 'sentinel-tajny-text';
        const logged: unknown[] = [];
        const capture = Logger.make(({ cause, fiber, message }) => {
          logged.push({ annotations: fiber.getRef(References.CurrentLogAnnotations), cause, message });
        });
        // The same sequence twice: PostgreSQL refuses it and its error would print the parameters.
        const failure = yield* Effect.flip(
          database.inTenant(tenantId, (transaction) =>
            authoringServicesIn(transaction).pipe(
              Effect.flatMap((service) =>
                service.insertRevision({
                  authorPrincipalId: principalId,
                  baseRevisionId: saved.revisionId,
                  document: { blocks: [], title: sentinel },
                  editorialNote: sentinel,
                  sequence: 1,
                  variantId: target.variantId,
                }),
              ),
            ),
          ),
        ).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([capture])));
        expect(Schema.is(ContentUnavailable)(failure)).toBe(true);
        expect(logged).not.toEqual([]);
        expect(inspect([failure, logged], { depth: 20 })).not.toContain(sentinel);
      }).pipe(Effect.scoped),
    );
  });
});
