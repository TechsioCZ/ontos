import { Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StaleRevision, StaleVersion } from '../../shared/content-errors.ts';
import { makeContentActions } from '../support/actions.fixture.ts';
import { contentModel } from '../support/model.fixture.ts';
import { makeContentDatabase, nativeServices, nextId } from '../support/persistence.fixture.ts';
import { publicationReads } from '../support/publication.fixture.ts';

/** The Content of one new Tenant, as the Actions store it. */
const newModel = Effect.fnUntraced(function* newModel() {
  const model = contentModel(yield* makeContentActions(), yield* makeContentDatabase());
  return { ...model, ...publicationReads(model) };
});

type PublicationModel = Effect.Success<ReturnType<typeof newModel>>;

/*
 * Real concurrent Actions on native PostgreSQL: every contender runs its own transaction under the runtime role. The
 * winner is whoever commits first, so the assertions hold for either order.
 */

const together = <Value, Failure, Requirements>(attempts: readonly Effect.Effect<Value, Failure, Requirements>[]) =>
  Effect.forEach(attempts, (attempt) => Effect.result(attempt), { concurrency: 'unbounded' });

const successesOf = <Value, Failure>(results: readonly Result.Result<Value, Failure>[]) =>
  results.flatMap((result) => (Result.isSuccess(result) ? [result.success] : []));
const failuresOf = <Value, Failure>(results: readonly Result.Result<Value, Failure>[]) =>
  results.flatMap((result) => (Result.isFailure(result) ? [result.failure] : []));

/** A published page with an unpublished next revision, and a German and a Channel variant beside it. */
const contested = Effect.fnUntraced(function* contested(model: PublicationModel) {
  const page = yield* model.publishedVariant();
  const german = yield* model.publishedVariant({ contentId: page.contentId, language: 'de' });
  const channel = yield* model.publishedVariant({
    contentId: page.contentId,
    scope: { channel: 'B2C', kind: 'CHANNEL' },
  });
  const second = yield* model.save(page, 'Revize 2', page.revisionId);
  const untouched = yield* Effect.all([model.variantRow(german.variantId), model.variantRow(channel.variantId)], {
    concurrency: 1,
  });
  const siblings = Effect.all([model.variantRow(german.variantId), model.variantRow(channel.variantId)], {
    concurrency: 1,
  });
  return { page, second: second.revisionId, siblings, untouched };
});

const eventsAfterSetup = (model: PublicationModel, variantId: string) =>
  model.publicationsOf(variantId).pipe(Effect.map((events) => events.slice(1)));

it.layer(nativeServices, { excludeTestServices: true })(
  'concurrent drafting and publication on native PostgreSQL',
  (suite) => {
    suite.effect('1451-S06 a second editor saving over the same head conflicts and overwrites nothing', () =>
      Effect.gen(function* twoEditors() {
        const model = yield* newModel();
        const { page, second, siblings, untouched } = yield* contested(model);

        const results = yield* together([model.save(page, 'Editor A', second), model.save(page, 'Editor B', second)]);

        const [winner] = successesOf(results);
        expect(successesOf(results)).toHaveLength(1);
        expect(failuresOf(results).map((failure) => Schema.is(StaleRevision)(failure))).toEqual([true]);
        expect(yield* model.revisionIdsOf(page.variantId)).toEqual([page.revisionId, second, winner?.revisionId]);
        expect(yield* model.variantRow(page.variantId)).toMatchObject({
          headRevisionId: winner?.revisionId,
          publishedRevisionId: page.revisionId,
        });
        expect(yield* siblings).toEqual(untouched);
      }),
    );

    suite.effect('lets only one of two publishers of different revisions over the same state win', () =>
      Effect.gen(function* publishRace() {
        const model = yield* newModel();
        const { page, second, siblings, untouched } = yield* contested(model);
        const third = yield* model.save(page, 'Revize 3', second);

        const results = yield* together([model.publish(page, second, 1), model.publish(page, third.revisionId, 1)]);

        const [winner] = successesOf(results);
        expect(successesOf(results)).toHaveLength(1);
        expect(failuresOf(results).map((failure) => Schema.is(StaleVersion)(failure))).toEqual([true]);
        expect(yield* model.variantRow(page.variantId)).toMatchObject({
          publicationVersion: 2,
          publishedRevisionId: winner?.revisionId,
        });
        expect((yield* eventsAfterSetup(model, page.variantId)).map(({ revisionId }) => revisionId)).toEqual([
          winner?.revisionId,
        ]);
        expect((yield* model.signals).filter(({ variantId }) => variantId === page.variantId)).toHaveLength(2);
        expect(yield* siblings).toEqual(untouched);
      }),
    );

    suite.effect('records one withdrawal of two raced ones, and one outcome of a publish raced with a withdrawal', () =>
      Effect.gen(function* withdrawRace() {
        const model = yield* newModel();
        const { page, second, siblings, untouched } = yield* contested(model);

        const withdrawals = yield* together([model.withdraw(page, 1), model.withdraw(page, 1)]);

        expect(successesOf(withdrawals)).toHaveLength(1);
        expect(failuresOf(withdrawals).map((failure) => Schema.is(StaleVersion)(failure))).toEqual([true]);
        expect((yield* eventsAfterSetup(model, page.variantId)).map(({ kind }) => kind)).toEqual(['WITHDRAWN']);

        yield* model.publish(page, page.revisionId, 2);
        const [withdrawal, publication] = yield* Effect.all(
          [Effect.result(model.withdraw(page, 3)), Effect.result(model.publish(page, second, 3))],
          { concurrency: 'unbounded' },
        );
        const withdrawalWon = Result.isSuccess(withdrawal);

        expect(Result.isSuccess(publication)).toBe(!withdrawalWon);
        const lost = [Result.getFailure(withdrawal), Result.getFailure(publication)].flatMap((failure) =>
          Option.toArray<unknown>(failure),
        );
        expect(lost.map((failure) => Schema.is(StaleVersion)(failure))).toEqual([true]);
        expect(yield* model.variantRow(page.variantId)).toMatchObject({
          publicationState: withdrawalWon ? 'WITHDRAWN' : 'PUBLISHED',
          publicationVersion: 4,
          publishedRevisionId: withdrawalWon ? null : second,
        });
        expect((yield* eventsAfterSetup(model, page.variantId)).map(({ kind }) => kind)).toEqual([
          'WITHDRAWN',
          'PUBLISHED',
          withdrawalWon ? 'WITHDRAWN' : 'PUBLISHED',
        ]);
        expect(yield* siblings).toEqual(untouched);
      }),
    );

    suite.effect('1451-S07 gives one intent retried at once one publication', () =>
      Effect.gen(function* retried() {
        const model = yield* newModel();
        const { page, second, siblings, untouched } = yield* contested(model);
        const key = yield* nextId;

        const results = yield* together(Array.from({ length: 5 }, () => model.publish(page, second, 1, key)));

        expect(successesOf(results)).toHaveLength(5);
        const [first, ...rest] = successesOf(results);
        expect(first).toMatchObject({ publicationVersion: 2, revisionId: second });
        expect(rest.every((answer) => answer.changePosition === first?.changePosition)).toBe(true);
        expect(yield* eventsAfterSetup(model, page.variantId)).toHaveLength(1);
        expect(yield* model.variantRow(page.variantId)).toMatchObject({
          publicationVersion: 2,
          publishedRevisionId: second,
        });
        expect(yield* model.publish(page, second, 1, key)).toEqual(first);
        expect(yield* siblings).toEqual(untouched);
      }),
    );

    suite.effect('never lets drafting make an urgent withdrawal conflict', () =>
      Effect.gen(function* drafting() {
        const model = yield* newModel();
        const { page, second } = yield* contested(model);

        const [saved, withdrawn] = yield* Effect.all(
          [model.save(page, 'Rozpracováno', second), model.withdraw(page, 1)],
          { concurrency: 'unbounded' },
        );

        expect(withdrawn).toMatchObject({ publicationVersion: 2, revisionId: page.revisionId });
        expect(yield* model.variantRow(page.variantId)).toMatchObject({
          headRevisionId: saved.revisionId,
          publicationState: 'WITHDRAWN',
          publishedRevisionId: null,
        });
      }),
    );
  },
);
