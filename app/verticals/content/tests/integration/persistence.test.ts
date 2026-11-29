import { CONTENT_DOCUMENT_FORMAT_VERSION } from '@app/content-contracts/document';
import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect, Result } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { contentRevisions, contentVariants, contents, useSelections } from '../../src/database/schema.ts';
import {
  makeContentDatabase,
  nativeServices,
  nextId,
  principalId,
  seedTenant,
  sqlStateOf,
} from '../support/persistence.fixture.ts';

const BUSINESS_TABLES = [
  'content',
  'content_variant',
  'content_revision',
  'publication_event',
  'use_selection',
  'selection_event',
  'external_host',
  'external_host_event',
  'change_position',
  'content_change',
] as const;

const APPEND_ONLY_TABLES = [
  'content_revision',
  'publication_event',
  'selection_event',
  'external_host_event',
  'content_change',
] as const;

const table = (name: string) => sql`${sql.identifier('content')}.${sql.identifier(name)}`;

const refusalOf = <Value, Failure, Requirements>(program: Effect.Effect<Value, Failure, Requirements>) =>
  program.pipe(Effect.result, Effect.map(Result.match({ onFailure: sqlStateOf, onSuccess: () => 'accepted' })));

describe('Content persistence on native PostgreSQL', () => {
  it.live('shows and accepts rows only inside their own Tenant scope', () =>
    Effect.gen(function* isolation() {
      const database = yield* makeContentDatabase();
      const own = yield* seedTenant(database);
      const foreign = yield* nextId;
      yield* Effect.forEach(
        BUSINESS_TABLES,
        (name) =>
          Effect.gen(function* oneTable() {
            const read = sql`select 1 from ${table(name)} where tenant_id = ${own.tenantId}`;
            expect((yield* database.runtimeStatement(own.tenantId, read)).length, name).toBeGreaterThan(0);
            expect(yield* database.runtimeStatement(foreign, read), name).toEqual([]);
            expect(yield* database.unscopedStatement(read), name).toEqual([]);
          }),
        { concurrency: 1, discard: true },
      );
      const forged = sql`insert into ${table('content')} (tenant_id, id, kind, internal_name, created_by_principal_id)
        values (${own.tenantId}, ${yield* nextId}, 'PAGE', 'forged', ${principalId})`;
      expect(yield* refusalOf(database.runtimeStatement(foreign, forged))).toBe('42501');
      expect(yield* refusalOf(database.unscopedStatement(forged))).toBe('42501');
      expect(
        yield* database.runtimeStatement(
          foreign,
          sql`update ${table('content')} set internal_name = 'taken over' where id = ${own.contentId} returning id`,
        ),
      ).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('keeps revisions and history append-only, for the runtime role and for the table owner', () =>
    Effect.gen(function* appendOnly() {
      const database = yield* makeContentDatabase();
      const own = yield* seedTenant(database);
      yield* Effect.forEach(
        APPEND_ONLY_TABLES,
        (name) =>
          Effect.gen(function* oneTable() {
            const rewrite = sql`update ${table(name)} set tenant_id = tenant_id where tenant_id = ${own.tenantId}`;
            const remove = sql`delete from ${table(name)} where tenant_id = ${own.tenantId}`;
            expect(yield* refusalOf(database.runtimeStatement(own.tenantId, rewrite)), name).toBe('42501');
            expect(yield* refusalOf(database.runtimeStatement(own.tenantId, remove)), name).toBe('42501');
            expect(yield* refusalOf(database.ownerStatement(rewrite)), name).toBe('55000');
            expect(yield* refusalOf(database.ownerStatement(remove)), name).toBe('55000');
            const empty = sql`truncate ${table(name)} cascade`;
            expect(yield* refusalOf(database.ownerAttempt(empty)), name).toBe('55000');
          }),
        { concurrency: 1, discard: true },
      );
      // emptying a parent reaches the history below it
      expect(yield* refusalOf(database.ownerAttempt(sql`truncate ${table('content')} cascade`))).toBe('55000');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('grants the runtime role no delete or truncate and no rewrite of an identity column', () =>
    Effect.gen(function* leastPrivilege() {
      const database = yield* makeContentDatabase();
      const own = yield* seedTenant(database);
      const refused = (statement: Parameters<typeof database.runtimeStatement>[1]) =>
        refusalOf(database.runtimeStatement(own.tenantId, statement));
      yield* Effect.forEach(
        BUSINESS_TABLES,
        (name) =>
          Effect.gen(function* oneTable() {
            expect(yield* refused(sql`delete from ${table(name)}`), name).toBe('42501');
            expect(yield* refused(sql`truncate ${table(name)} cascade`), name).toBe('42501');
          }),
        { concurrency: 1, discard: true },
      );
      const identityRewrites = [
        sql`update ${table('content')} set kind = 'ARTICLE'`,
        sql`update ${table('content')} set subject_key = 'x'`,
        sql`update ${table('content_variant')} set language = 'de'`,
        sql`update ${table('content_variant')} set content_id = content_id`,
        sql`update ${table('use_selection')} set use_key = 'other'`,
        sql`update ${table('external_host')} set host = 'other.example'`,
        sql`update ${table('change_position')} set tenant_id = tenant_id`,
      ];
      yield* Effect.forEach(
        identityRewrites,
        (statement) =>
          Effect.gen(function* oneRewrite() {
            expect(yield* refused(statement)).toBe('42501');
          }),
        { concurrency: 1, discard: true },
      );
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('treats absent scope parts as equal, so one scope holds one variant and one determination', () =>
    Effect.gen(function* uniqueness() {
      const database = yield* makeContentDatabase();
      const own = yield* seedTenant(database);
      const variant = (scope: {
        readonly channel?: string;
        readonly scopeKind: string;
        readonly storefrontAppId?: string;
      }) =>
        database.inTenant(own.tenantId, (transaction) =>
          nextId.pipe(
            Effect.flatMap((id) =>
              transaction
                .insert(contentVariants)
                .values({ contentId: own.contentId, id, language: 'de', tenantId: own.tenantId, ...scope }),
            ),
          ),
        );
      yield* variant({ scopeKind: 'TENANT' });
      yield* variant({ channel: 'B2C', scopeKind: 'CHANNEL' });
      yield* variant({ channel: 'B2B', scopeKind: 'CHANNEL' });
      yield* variant({ channel: 'B2C', scopeKind: 'STOREFRONT', storefrontAppId: 'main-shop' });
      yield* variant({ channel: 'B2C', scopeKind: 'STOREFRONT', storefrontAppId: 'outlet' });
      expect(yield* refusalOf(variant({ scopeKind: 'TENANT' }))).toBe('23505');
      expect(yield* refusalOf(variant({ channel: 'B2C', scopeKind: 'CHANNEL' }))).toBe('23505');
      expect(yield* refusalOf(variant({ channel: 'B2C', scopeKind: 'STOREFRONT', storefrontAppId: 'main-shop' }))).toBe(
        '23505',
      );
      const secondDetermination = database.inTenant(own.tenantId, (transaction) =>
        transaction.insert(useSelections).values({
          choice: 'NONE',
          language: 'cs',
          targetKind: 'TENANT',
          tenantId: own.tenantId,
          useKey: 'about-us',
        }),
      );
      expect(yield* refusalOf(secondDetermination)).toBe('23505');
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('binds head and published pointers to a revision of the same variant', () =>
    Effect.gen(function* pointers() {
      const database = yield* makeContentDatabase();
      const own = yield* seedTenant(database);
      const foreign = yield* seedTenant(database);
      const point = (column: 'head_revision_id' | 'published_revision_id', revisionId: string) =>
        database.runtimeStatement(
          own.tenantId,
          column === 'head_revision_id'
            ? sql`update ${table('content_variant')} set head_revision_id = ${revisionId} where id = ${own.variantId}`
            : sql`update ${table('content_variant')} set published_revision_id = ${revisionId},
                publication_state = 'PUBLISHED', publication_version = 1 where id = ${own.variantId}`,
        );
      expect(yield* refusalOf(point('head_revision_id', own.otherRevisionId))).toBe('23503');
      expect(yield* refusalOf(point('published_revision_id', own.otherRevisionId))).toBe('23503');
      expect(yield* refusalOf(point('head_revision_id', foreign.revisionId))).toBe('23503');
      yield* point('head_revision_id', own.revisionId);
      yield* point('published_revision_id', own.revisionId);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('never lets a change position go back or disappear, whoever asks', () =>
    Effect.gen(function* counter() {
      const database = yield* makeContentDatabase();
      const own = yield* seedTenant(database);
      const positions = table('change_position');
      const ofTenant = sql`where tenant_id = ${own.tenantId}`;
      const rewind = sql`update ${positions} set position = position - 1 ${ofTenant}`;
      expect(yield* refusalOf(database.runtimeStatement(own.tenantId, rewind))).toBe('55000');
      expect(yield* refusalOf(database.ownerStatement(rewind))).toBe('55000');
      expect(yield* refusalOf(database.ownerAttempt(sql`delete from ${positions} ${ofTenant}`))).toBe('55000');
      expect(yield* refusalOf(database.ownerAttempt(sql`truncate ${positions}`))).toBe('55000');
      yield* database.runtimeStatement(own.tenantId, sql`update ${positions} set position = position + 1 ${ofTenant}`);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('never lets a published variant become unpublished history or its publication version go back', () =>
    Effect.gen(function* publication() {
      const database = yield* makeContentDatabase();
      const own = yield* seedTenant(database);
      const rewrite = (assignment: SQL) =>
        sql`update ${table('content_variant')} set ${assignment} where id = ${own.variantId}`;
      const asRuntime = (assignment: SQL) => database.runtimeStatement(own.tenantId, rewrite(assignment));
      const neverPublished = sql`publication_state = 'NEVER_PUBLISHED', publication_version = 0,
        published_revision_id = null`;
      const assertRefused = Effect.fn('ContentTest.assertRefused')(function* refusedFor(assignment: SQL) {
        expect(yield* refusalOf(asRuntime(assignment))).toBe('55000');
        expect(yield* refusalOf(database.ownerStatement(rewrite(assignment)))).toBe('55000');
      });
      yield* asRuntime(
        sql`publication_state = 'PUBLISHED', publication_version = 2, published_revision_id = ${own.revisionId}`,
      );
      yield* assertRefused(neverPublished);
      yield* assertRefused(sql`publication_version = 1`);
      yield* asRuntime(sql`publication_state = 'WITHDRAWN', publication_version = 3, published_revision_id = null`);
      yield* assertRefused(neverPublished);
      yield* assertRefused(sql`publication_version = 2`);
      // moving forward, and rewriting the head alone, stay possible
      yield* asRuntime(sql`head_revision_id = ${own.revisionId}`);
      yield* asRuntime(
        sql`publication_state = 'PUBLISHED', publication_version = 4, published_revision_id = ${own.revisionId}`,
      );
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('records the format of a revision document, by default the current one', () =>
    Effect.gen(function* formatVersion() {
      const database = yield* makeContentDatabase();
      const own = yield* seedTenant(database);
      const stored = yield* database.inTenant(own.tenantId, (transaction) =>
        transaction
          .select({ documentFormatVersion: contentRevisions.documentFormatVersion })
          .from(contentRevisions)
          .where(eq(contentRevisions.id, own.revisionId)),
      );
      expect(stored).toEqual([{ documentFormatVersion: CONTENT_DOCUMENT_FORMAT_VERSION }]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );

  it.live('refuses row shapes the model does not allow', () =>
    Effect.gen(function* refusedRows() {
      const database = yield* makeContentDatabase();
      const own = yield* seedTenant(database);
      const content = (kind: string, subject?: Readonly<Record<string, string>>, subjectKey?: string) =>
        database.inTenant(own.tenantId, (transaction) =>
          transaction.insert(contents).values({
            createdByPrincipalId: principalId,
            internalName: 'shape',
            kind,
            subject,
            subjectKey,
            tenantId: own.tenantId,
          }),
        );
      const determination = (values: { readonly channel?: string; readonly useKey: string }) =>
        database.inTenant(own.tenantId, (transaction) =>
          transaction
            .insert(useSelections)
            .values({ choice: 'NONE', language: 'cs', targetKind: 'TENANT', tenantId: own.tenantId, ...values }),
        );
      const statement = (sqlStatement: Parameters<typeof database.runtimeStatement>[1]) =>
        database.runtimeStatement(own.tenantId, sqlStatement);
      yield* content('MARKETING_COPY', { resourceId: 'p-1' }, 'commerce.catalog.product|p-1');
      const variants = table('content_variant');
      const selections = table('use_selection');
      const refused = [
        refusalOf(content('MARKETING_COPY')),
        refusalOf(content('PAGE', { resourceId: 'p-1' }, 'commerce.catalog.product|p-1')),
        refusalOf(content('MARKETING_COPY', { resourceId: 'p-1' })),
        refusalOf(content('MARKETING_COPY', { resourceId: 'p-1' }, 'not-reversible')),
        refusalOf(content('BLOG')),
        refusalOf(statement(sql`update ${variants} set publication_state = 'PUBLISHED' where id = ${own.variantId}`)),
        refusalOf(
          statement(sql`update ${variants} set published_revision_id = ${own.revisionId} where id = ${own.variantId}`),
        ),
        refusalOf(statement(sql`update ${selections} set choice = 'NONE'`)),
        refusalOf(statement(sql`update ${selections} set variant_id = null`)),
        refusalOf(
          database.inTenant(own.tenantId, (transaction) =>
            transaction
              .insert(contentVariants)
              .values({ contentId: own.contentId, language: 'fr', scopeKind: 'CHANNEL', tenantId: own.tenantId }),
          ),
        ),
        refusalOf(determination({ channel: 'B2C', useKey: 'home-banner' })),
        refusalOf(determination({ useKey: 'Not A Slug' })),
      ];
      expect(yield* Effect.all(refused, { concurrency: 1 })).toEqual(refused.map(() => '23514'));
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
