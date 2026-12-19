import type { SaveRevisionPayloadSchema } from '../../shared/action-contracts.ts';
import { savedRevision, contentModel, draftPayload } from '../support/model.fixture.ts';
import { and, eq } from 'drizzle-orm';
import { Effect, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { inspect } from 'node:util';

import { contentRevisions, contentVariants } from '../../src/database/schema.ts';
import { saveRevisionAction } from '../../src/actions/save-revision.action.ts';
import { ContentRecordNotFound, ContentUnavailable, NotPublished, StaleVersion } from '../../shared/content-errors.ts';
import { auditsWithOutcome, makeContentActions } from '../support/actions.fixture.ts';
import type { DraftTarget } from '../support/model.fixture.ts';
import { makeContentDatabase, nativeServices, nextId, principalId } from '../support/persistence.fixture.ts';
import { BINDING_TOPIC, PUBLICATION_TOPIC, publicationReads } from '../support/publication.fixture.ts';

/** The Content of one new Tenant, as the Actions store it. */
const newModel = Effect.fnUntraced(function* newModel() {
  const model = contentModel(yield* makeContentActions(), yield* makeContentDatabase());
  return { ...model, ...publicationReads(model) };
});

type PublicationModel = Effect.Success<ReturnType<typeof newModel>>;

type Document = typeof SaveRevisionPayloadSchema.Encoded.document;

const words = (text: string) => ({ text, type: 'text' as const });

const productOf = (tenantId: string, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType: 'commerce.catalog.product' as const,
  tenantId,
});

/** A text bound to one product and one external address. */
const boundDocument = (tenantId: string, productId: string, wording = 'Vázaný text'): Document => ({
  blocks: [
    {
      blockId: 'p',
      spans: [
        words(wording),
        { link: { target: { type: 'external', url: 'https://example.com/a' }, text: 'a' }, type: 'link' },
      ],
      subjects: [productOf(tenantId, productId)],
      type: 'paragraph',
    },
  ],
  title: 'Vázaná stránka',
});

const saveDocument = (model: PublicationModel, variant: DraftTarget, document: Document, head?: string) =>
  model.actions.run(saveRevisionAction, draftPayload(variant, document, head)).pipe(Effect.map(savedRevision));

/** A stored revision written around the Action, for states no Action produces. */
const insertRevision = (model: PublicationModel, variantId: string, formatVersion: number) =>
  Effect.gen(function* insert() {
    const revisionId = yield* nextId;
    yield* model.database.inTenant(model.tenantId, (transaction) =>
      transaction.insert(contentRevisions).values({
        authorPrincipalId: principalId,
        document: { blocks: [], title: 'Mimo Action' },
        documentFormatVersion: formatVersion,
        id: revisionId,
        sequence: 1,
        tenantId: model.tenantId,
        variantId,
      }),
    );
    return revisionId;
  });

const updateVariant = (
  model: PublicationModel,
  variantId: string,
  values: Partial<typeof contentVariants.$inferInsert>,
) =>
  model.database.inTenant(model.tenantId, (transaction) =>
    transaction
      .update(contentVariants)
      .set(values)
      .where(and(eq(contentVariants.tenantId, model.tenantId), eq(contentVariants.id, variantId))),
  );

const publicationAudits = (model: PublicationModel) =>
  model.actions.evidence.pipe(
    Effect.map(({ audits }) =>
      audits.filter(({ evidenceJson }) => Predicate.hasProperty(evidenceJson, 'publicationVersion')),
    ),
  );

describe('publication and withdrawal on native PostgreSQL', () => {
  it.live('publishes exactly the named revision with one event, change and signal carrying ids only', () =>
    Effect.gen(function* publishOnce() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const first = yield* model.save(variant, 'Tajemství prvního znění');
      const second = yield* model.save(variant, 'Tajemství druhého znění', first.revisionId);

      // An earlier revision than the head can be the one published.
      const published = yield* model.publish(variant, first.revisionId);

      expect(published).toEqual({
        changePosition: 1,
        contentId: variant.contentId,
        publicationVersion: 1,
        revisionId: first.revisionId,
        variantId: variant.variantId,
      });
      expect(yield* model.variantRow(variant.variantId)).toMatchObject({
        headRevisionId: second.revisionId,
        publicationState: 'PUBLISHED',
        publicationVersion: 1,
        publishedRevisionId: first.revisionId,
      });
      const ids = { contentId: variant.contentId, revisionId: first.revisionId, variantId: variant.variantId };
      expect(yield* model.feed).toEqual([
        expect.objectContaining({ ...ids, kind: 'PUBLICATION_CHANGED', position: 1 }),
      ]);
      expect(yield* model.signals).toEqual([
        { ...ids, changePosition: 1, tenantId: model.tenantId, topic: PUBLICATION_TOPIC },
      ]);
      const { audits, events, outbox } = yield* model.actions.evidence;
      expect(auditsWithOutcome(yield* publicationAudits(model), 'APPLIED')).toHaveLength(1);
      expect(inspect([audits, events, outbox], { depth: 20 })).not.toContain('Tajemství');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('gives one publication intent one effect and refuses a stale one', () =>
    Effect.gen(function* retry() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const first = yield* model.save(variant, 'Revize 1');
      const second = yield* model.save(variant, 'Revize 2', first.revisionId);
      const key = yield* nextId;

      const published = yield* model.publish(variant, first.revisionId, 0, key);
      expect(yield* model.publish(variant, first.revisionId, 0, key)).toEqual(published);
      // A new request for what already is Current changes nothing.
      expect(yield* model.publish(variant, first.revisionId, 1)).toEqual({
        contentId: variant.contentId,
        publicationVersion: 1,
        revisionId: first.revisionId,
        variantId: variant.variantId,
      });
      // A new request over a state that has moved conflicts, also for the revision that is Current.
      const stale = yield* Effect.forEach(
        [first.revisionId, second.revisionId],
        (revisionId) => Effect.flip(model.publish(variant, revisionId, 0)),
        { concurrency: 1 },
      );
      const ahead = yield* Effect.flip(model.publish(variant, second.revisionId, 2));

      expect([...stale, ahead].map((failure) => Schema.is(StaleVersion)(failure))).toEqual([true, true, true]);
      expect(yield* model.publicationsOf(variant.variantId)).toHaveLength(1);
      expect(yield* model.feed).toHaveLength(1);
      expect(yield* model.signals).toHaveLength(1);
      const audits = yield* publicationAudits(model);
      expect(
        (['APPLIED', 'STALE', 'UNCHANGED'] as const).map((outcome) => auditsWithOutcome(audits, outcome).length),
      ).toEqual([1, 3, 1]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('withdraws only what is published, keeps drafts and publishes again over the withdrawn state', () =>
    Effect.gen(function* withdrawal() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const first = yield* model.save(variant, 'Revize 1');

      const never = yield* Effect.flip(model.withdraw(variant, 0));
      yield* model.publish(variant, first.revisionId);
      const stale = yield* Effect.flip(model.withdraw(variant, 0));
      const key = yield* nextId;
      const withdrawn = yield* model.withdraw(variant, 1, key);
      expect(yield* model.withdraw(variant, 1, key)).toEqual(withdrawn);
      const again = yield* Effect.flip(model.withdraw(variant, 2));
      const republished = yield* model.publish(variant, first.revisionId, 2);

      expect([never, again].map((failure) => Schema.is(NotPublished)(failure))).toEqual([true, true]);
      expect(Schema.is(StaleVersion)(stale)).toBe(true);
      expect(withdrawn).toEqual({
        changePosition: 2,
        contentId: variant.contentId,
        publicationVersion: 2,
        revisionId: first.revisionId,
        variantId: variant.variantId,
      });
      expect(republished).toMatchObject({ changePosition: 3, publicationVersion: 3 });
      expect((yield* model.publicationsOf(variant.variantId)).map(({ kind }) => kind)).toEqual([
        'PUBLISHED',
        'WITHDRAWN',
        'PUBLISHED',
      ]);
      expect((yield* model.signals).map(({ topic }) => topic)).toEqual(
        Array.from({ length: 3 }, () => PUBLICATION_TOPIC),
      );
      const audits = yield* publicationAudits(model);
      expect(auditsWithOutcome(audits, 'NOT_PUBLISHED')).toHaveLength(2);
      expect(auditsWithOutcome(audits, 'STALE')).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('emits no signal and keeps no publication when the Action transaction does not commit', () =>
    Effect.gen(function* rolledBack() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const [productId, key] = yield* Effect.all([nextId, nextId]);
      const bound = yield* saveDocument(model, variant, boundDocument(model.tenantId, productId));
      const before = yield* model.variantRow(variant.variantId);

      model.actions.rollBackNextAction();
      const failed = yield* Effect.flip(model.publish(variant, bound.revisionId, 0, key));

      expect(failed).toMatchObject({ code: 'action_transaction_failed' });
      expect(yield* model.variantRow(variant.variantId)).toEqual(before);
      expect(yield* model.publicationsOf(variant.variantId)).toEqual([]);
      expect(yield* model.feed).toEqual([]);
      expect(yield* model.signals).toEqual([]);
      // The same intent then takes effect once, with both signals at the first positions.
      expect(yield* model.publish(variant, bound.revisionId, 0, key)).toMatchObject({ changePosition: 1 });
      expect((yield* model.signals).map(({ topic }) => topic)).toEqual([PUBLICATION_TOPIC, BINDING_TOPIC]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('answers a revision or variant outside the named chain like a missing one', () =>
    Effect.gen(function* chain() {
      const model = yield* newModel();
      const page = yield* model.publishedVariant();
      const german = yield* model.publishedVariant({ contentId: page.contentId, language: 'de' });
      const other = yield* model.publishedVariant();
      const feed = yield* model.feed;

      const attempts = [
        // Another variant's revision, another Content's variant, and records that do not exist.
        model.publish(page, german.revisionId, 1),
        model.publish(page, other.revisionId, 1),
        model.publish({ contentId: other.contentId, variantId: page.variantId }, page.revisionId, 1),
        model.publish({ contentId: page.contentId, variantId: yield* nextId }, page.revisionId, 1),
        model.publish(page, yield* nextId, 1),
        // Not even a stale version tells an outsider of the chain more.
        model.publish(page, other.revisionId, 7),
      ];
      const refused = yield* Effect.forEach(attempts, (attempt) => Effect.flip(attempt), { concurrency: 1 });
      const withdrawn = yield* Effect.flip(
        model.withdraw({ contentId: other.contentId, variantId: page.variantId }, 1),
      );

      expect([...refused, withdrawn].every((failure) => Schema.is(ContentRecordNotFound)(failure))).toBe(true);
      expect(yield* model.feed).toEqual(feed);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('signals a reference binding change only when the referenced set changes', () =>
    Effect.gen(function* bindings() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const [productId, otherProductId] = yield* Effect.all([nextId, nextId]);
      const first = yield* saveDocument(model, variant, boundDocument(model.tenantId, productId));
      const reworded = yield* saveDocument(
        model,
        variant,
        boundDocument(model.tenantId, productId, 'Jiné znění'),
        first.revisionId,
      );
      const rebound = yield* saveDocument(
        model,
        variant,
        boundDocument(model.tenantId, otherProductId),
        reworded.revisionId,
      );

      const published = yield* model.publish(variant, first.revisionId);
      yield* model.publish(variant, reworded.revisionId, 1);
      yield* model.publish(variant, rebound.revisionId, 2);
      const withdrawn = yield* model.withdraw(variant, 3);

      // The result names the publication change; the binding change follows it in the same transaction.
      expect([published.changePosition, withdrawn.changePosition]).toEqual([1, 6]);
      const changes = [
        [1, 'PUBLICATION_CHANGED', first.revisionId],
        [2, 'REFERENCE_BINDING_CHANGED', first.revisionId],
        [3, 'PUBLICATION_CHANGED', reworded.revisionId],
        [4, 'PUBLICATION_CHANGED', rebound.revisionId],
        [5, 'REFERENCE_BINDING_CHANGED', rebound.revisionId],
        [6, 'PUBLICATION_CHANGED', rebound.revisionId],
        [7, 'REFERENCE_BINDING_CHANGED', rebound.revisionId],
      ] as const;
      const ids = { contentId: variant.contentId, variantId: variant.variantId };
      expect(yield* model.feed).toEqual(
        changes.map(([position, kind, revisionId]) => expect.objectContaining({ ...ids, kind, position, revisionId })),
      );
      expect(yield* model.signals).toEqual(
        changes.map(([changePosition, kind, revisionId]) => ({
          ...ids,
          changePosition,
          revisionId,
          tenantId: model.tenantId,
          topic: kind === 'PUBLICATION_CHANGED' ? PUBLICATION_TOPIC : BINDING_TOPIC,
        })),
      );
      // Each history row names the publication change of its own variant and revision.
      expect(
        (yield* model.publicationsOf(variant.variantId)).map(({ changePosition, revisionId }) => [
          changePosition,
          revisionId,
        ]),
      ).toEqual([
        [1, first.revisionId],
        [3, reworded.revisionId],
        [4, rebound.revisionId],
        [6, rebound.revisionId],
      ]);
      const { events, outbox } = yield* model.actions.evidence;
      expect(inspect([events, outbox], { depth: 20 })).not.toContain('example.com');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('reads a stored revision only in a format it knows, and still withdraws one it does not', () =>
    Effect.gen(function* formats() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const revisionId = yield* insertRevision(model, variant.variantId, 2);
      yield* updateVariant(model, variant.variantId, { headRevisionId: revisionId });

      const refused = yield* Effect.flip(model.publish(variant, revisionId));

      expect(Schema.is(ContentUnavailable)(refused)).toBe(true);
      expect(yield* model.variantRow(variant.variantId)).toMatchObject({ publicationVersion: 0 });
      expect(yield* model.feed).toEqual([]);

      // An urgent withdrawal is not blocked by a text that cannot be read; its references count as changed.
      yield* updateVariant(model, variant.variantId, {
        publicationState: 'PUBLISHED',
        publicationVersion: 1,
        publishedRevisionId: revisionId,
      });
      yield* model.withdraw(variant, 1);

      expect(yield* model.variantRow(variant.variantId)).toMatchObject({ publicationState: 'WITHDRAWN' });
      expect((yield* model.signals).map(({ topic }) => topic)).toEqual([PUBLICATION_TOPIC, BINDING_TOPIC]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('never publishes a variant that has no head revision', () =>
    Effect.gen(function* headless() {
      const model = yield* newModel();
      const variant = yield* model.variantOf();
      const revisionId = yield* insertRevision(model, variant.variantId, 1);

      const refused = yield* Effect.flip(model.publish(variant, revisionId));

      expect(Schema.is(ContentUnavailable)(refused)).toBe(true);
      expect(yield* model.variantRow(variant.variantId)).toMatchObject({
        publicationState: 'NEVER_PUBLISHED',
        publishedRevisionId: null,
      });
      expect(yield* model.feed).toEqual([]);
      expect(yield* model.publicationsOf(variant.variantId)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
