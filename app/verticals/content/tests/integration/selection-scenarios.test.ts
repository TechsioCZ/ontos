import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { ContentScope } from '@app/content-contracts/scope';
import { eq } from 'drizzle-orm';
import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { contentRevisions, contentVariants } from '../../src/database/schema.ts';
import { makeContentActions } from '../support/actions.fixture.ts';
import { contentModel, storefrontAnswers } from '../support/model.fixture.ts';
import { makeContentDatabase, nativeServices } from '../support/persistence.fixture.ts';

/*
 * The #1450 scenarios over what the Content Actions store, decided by the resolution rules every later read uses.
 * The published read itself does not exist yet and the Storefront answer is scripted: none of this is evidence of
 * a working Storefront Registry call.
 */

const channel: ContentScope = { channel: 'B2C', kind: 'CHANNEL' };
const shopCz: ContentScope = {
  channel: 'B2C',
  kind: 'STOREFRONT',
  storefrontAppId: StorefrontApplicationIdSchema.make('shop-cz'),
};
const shopSk: ContentScope = {
  channel: 'B2C',
  kind: 'STOREFRONT',
  storefrontAppId: StorefrontApplicationIdSchema.make('shop-sk'),
};
const eligible = storefrontAnswers('ELIGIBLE');

const published = (variant: {
  readonly contentId: string;
  readonly revisionId: string;
  readonly variantId: string;
}) => ({
  contentId: variant.contentId,
  outcome: 'PUBLISHED' as const,
  revisionId: variant.revisionId,
  variantId: variant.variantId,
});

/** The Content of one new Tenant, as the Actions store it. */
const newContentModel = Effect.fnUntraced(function* newContentModel() {
  return contentModel(yield* makeContentActions(), yield* makeContentDatabase());
});

describe('#1450 explicit optional Content', () => {
  it.live('1450-S02/S13 a published Czech variant is never shown for German', () =>
    Effect.gen(function* missingLanguage() {
      const model = yield* newContentModel();
      const czech = yield* model.publishedVariant();
      yield* model.select({ choice: 'VARIANT', variantId: czech.variantId });

      expect(yield* model.read({ expectedContentId: czech.contentId, language: 'de' })).toEqual({
        outcome: 'LANGUAGE_MISSING',
      });
      // No German determination and no stated Content: nothing was chosen, and Czech does not stand in.
      expect(yield* model.read({ language: 'de' })).toEqual({ outcome: 'NO_SELECTION' });
      expect(yield* model.read({})).toEqual(published(czech));
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1450-S03 published Tenant, Channel and Storefront variants choose nothing by themselves', () =>
    Effect.gen(function* nothingChosen() {
      const model = yield* newContentModel();
      const common = yield* model.publishedVariant();
      for (const scope of [channel, shopCz]) {
        yield* model.publishedVariant({ contentId: common.contentId, scope });
      }
      for (const target of [{ kind: 'TENANT' } as const, channel, shopCz]) {
        expect(yield* model.read({ storefront: 'ELIGIBLE', target })).toEqual({ outcome: 'NO_SELECTION' });
      }
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1450-S04 the common text chosen for a Storefront is used, not the Storefront text', () =>
    Effect.gen(function* commonChosen() {
      const model = yield* newContentModel();
      const common = yield* model.publishedVariant();
      yield* model.publishedVariant({ contentId: common.contentId, scope: shopCz });
      yield* model.select({ choice: 'VARIANT', target: shopCz, variantId: common.variantId, verifier: eligible });

      expect(yield* model.read({ storefront: 'ELIGIBLE', target: shopCz })).toEqual(published(common));
      // The determination covers its exact target only (D23-G01).
      expect(yield* model.read({})).toEqual({ outcome: 'NO_SELECTION' });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1450-S05 the Channel text chosen for a use wins over no Storefront preference', () =>
    Effect.gen(function* channelChosen() {
      const model = yield* newContentModel();
      const forChannel = yield* model.publishedVariant({ scope: channel });
      yield* model.publishedVariant({ contentId: forChannel.contentId, scope: shopCz });
      yield* model.select({ choice: 'VARIANT', target: shopCz, variantId: forChannel.variantId, verifier: eligible });

      expect(yield* model.read({ storefront: 'ELIGIBLE', target: shopCz })).toEqual(published(forChannel));
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1450-S06 one common variant is chosen for two Storefronts without copying the Content', () =>
    Effect.gen(function* shared() {
      const model = yield* newContentModel();
      const common = yield* model.publishedVariant();
      for (const target of [shopCz, shopSk]) {
        yield* model.select({ choice: 'VARIANT', target, variantId: common.variantId, verifier: eligible });
      }
      for (const target of [shopCz, shopSk]) {
        expect(yield* model.read({ storefront: 'ELIGIBLE', target })).toEqual(published(common));
      }
      expect(
        yield* model.database.inTenant(model.tenantId, (transaction) =>
          transaction.select().from(contentVariants).where(eq(contentVariants.tenantId, model.tenantId)),
        ),
      ).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1450-S07/S14 a chosen variant with drafts only is not replaced by a published one', () =>
    Effect.gen(function* draftOnly() {
      const model = yield* newContentModel();
      const chosen = yield* model.variantOf({ language: 'de' });
      yield* model.save(chosen, 'Entwurf');
      yield* model.publishedVariant({ contentId: chosen.contentId });
      yield* model.publishedVariant({ language: 'de', scope: channel });
      yield* model.select({ choice: 'VARIANT', language: 'de', variantId: chosen.variantId });

      expect(yield* model.read({ expectedContentId: chosen.contentId, language: 'de' })).toEqual({
        contentId: chosen.contentId,
        outcome: 'SELECTED_NOT_PUBLISHED',
        variantId: chosen.variantId,
      });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1450-S08 a new draft leaves the Current revision public and is itself kept', () =>
    Effect.gen(function* draftOverCurrent() {
      const model = yield* newContentModel();
      const variant = yield* model.variantOf();
      const first = yield* model.save(variant, 'Revize 1');
      const second = yield* model.save(variant, 'Revize 2', first.revisionId);
      yield* model.publish(variant, second.revisionId);
      yield* model.select({ choice: 'VARIANT', variantId: variant.variantId });
      const third = yield* model.save(variant, 'Revize 3', second.revisionId);

      expect(yield* model.read({})).toEqual(published({ ...variant, revisionId: second.revisionId }));
      const revisions = yield* model.database.inTenant(model.tenantId, (transaction) =>
        transaction
          .select({ id: contentRevisions.id })
          .from(contentRevisions)
          .where(eq(contentRevisions.variantId, variant.variantId)),
      );
      expect(revisions.map(({ id }) => id)).toContain(third.revisionId);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1450-S09 a withdrawn chosen variant brings neither another variant nor an older revision', () =>
    Effect.gen(function* withdrawn() {
      const model = yield* newContentModel();
      const chosen = yield* model.publishedVariant();
      const target = { contentId: chosen.contentId, variantId: chosen.variantId };
      const second = yield* model.save(target, 'Revize 2', chosen.revisionId);
      yield* model.publish(target, second.revisionId, 1);
      yield* model.publishedVariant({ contentId: chosen.contentId, scope: channel });
      yield* model.select({ choice: 'VARIANT', variantId: chosen.variantId });
      yield* model.withdraw(target, 2);

      expect(yield* model.read({})).toEqual({
        contentId: chosen.contentId,
        outcome: 'SELECTED_WITHDRAWN',
        variantId: chosen.variantId,
      });
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
