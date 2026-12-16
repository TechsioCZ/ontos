import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { ContentScope } from '@app/content-contracts/scope';
import { asc, eq } from 'drizzle-orm';
import { Effect, Layer, Predicate, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import type { SecureRandom } from 'effect/crypto';
import { inspect } from 'node:util';

import { contentChanges } from '../../src/database/schema.ts';
import { StorefrontContextVerifier } from '../../src/integrations/storefront-context-verifier.ts';
import { OutboxPayloadSchema } from '../../shared/outbox/commerce-content-selection-changed-v1.ts';
import {
  ContentRecordNotFound,
  ContentContextForbidden,
  ContentSelectionRejected,
  ContentUnavailable,
  ForeignTenantReference,
  StaleVersion,
} from '../../shared/content-errors.ts';
import { changeSelectionAction } from '../../src/actions/change-selection.action.ts';
import { createContentAction } from '../../src/actions/create-content.action.ts';
import { auditsWithOutcome, makeContentActions } from '../support/actions.fixture.ts';
import { contentModel, STOREFRONT_REGISTRATION, storefrontAnswers } from '../support/model.fixture.ts';
import { makeContentDatabase, nativeServices, nextId } from '../support/persistence.fixture.ts';

const shopCz: ContentScope = {
  channel: 'B2C',
  kind: 'STOREFRONT',
  storefrontAppId: StorefrontApplicationIdSchema.make('shop-cz'),
};
const channel: ContentScope = { channel: 'B2C', kind: 'CHANNEL' };

/** A verifier no test path may reach. */
const unreachableVerifier = Layer.succeed(StorefrontContextVerifier, {
  confirm: () => Effect.die('The Storefront verifier must not be asked'),
  verify: () => Effect.die('The Storefront verifier must not be asked'),
});

/** The Content of one new Tenant, as the Actions store it. */
const newContentModel = Effect.fnUntraced(function* newContentModel() {
  return contentModel(yield* makeContentActions(), yield* makeContentDatabase());
});

const feed = Effect.fn('SelectionChangeTest.feed')(function* selectionFeed(model: ReturnType<typeof contentModel>) {
  return yield* model.database.inTenant(model.tenantId, (transaction) =>
    transaction
      .select()
      .from(contentChanges)
      .where(eq(contentChanges.tenantId, model.tenantId))
      .orderBy(asc(contentChanges.position)),
  );
});

describe('selection change on native PostgreSQL', () => {
  it.live('determines a variant, none or nothing, each with its version, history, feed entry and signal', () =>
    Effect.gen(function* lifecycle() {
      const model = yield* newContentModel();
      const first = yield* model.variantOf();
      const second = yield* model.variantOf();

      const selected = yield* model.select({ choice: 'VARIANT', variantId: first.variantId });
      const replaced = yield* model.select({ choice: 'VARIANT', expectedVersion: 1, variantId: second.variantId });
      const emptied = yield* model.select({ choice: 'NONE', expectedVersion: 2 });
      const removed = yield* model.select({ choice: 'UNSET', expectedVersion: 3 });

      expect([selected, replaced, emptied, removed]).toEqual([
        { changePosition: 1, version: 1 },
        { changePosition: 2, version: 2 },
        { changePosition: 3, version: 3 },
        { changePosition: 4, version: 4 },
      ]);
      expect(yield* model.selectionsOf).toEqual([
        expect.objectContaining({ choice: 'UNSET', targetKind: 'TENANT', variantId: null, version: 4 }),
      ]);
      expect(
        (yield* model.historyOf).map(
          ({ changePosition, newChoice, newVariantId, previousChoice, previousVariantId }) => ({
            changePosition,
            newChoice,
            newVariantId,
            previousChoice,
            previousVariantId,
          }),
        ),
      ).toEqual([
        {
          changePosition: 1,
          newChoice: 'VARIANT',
          newVariantId: first.variantId,
          previousChoice: 'UNSET',
          previousVariantId: null,
        },
        {
          changePosition: 2,
          newChoice: 'VARIANT',
          newVariantId: second.variantId,
          previousChoice: 'VARIANT',
          previousVariantId: first.variantId,
        },
        {
          changePosition: 3,
          newChoice: 'NONE',
          newVariantId: null,
          previousChoice: 'VARIANT',
          previousVariantId: second.variantId,
        },
        { changePosition: 4, newChoice: 'UNSET', newVariantId: null, previousChoice: 'NONE', previousVariantId: null },
      ]);
      expect(yield* feed(model)).toEqual(
        [
          [1, first.contentId, first.variantId, null],
          [2, second.contentId, second.variantId, first.variantId],
          [3, null, null, second.variantId],
          [4, null, null, null],
        ].map(([position, contentId, variantId, previousVariantId]) =>
          expect.objectContaining({
            contentId,
            kind: 'SELECTION_CHANGED',
            language: 'cs',
            position,
            previousVariantId,
            subjectKey: '',
            targetKind: 'TENANT',
            useKey: 'about-us',
            variantId,
          }),
        ),
      );

      const { audits, events, outbox } = yield* model.actions.evidence;
      expect(outbox.map(({ topic }) => topic)).toEqual(
        Array.from({ length: 4 }, () => 'commerce.content.selection-changed.v1'),
      );
      const decodePayload = Schema.decodeUnknownEffect(OutboxPayloadSchema, { onExcessProperty: 'error' });
      const payloads = yield* Effect.all(
        outbox.map(({ payloadJson }) => decodePayload(payloadJson)),
        { concurrency: 1 },
      );
      expect(payloads.slice(1, 3)).toEqual([
        {
          changePosition: 2,
          contentId: second.contentId,
          language: 'cs',
          previousVariantId: first.variantId,
          subjectKey: '',
          target: { kind: 'TENANT' },
          tenantId: model.tenantId,
          useKey: 'about-us',
          variantId: second.variantId,
        },
        {
          changePosition: 3,
          language: 'cs',
          previousVariantId: second.variantId,
          subjectKey: '',
          target: { kind: 'TENANT' },
          tenantId: model.tenantId,
          useKey: 'about-us',
        },
      ]);
      expect(events).toHaveLength(4);
      expect(inspect([audits, events, outbox], { depth: 20 })).not.toContain('PAGE cs');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('accepts a change only over the stated version and records nothing for what already holds', () =>
    Effect.gen(function* versions() {
      const model = yield* newContentModel();
      const first = yield* model.variantOf();
      const second = yield* model.variantOf();

      // Removing what was never determined changes nothing and creates no row.
      expect(yield* model.select({ choice: 'UNSET' })).toEqual({ version: 0 });
      expect(yield* model.selectionsOf).toEqual([]);

      const missingRow = yield* Effect.flip(
        model.select({ choice: 'VARIANT', expectedVersion: 1, variantId: first.variantId }),
      );
      const key = yield* nextId;
      const selection = { choice: 'VARIANT', idempotencyKey: key, variantId: first.variantId } as const;
      const selected = yield* model.select(selection);
      expect(yield* model.select(selection)).toEqual(selected);
      const stale = yield* Effect.flip(model.select({ choice: 'VARIANT', variantId: second.variantId }));
      const unchanged = yield* model.select({ choice: 'VARIANT', expectedVersion: 1, variantId: first.variantId });

      expect([missingRow, stale].map((failure) => Schema.is(StaleVersion)(failure))).toEqual([true, true]);
      expect(unchanged).toEqual({ version: 1 });
      expect(yield* model.historyOf).toHaveLength(1);
      expect(yield* feed(model)).toHaveLength(1);
      expect((yield* model.actions.evidence).outbox).toHaveLength(1);
      const { audits } = yield* model.actions.evidence;
      const selectionAudits = audits.filter(({ evidenceJson }) => Predicate.hasProperty(evidenceJson, 'choice'));
      expect(
        (['APPLIED', 'STALE', 'UNCHANGED'] as const).map(
          (outcome) => auditsWithOutcome(selectionAudits, outcome).length,
        ),
      ).toEqual([1, 2, 2]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1450-S10 never lets two competing determinations of one key both stand', () =>
    Effect.gen(function* race() {
      const model = yield* newContentModel();
      const first = yield* model.variantOf();
      const second = yield* model.variantOf();
      const outcomes = yield* Effect.all(
        [first, second].map(({ variantId }) => Effect.result(model.select({ choice: 'VARIANT', variantId }))),
        { concurrency: 2 },
      );
      expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
      expect(outcomes.filter(Result.isFailure).map(({ failure }) => Schema.is(StaleVersion)(failure))).toEqual([true]);
      expect(yield* model.selectionsOf).toHaveLength(1);
      expect(yield* model.historyOf).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('1459-R3 lets one of a switch and a removal over one state win and keeps another Storefront apart', () =>
    Effect.gen(function* switchAgainstClear() {
      const model = yield* newContentModel();
      const first = yield* model.publishedVariant();
      const second = yield* model.publishedVariant();
      const shopSk: ContentScope = { ...shopCz, storefrontAppId: StorefrontApplicationIdSchema.make('shop-sk') };
      const eligible = storefrontAnswers('ELIGIBLE');
      const chosenFirst = { choice: 'VARIANT', variantId: first.variantId, verifier: eligible } as const;
      yield* model.select({ ...chosenFirst, target: shopCz });
      yield* model.select({ ...chosenFirst, target: shopSk });
      const published = yield* model.historyOf;

      const outcomes = yield* Effect.all(
        [
          Effect.result(
            model.select({
              choice: 'VARIANT',
              expectedVersion: 1,
              target: shopCz,
              variantId: second.variantId,
              verifier: eligible,
            }),
          ),
          Effect.result(model.select({ choice: 'NONE', expectedVersion: 1, target: shopCz, verifier: eligible })),
        ],
        { concurrency: 'unbounded' },
      );

      const [switched] = outcomes;
      expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
      expect(outcomes.filter(Result.isFailure).map(({ failure }) => Schema.is(StaleVersion)(failure))).toEqual([true]);
      const stored = yield* model.selectionsOf;
      const of = (storefrontAppId: string) => stored.find((row) => row.storefrontAppId === storefrontAppId);
      expect(of('shop-cz')).toMatchObject(
        Result.isSuccess(switched)
          ? { choice: 'VARIANT', variantId: second.variantId, version: 2 }
          : { choice: 'NONE', variantId: null, version: 2 },
      );
      expect(of('shop-sk')).toMatchObject({ choice: 'VARIANT', variantId: first.variantId, version: 1 });
      // The history tells the selection changes from the publications, which this race did not touch.
      expect(yield* model.historyOf).toHaveLength(published.length + 1);
      const changes = yield* feed(model);
      expect(changes.filter(({ kind }) => kind === 'PUBLICATION_CHANGED')).toHaveLength(2);
      expect(changes.filter(({ kind }) => kind === 'SELECTION_CHANGED')).toHaveLength(3);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('keeps every use, language and exact target apart, and one common variant may serve several', () =>
    Effect.gen(function* keys() {
      const model = yield* newContentModel();
      const common = yield* model.variantOf();
      const german = yield* model.variantOf({ language: 'de' });
      const chosen = { choice: 'VARIANT', variantId: common.variantId } as const;

      yield* model.select(chosen);
      yield* model.select({ ...chosen, useKey: 'delivery-and-payment' });
      yield* model.select({ ...chosen, target: channel });
      yield* model.select({ ...chosen, target: { channel: 'B2B', kind: 'CHANNEL' } });
      yield* model.select({ choice: 'VARIANT', language: 'de', variantId: german.variantId });

      expect(yield* model.selectionsOf).toHaveLength(5);
      expect((yield* model.selectionsOf).every(({ version }) => version === 1)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('selects only a variant of the language, subject and scope asked, and answers any other like none', () =>
    Effect.gen(function* rules() {
      const model = yield* newContentModel();
      const foreignModel = yield* newContentModel();
      const page = yield* model.variantOf();
      const german = yield* model.variantOf({ language: 'de' });
      const narrow = yield* model.variantOf({ scope: channel });
      const foreign = yield* foreignModel.variantOf();
      const productId = yield* nextId;
      const subject = (tenantId: string) =>
        ({
          moduleId: 'commerce.catalog',
          resourceId: productId,
          resourceType: 'commerce.catalog.product',
          tenantId,
        }) as const;
      const withSubject = (tenantId: string) =>
        model.actions
          .run(changeSelectionAction, {
            choice: 'VARIANT',
            expectedVersion: 0,
            language: 'cs',
            target: { kind: 'TENANT' },
            use: { subject: subject(tenantId), useKey: 'product-marketing' },
            variantId: page.variantId,
          })
          .pipe(Effect.provide(unreachableVerifier));
      const choose = (variantId: string) => model.select({ choice: 'VARIANT', variantId });

      expect(Schema.is(ForeignTenantReference)(yield* Effect.flip(withSubject(foreignModel.tenantId)))).toBe(true);
      const missing = yield* Effect.flip(choose(yield* nextId));
      expect(Schema.is(ContentRecordNotFound)(missing)).toBe(true);
      // Another language, a narrower scope, another subject or another Tenant: nothing is said about the variant.
      const refused = [
        yield* Effect.flip(choose(german.variantId)),
        yield* Effect.flip(choose(narrow.variantId)),
        yield* Effect.flip(withSubject(model.tenantId)),
        yield* Effect.flip(choose(foreign.variantId)),
      ];
      expect(refused).toEqual(refused.map(() => missing));
      expect(yield* model.selectionsOf).toEqual([]);
      expect(yield* feed(model)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('selects marketing copy only for the use of its own subject', () =>
    Effect.gen(function* marketing() {
      const model = yield* newContentModel();
      const subject = {
        moduleId: 'commerce.catalog',
        resourceId: yield* nextId,
        resourceType: 'commerce.catalog.product',
        tenantId: model.tenantId,
      } as const;
      const copy = yield* model.variantOf({
        contentId: (yield* model.actions.run(createContentAction, {
          internalName: 'Product story',
          kind: 'MARKETING_COPY',
          subject,
        })).contentId,
      });
      const determine = (use: { readonly subject?: typeof subject; readonly useKey: string }) =>
        model.actions
          .run(changeSelectionAction, {
            choice: 'VARIANT',
            expectedVersion: 0,
            language: 'cs',
            target: { kind: 'TENANT' },
            use,
            variantId: copy.variantId,
          })
          .pipe(Effect.provide(unreachableVerifier));
      const without = yield* Effect.flip(determine({ useKey: 'product-marketing' }));
      expect(Schema.is(ContentRecordNotFound)(without)).toBe(true);
      expect(yield* determine({ subject, useKey: 'product-marketing' })).toEqual({ changePosition: 1, version: 1 });
      expect(yield* model.selectionsOf).toEqual([
        expect.objectContaining({ subjectKey: `commerce.catalog.product|${subject.resourceId}` }),
      ]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('refuses to determine a Storefront target while its owner cannot be asked', () =>
    Effect.gen(function* blocked() {
      const model = yield* newContentModel();
      const common = yield* model.variantOf();
      const attempt = [
        yield* Effect.flip(model.select({ choice: 'VARIANT', target: shopCz, variantId: common.variantId })),
        yield* Effect.flip(model.select({ choice: 'NONE', target: shopCz })),
      ];
      expect(attempt.map((failure) => Schema.is(ContentUnavailable)(failure) && failure.code)).toEqual([
        'storefront_context_unavailable',
        'storefront_context_unavailable',
      ]);
      expect(yield* model.selectionsOf).toEqual([]);
      expect(yield* feed(model)).toEqual([]);
      expect((yield* model.actions.evidence).outbox).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('asks the Storefront owner before determining, and never before removing', () =>
    Effect.gen(function* verified() {
      const model = yield* newContentModel();
      const common = yield* model.variantOf();
      const asked: unknown[] = [];
      const recording = Layer.succeed(StorefrontContextVerifier, {
        confirm: () => Effect.die('An Action asks through no read'),
        verify: (context, { scope }) =>
          Effect.sync(() => {
            asked.push({ context, scopeTenantId: scope.tenantId });
            return { storefrontApplicationId: STOREFRONT_REGISTRATION, verification: 'ELIGIBLE' as const };
          }),
      });
      const ineligible = yield* Effect.flip(
        model.select({
          choice: 'VARIANT',
          target: shopCz,
          variantId: common.variantId,
          verifier: storefrontAnswers('NOT_ELIGIBLE'),
        }),
      );
      expect(Schema.is(ContentSelectionRejected)(ineligible) && ineligible.code).toBe('storefront_not_eligible');

      const refused = yield* Effect.flip(
        model.select({
          choice: 'NONE',
          target: shopCz,
          verifier: storefrontAnswers('NOT_PERMITTED'),
        }),
      );
      expect(Schema.is(ContentContextForbidden)(refused) && refused.code).toBe('content_context_forbidden');
      // The same refusal whatever the request names: a stale version tells a refused requester nothing.
      const stale = yield* Effect.flip(
        model.select({
          choice: 'NONE',
          expectedVersion: 7,
          target: shopCz,
          verifier: storefrontAnswers('NOT_PERMITTED'),
        }),
      );
      expect(Schema.is(ContentContextForbidden)(stale) && stale.code).toBe('content_context_forbidden');
      expect(yield* model.selectionsOf).toEqual([]);

      yield* model.select({ choice: 'VARIANT', target: shopCz, variantId: common.variantId, verifier: recording });
      expect(asked).toEqual([
        {
          context: {
            channel: 'B2C',
            storefrontAppId: StorefrontApplicationIdSchema.make('shop-cz'),
            tenantId: model.tenantId,
          },
          scopeTenantId: model.tenantId,
        },
      ]);

      // A retired Storefront's determination can still be removed.
      expect(
        yield* model.select({ choice: 'UNSET', expectedVersion: 1, target: shopCz, verifier: unreachableVerifier }),
      ).toEqual({ changePosition: 2, version: 2 });
      expect(yield* model.selectionsOf).toEqual([
        expect.objectContaining({
          choice: 'UNSET',
          storefrontAppId: StorefrontApplicationIdSchema.make('shop-cz'),
          version: 2,
        }),
      ]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('holds no determination locked while the owner is asked, and sees what changed meanwhile', () =>
    Effect.gen(function* recheck() {
      const model = yield* newContentModel();
      const common = yield* model.variantOf();
      yield* model.select({
        choice: 'VARIANT',
        target: shopCz,
        variantId: common.variantId,
        verifier: storefrontAnswers('ELIGIBLE'),
      });
      // While the owner is asked, another writer removes the determination.
      const services = yield* Effect.context<SecureRandom.SecureRandom>();
      const removal = model
        .select({ choice: 'UNSET', expectedVersion: 1, target: shopCz, verifier: unreachableVerifier })
        .pipe(Effect.provide(services));
      const interrupted = Layer.succeed(StorefrontContextVerifier, {
        confirm: () => Effect.die('An Action asks through no read'),
        verify: () =>
          removal.pipe(
            Effect.orDie,
            Effect.as({ storefrontApplicationId: STOREFRONT_REGISTRATION, verification: 'ELIGIBLE' as const }),
          ),
      });

      const late = yield* Effect.flip(
        model.select({ choice: 'NONE', expectedVersion: 1, target: shopCz, verifier: interrupted }),
      );

      expect(Schema.is(StaleVersion)(late)).toBe(true);
      expect(yield* model.selectionsOf).toEqual([expect.objectContaining({ choice: 'UNSET', version: 2 })]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
