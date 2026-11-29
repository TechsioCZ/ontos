import { ReadHandlerNotFound } from '@app/core-runtime';
import type { ContentScope } from '@app/content-contracts/scope';
import { subjectKeyOf } from '@app/content-contracts/subject';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { changeSelectionAction } from '../../src/actions/change-selection.action.ts';
import { createContentAction } from '../../src/actions/create-content.action.ts';
import { renameContentAction } from '../../src/actions/rename-content.action.ts';
import { contentExternalDomainsRead } from '../../src/api/content-external-domains.read.ts';
import { contentManagementDetailRead } from '../../src/api/content-management-detail.read.ts';
import { contentManagementListRead } from '../../src/api/content-management-list.read.ts';
import { contentSelectionListRead } from '../../src/api/content-selection-list.read.ts';
import { externalHostEvents, externalHosts } from '../../src/database/schema.ts';
import { contentChangeFeed } from '../../src/services/content-change-feed.service.ts';
import { makeContentActions } from '../support/actions.fixture.ts';
import { contentModel, storefrontAnswers } from '../support/model.fixture.ts';
import { makeContentDatabase, nativeServices } from '../support/persistence.fixture.ts';

/*
 * The editorial management reads through Core's read runtime over native PostgreSQL as the runtime role. The access
 * gate is scripted to allow: their permissions are proved over HTTP with real SpiceDB.
 */

const newModel = Effect.fnUntraced(function* newModel() {
  return contentModel(yield* makeContentActions(), yield* makeContentDatabase());
});

type Model = Effect.Success<ReturnType<typeof newModel>>;

const createPage = (model: Model, internalName: string) =>
  model.actions.run(createContentAction, { internalName, kind: 'PAGE' });

const listPage = (model: Model, limit: number, afterContentId?: string) =>
  model.actions.read(contentManagementListRead, afterContentId === undefined ? { limit } : { afterContentId, limit });

/** Follows `nextAfterContentId` until the list ends. */
const wholeList = Effect.fn('ContentTest.wholeList')(function* wholeList(model: Model, limit: number) {
  const pages = [];
  let after: string | undefined;
  do {
    const page: Effect.Success<ReturnType<typeof listPage>> = yield* listPage(model, limit, after);
    pages.push(page);
    after = page.nextAfterContentId;
  } while (after !== undefined);
  return pages;
});

describe('Content management list on native PostgreSQL', () => {
  it.live('pages every Content of the Tenant once in a stable order, and none of another Tenant', () =>
    Effect.gen(function* list() {
      const model = yield* newModel();
      const other = yield* newModel();
      const created = yield* Effect.forEach(['One', 'Two', 'Three'], (name) => createPage(model, name), {
        concurrency: 1,
      });
      yield* createPage(other, 'Foreign');
      const subject = {
        moduleId: 'commerce.catalog',
        resourceId: randomUUID(),
        resourceType: 'commerce.catalog.product',
        tenantId: model.tenantId,
      } as const;
      const marketing = yield* model.actions.run(createContentAction, {
        internalName: 'Selling copy',
        kind: 'MARKETING_COPY',
        subject,
      });
      yield* model.actions.run(renameContentAction, {
        contentId: created[0]?.contentId ?? '',
        expectedVersion: 1,
        internalName: 'Renamed',
      });

      const pages = yield* wholeList(model, 3);

      expect(pages.map(({ contents }) => contents.length)).toEqual([3, 1]);
      const listed = pages.flatMap(({ contents }) => contents);
      const ids = [...created, marketing].map(({ contentId }) => contentId).toSorted();
      expect(listed.map(({ contentId }) => contentId)).toEqual(ids);
      expect(listed.find(({ contentId }) => contentId === marketing.contentId)).toMatchObject({
        internalName: 'Selling copy',
        kind: 'MARKETING_COPY',
        subject,
        version: 1,
      });
      expect(listed.find(({ contentId }) => contentId === created[0]?.contentId)).toMatchObject({
        internalName: 'Renamed',
        version: 2,
      });
      expect(listed.every((content) => !('subject' in content) || content.kind === 'MARKETING_COPY')).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

const detail = (model: Model, contentId: string) => model.actions.read(contentManagementDetailRead, { contentId });

describe('Content management detail on native PostgreSQL', () => {
  it.live('shows the variants with their states and versions and the uses that determine them now', () =>
    Effect.gen(function* oneContent() {
      const model = yield* newModel();
      const czech = yield* model.publishedVariant();
      const german = yield* model.variantOf({ contentId: czech.contentId, language: 'de' });
      const elsewhere = yield* model.publishedVariant();
      yield* model.select({ choice: 'VARIANT', variantId: czech.variantId });
      yield* model.select({ choice: 'VARIANT', useKey: 'delivery', variantId: czech.variantId });
      yield* model.select({ choice: 'NONE', expectedVersion: 1, useKey: 'delivery' });
      yield* model.select({ choice: 'VARIANT', useKey: 'terms', variantId: elsewhere.variantId });
      const draft = yield* model.save(german, 'Entwurf');

      const shown = yield* detail(model, czech.contentId);

      expect(shown).toMatchObject({ contentId: czech.contentId, kind: 'PAGE', version: 1 });
      expect(shown.variants.map(({ variantId }) => variantId)).toEqual([czech.variantId, german.variantId].toSorted());
      expect(shown.variants.find(({ variantId }) => variantId === czech.variantId)).toEqual({
        headRevisionId: czech.revisionId,
        language: 'cs',
        publication: { publishedRevisionId: czech.revisionId, state: 'PUBLISHED', version: 1 },
        scope: { kind: 'TENANT' },
        variantId: czech.variantId,
      });
      expect(shown.variants.find(({ variantId }) => variantId === german.variantId)).toEqual({
        headRevisionId: draft.revisionId,
        language: 'de',
        publication: { state: 'NEVER_PUBLISHED', version: 0 },
        scope: { kind: 'TENANT' },
        variantId: german.variantId,
      });
      expect(shown.selections).toEqual([
        {
          language: 'cs',
          selectionId: expect.any(String),
          target: { kind: 'TENANT' },
          use: { useKey: 'about-us' },
          variantId: czech.variantId,
          version: 1,
        },
      ]);
      expect(Object.keys(shown)).not.toContain('nextAfterVariantId');
      // No document or note: the preview is the only read of the text.
      expect(JSON.stringify(shown)).not.toContain('Entwurf');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('answers a missing Content exactly like one of another Tenant', () =>
    Effect.gen(function* chain() {
      const model = yield* newModel();
      const other = yield* newModel();
      const foreign = yield* createPage(other, 'Foreign');

      const failures = yield* Effect.forEach(
        [foreign.contentId, randomUUID()],
        (contentId) => Effect.flip(detail(model, contentId)),
        { concurrency: 1 },
      );

      expect(failures.every((failure) => Schema.is(ReadHandlerNotFound)(failure))).toBe(true);
      expect(new Set(failures.map((failure) => JSON.stringify(failure))).size).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

const shop = (storefrontAppId: string): ContentScope => ({
  channel: 'B2C',
  kind: 'STOREFRONT',
  storefrontAppId: StorefrontApplicationIdSchema.make(storefrontAppId),
});

describe('Content selection list on native PostgreSQL', () => {
  it.live('shows every determination, also removed or emptied ones, with its version and its history', () =>
    Effect.gen(function* selections() {
      const model = yield* newModel();
      const other = yield* newModel();
      const czech = yield* model.publishedVariant();
      const german = yield* model.publishedVariant({ language: 'de' });
      yield* other.select({ choice: 'NONE', useKey: 'foreign' });
      yield* model.select({ choice: 'VARIANT', variantId: czech.variantId });
      yield* model.select({ choice: 'NONE', useKey: 'delivery' });
      yield* model.select({ choice: 'VARIANT', language: 'de', variantId: german.variantId });
      yield* model.select({ choice: 'UNSET', expectedVersion: 1, language: 'de' });
      const channel = { channel: 'B2C', kind: 'CHANNEL' } as const;
      yield* model.select({ choice: 'NONE', target: channel });

      const all = yield* model.actions.read(contentSelectionListRead, {});

      expect(
        all.selections.map(({ choice, language, target, use, variantId, version }) => ({
          choice,
          language,
          target: target.kind,
          useKey: use.useKey,
          variantId,
          version,
        })),
      ).toEqual(
        expect.arrayContaining([
          {
            choice: 'VARIANT',
            language: 'cs',
            target: 'TENANT',
            useKey: 'about-us',
            variantId: czech.variantId,
            version: 1,
          },
          { choice: 'NONE', language: 'cs', target: 'TENANT', useKey: 'delivery', version: 1 },
          { choice: 'UNSET', language: 'de', target: 'TENANT', useKey: 'about-us', version: 2 },
          { choice: 'NONE', language: 'cs', target: 'CHANNEL', useKey: 'about-us', version: 1 },
        ]),
      );
      expect(all.selections).toHaveLength(4);
      expect(all.selections.find(({ choice }) => choice === 'VARIANT')).toMatchObject({
        contentId: czech.contentId,
      });
      expect(all.events.map(({ next, previous }) => [previous.choice, next.choice])).toEqual([
        ['UNSET', 'VARIANT'],
        ['UNSET', 'NONE'],
        ['UNSET', 'VARIANT'],
        ['VARIANT', 'UNSET'],
        ['UNSET', 'NONE'],
      ]);
      expect(all.events[3]).toMatchObject({
        language: 'de',
        previous: { choice: 'VARIANT', contentId: german.contentId, variantId: german.variantId },
        principalId: model.actions.principalId,
        use: { useKey: 'about-us' },
      });
      expect(all.events.map(({ changePosition }) => changePosition)).toEqual(
        all.events.map(({ changePosition }) => changePosition).toSorted((left, right) => left - right),
      );

      const exact = yield* model.actions.read(contentSelectionListRead, {
        language: 'cs',
        target: { kind: 'TENANT' },
        useKey: 'about-us',
      });
      expect(exact.selections.map(({ variantId }) => variantId)).toEqual([czech.variantId]);
      expect(exact.events).toHaveLength(1);

      const first = yield* model.actions.read(contentSelectionListRead, { limit: 2 });
      expect([first.selections.length, first.events.length]).toEqual([2, 2]);
      const rest = yield* model.actions.read(contentSelectionListRead, {
        afterPosition: first.nextAfterPosition ?? 0,
        afterSelectionId: first.nextAfterSelectionId ?? '',
        limit: 100,
      });
      expect([...first.selections, ...rest.selections]).toEqual(all.selections);
      expect([...first.events, ...rest.events]).toEqual(all.events);
      expect(Object.keys(rest)).not.toContain('nextAfterPosition');
      expect(Object.keys(rest)).not.toContain('nextAfterSelectionId');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('states the subject of a use and narrows to one Storefront target exactly', () =>
    Effect.gen(function* subjects() {
      const model = yield* newModel();
      const subject = {
        moduleId: 'commerce.catalog',
        resourceId: randomUUID(),
        resourceType: 'commerce.catalog.product',
        tenantId: model.tenantId,
      } as const;
      const determine = (target: ContentScope, useKey: string) =>
        model.actions
          .run(changeSelectionAction, {
            choice: 'NONE',
            expectedVersion: 0,
            language: 'cs',
            target,
            use: { subject, useKey },
          })
          .pipe(Effect.provide(storefrontAnswers('ELIGIBLE')));
      yield* determine(shop('shop-cz'), 'product-marketing');
      yield* determine(shop('shop-sk'), 'product-marketing');
      yield* model.select({ choice: 'NONE', useKey: 'product-marketing' });

      const listed = yield* model.actions.read(contentSelectionListRead, { target: shop('shop-cz') });

      expect(listed.selections).toEqual([
        {
          choice: 'NONE',
          language: 'cs',
          selectionId: expect.any(String),
          target: shop('shop-cz'),
          use: { subject, useKey: 'product-marketing' },
          version: 1,
        },
      ]);
      expect(listed.events.map(({ target, use }) => ({ target, use }))).toEqual([
        { target: shop('shop-cz'), use: { subject, useKey: 'product-marketing' } },
      ]);

      // A use is its key and its subject: the same key without a subject is another use, named by the empty key.
      const withSubject = yield* model.actions.read(contentSelectionListRead, {
        subjectKey: subjectKeyOf(subject),
        useKey: 'product-marketing',
      });
      expect(withSubject.selections.map(({ use }) => use)).toEqual([
        { subject, useKey: 'product-marketing' },
        { subject, useKey: 'product-marketing' },
      ]);
      expect(withSubject.events).toHaveLength(2);
      const without = yield* model.actions.read(contentSelectionListRead, {
        subjectKey: '',
        useKey: 'product-marketing',
      });
      expect(without.selections.map(({ use }) => use)).toEqual([{ useKey: 'product-marketing' }]);
      expect(without.events).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});

/** What the external-domain Action of a later release writes: the host, its change and its history. */
const decideHost = (model: Model, host: string, allowed: boolean, version: number) =>
  model.database.inTenant(model.tenantId, (transaction) =>
    Effect.gen(function* decide() {
      const { principalId } = model.actions;
      yield* transaction
        .insert(externalHosts)
        .values({ allowed, host, tenantId: model.tenantId, version })
        .onConflictDoUpdate({ set: { allowed, version }, target: [externalHosts.tenantId, externalHosts.host] });
      const changePosition = yield* contentChangeFeed(transaction).record({ host, kind: 'EXTERNAL_DOMAIN_CHANGED' });
      yield* transaction
        .insert(externalHostEvents)
        .values({ allowed, changePosition, host, principalId, tenantId: model.tenantId });
    }),
  );

describe('Content external domains on native PostgreSQL', () => {
  it.live('shows every decided host with its version and the history of decisions, of this Tenant only', () =>
    Effect.gen(function* domains() {
      const model = yield* newModel();
      const other = yield* newModel();
      yield* decideHost(other, 'foreign.example', true, 1);
      yield* decideHost(model, 'zeta.example', true, 1);
      yield* decideHost(model, 'alpha.example', true, 1);
      yield* decideHost(model, 'zeta.example', false, 2);

      const all = yield* model.actions.read(contentExternalDomainsRead, {});

      expect(all.domains).toEqual([
        { allowed: true, host: 'alpha.example', version: 1 },
        { allowed: false, host: 'zeta.example', version: 2 },
      ]);
      expect(all.events.map(({ allowed, host }) => [host, allowed])).toEqual([
        ['zeta.example', true],
        ['alpha.example', true],
        ['zeta.example', false],
      ]);
      expect(all.events[0]).toMatchObject({ principalId: model.actions.principalId });

      const first = yield* model.actions.read(contentExternalDomainsRead, { limit: 1 });
      expect(first.nextAfterHost).toBe('alpha.example');
      const rest = yield* model.actions.read(contentExternalDomainsRead, {
        afterHost: first.nextAfterHost ?? '',
        afterPosition: first.nextAfterPosition ?? 0,
      });
      expect([...first.domains, ...rest.domains]).toEqual(all.domains);
      expect([...first.events, ...rest.events]).toEqual(all.events);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
