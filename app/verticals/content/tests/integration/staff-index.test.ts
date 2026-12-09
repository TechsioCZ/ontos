import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { createContentAction } from '../../src/actions/create-content.action.ts';
import { renameContentAction } from '../../src/actions/rename-content.action.ts';
import { contentStaffIndexUnit } from '../../src/search/content.staff-index.ts';
import { rebuildContentStaffIndex } from '../../src/services/content-staff-index.service.ts';
import type { ContentStaffRebuildTransactions } from '../../src/services/content-staff-index.service.ts';
import { makeContentActions } from '../support/actions.fixture.ts';
import { makeContentDatabase, nativeServices } from '../support/persistence.fixture.ts';
import type { ContentTestDatabase } from '../support/persistence.fixture.ts';

/*
 * The Content unit of the OntOS Search staff corpus on native PostgreSQL (F-3, F-8): Core
 * provisioned the Tenant's corpus as the Content activation does, every Content Action runs as the
 * runtime role through Core's Action runtime with the live staff writers, and the staff rows are
 * read back as the table owner. A Content entry carries no legal entity; it is written in the
 * commit of the create and the rename and in no other, and the rebuild serves the Content written
 * before the unit had an epoch.
 */

const writersLive = CoreSearchStaffWritersLive(contentStaffIndexUnit.writerModuleKey);

/** The tenant-wide scope of a rebuild: Content is a Tenant record. */
const rebuildScope = (tenantId: string): OperationalScope => ({
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:content-staff-index-tests:run:1',
    authMethod: 'system',
    principalId: '00000000-0000-4000-8000-0000000000c1',
    tenantId,
  }),
  correlationId: 'content-staff-index-tests',
});

/** Short owner transactions of the runtime role in the Tenant scope. */
const transactionsOf =
  (database: ContentTestDatabase, tenantId: string): ContentStaffRebuildTransactions =>
  (body) =>
    // Only the staff rows written here are asserted: any failure of these transactions fails the test.
    database.inTenant(tenantId, (transaction) => body(transaction)).pipe(Effect.orDie);

/** One serving staff row: whether it names a legal entity, whether it is live, its record key check and version. */
const StaffRowSchema = Schema.Struct({
  keyedByContent: Schema.String,
  live: Schema.String,
  version: Schema.String,
  withLegalEntity: Schema.String,
});

/** The serving staff row of one Content, as the table owner reads it; none when the unit serves no entry of it. */
const servingRows = (database: ContentTestDatabase, tenantId: string, contentId: string) =>
  database
    .ownerStatement(
      sql`select coalesce(e.record_key = v.resource_id, false)::text as "keyedByContent", v.live::text as live,
                 v.version::text as version, (e.legal_entity_id is not null)::text as "withLegalEntity"
            from core.search_structured_units u
            join core.search_structured_staff_versions v
              on v.tenant_id = u.tenant_id and v.scope_id = u.scope_id and v.unit_id = u.unit_id
                 and v.unit_epoch = u.serving_epoch
            left join core.search_structured_entries e
              on e.tenant_id = v.tenant_id and e.scope_id = v.scope_id and e.unit_id = v.unit_id
                 and e.unit_epoch = v.unit_epoch and e.resource_id = v.resource_id
           where u.tenant_id = ${tenantId} and u.source_module_key = ${contentStaffIndexUnit.moduleId}
             and u.source_resource_type = ${contentStaffIndexUnit.resourceType} and v.resource_id = ${contentId}`,
    )
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(StaffRowSchema))), Effect.orDie);

/** Every staff version row of the Content unit of the Tenant, in all epochs. */
const unitRowCount = (database: ContentTestDatabase, tenantId: string) =>
  database
    .ownerStatement(
      sql`select count(*)::text as count
            from core.search_structured_units u
            join core.search_structured_staff_versions v
              on v.tenant_id = u.tenant_id and v.scope_id = u.scope_id and v.unit_id = u.unit_id
           where u.tenant_id = ${tenantId} and u.source_resource_type = ${contentStaffIndexUnit.resourceType}`,
    )
    .pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ count: Schema.String })]))),
      Effect.map(([{ count }]) => Number(count)),
      Effect.orDie,
    );

describe('Content staff search entries on native PostgreSQL', () => {
  it.live('writes, renames, rebuilds and rolls back Content staff entries in the commit of the Content change', () =>
    Effect.gen(function* staffEntries() {
      const actions = yield* makeContentActions();
      const database = yield* makeContentDatabase();
      const { tenantId } = actions;
      const rebuild = rebuildContentStaffIndex(transactionsOf(database, tenantId), rebuildScope(tenantId)).pipe(
        Effect.provide(writersLive),
      );

      // Before the unit serves an epoch, a create stores no entry; the rebuild serves it.
      const before = yield* actions.run(createContentAction, { internalName: 'Obchodni podminky', kind: 'PAGE' });
      expect(yield* servingRows(database, tenantId, before.contentId)).toEqual([]);
      yield* rebuild;
      expect(yield* servingRows(database, tenantId, before.contentId)).toEqual([
        { keyedByContent: 'true', live: 'true', version: '1', withLegalEntity: 'false' },
      ]);

      // A create and a rename write the entry in their own commit, with no legal entity.
      const created = yield* actions.run(createContentAction, { internalName: 'Doprava', kind: 'ARTICLE' });
      expect(yield* servingRows(database, tenantId, created.contentId)).toEqual([
        { keyedByContent: 'true', live: 'true', version: '1', withLegalEntity: 'false' },
      ]);
      const renamed = yield* actions.run(renameContentAction, {
        contentId: created.contentId,
        expectedVersion: created.version,
        internalName: 'Doprava a platba',
      });
      expect(yield* servingRows(database, tenantId, created.contentId)).toEqual([
        { keyedByContent: 'true', live: 'true', version: String(renamed.version), withLegalEntity: 'false' },
      ]);

      // A rolled-back create and a rolled-back rename leave the corpus as it was.
      const rows = yield* unitRowCount(database, tenantId);
      actions.rollBackNextAction();
      yield* Effect.flip(actions.run(createContentAction, { internalName: 'Reklamace', kind: 'PAGE' }));
      actions.rollBackNextAction();
      yield* Effect.flip(
        actions.run(renameContentAction, {
          contentId: created.contentId,
          expectedVersion: renamed.version,
          internalName: 'Zaruka',
        }),
      );
      expect(yield* unitRowCount(database, tenantId)).toBe(rows);
      expect(yield* servingRows(database, tenantId, created.contentId)).toEqual([
        { keyedByContent: 'true', live: 'true', version: String(renamed.version), withLegalEntity: 'false' },
      ]);
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
