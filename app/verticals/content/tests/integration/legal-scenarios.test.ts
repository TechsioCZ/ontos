import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeContentActions } from '../support/actions.fixture.ts';
import { contentModel } from '../support/model.fixture.ts';
import { makeContentDatabase, nativeServices } from '../support/persistence.fixture.ts';

/*
 * The #1452 and 1450-S12 scenarios about a text that is not there, over what the Content Actions store, decided by the
 * resolution rules every later read uses. A consumer that needs a text gets a reason and no text, and can stop its own
 * step. The published read itself does not exist yet. Whether a Privacy Notice Version applies is Privacy's answer,
 * which nothing here asks for or stands in for.
 */

const newContentModel = Effect.fnUntraced(function* newContentModel() {
  return contentModel(yield* makeContentActions(), yield* makeContentDatabase());
});

describe('#1452 a missing legal or service text is reported, never replaced', () => {
  it.live('1452-S07/S10 and 1450-S12 an optional service text nobody chose is NO_SELECTION', () =>
    Effect.gen(function* nothingChosen() {
      const model = yield* newContentModel();
      // Published legal and service texts exist, and one of them even speaks about privacy.
      yield* model.publishedVariant({ kind: 'SERVICE_PAGE' });
      yield* model.publishedVariant({ kind: 'LEGAL_PAGE' });

      const missing = { outcome: 'NO_SELECTION' };
      expect(yield* model.read({ useKey: 'delivery-and-payment' })).toEqual(missing);
      // The Tenant may also decide for none, which is the same reported absence and generates no wording.
      yield* model.select({ choice: 'NONE', useKey: 'delivery-and-payment' });
      expect(yield* model.read({ useKey: 'delivery-and-payment' })).toEqual(missing);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1452-S05/S08 an information step gets no other Tenant text in place of a missing or withdrawn one', () =>
    Effect.gen(function* noSubstitute() {
      const model = yield* newContentModel();
      const chosen = yield* model.publishedVariant({ kind: 'LEGAL_PAGE' });
      yield* model.publishedVariant({ kind: 'LEGAL_PAGE' });
      const use = { useKey: 'privacy-information' };

      expect(yield* model.read(use)).toEqual({ outcome: 'NO_SELECTION' });
      yield* model.select({ choice: 'VARIANT', variantId: chosen.variantId, ...use });
      yield* model.withdraw(chosen, 1);
      expect(yield* model.read(use)).toEqual({
        contentId: chosen.contentId,
        outcome: 'SELECTED_WITHDRAWN',
        variantId: chosen.variantId,
      });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1452-S06 no default language stands in for a text in the language asked for', () =>
    Effect.gen(function* noLanguageFallback() {
      const model = yield* newContentModel();
      const czech = yield* model.publishedVariant({ kind: 'LEGAL_PAGE' });
      yield* model.select({ choice: 'VARIANT', useKey: 'privacy-information', variantId: czech.variantId });

      expect(yield* model.read({ language: 'de', useKey: 'privacy-information' })).toEqual({
        outcome: 'NO_SELECTION',
      });
      expect(
        yield* model.read({ expectedContentId: czech.contentId, language: 'de', useKey: 'privacy-information' }),
      ).toEqual({ outcome: 'LANGUAGE_MISSING' });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
