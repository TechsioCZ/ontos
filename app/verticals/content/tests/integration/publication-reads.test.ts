import { savedRevision, contentModel, draftPayload } from '../support/model.fixture.ts';
import { FIRST_CONTENT_REVISION_SEQUENCE } from '@app/content-contracts/content-revision-preview';
import { ReadHandlerNotFound, ReadHandlerUnavailable } from '@app/core-runtime';
import { eq, sql } from 'drizzle-orm';
import { DateTime, Deferred, Effect, Fiber, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { inspect } from 'node:util';

import { contentRevisions, contentVariants } from '../../src/database/schema.ts';
import { saveRevisionAction } from '../../src/actions/save-revision.action.ts';
import { contentHistoryRead } from '../../src/api/content-history.read.ts';
import { contentRevisionPreviewRead } from '../../src/api/content-revision-preview.read.ts';
import { makeContentActions } from '../support/actions.fixture.ts';
import type { DraftTarget } from '../support/model.fixture.ts';
import { makeContentDatabase, nativeServices, nextId, principalId } from '../support/persistence.fixture.ts';
import { publicationReads } from '../support/publication.fixture.ts';

/*
 * The two staff reads of the editorial lifecycle through Core's read runtime over native PostgreSQL. The access gate is
 * scripted to allow: their permissions are proved over HTTP with real SpiceDB.
 */

/** The Content of one new Tenant, as the Actions store it. */
const newModel = Effect.fnUntraced(function* newModel() {
  const model = contentModel(yield* makeContentActions(), yield* makeContentDatabase());
  return { ...model, ...publicationReads(model) };
});

type PublicationModel = Effect.Success<ReturnType<typeof newModel>>;

const preview = (
  model: PublicationModel,
  { contentId, variantId }: DraftTarget,
  revisionId: string,
  revisionsBeforeSequence?: number,
) =>
  model.actions.read(
    contentRevisionPreviewRead,
    revisionsBeforeSequence === undefined
      ? { contentId, revisionId, variantId }
      : { contentId, revisionId, revisionsBeforeSequence, variantId },
  );

const history = (model: PublicationModel, contentId: string, page?: { afterPosition?: number; limit?: number }) =>
  model.actions.read(contentHistoryRead, { ...page, contentId });

const saveWithNote = (model: PublicationModel, variant: DraftTarget, title: string, note: string, head: string) =>
  model.actions
    .run(saveRevisionAction, {
      ...draftPayload(variant, { blocks: [], title }, head),
      editorialNote: note,
    })
    .pipe(Effect.map(savedRevision));

describe('exact revision preview on native PostgreSQL', () => {
  it.live('shows exactly the named revision as a preview, with its note, state and the revision list', () =>
    Effect.gen(function* exact() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const first = yield* model.save(variant, 'Revize 1');
      yield* model.publish(variant, first.revisionId);
      const second = yield* saveWithNote(model, variant, 'Revize 2', 'Ověřit ceny', first.revisionId);

      const draft = yield* preview(model, variant, second.revisionId);

      expect(draft).toMatchObject({
        contentId: variant.contentId,
        headRevisionId: second.revisionId,
        kind: 'PAGE',
        language: 'cs',
        publication: { publishedRevisionId: first.revisionId, state: 'PUBLISHED', version: 1 },
        revision: {
          authorPrincipalId: model.actions.principalId,
          baseRevisionId: first.revisionId,
          document: { blocks: [], title: 'Revize 2' },
          documentFormatVersion: 1,
          editorialNote: 'Ověřit ceny',
          revisionId: second.revisionId,
          sequence: 2,
        },
        scope: { kind: 'TENANT' },
        status: 'PREVIEW',
        variantId: variant.variantId,
      });
      expect(draft.revisions.map(({ revisionId, sequence }) => [sequence, revisionId])).toEqual([
        [2, second.revisionId],
        [1, first.revisionId],
      ]);
      expect(DateTime.isDateTime(draft.revision.createdAt)).toBe(true);
      expect(draft.nextRevisionsBeforeSequence).toBeUndefined();
      expect(yield* preview(model, variant, second.revisionId, FIRST_CONTENT_REVISION_SEQUENCE)).toEqual({
        ...draft,
        revisions: [],
      });

      // The Current revision previewed is still a preview, and a withdrawn one stays readable to staff only.
      expect((yield* preview(model, variant, first.revisionId)).status).toBe('PREVIEW');
      yield* model.withdraw(variant, 1);
      expect(yield* preview(model, variant, first.revisionId)).toMatchObject({
        publication: { state: 'WITHDRAWN', version: 2 },
        revision: { document: { title: 'Revize 1' }, revisionId: first.revisionId },
        status: 'PREVIEW',
      });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('answers from one moment when a save and a publication commit while it reads (review F1)', () =>
    Effect.gen(function* oneMoment() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const first = yield* model.save(variant, 'Revize 1');
      const second = yield* nextId;
      const locked = yield* Deferred.make<true>();
      const write = yield* Deferred.make<true>();
      // The preview reads the variant, then waits for the revision table; meanwhile revision 2 becomes head and Current.
      const writer = yield* Effect.forkScoped(
        model.database.inOwnerTransaction((raw) =>
          Effect.gen(function* concurrentWrite() {
            yield* raw.execute(sql`lock table content.content_revision in access exclusive mode`);
            yield* Deferred.succeed(locked, true);
            yield* Deferred.await(write);
            yield* raw.execute(sql`insert into content.content_revision
              (tenant_id, id, variant_id, sequence, base_revision_id, document, author_principal_id)
              values (${model.tenantId}, ${second}, ${variant.variantId}, 2, ${first.revisionId},
                ${'{"blocks":[],"title":"Revize 2"}'}::jsonb, ${principalId})`);
            yield* raw.execute(sql`update content.content_variant set head_revision_id = ${second},
              published_revision_id = ${second}, publication_state = 'PUBLISHED', publication_version = 1
              where tenant_id = ${model.tenantId} and id = ${variant.variantId}`);
          }),
        ),
      );
      yield* Deferred.await(locked);
      const reading = yield* Effect.forkScoped(preview(model, variant, first.revisionId));
      yield* model.database.blockedOn('content.content_revision');
      yield* Deferred.succeed(write, true);
      yield* Fiber.join(writer);

      const shown = yield* Fiber.join(reading);

      expect(shown).toMatchObject({
        headRevisionId: second,
        publication: { publishedRevisionId: second, state: 'PUBLISHED', version: 1 },
        revision: { revisionId: first.revisionId },
      });
      expect(shown.revisions.map(({ revisionId }) => revisionId)).toEqual([second, first.revisionId]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('never returns a revision outside the chain of the authorised variant', () =>
    Effect.gen(function* chain() {
      const model = yield* newModel();
      const page = yield* model.publishedVariant();
      const german = yield* model.publishedVariant({ contentId: page.contentId, language: 'de' });
      const other = yield* model.publishedVariant();

      const refused = yield* Effect.forEach(
        [
          preview(model, page, german.revisionId),
          preview(model, page, other.revisionId),
          preview(model, { contentId: other.contentId, variantId: page.variantId }, page.revisionId),
          preview(model, { contentId: page.contentId, variantId: yield* nextId }, page.revisionId),
          preview(model, page, yield* nextId),
        ],
        (attempt) => Effect.flip(attempt),
        { concurrency: 1 },
      );

      expect(refused.every((failure) => Schema.is(ReadHandlerNotFound)(failure))).toBe(true);
      expect(inspect(refused, { depth: 20 })).not.toContain('Zveřejněný text');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('pages a long revision list newest first', () =>
    Effect.gen(function* paging() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const ids = yield* Effect.forEach(Array.from({ length: 102 }), () => nextId, { concurrency: 1 });
      yield* model.database.inTenant(model.tenantId, (transaction) =>
        Effect.gen(function* manyRevisions() {
          yield* transaction.insert(contentRevisions).values(
            ids.map((id, index) => ({
              authorPrincipalId: principalId,
              baseRevisionId: index === 0 ? null : (ids[index - 1] ?? null),
              document: { blocks: [], title: `Revize ${index + 1}` },
              id,
              sequence: index + 1,
              tenantId: model.tenantId,
              variantId: variant.variantId,
            })),
          );
          yield* transaction
            .update(contentVariants)
            .set({ headRevisionId: ids.at(-1) })
            .where(eq(contentVariants.id, variant.variantId));
        }),
      );
      const [oldest] = ids;

      const first = yield* preview(model, variant, oldest ?? '');
      const rest = yield* preview(model, variant, oldest ?? '', first.nextRevisionsBeforeSequence);

      expect([first.revisions.length, first.revisions[0]?.sequence, first.nextRevisionsBeforeSequence]).toEqual([
        100, 102, 3,
      ]);
      expect(rest.revisions.map(({ sequence }) => sequence)).toEqual([2, 1]);
      expect(rest.nextRevisionsBeforeSequence).toBeUndefined();
      expect(rest.revision.document.title).toBe('Revize 1');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('answers unavailable, not another text, for a stored format this release does not know', () =>
    Effect.gen(function* unknownFormat() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const revisionId = yield* nextId;
      yield* model.database.inTenant(model.tenantId, (transaction) =>
        Effect.gen(function* newerFormat() {
          yield* transaction.insert(contentRevisions).values({
            authorPrincipalId: principalId,
            document: { blocks: [], title: 'Budoucí formát' },
            documentFormatVersion: 2,
            id: revisionId,
            sequence: 1,
            tenantId: model.tenantId,
            variantId: variant.variantId,
          });
          yield* transaction
            .update(contentVariants)
            .set({ headRevisionId: revisionId })
            .where(eq(contentVariants.id, variant.variantId));
        }),
      );

      const failure = yield* Effect.flip(preview(model, variant, revisionId));

      expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
      expect(inspect(failure, { depth: 20 })).not.toContain('Budoucí');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

describe('Content history on native PostgreSQL', () => {
  it.live('lists publications and selection changes with their Principal, time and position', () =>
    Effect.gen(function* events() {
      const model = yield* newModel();
      const page = yield* model.publishedVariant();
      const other = yield* model.publishedVariant();
      yield* model.select({ choice: 'VARIANT', variantId: page.variantId });
      // The use moves to another Content: that side of the change stays unnamed here.
      yield* model.select({ choice: 'VARIANT', expectedVersion: 1, variantId: other.variantId });
      yield* model.select({ choice: 'NONE', useKey: 'unrelated' });
      yield* model.withdraw(page, 1);

      const all = yield* history(model, page.contentId);

      const recorded = { principalId: model.actions.principalId };
      const selection = { language: 'cs', subjectKey: '', target: { kind: 'TENANT' }, useKey: 'about-us' };
      expect(all.events.map(({ recordedAt, ...event }) => [event, DateTime.isDateTime(recordedAt)])).toEqual(
        [
          {
            ...recorded,
            changePosition: 1,
            kind: 'PUBLISHED',
            revisionId: page.revisionId,
            type: 'PUBLICATION',
            variantId: page.variantId,
          },
          {
            ...recorded,
            ...selection,
            changePosition: 3,
            next: { choice: 'VARIANT', variantId: page.variantId },
            previous: { choice: 'UNSET' },
            type: 'SELECTION',
          },
          {
            ...recorded,
            ...selection,
            changePosition: 4,
            next: { choice: 'VARIANT' },
            previous: { choice: 'VARIANT', variantId: page.variantId },
            type: 'SELECTION',
          },
          {
            ...recorded,
            changePosition: 6,
            kind: 'WITHDRAWN',
            revisionId: page.revisionId,
            type: 'PUBLICATION',
            variantId: page.variantId,
          },
        ].map((event) => [event, true]),
      );
      expect(all.nextAfterPosition).toBeUndefined();
      expect(inspect(all, { depth: 20 })).not.toContain(other.variantId);
      expect(inspect(all, { depth: 20 })).not.toContain('Zveřejněný text');

      const firstPage = yield* history(model, page.contentId, { limit: 3 });
      expect(firstPage.events.map(({ changePosition }) => changePosition)).toEqual([1, 3, 4]);
      expect(firstPage.nextAfterPosition).toBe(4);
      expect(
        (yield* history(model, page.contentId, { afterPosition: 4, limit: 3 })).events.map(
          ({ changePosition }) => changePosition,
        ),
      ).toEqual([6]);
      expect(Schema.is(ReadHandlerNotFound)(yield* Effect.flip(history(model, yield* nextId)))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('answers for a Content with more variants than one statement could name one by one', () =>
    Effect.gen(function* manyVariants() {
      const model = yield* newModel();
      const variant = yield* model.publishedVariant();
      yield* model.select({ choice: 'VARIANT', variantId: variant.variantId });
      // Beyond today's limit on purpose: nothing bounds what is already stored.
      yield* model.database.ownerStatement(sql`insert into content.content_variant
        (tenant_id, content_id, language, scope_kind)
        select ${model.tenantId}, ${variant.contentId}, 'cs-x-h' || n, 'TENANT' from generate_series(1, 33000) as n`);

      const { events } = yield* history(model, variant.contentId);

      expect(events).toEqual([
        expect.objectContaining({ type: 'PUBLICATION', variantId: variant.variantId }),
        expect.objectContaining({
          next: { choice: 'VARIANT', variantId: variant.variantId },
          type: 'SELECTION',
        }),
      ]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1451-S07 lets a publisher whose answer was lost verify the one effect by owner reads', () =>
    Effect.gen(function* lost() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const { revisionId } = yield* model.save(variant, 'Revize 1');
      const key = yield* nextId;

      model.actions.loseNextAcknowledgement();
      const unknown = yield* Effect.flip(model.publish(variant, revisionId, 0, key));

      expect(unknown).toMatchObject({ code: 'action_commit_indeterminate' });
      expect((yield* history(model, variant.contentId)).events).toEqual([
        expect.objectContaining({ kind: 'PUBLISHED', revisionId, variantId: variant.variantId }),
      ]);
      expect((yield* preview(model, variant, revisionId)).publication).toEqual({
        publishedRevisionId: revisionId,
        state: 'PUBLISHED',
        version: 1,
      });
      // Repeating the intent answers what was recorded and records nothing more.
      expect((yield* model.publish(variant, revisionId, 0, key)).publicationVersion).toBe(1);
      expect(yield* model.publicationsOf(variant.variantId)).toHaveLength(1);
      expect((yield* model.signals).map(({ changePosition }) => changePosition)).toEqual([1]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
