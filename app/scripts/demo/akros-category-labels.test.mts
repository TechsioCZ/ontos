import { Effect } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it, rs } from 'effect-rstest';
import { correctAkrosCategoryLabels } from './akros-category-labels.mts';
import type { SeedClient } from './seed-client.mts';

const clientWith = (...answers: readonly unknown[]) => {
  const call = rs.fn<SeedClient['call']>();
  for (const answer of answers) {
    call.mockReturnValueOnce(Effect.succeed(answer));
  }
  return { call };
};
const anchor = {
  heading: 'Kotvy podle použití',
  id: '34',
  imageAlt: 'Kotevní technika,lepidla',
  name: 'Kotevní technika,lepidla',
  slug: 'kotevni-technikalepidla',
};
const rope = {
  heading: 'Lana,řetězy,panty,jacht.doplň.',
  id: '35',
  imageAlt: '',
  name: 'Lana a příslušenství',
  slug: 'lanaretezypantyjachtdopln',
};
const screw = {
  heading: 'Vruty s háčkem ( okem) nerez',
  id: '743',
  imageAlt: 'Vruty s háčkem ( okem)',
  name: 'Vruty s háčkem ( okem)',
  slug: 'vruty-s-hackem-okem',
};
const page = (revision: number, ...categories: readonly (typeof anchor)[]) => ({ categories, revision });

it.layer(FetchHttpClient.layer)((suite) => {
  suite.effect('dry run counts eligible categories and only reads the three requested details', () =>
    Effect.gen(function* preview() {
      const client = clientWith(page(9, anchor), page(9, rope), page(9, screw));
      expect(yield* correctAkrosCategoryLabels(client, false)).toEqual({ changed: 3, skipped: 0 });
      expect(client.call.mock.calls.map((call) => [call[1], call[3]])).toEqual(
        ['34', '35', '743'].map((categoryId) => [
          '/reads/records',
          { view: { categoryId, includeCategories: true, limit: 0, ordersLimit: 0, summary: true } },
        ]),
      );
    }),
  );
  suite.effect('only edits exact original fields at the current revision, preserves staff copy and skips a rerun', () =>
    Effect.gen(function* apply() {
      const a = { imageAlt: 'Kotevní technika, lepidla', name: 'Kotevní technika, lepidla' };
      const b = { heading: 'Lana, řetězy, panty, jacht. doplň.' };
      const c = {
        heading: 'Vruty s háčkem (okem) nerez',
        imageAlt: 'Vruty s háčkem (okem)',
        name: 'Vruty s háčkem (okem)',
      };
      const corrected = [
        { ...anchor, ...a },
        { ...rope, ...b },
        { ...screw, ...c },
      ];
      const client = clientWith(
        page(7, rope, anchor),
        { revision: 8 },
        page(8, { ...anchor, ...a }),
        page(11, rope),
        { revision: 12 },
        page(12, { ...rope, ...b }),
        page(12, screw),
        { revision: 13 },
        page(13, ...corrected),
        page(13, ...corrected),
        page(13, ...corrected),
        page(13, ...corrected),
      );
      expect(yield* correctAkrosCategoryLabels(client, true)).toEqual({ changed: 3, skipped: 0 });
      expect(yield* correctAkrosCategoryLabels(client, true)).toEqual({ changed: 0, skipped: 3 });
      const writes = client.call.mock.calls.filter((call) => call[5] === true);
      expect(writes.map((call) => [call[0], call[1], call[3]])).toEqual(
        [
          { command: { _tag: 'UpdateCategory', id: '34', patch: a }, expectedRevision: 7 },
          { command: { _tag: 'UpdateCategory', id: '35', patch: b }, expectedRevision: 11 },
          { command: { _tag: 'UpdateCategory', id: '743', patch: c }, expectedRevision: 12 },
        ].map((request) => ['merchandise', '/merchandise/actions/manage-catalog', request]),
      );
    }),
  );
  suite.effect('skips missing, ambiguous or readdressed categories even when the text matches', () =>
    Effect.gen(function* unconfirmed() {
      const client = clientWith(
        page(1, { ...anchor, id: '134' }),
        page(1, rope, rope),
        page(1, { ...screw, slug: 'new' }),
      );
      expect(yield* correctAkrosCategoryLabels(client, true)).toEqual({ changed: 0, skipped: 3 });
      expect(client.call.mock.calls.every((call) => call[1] === '/reads/records')).toBe(true);
    }),
  );
  suite.effect('stops if an acknowledged change cannot be verified', () =>
    Effect.gen(function* stale() {
      const client = clientWith(page(3, anchor), { revision: 4 }, page(4, anchor));
      expect(yield* Effect.flip(correctAkrosCategoryLabels(client, true))).toMatchObject({
        reason: 'Category 34 label correction did not save',
      });
    }),
  );
});
