import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { inspect } from 'node:util';

import { makeContentActions } from '../support/actions.fixture.ts';
import { contentModel, storefrontAnswers } from '../support/model.fixture.ts';
import { makeContentDatabase, nativeServices } from '../support/persistence.fixture.ts';
import { publicationReads } from '../support/publication.fixture.ts';

/** The Content of one new Tenant, as the Actions store it. */
const newModel = Effect.fnUntraced(function* newModel() {
  const model = contentModel(yield* makeContentActions(), yield* makeContentDatabase());
  return { ...model, ...publicationReads(model) };
});

type PublicationModel = Effect.Success<ReturnType<typeof newModel>>;

/*
 * The #1451 scenarios over what the Content Actions store, answered by the published read through Core's read runtime.
 * Permission scenarios run over the production HTTP assembly; concurrency has its own suite.
 */

/** A variant whose revisions 1 and 2 were saved and whose revision 2 is Current. */
const publishedAtRevisionTwo = Effect.fnUntraced(function* publishedAtRevisionTwo(model: PublicationModel) {
  const variant = yield* model.variantOf();
  const first = yield* model.save(variant, 'Revize 1');
  const second = yield* model.save(variant, 'Revize 2', first.revisionId);
  yield* model.publish(variant, second.revisionId);
  return { ...variant, first: first.revisionId, second: second.revisionId };
});

describe('#1451 draft, publication and withdrawal', () => {
  it.live('1451-S01 saving revision 3 leaves revision 2 Current and revision 3 unpublished', () =>
    Effect.gen(function* draft() {
      const model = yield* newModel();
      const page = yield* publishedAtRevisionTwo(model);
      yield* model.select({ choice: 'VARIANT', variantId: page.variantId });

      const third = yield* model.save(page, 'Revize 3', page.second);

      expect(yield* model.read({})).toEqual({
        contentId: page.contentId,
        outcome: 'PUBLISHED',
        revisionId: page.second,
        variantId: page.variantId,
      });
      expect(yield* model.variantRow(page.variantId)).toMatchObject({
        headRevisionId: third.revisionId,
        publicationVersion: 1,
        publishedRevisionId: page.second,
      });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1451-S04 publishing a new Czech revision leaves the German Current revision unchanged', () =>
    Effect.gen(function* otherLanguage() {
      const model = yield* newModel();
      const czech = yield* publishedAtRevisionTwo(model);
      const german = yield* model.publishedVariant({ contentId: czech.contentId, language: 'de' });
      const channel = yield* model.publishedVariant({
        contentId: czech.contentId,
        scope: { channel: 'B2C', kind: 'CHANNEL' },
      });
      const before = yield* Effect.all([model.variantRow(german.variantId), model.variantRow(channel.variantId)], {
        concurrency: 1,
      });

      const third = yield* model.save(czech, 'Revize 3', czech.second);
      yield* model.publish(czech, third.revisionId, 1);

      expect((yield* model.variantRow(czech.variantId))?.publishedRevisionId).toBe(third.revisionId);
      expect(
        yield* Effect.all([model.variantRow(german.variantId), model.variantRow(channel.variantId)], {
          concurrency: 1,
        }),
      ).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1451-S05 withdrawal ends public use without republishing revision 1 or losing a revision', () =>
    Effect.gen(function* withdrawal() {
      const model = yield* newModel();
      const page = yield* publishedAtRevisionTwo(model);
      yield* model.select({ choice: 'VARIANT', variantId: page.variantId });
      const third = yield* model.save(page, 'Revize 3', page.second);

      const withdrawn = yield* model.withdraw(page, 1);

      expect(withdrawn).toMatchObject({ publicationVersion: 2, revisionId: page.second });
      expect(yield* model.variantRow(page.variantId)).toMatchObject({
        headRevisionId: third.revisionId,
        publicationState: 'WITHDRAWN',
        publicationVersion: 2,
        publishedRevisionId: null,
      });
      expect(yield* model.read({})).toEqual({
        contentId: page.contentId,
        outcome: 'SELECTED_WITHDRAWN',
        variantId: page.variantId,
      });
      expect(yield* model.revisionIdsOf(page.variantId)).toEqual([page.first, page.second, third.revisionId]);
      expect((yield* model.publicationsOf(page.variantId)).map(({ kind, revisionId }) => [kind, revisionId])).toEqual([
        ['PUBLISHED', page.second],
        ['WITHDRAWN', page.second],
      ]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1451-S08 publishing the Tenant terms records who published which revision and claims no review', () =>
    Effect.gen(function* terms() {
      const model = yield* newModel();
      const variant = yield* model.variantOf({ kind: 'LEGAL_PAGE' });
      const { revisionId } = yield* model.save(variant, 'Obchodní podmínky');

      const published = yield* model.publish(variant, revisionId);

      // Ids, a version and a position: nothing that reads as an approval or a legal assessment.
      expect(published).toEqual({
        changePosition: 1,
        contentId: variant.contentId,
        publicationVersion: 1,
        revisionId,
        variantId: variant.variantId,
      });
      expect(yield* model.publicationsOf(variant.variantId)).toEqual([
        expect.objectContaining({
          changePosition: 1,
          kind: 'PUBLISHED',
          principalId: model.actions.principalId,
          revisionId,
        }),
      ]);
      const { audits, events, outbox } = yield* model.actions.evidence;
      expect(inspect([audits, events, outbox], { depth: 20 })).not.toContain('Obchodní podmínky');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1451-S09 a withdrawn chosen variant is replaced by neither another variant nor an older revision', () =>
    Effect.gen(function* chosenWithdrawn() {
      const model = yield* newModel();
      const chosen = yield* publishedAtRevisionTwo(model);
      const other = yield* model.publishedVariant({
        contentId: chosen.contentId,
        scope: { channel: 'B2C', kind: 'CHANNEL' },
      });
      const shop = {
        channel: 'B2C' as const,
        kind: 'STOREFRONT' as const,
        storefrontAppId: StorefrontApplicationIdSchema.make('shop-cz'),
      };
      const verified = { storefront: 'ELIGIBLE' as const, target: shop };
      yield* model.select({
        choice: 'VARIANT',
        target: shop,
        variantId: chosen.variantId,
        verifier: storefrontAnswers('ELIGIBLE'),
      });
      const selections = yield* model.selections;

      yield* model.withdraw(chosen, 1);

      expect(yield* model.read(verified)).toEqual({
        contentId: chosen.contentId,
        outcome: 'SELECTED_WITHDRAWN',
        variantId: chosen.variantId,
      });
      expect(yield* model.selections).toEqual(selections);
      expect((yield* model.variantRow(other.variantId))?.publishedRevisionId).toBe(other.revisionId);
      // Only an explicit later determination changes what the use shows.
      yield* model.select({
        choice: 'NONE',
        expectedVersion: 1,
        target: shop,
        verifier: storefrontAnswers('ELIGIBLE'),
      });
      expect(yield* model.read(verified)).toEqual({ outcome: 'NO_SELECTION' });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1451-S10 publishing a revision of an unchosen variant selects nothing', () =>
    Effect.gen(function* unchosen() {
      const model = yield* newModel();
      const page = yield* publishedAtRevisionTwo(model);
      const third = yield* model.save(page, 'Revize 3', page.second);

      yield* model.publish(page, third.revisionId, 1);

      expect((yield* model.variantRow(page.variantId))?.publishedRevisionId).toBe(third.revisionId);
      expect(yield* model.selections).toEqual([]);
      expect(yield* model.read({})).toEqual({ outcome: 'NO_SELECTION' });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1451-S11 withdrawal while revision 3 is drafted publishes neither revision 3 nor an older one', () =>
    Effect.gen(function* drafting() {
      const model = yield* newModel();
      const page = yield* publishedAtRevisionTwo(model);
      yield* model.select({ choice: 'VARIANT', variantId: page.variantId });
      const third = yield* model.save(page, 'Revize 3', page.second);

      // The draft saved meanwhile does not move the publication version the withdrawing publisher read.
      yield* model.withdraw(page, 1);
      yield* model.save(page, 'Revize 4', third.revisionId);

      expect(yield* model.read({})).toEqual({
        contentId: page.contentId,
        outcome: 'SELECTED_WITHDRAWN',
        variantId: page.variantId,
      });
      expect(yield* model.variantRow(page.variantId)).toMatchObject({
        publicationState: 'WITHDRAWN',
        publishedRevisionId: null,
      });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
