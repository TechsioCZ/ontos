import { findPostgresFailure } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { Array as EffectArray, Effect, Option, Order, Result } from 'effect';
import type { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  CONTENT_TABLES,
  changePositions,
  contentChanges,
  contentRevisions,
  contentVariants,
  contents,
  externalHostEvents,
  externalHosts,
  publicationEvents,
  selectionEvents,
  useSelections,
} from '../../src/database/schema.ts';
import { contentChangeFeed } from '../../src/services/content-change-feed.service.ts';
import {
  makeContentDatabase,
  nativeServices,
  nextId,
  principalId,
  seedTenant,
} from '../support/persistence.fixture.ts';

/** The two foreign keys of the custom migration; typed Drizzle declares every other one. */
const POINTER_FOREIGN_KEYS = ['content_variant_head_fk', 'content_variant_published_fk'];

const sorted = (values: readonly string[]) => EffectArray.sort(values, Order.String);
const declaredNames = (kind: 'checks' | 'foreignKeys') =>
  CONTENT_TABLES.flatMap((table) => {
    const config = getTableConfig(table);
    return kind === 'checks'
      ? config.checks.map((check) => check.name)
      : config.foreignKeys.map((foreignKey) => foreignKey.getName());
  });

type PostgresFailureInput = Parameters<typeof findPostgresFailure>[0];
const refusal = (failure: PostgresFailureInput) =>
  Option.match(findPostgresFailure(failure), {
    onNone: () => 'not a PostgreSQL failure',
    onSome: ({ code, constraint }) => `${code} ${constraint ?? ''}`,
  });

type SeededTenant = Effect.Success<ReturnType<typeof seedTenant>>;

/** A document that is no object can only be written as SQL. */
type RevisionOverride = Omit<Partial<typeof contentRevisions.$inferInsert>, 'document'> & {
  readonly document?: Schema.JsonObject | SQL;
};

/**
 * One valid new row of each table, to be broken in exactly one way. The positions and the keys are unused, so only
 * the override can make PostgreSQL refuse the row.
 */
const rowsOf = (own: SeededTenant, unknownId: string) => {
  const { tenantId } = own;
  const unused = 1_000_000;
  const target = { language: 'cs', subjectKey: '', targetKind: 'TENANT', tenantId, useKey: 'terms' };
  const publication = { contentId: own.contentId, revisionId: own.revisionId, variantId: own.variantId };
  return {
    content: (values: Partial<typeof contents.$inferInsert>) => (transaction: ScopedTransactionExecutor) =>
      transaction
        .insert(contents)
        .values({ createdByPrincipalId: principalId, internalName: 'shape', kind: 'PAGE', tenantId, ...values }),
    counter: (position: number) => (transaction: ScopedTransactionExecutor) =>
      transaction.insert(changePositions).values({ position, tenantId }),
    domainChange: (values: Partial<typeof contentChanges.$inferInsert>) => (transaction: ScopedTransactionExecutor) =>
      transaction
        .insert(contentChanges)
        .values({ host: 'a.example', kind: 'EXTERNAL_DOMAIN_CHANGED', position: unused, tenantId, ...values }),
    host: (values: Partial<typeof externalHosts.$inferInsert>) => (transaction: ScopedTransactionExecutor) =>
      transaction.insert(externalHosts).values({ allowed: true, host: 'new.example', tenantId, ...values }),
    hostEvent: (values: Partial<typeof externalHostEvents.$inferInsert>) => (transaction: ScopedTransactionExecutor) =>
      contentChangeFeed(transaction)
        .record({ host: 'example.com', kind: 'EXTERNAL_DOMAIN_CHANGED' })
        .pipe(
          Effect.flatMap((changePosition) =>
            transaction
              .insert(externalHostEvents)
              .values({ allowed: false, changePosition, host: 'example.com', principalId, tenantId, ...values }),
          ),
        ),
    publicationChange:
      (values: Partial<typeof contentChanges.$inferInsert>) => (transaction: ScopedTransactionExecutor) =>
        transaction
          .insert(contentChanges)
          .values({ ...publication, kind: 'PUBLICATION_CHANGED', position: unused, tenantId, ...values }),
    publicationEvent:
      (values: Partial<typeof publicationEvents.$inferInsert>) => (transaction: ScopedTransactionExecutor) =>
        contentChangeFeed(transaction)
          .record({ ...publication, kind: 'PUBLICATION_CHANGED' })
          .pipe(
            Effect.flatMap((changePosition) =>
              transaction.insert(publicationEvents).values({
                changePosition,
                kind: 'WITHDRAWN',
                principalId,
                revisionId: own.revisionId,
                tenantId,
                variantId: own.variantId,
                ...values,
              }),
            ),
          ),
    revision: (values: RevisionOverride) => (transaction: ScopedTransactionExecutor) =>
      transaction.insert(contentRevisions).values({
        authorPrincipalId: principalId,
        baseRevisionId: own.revisionId,
        document: { title: 'shape' },
        sequence: 2,
        tenantId,
        variantId: own.variantId,
        ...values,
      }),
    selection: (values: Partial<typeof useSelections.$inferInsert>) => (transaction: ScopedTransactionExecutor) =>
      transaction.insert(useSelections).values({ ...target, choice: 'NONE', ...values }),
    selectionChange:
      (values: Partial<typeof contentChanges.$inferInsert>) => (transaction: ScopedTransactionExecutor) =>
        transaction
          .insert(contentChanges)
          .values({ ...target, kind: 'SELECTION_CHANGED', position: unused, ...values }),
    selectionEvent:
      (values: Partial<typeof selectionEvents.$inferInsert>) => (transaction: ScopedTransactionExecutor) =>
        contentChangeFeed(transaction)
          .record({
            kind: 'SELECTION_CHANGED',
            language: 'cs',
            storefrontApplicationId: null,
            target: { kind: 'TENANT' },
            useKey: 'terms',
          })
          .pipe(
            Effect.flatMap((changePosition) =>
              transaction.insert(selectionEvents).values({
                ...target,
                changePosition,
                newChoice: 'NONE',
                previousChoice: 'UNSET',
                principalId,
                ...values,
              }),
            ),
          ),
    unknownId,
    variant: (values: Partial<typeof contentVariants.$inferInsert>) => (transaction: ScopedTransactionExecutor) =>
      transaction
        .insert(contentVariants)
        .values({ contentId: own.contentId, language: 'fr', scopeKind: 'TENANT', tenantId, ...values }),
  };
};

const subject = { resourceId: 'p-1' };

/** For every check constraint, a row only that constraint refuses. */
const checkViolations = (rows: ReturnType<typeof rowsOf>) => ({
  change_position_positive_ck: rows.counter(0),
  content_change_host_ck: rows.domainChange({ host: 'Not.Canonical' }),
  content_change_kind_ck: rows.publicationChange({ revisionId: null }),
  content_change_language_ck: rows.selectionChange({ language: 'c s' }),
  content_change_position_ck: rows.domainChange({ position: 0 }),
  content_change_storefront_registration_ck: rows.selectionChange({ storefrontApplicationId: rows.unknownId }),
  content_change_subject_key_ck: rows.selectionChange({ subjectKey: 'not-reversible' }),
  content_change_subject_use_ck: rows.selectionChange({ subjectKey: null }),
  content_change_target_ck: rows.domainChange({ channel: 'B2C' }),
  content_change_use_key_ck: rows.selectionChange({ useKey: 'Not A Slug' }),
  content_internal_name_ck: rows.content({ internalName: ' padded' }),
  content_kind_ck: rows.content({ kind: 'BLOG' }),
  content_revision_document_ck: rows.revision({ document: sql`'[]'::jsonb` }),
  content_revision_format_version_ck: rows.revision({ documentFormatVersion: 0 }),
  content_revision_sequence_ck: rows.revision({ baseRevisionId: null }),
  content_subject_by_kind_ck: rows.content({ kind: 'MARKETING_COPY' }),
  content_subject_ck: rows.content({ kind: 'MARKETING_COPY', subject }),
  content_subject_key_ck: rows.content({ kind: 'MARKETING_COPY', subject, subjectKey: 'not-reversible' }),
  content_variant_language_ck: rows.variant({ language: 'c' }),
  content_variant_publication_ck: rows.variant({ publicationVersion: 1 }),
  content_variant_scope_ck: rows.variant({ scopeKind: 'CHANNEL' }),
  content_variant_state_ck: rows.variant({ publicationState: 'ARCHIVED', publicationVersion: 1 }),
  content_version_ck: rows.content({ version: 0 }),
  external_host_host_ck: rows.host({ host: 'Not.Canonical' }),
  external_host_version_ck: rows.host({ version: 0 }),
  publication_event_kind_ck: rows.publicationEvent({ kind: 'DRAFTED' }),
  selection_event_language_ck: rows.selectionEvent({ language: 'c' }),
  selection_event_new_choice_ck: rows.selectionEvent({ newChoice: 'MAYBE' }),
  selection_event_previous_choice_ck: rows.selectionEvent({ previousChoice: 'MAYBE' }),
  selection_event_storefront_registration_ck: rows.selectionEvent({ storefrontApplicationId: rows.unknownId }),
  selection_event_subject_key_ck: rows.selectionEvent({ subjectKey: 'not-reversible' }),
  selection_event_target_ck: rows.selectionEvent({ channel: 'B2C' }),
  selection_event_use_key_ck: rows.selectionEvent({ useKey: 'Not A Slug' }),
  selection_event_variant_choice_ck: rows.selectionEvent({ newChoice: 'VARIANT' }),
  use_selection_choice_ck: rows.selection({ choice: 'MAYBE' }),
  use_selection_language_ck: rows.selection({ language: 'c' }),
  use_selection_storefront_registration_ck: rows.selection({ storefrontApplicationId: rows.unknownId }),
  use_selection_subject_key_ck: rows.selection({ subjectKey: 'not-reversible' }),
  use_selection_target_ck: rows.selection({ channel: 'B2C' }),
  use_selection_use_key_ck: rows.selection({ useKey: 'Not A Slug' }),
  use_selection_variant_choice_ck: rows.selection({ choice: 'VARIANT' }),
  use_selection_version_ck: rows.selection({ version: 0 }),
});

/** For every foreign key, a row that is valid except for what it refers to. */
const foreignKeyViolations = (rows: ReturnType<typeof rowsOf>, own: SeededTenant) => ({
  content_change_content_fk: rows.selectionChange({ contentId: rows.unknownId }),
  content_change_previous_variant_fk: rows.selectionChange({ previousVariantId: rows.unknownId }),
  content_change_revision_fk: rows.publicationChange({ revisionId: own.otherRevisionId }),
  content_change_variant_fk: rows.selectionChange({ variantId: rows.unknownId }),
  content_revision_base_fk: rows.revision({ baseRevisionId: own.otherRevisionId }),
  content_revision_variant_fk: rows.revision({ baseRevisionId: null, sequence: 1, variantId: rows.unknownId }),
  content_variant_content_fk: rows.variant({ contentId: rows.unknownId }),
  content_variant_head_fk: rows.variant({ headRevisionId: own.revisionId }),
  content_variant_published_fk: rows.variant({
    publicationState: 'PUBLISHED',
    publicationVersion: 1,
    publishedRevisionId: own.revisionId,
  }),
  external_host_event_change_fk: rows.hostEvent({ changePosition: 999_999 }),
  external_host_event_host_fk: rows.hostEvent({ host: 'unknown.example' }),
  publication_event_change_fk: rows.publicationEvent({ changePosition: 999_999 }),
  publication_event_revision_fk: rows.publicationEvent({ revisionId: own.otherRevisionId }),
  selection_event_change_fk: rows.selectionEvent({ changePosition: 999_999 }),
  selection_event_new_variant_fk: rows.selectionEvent({ newChoice: 'VARIANT', newVariantId: rows.unknownId }),
  selection_event_previous_variant_fk: rows.selectionEvent({
    previousChoice: 'VARIANT',
    previousVariantId: rows.unknownId,
  }),
  use_selection_variant_fk: rows.selection({ choice: 'VARIANT', variantId: rows.unknownId }),
});

describe('Content constraints on native PostgreSQL', () => {
  it.live('refuses, by that constraint, a row breaking each check and each foreign key', () =>
    Effect.gen(function* constraints() {
      const database = yield* makeContentDatabase();
      const own = yield* seedTenant(database);
      const rows = rowsOf(own, yield* nextId);
      const checks = checkViolations(rows);
      const foreignKeys = foreignKeyViolations(rows, own);

      // a constraint added without a row here fails the test
      expect(sorted(Object.keys(checks))).toEqual(sorted(declaredNames('checks')));
      expect(sorted(Object.keys(foreignKeys))).toEqual(
        sorted([...declaredNames('foreignKeys'), ...POINTER_FOREIGN_KEYS]),
      );

      const cases = [
        ...Object.entries(checks).map(([name, write]) => ({ expected: `23514 ${name}`, write })),
        ...Object.entries(foreignKeys).map(([name, write]) => ({ expected: `23503 ${name}`, write })),
      ];
      const outcomes = yield* Effect.forEach(
        cases,
        ({ write }) =>
          database
            .inTenant(own.tenantId, (transaction) => write(transaction).pipe(Effect.asVoid))
            .pipe(Effect.result, Effect.map(Result.match({ onFailure: refusal, onSuccess: () => 'accepted' }))),
        { concurrency: 1 },
      );
      expect(outcomes).toEqual(cases.map(({ expected }) => expected));
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
