import { ReadHandlerNotFound } from '@app/core-runtime';
import { ExternalHostSchema } from '@app/content-contracts/external-url';
import type { ContentScope } from '@app/content-contracts/scope';
import { subjectKeyOf } from '@app/content-contracts/subject';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { sql } from 'drizzle-orm';
import { DateTime, Deferred, Effect, Fiber, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { changeSelectionAction } from '../../src/actions/change-selection.action.ts';
import { createContentAction } from '../../src/actions/create-content.action.ts';
import { renameContentAction } from '../../src/actions/rename-content.action.ts';
import { contentExternalDomainsRead } from '../../src/api/content-external-domains.read.ts';
import { contentHistoryRead } from '../../src/api/content-history.read.ts';
import { contentManagementDetailRead } from '../../src/api/content-management-detail.read.ts';
import { contentManagementListRead } from '../../src/api/content-management-list.read.ts';
import { contentSelectionListRead } from '../../src/api/content-selection-list.read.ts';
import { contentVariants, useSelections } from '../../src/database/schema.ts';
import { externalDomainDecisionService } from '../../src/services/external-domain-decision.service.ts';
import { makeContentActions } from '../support/actions.fixture.ts';
import { contentModel, storefrontAnswers } from '../support/model.fixture.ts';
import { makeContentDatabase, nativeServices, nextId } from '../support/persistence.fixture.ts';

/*
 * The editorial management reads through Core's read runtime over native PostgreSQL as the runtime role. The access
 * gate is scripted to allow: their permissions are proved over HTTP with real SpiceDB.
 */

const newModel = Effect.fnUntraced(function* newModel() {
  return contentModel(yield* makeContentActions(), yield* makeContentDatabase());
});

type Model = Effect.Success<ReturnType<typeof newModel>>;
type OwnerTransaction = Parameters<Parameters<Model['database']['inOwnerTransaction']>[0]>[0];

/**
 * Answers `read` while a write commits between its statements: the writer holds `table`, the read waits for it with
 * what it already looked at, and only then the writer writes and commits.
 */
const readAcrossWrite = Effect.fn('ContentTest.readAcrossWrite')(function* readAcrossWrite<
  Answer,
  Failure,
  Requirements,
  Written,
  WriteFailure,
>(
  model: Model,
  table: string,
  write: (raw: OwnerTransaction) => Effect.Effect<Written, WriteFailure>,
  read: Effect.Effect<Answer, Failure, Requirements>,
) {
  const locked = yield* Deferred.make<true>();
  const release = yield* Deferred.make<true>();
  const writer = yield* Effect.forkScoped(
    model.database.inOwnerTransaction((raw) =>
      Effect.gen(function* concurrentWrite() {
        yield* raw.execute(sql`lock table ${sql.raw(table)} in access exclusive mode`);
        yield* Deferred.succeed(locked, true);
        yield* Deferred.await(release);
        yield* write(raw);
      }),
    ),
  );
  yield* Deferred.await(locked);
  const reading = yield* Effect.forkScoped(read);
  yield* model.database.blockedOn(table);
  yield* Deferred.succeed(release, true);
  yield* Fiber.join(writer);
  return yield* Fiber.join(reading);
});

/** Every feed-visible write moves the Tenant's change position, and its history names that position. */
const nextPosition = (raw: OwnerTransaction, tenantId: string) =>
  raw.execute(sql`update content.change_position set position = position + 1 where tenant_id = ${tenantId}`);
const currentPosition = (tenantId: string) =>
  sql`(select position from content.change_position where tenant_id = ${tenantId})`;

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

it.layer(nativeServices, { excludeTestServices: true })('Content management list on native PostgreSQL', (suite) => {
  suite.effect('pages every Content of the Tenant once in a stable order, and none of another Tenant', () =>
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
    }),
  );

  suite.effect('states in an overview what the detail, the head revision and the history of each page show', () =>
    Effect.gen(function* overview() {
      const model = yield* newModel();
      const czech = yield* model.publishedVariant();
      yield* model.select({ choice: 'VARIANT', variantId: czech.variantId });
      const german = yield* model.variantOf({ contentId: czech.contentId, language: 'de' });
      yield* model.save(german, 'Entwurf');
      const empty = yield* createPage(model, 'Without a text');
      const other = yield* newModel();
      yield* other.publishedVariant();

      const plain = yield* listPage(model, 100);
      const { contents } = yield* model.actions.read(contentManagementListRead, { overview: true });

      expect(plain.contents.some((content) => 'overview' in content)).toBe(false);
      expect(contents.map(({ contentId }) => contentId)).toEqual([czech.contentId, empty.contentId].toSorted());
      const shown = contents.find(({ contentId }) => contentId === czech.contentId);
      const detailed = yield* model.actions.read(contentManagementDetailRead, { contentId: czech.contentId });
      const history = yield* model.actions.read(contentHistoryRead, { contentId: czech.contentId });
      expect(shown?.overview?.selections).toEqual(detailed.selections);
      expect(shown?.overview?.variants.map(({ title: _title, ...variant }) => variant)).toEqual(detailed.variants);
      expect(shown?.overview?.variants.find(({ variantId }) => variantId === german.variantId)?.title).toBe('Entwurf');
      const changedAt = DateTime.toEpochMillis(shown?.overview?.lastChangedAt ?? DateTime.makeUnsafe(0));
      expect(history.events.length).toBeGreaterThan(0);
      expect(history.events.every(({ recordedAt }) => DateTime.toEpochMillis(recordedAt) <= changedAt)).toBe(true);
      const untouched = contents.find(({ contentId }) => contentId === empty.contentId);
      expect(untouched?.overview).toEqual({ lastChangedAt: untouched?.createdAt, selections: [], variants: [] });
    }),
  );

  suite.effect('skips and repeats no existing Content when Content is created and renamed between two pages', () =>
    Effect.gen(function* writtenBetweenPages() {
      const model = yield* newModel();
      const existing = yield* Effect.forEach(['M1', 'M2', 'M3', 'M4'], (name) => createPage(model, name), {
        concurrency: 1,
      });
      const first = yield* listPage(model, 2);
      const listedFirst = first.contents.map(({ contentId }) => contentId);
      // One listed Content moves to the end of any order by name, and the unlisted ones to its beginning.
      yield* Effect.forEach(
        existing,
        ({ contentId }, index) =>
          model.actions.run(renameContentAction, {
            contentId,
            expectedVersion: 1,
            internalName: listedFirst.includes(contentId) ? `Z${index}` : `A${index}`,
          }),
        { concurrency: 1 },
      );
      const added = yield* createPage(model, 'Added between pages');

      const rest = yield* listPage(model, 100, first.nextAfterContentId);

      const listed = [...listedFirst, ...rest.contents.map(({ contentId }) => contentId)];
      // A Content created behind the cursor is not seen by this walk: ids are random.
      expect(listed.filter((contentId) => contentId !== added.contentId).toSorted()).toEqual(
        existing.map(({ contentId }) => contentId).toSorted(),
      );
      expect(new Set(listed).size).toBe(listed.length);
    }),
  );
});

const detail = (model: Model, contentId: string) => model.actions.read(contentManagementDetailRead, { contentId });

const pagingScenario = Effect.gen(function* paging() {
  const model = yield* newModel();
  const czech = yield* model.variantOf();
  const { contentId } = czech;
  const variantIds = [czech.variantId, ...(yield* Effect.forEach(Array.from({ length: 100 }), () => nextId))];
  const selectionIds = yield* Effect.forEach(Array.from({ length: 101 }), () => nextId);
  yield* model.database.inTenant(model.tenantId, (transaction) =>
    Effect.gen(function* manyRows() {
      const { tenantId } = model;
      yield* transaction.insert(contentVariants).values(
        variantIds.slice(1).map((id, index) => ({
          contentId,
          id,
          language: `cs-x-v${index}`,
          scopeKind: 'TENANT',
          tenantId,
        })),
      );
      yield* transaction.insert(useSelections).values(
        selectionIds.map((id, index) => ({
          choice: 'VARIANT',
          id,
          language: 'cs',
          targetKind: 'TENANT',
          tenantId,
          useKey: `use-${index}`,
          variantId: czech.variantId,
        })),
      );
    }),
  );

  const first = yield* detail(model, contentId);
  const added = yield* model.variantOf({ contentId, language: 'de' });
  const rest = yield* model.actions.read(contentManagementDetailRead, {
    afterSelectionId: first.nextAfterSelectionId ?? '',
    afterVariantId: first.nextAfterVariantId ?? '',
    contentId,
  });

  expect([first.variants.length, first.selections.length]).toEqual([100, 100]);
  const variants = [...first.variants, ...rest.variants].map(({ variantId }) => variantId);
  expect(variants.filter((variantId) => variantId !== added.variantId)).toEqual(variantIds.toSorted());
  expect([...first.selections, ...rest.selections].map(({ selectionId }) => selectionId)).toEqual(
    selectionIds.toSorted(),
  );
  expect(Object.keys(rest)).not.toContain('nextAfterVariantId');
  expect(Object.keys(rest)).not.toContain('nextAfterSelectionId');
});

it.layer(nativeServices, { excludeTestServices: true })('Content management detail on native PostgreSQL', (suite) => {
  suite.effect('shows the variants with their states and versions and the uses that determine them now', () =>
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
    }),
  );

  suite.effect(
    'pages more variants and determinations than one page once each, also while a variant is added',
    () => pagingScenario,
  );

  suite.effect('answers from one moment when a withdrawal and a selection commit while it reads', () =>
    Effect.gen(function* oneMoment() {
      const model = yield* newModel();
      const { contentId, variantId } = yield* model.publishedVariant();
      yield* model.select({ choice: 'VARIANT', variantId });
      const { tenantId } = model;

      const shown = yield* readAcrossWrite(
        model,
        'content.use_selection',
        (raw) =>
          Effect.gen(function* withdrawAndChange() {
            yield* raw.execute(sql`update content.content_variant set publication_state = 'WITHDRAWN',
              published_revision_id = null, publication_version = 2 where tenant_id = ${tenantId} and id = ${variantId}`);
            yield* raw.execute(sql`update content.use_selection set version = 2 where tenant_id = ${tenantId}`);
            yield* nextPosition(raw, tenantId);
          }),
        detail(model, contentId),
      );

      // The variants were read before the write; the answer still shows the moment of the determinations.
      expect(shown.variants.map(({ publication }) => publication)).toEqual([{ state: 'WITHDRAWN', version: 2 }]);
      expect(shown.selections.map(({ version }) => version)).toEqual([2]);
    }),
  );

  suite.effect('answers a missing Content exactly like one of another Tenant', () =>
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
    }),
  );
});

const shop = (storefrontAppId: string): ContentScope => ({
  channel: 'B2C',
  kind: 'STOREFRONT',
  storefrontAppId: StorefrontApplicationIdSchema.make(storefrontAppId),
});

it.layer(nativeServices, { excludeTestServices: true })('Content selection list on native PostgreSQL', (suite) => {
  suite.effect('shows every determination, also removed or emptied ones, with its version and its history', () =>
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
    }),
  );

  suite.effect('answers determinations and history from one moment when a selection commits while it reads', () =>
    Effect.gen(function* oneMoment() {
      const model = yield* newModel();
      const { variantId } = yield* model.publishedVariant();
      yield* model.select({ choice: 'VARIANT', variantId });
      const { tenantId } = model;
      const { principalId } = model.actions;

      const listed = yield* readAcrossWrite(
        model,
        'content.selection_event',
        (raw) =>
          Effect.gen(function* removeSelection() {
            yield* raw.execute(sql`update content.use_selection set choice = 'NONE', variant_id = null, version = 2
              where tenant_id = ${tenantId}`);
            yield* nextPosition(raw, tenantId);
            yield* raw.execute(sql`insert into content.content_change
              (tenant_id, position, kind, use_key, subject_key, language, target_kind)
              values (${tenantId}, ${currentPosition(tenantId)}, 'SELECTION_CHANGED', 'about-us', '', 'cs', 'TENANT')`);
            yield* raw.execute(sql`insert into content.selection_event (tenant_id, change_position, language, new_choice,
              previous_choice, previous_variant_id, principal_id, target_kind, use_key)
              values (${tenantId}, ${currentPosition(tenantId)}, 'cs', 'NONE', 'VARIANT', ${variantId}, ${principalId},
                'TENANT', 'about-us')`);
          }),
        model.actions.read(contentSelectionListRead, {}),
      );

      expect(listed.selections.map(({ choice, version }) => [choice, version])).toEqual([['NONE', 2]]);
      expect(listed.events.map(({ next }) => next.choice)).toEqual(['VARIANT', 'NONE']);
    }),
  );

  suite.effect('states the subject of a use and narrows to one Storefront target exactly', () =>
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
          .pipe(Effect.provideContext(storefrontAnswers('ELIGIBLE')));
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
    }),
  );
});

/** One decision as the external-domain Action records it, through the one writer of hosts. */
const decideHost = (model: Model, host: string, allowed: boolean) =>
  model.database.inTenant(model.tenantId, (transaction) =>
    Effect.gen(function* decide() {
      const writer = yield* externalDomainDecisionService(transaction);
      const named = ExternalHostSchema.make(host);
      const current = yield* writer.lockHost(named);
      yield* writer.recordDecision({ allowed, current, host: named, principalId: model.actions.principalId });
    }),
  );

it.layer(nativeServices, { excludeTestServices: true })('Content external domains on native PostgreSQL', (suite) => {
  suite.effect('shows every decided host with its version and the history of decisions, of this Tenant only', () =>
    Effect.gen(function* domains() {
      const model = yield* newModel();
      const other = yield* newModel();
      yield* decideHost(other, 'foreign.example', true);
      yield* decideHost(model, 'zeta.example', true);
      yield* decideHost(model, 'alpha.example', true);
      yield* decideHost(model, 'zeta.example', false);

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
    }),
  );

  suite.effect('answers hosts and decisions from one moment when a decision commits while it reads', () =>
    Effect.gen(function* oneMoment() {
      const model = yield* newModel();
      yield* decideHost(model, 'zeta.example', true);
      const { tenantId } = model;
      const { principalId } = model.actions;

      const shown = yield* readAcrossWrite(
        model,
        'content.external_host_event',
        (raw) =>
          Effect.gen(function* refuseHost() {
            yield* raw.execute(
              sql`update content.external_host set allowed = false, version = 2 where tenant_id = ${tenantId}`,
            );
            yield* nextPosition(raw, tenantId);
            yield* raw.execute(sql`insert into content.content_change (tenant_id, position, kind, host)
              values (${tenantId}, ${currentPosition(tenantId)}, 'EXTERNAL_DOMAIN_CHANGED', 'zeta.example')`);
            yield* raw.execute(sql`insert into content.external_host_event
              (tenant_id, change_position, host, allowed, principal_id)
              values (${tenantId}, ${currentPosition(tenantId)}, 'zeta.example', false, ${principalId})`);
          }),
        model.actions.read(contentExternalDomainsRead, {}),
      );

      expect(shown.domains).toEqual([{ allowed: false, host: 'zeta.example', version: 2 }]);
      expect(shown.events.map(({ allowed }) => allowed)).toEqual([true, false]);
    }),
  );
});
