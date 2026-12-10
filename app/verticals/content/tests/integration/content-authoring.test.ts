import { and, asc, eq } from 'drizzle-orm';
import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CONTENT_VARIANT_LIMIT } from '@app/content-contracts/content';

import { contentVariants, contents } from '../../src/database/schema.ts';
import {
  ContentKindNotAllowed,
  ContentRecordNotFound,
  ForeignTenantReference,
  StaleVersion,
  VariantAlreadyExists,
  VariantLimitReached,
} from '../../shared/content-errors.ts';
import { createContentAction } from '../../src/actions/create-content.action.ts';
import { createVariantAction } from '../../src/actions/create-variant.action.ts';
import { renameContentAction } from '../../src/actions/rename-content.action.ts';
import { auditsWithOutcome, makeContentActions } from '../support/actions.fixture.ts';
import { makeContentDatabase, nativeServices, nextId } from '../support/persistence.fixture.ts';

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const setup = Effect.fn('ContentAuthoringTest.setup')(function* authoringSetup() {
  const actions = yield* makeContentActions();
  const database = yield* makeContentDatabase();
  const contentsOf = () =>
    database.inTenant(actions.tenantId, (transaction) =>
      transaction
        .select()
        .from(contents)
        .where(eq(contents.tenantId, actions.tenantId))
        .orderBy(asc(contents.createdAt), asc(contents.id)),
    );
  const contentOf = (contentId: string) =>
    contentsOf().pipe(Effect.map((rows) => rows.find((row) => row.id === contentId)));
  const variantsOf = (contentId: string) =>
    database.inTenant(actions.tenantId, (transaction) =>
      transaction
        .select()
        .from(contentVariants)
        .where(and(eq(contentVariants.tenantId, actions.tenantId), eq(contentVariants.contentId, contentId))),
    );
  const page = (internalName = 'About us') => actions.run(createContentAction, { internalName, kind: 'PAGE' });
  /** Variants written directly, for a Content that is already full or nearly so. */
  const seedVariants = (contentId: string, count: number) =>
    database.inTenant(actions.tenantId, (transaction) =>
      transaction.insert(contentVariants).values(
        Array.from({ length: count }, (_, index) => ({
          contentId,
          language: `cs-x-s${index}`,
          scopeKind: 'TENANT',
          tenantId: actions.tenantId,
        })),
      ),
    );
  return { actions, contentOf, contentsOf, page, seedVariants, variantsOf };
});

const productSubject = (tenantId: string, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType: 'commerce.catalog.product' as const,
  tenantId,
});

describe('Content authoring Actions on native PostgreSQL', () => {
  it.live('1450-S01 keeps two pages of the same name apart, and a rename changes only the renamed one', () =>
    Effect.gen(function* identity() {
      const { actions, contentOf, page } = yield* setup();
      const first = yield* page();
      const second = yield* page();
      expect(first.contentId).not.toBe(second.contentId);
      const before = yield* contentOf(second.contentId);

      const renamed = yield* actions.run(renameContentAction, {
        contentId: first.contentId,
        expectedVersion: first.version,
        internalName: 'Our story',
      });

      expect(renamed).toEqual({ contentId: first.contentId, version: 2 });
      expect(yield* contentOf(first.contentId)).toMatchObject({ internalName: 'Our story', kind: 'PAGE', version: 2 });
      expect(yield* contentOf(second.contentId)).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('replays a retried create and rename instead of acting twice', () =>
    Effect.gen(function* retry() {
      const { actions, contentOf, contentsOf, variantsOf } = yield* setup();
      const createKey = yield* nextId;
      const payload = { internalName: 'About us', kind: 'PAGE' } as const;
      const created = yield* actions.run(createContentAction, payload, createKey);
      expect(yield* actions.run(createContentAction, payload, createKey)).toEqual(created);
      expect(yield* contentsOf()).toHaveLength(1);

      const renameKey = yield* nextId;
      const rename = { contentId: created.contentId, expectedVersion: 1, internalName: 'Our story' };
      const renamed = yield* actions.run(renameContentAction, rename, renameKey);
      expect(yield* actions.run(renameContentAction, rename, renameKey)).toEqual(renamed);
      expect((yield* contentOf(created.contentId))?.version).toBe(2);

      const variantKey = yield* nextId;
      const variant = { contentId: created.contentId, language: 'cs', scope: { kind: 'TENANT' } } as const;
      const first = yield* actions.run(createVariantAction, variant, variantKey);
      expect(yield* actions.run(createVariantAction, variant, variantKey)).toEqual(first);
      expect(yield* variantsOf(created.contentId)).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('refuses a rename over a changed or unknown Content and records the stale attempt', () =>
    Effect.gen(function* stale() {
      const { actions, contentOf, page } = yield* setup();
      const created = yield* page();
      yield* actions.run(renameContentAction, {
        contentId: created.contentId,
        expectedVersion: 1,
        internalName: 'Our story',
      });

      const failure = yield* Effect.flip(
        actions.run(renameContentAction, {
          contentId: created.contentId,
          expectedVersion: 1,
          internalName: 'Overwritten',
        }),
      );
      expect(Schema.is(StaleVersion)(failure)).toBe(true);
      expect((yield* contentOf(created.contentId))?.internalName).toBe('Our story');
      // The refused attempt commits, so the audit trail says what was refused without saying any text.
      const { audits } = yield* actions.evidence;
      const refused = auditsWithOutcome(audits, 'STALE');
      expect(refused.map(({ evidenceJson }) => evidenceJson)).toEqual([
        expect.objectContaining({ contentId: created.contentId, outcome: 'STALE', version: 2 }),
      ]);
      expect(encodeJson(audits)).not.toContain('Overwritten');

      const missing = yield* Effect.flip(
        actions.run(renameContentAction, {
          contentId: yield* nextId,
          expectedVersion: 1,
          internalName: 'Nothing',
        }),
      );
      expect(Schema.is(ContentRecordNotFound)(missing)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('binds marketing copy to one subject of its own Tenant and every other kind to none', () =>
    Effect.gen(function* subjects() {
      const { actions, contentOf, contentsOf } = yield* setup();
      const productId = yield* nextId;
      const subject = productSubject(actions.tenantId, productId);
      const copy = yield* actions.run(createContentAction, {
        internalName: 'Product story',
        kind: 'MARKETING_COPY',
        subject,
      });
      expect(yield* contentOf(copy.contentId)).toMatchObject({
        subject,
        subjectKey: `commerce.catalog.product|${productId}`,
      });

      const refusalOf = (payload: typeof createContentAction.descriptor.payloadSchema.Encoded) =>
        Effect.flip(actions.run(createContentAction, payload));
      const without = yield* refusalOf({ internalName: 'No subject', kind: 'MARKETING_COPY' });
      const extra = yield* refusalOf({ internalName: 'Extra subject', kind: 'PAGE', subject });
      const foreign = yield* refusalOf({
        internalName: 'Foreign product',
        kind: 'MARKETING_COPY',
        subject: productSubject(yield* nextId, productId),
      });
      expect([without, extra].map((failure) => Schema.is(ContentKindNotAllowed)(failure) && failure.code)).toEqual([
        'subject_required_for_kind',
        'subject_not_allowed_for_kind',
      ]);
      expect(Schema.is(ForeignTenantReference)(foreign)).toBe(true);
      expect(yield* contentsOf()).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('creates one variant per actual language and exact scope', () =>
    Effect.gen(function* variants() {
      const { actions, page, variantsOf } = yield* setup();
      const { contentId } = yield* page();
      const create = (language: string, scope: typeof createVariantAction.descriptor.payloadSchema.Encoded.scope) =>
        actions.run(createVariantAction, { contentId, language, scope });
      const common = yield* create('cs', { kind: 'TENANT' });
      expect(common).toEqual({ contentId, publicationVersion: 0, variantId: common.variantId });
      yield* create('de', { kind: 'TENANT' });
      yield* create('cs', { channel: 'B2C', kind: 'CHANNEL' });
      yield* create('cs', { channel: 'B2B', kind: 'CHANNEL' });
      yield* create('cs', { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' });
      yield* create('cs', { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop-sk' });

      const duplicates = [
        yield* Effect.flip(create('cs', { kind: 'TENANT' })),
        yield* Effect.flip(create('cs', { channel: 'B2C', kind: 'CHANNEL' })),
        yield* Effect.flip(create('cs', { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' })),
      ];
      expect(duplicates.map((failure) => Schema.is(VariantAlreadyExists)(failure))).toEqual([true, true, true]);
      const stored = yield* variantsOf(contentId);
      expect(stored).toHaveLength(6);
      expect(stored.every(({ publicationState }) => publicationState === 'NEVER_PUBLISHED')).toBe(true);
      expect(Option.fromNullishOr(stored.find(({ headRevisionId }) => headRevisionId !== null))).toEqual(Option.none());

      const missing = yield* Effect.flip(
        actions.run(createVariantAction, { contentId: yield* nextId, language: 'cs', scope: { kind: 'TENANT' } }),
      );
      expect(Schema.is(ContentRecordNotFound)(missing)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('holds a Content at its most variants, also when two are created at once', () =>
    Effect.gen(function* limit() {
      const { actions, page, seedVariants, variantsOf } = yield* setup();
      const { contentId } = yield* page();
      const other = yield* page();
      yield* seedVariants(contentId, CONTENT_VARIANT_LIMIT - 1);
      const create = (language: string, of = contentId) =>
        actions.run(createVariantAction, { contentId: of, language, scope: { kind: 'TENANT' } });

      const atOnce = yield* Effect.forEach(['de', 'en'], (language) => Effect.result(create(language)), {
        concurrency: 2,
      });

      expect(atOnce.filter(Result.isSuccess)).toHaveLength(1);
      expect(atOnce.filter(Result.isFailure).map(({ failure }) => Schema.is(VariantLimitReached)(failure))).toEqual([
        true,
      ]);
      expect(Schema.is(VariantLimitReached)(yield* Effect.flip(create('sk')))).toBe(true);
      // Naming a variant the full Content already holds is that conflict, not the limit.
      const added = atOnce[0] !== undefined && Result.isSuccess(atOnce[0]) ? 'de' : 'en';
      expect(Schema.is(VariantAlreadyExists)(yield* Effect.flip(create(added)))).toBe(true);
      expect(yield* variantsOf(contentId)).toHaveLength(CONTENT_VARIANT_LIMIT);
      // The bound is per Content.
      yield* create('sk', other.contentId);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
