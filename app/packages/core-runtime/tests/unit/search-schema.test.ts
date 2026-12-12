import { fileURLToPath } from 'node:url';
import { NodeFileSystem } from '@effect/platform-node';
import { Effect, FileSystem, Schema } from 'effect';
import { getTableName } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'effect-rstest';

import {
  searchIndexEntries,
  searchProjectionGenerations,
  searchProjectionRebuilds,
  searchRepresentationSources,
  searchRepresentations,
  searchProjectionInvalidations,
} from '../../src/db/schema.ts';

import { RepresentationIdentitySchema } from '../../src/search/representations/contracts.ts';
import { STRUCTURED_CODE_FOLD_SQL } from '../../src/search/structured/code-prefix.ts';
import { RepresentationAttemptLimitSchema } from '../../src/search/representations/lifecycle.ts';
import { representationStoreStatements } from '../../src/search/representations/store-sql.ts';

const config = getTableConfig(searchIndexEntries);

it('Core Search rebuild floors are tenant/resource-scoped and cannot be deleted by runtime', () => {
  const rebuilds = getTableConfig(searchProjectionRebuilds);
  expect(rebuilds.enableRLS).toBe(true);
  expect(rebuilds.primaryKeys[0]?.columns.map(({ name }) => name)).toEqual([
    'tenant_id',
    'source_module_key',
    'source_resource_type',
    'writer_module_key',
    'projection_key',
    'slice_key',
  ]);
  expect(rebuilds.policies.map(({ for: operation, name, to }) => ({ name, operation, to }))).toEqual([
    { name: 'core_search_projection_rebuilds_tenant_select', operation: 'select', to: 'ontos_runtime' },
    { name: 'core_search_projection_rebuilds_tenant_insert', operation: 'insert', to: 'ontos_runtime' },
    { name: 'core_search_projection_rebuilds_tenant_update', operation: 'update', to: 'ontos_runtime' },
    {
      name: 'core_search_projection_rebuilds_party_registry_worker_select',
      operation: 'select',
      to: 'party_registry_worker',
    },
    {
      name: 'core_search_projection_rebuilds_party_registry_worker_insert',
      operation: 'insert',
      to: 'party_registry_worker',
    },
    {
      name: 'core_search_projection_rebuilds_party_registry_worker_update',
      operation: 'update',
      to: 'party_registry_worker',
    },
  ]);
  expect(rebuilds.checks.map(({ name }) => name)).toEqual([
    'core_search_projection_rebuilds_version_ck',
    'core_search_projection_rebuilds_fingerprint_ck',
  ]);
});

it('Core Search snapshot generations are independent tenant/source-scoped infrastructure', () => {
  const generations = getTableConfig(searchProjectionGenerations);
  expect(generations.enableRLS).toBe(true);
  expect(generations.primaryKeys[0]?.columns.map(({ name }) => name)).toEqual(['tenant_id', 'source_module_key']);
  expect(generations.policies.map(({ for: operation, name, to }) => ({ name, operation, to }))).toEqual([
    { name: 'core_search_projection_generations_tenant_select', operation: 'select', to: 'ontos_runtime' },
    { name: 'core_search_projection_generations_tenant_insert', operation: 'insert', to: 'ontos_runtime' },
    { name: 'core_search_projection_generations_tenant_update', operation: 'update', to: 'ontos_runtime' },
    {
      name: 'core_search_projection_generations_party_registry_worker_select',
      operation: 'select',
      to: 'party_registry_worker',
    },
    {
      name: 'core_search_projection_generations_party_registry_worker_insert',
      operation: 'insert',
      to: 'party_registry_worker',
    },
    {
      name: 'core_search_projection_generations_party_registry_worker_update',
      operation: 'update',
      to: 'party_registry_worker',
    },
  ]);
  expect(generations.columns.some(({ name }) => name === 'generation')).toBe(true);
  expect(generations.columns.some(({ name }) => name === 'event_watermark')).toBe(true);
});

it('Core Search physical projection has versioned tenant-qualified lookup keys', () => {
  expect(config.enableRLS).toBe(true);
  expect(
    config.columns
      .filter(({ name }) => ['deleted', 'projection_version'].includes(name))
      .map(({ name, notNull }) => ({ name, notNull })),
  ).toEqual([
    { name: 'deleted', notNull: true },
    { name: 'projection_version', notNull: true },
  ]);
  const source = config.indexes.find(({ config: index }) => index.name === 'core_search_index_entries_source_uk');
  expect(source?.config.unique).toBe(true);
  expect(source?.config.columns.map((column) => 'name' in column && column.name)).toEqual([
    'tenant_id',
    'source_module_key',
    'source_resource_type',
    'source_resource_id',
    'writer_module_key',
    'projection_key',
    'slice_key',
    'generation_key',
  ]);
  const query = config.indexes.find(({ config: index }) => index.name === 'core_search_index_entries_query_idx');
  expect(query).toBeDefined();
  expect(query?.config.columns.map((column) => 'name' in column && column.name)).toEqual([
    'tenant_id',
    'source_module_key',
    'source_resource_type',
    'legal_entity_id',
    'deleted',
    'writer_module_key',
    'projection_key',
    'slice_key',
    'generation_key',
  ]);
});

it('Core Search projection declares complete tenant RLS and bounded document checks', () => {
  expect(config.policies.map(({ for: command, name, to }) => ({ command, name, to }))).toEqual([
    { command: 'select', name: 'core_search_index_entries_tenant_select', to: 'ontos_runtime' },
    { command: 'insert', name: 'core_search_index_entries_tenant_insert', to: 'ontos_runtime' },
    { command: 'update', name: 'core_search_index_entries_tenant_update', to: 'ontos_runtime' },
    { command: 'delete', name: 'core_search_index_entries_tenant_delete', to: 'ontos_runtime' },
    {
      command: 'select',
      name: 'core_search_index_entries_party_registry_request_select',
      to: 'party_registry_runtime',
    },
    { command: 'select', name: 'core_search_index_entries_party_registry_worker_select', to: 'party_registry_worker' },
    { command: 'insert', name: 'core_search_index_entries_party_registry_worker_insert', to: 'party_registry_worker' },
    { command: 'update', name: 'core_search_index_entries_party_registry_worker_update', to: 'party_registry_worker' },
  ]);
  const dialect = new PgDialect();
  const policySql = new Map(
    config.policies.map(({ name, using, withCheck }) => [
      name,
      [using, withCheck].flatMap((value) => (value === undefined ? [] : [dialect.sqlToQuery(value).sql])),
    ]),
  );
  for (const [name, predicates] of policySql) {
    for (const predicate of predicates) {
      if (name.includes('_tenant_')) {
        expect(predicate).toContain("<> 'party.registry'");
      } else {
        expect(predicate).toContain("= 'party.registry'");
      }
      if (name.includes('_party_registry_request_')) {
        expect(predicate).toContain('(select trust.current_tenant_id())');
        expect(predicate).not.toContain('current_setting');
      }
    }
  }
  const checks = config.checks.map(({ name, value }) => ({
    name,
    sql: dialect.sqlToQuery(value).sql,
  }));
  expect(checks.find(({ name }) => name === 'core_search_index_entries_document_ck')?.sql ?? '').toMatch(/body_text/u);
  expect(checks.find(({ name }) => name === 'core_search_index_entries_version_ck')?.sql ?? '').toMatch(
    /projection_version/u,
  );
});

it('Core Search known invalidations are durable append-only scoped identities', () => {
  const invalidations = getTableConfig(searchProjectionInvalidations);
  expect(invalidations.enableRLS).toBe(true);
  expect(invalidations.primaryKeys[0]?.columns.map(({ name }) => name)).toEqual([
    'tenant_id',
    'source_module_key',
    'source_resource_type',
    'writer_module_key',
    'projection_key',
    'slice_key',
    'change_key',
  ]);
  expect(invalidations.policies.every(({ for: operation }) => operation === 'select' || operation === 'insert')).toBe(
    true,
  );
});

const representationTables = [searchRepresentationSources, searchRepresentations].map((table) => getTableConfig(table));
const representationDialect = new PgDialect();
const admissionValues = ['current', 'unavailable', 'invalidated', 'restricted'];
const statusValues = ['pending', 'processing', 'ready', 'unsupported', 'failed', 'invalidated'];
const representationCreationPath = fileURLToPath(
  new URL('../../drizzle/20261204111519_search-representations/migration.sql', import.meta.url),
);

const representationScopePath = fileURLToPath(
  new URL('../../drizzle/20261204114408_search-representations/migration.sql', import.meta.url),
);

it.layer(NodeFileSystem.layer)('representation migration', (suite) => {
  suite.effect('forces tenant RLS for both representation tables without a runtime delete policy', () =>
    Effect.gen(function* verifyRepresentationRls() {
      const fileSystem = yield* FileSystem.FileSystem;
      const migration = yield* fileSystem.readFileString(representationCreationPath);
      const scopeMigration = yield* fileSystem.readFileString(representationScopePath);
      expect(scopeMigration).toContain('REVOKE UPDATE ON TABLE');
      for (const sqlMigration of [migration, scopeMigration]) {
        expect(sqlMigration.match(/^GRANT [^;]+;/gmu)).toEqual([
          'GRANT SELECT, INSERT ON TABLE "core"."search_representation_sources", "core"."search_representations" TO ontos_runtime;',
          'GRANT UPDATE (admission, fence, snapshot) ON TABLE "core"."search_representation_sources" TO ontos_runtime;',
          'GRANT UPDATE (status, snapshot) ON TABLE "core"."search_representations" TO ontos_runtime;',
        ]);
      }
      for (const table of representationTables) {
        expect(table.enableRLS).toBe(true);
        expect(migration).toContain(`ALTER TABLE "core"."${table.name}" FORCE ROW LEVEL SECURITY;`);
        expect(table.policies.map(({ for: operation, to }) => [operation, to])).toEqual([
          ['select', 'ontos_runtime'],
          ['insert', 'ontos_runtime'],
          ['update', 'ontos_runtime'],
        ]);
        for (const { for: operation, using, withCheck } of table.policies) {
          const qualified = `"core"."${table.name}"`;
          const predicate =
            table.name === getTableName(searchRepresentationSources)
              ? `${qualified}."tenant_id" = nullif(current_setting('ontos.tenant_id', true), '')::uuid and ${qualified}."legal_entity_id" is not distinct from nullif(current_setting('ontos.legal_entity_id', true), '')::uuid`
              : `exists (select 1 from "core"."search_representation_sources" as parent where parent.tenant_id = ${qualified}."tenant_id" and parent.source_key = ${qualified}."source_key")`;
          expect(using && representationDialect.sqlToQuery(using).sql).toBe(
            operation === 'insert' ? undefined : predicate,
          );
          expect(withCheck && representationDialect.sqlToQuery(withCheck).sql).toBe(
            operation === 'select' ? undefined : predicate,
          );
        }
      }
    }),
  );
});

it('pins the tenant-qualified owner source and both canonical state predicates', () => {
  const source = getTableConfig(searchRepresentationSources);
  const representation = getTableConfig(searchRepresentations);
  const reference = representation.foreignKeys[0]?.reference();
  const admission = source.checks.find(({ name }) => name === 'core_search_representation_sources_admission_ck');
  const status = representation.checks.find(({ name }) => name === 'core_search_representations_status_ck');
  expect(source.primaryKeys[0]?.columns.map(({ name }) => name)).toEqual(['tenant_id', 'source_key']);
  expect(reference?.columns.map(({ name }) => name)).toEqual(['tenant_id', 'source_key']);
  expect(reference?.foreignColumns.map(({ name }) => name)).toEqual(['tenant_id', 'source_key']);
  expect(reference?.foreignTable).toBe(searchRepresentationSources);
  const quotedAdmissions = admissionValues.map((value) => `'${value}'`).join(', ');
  expect(admission && representationDialect.sqlToQuery(admission.value).sql).toBe(
    `"core"."${source.name}"."admission" in (${quotedAdmissions})`,
  );
  const quotedStatuses = statusValues.map((value) => `'${value}'`).join(', ');
  expect(status && representationDialect.sqlToQuery(status.value).sql).toBe(
    `"core"."${representation.name}"."status" in (${quotedStatuses})`,
  );
});

it('deduplicates inserts by canonical RepresentationIdentity, not the abbreviated six-field tuple', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001';
  const resourceRef = {
    moduleId: 'catalog',
    resourceId: '00000000-0000-4000-8000-000000000002',
    resourceType: 'catalog.document',
    tenantId,
  };
  const fixture = {
    actualLocale: 'cs-CZ',
    format: 'txt',
    generation: { extractorId: 'core.search.txt', extractorVersion: '1', projectionGeneration: 'text-v1' },
    kind: 'text_extraction',
    provenance: 'machine_extraction',
    scope: {
      consumerId: 'ontos-search',
      fieldScopeRef: 'owner.fields.document-content.v1',
      purposeRef: 'document-search',
      tenantId,
    },
    source: {
      media: {
        byteSize: 0,
        contentSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        resourceRef: { ...resourceRef, moduleId: 'core.media', resourceType: 'core.media.asset' },
        revision: 1,
      },
      ownerBasis: [],
      resourceRef,
      sourceRevision: '1',
    },
  };
  const decode = Schema.decodeUnknownSync(RepresentationIdentitySchema, { onExcessProperty: 'error' });
  const limit = Schema.decodeUnknownSync(RepresentationAttemptLimitSchema)(2);
  const query = (input: typeof fixture) =>
    representationDialect.sqlToQuery(representationStoreStatements.insertRepresentation(decode(input), limit));
  const baseline = query(fixture);
  const primaryKeyColumns = getTableConfig(searchRepresentations).primaryKeys[0]?.columns.map(({ name }) => name);
  expect(primaryKeyColumns).toEqual(['tenant_id', 'identity_key']);
  expect(baseline.sql).toContain(`on conflict (${primaryKeyColumns?.join(', ')}) do nothing`);
  expect(baseline.params[0]).toMatch(/^[a-f0-9]{64}$/u);
  expect(query(fixture).params[0]).toBe(baseline.params[0]);
  for (const variant of [
    { ...fixture, actualLocale: 'en-US' },
    { ...fixture, scope: { ...fixture.scope, purposeRef: 'document-discovery' } },
    { ...fixture, scope: { ...fixture.scope, consumerId: 'commerce-search' } },
    {
      ...fixture,
      source: {
        ...fixture.source,
        resourceRef: { ...resourceRef, resourceId: '00000000-0000-4000-8000-000000000003' },
      },
    },
    { ...fixture, source: { ...fixture.source, sourceRevision: '2' } },
    { ...fixture, kind: 'ocr' },
    { ...fixture, generation: { ...fixture.generation, projectionGeneration: 'text-v2' } },
  ]) {
    expect(query(variant).params[0]).not.toBe(baseline.params[0]);
  }
});

const codePrefixPath = fileURLToPath(
  new URL('../../drizzle/20261212160000_search-structured-code-prefix/migration.sql', import.meta.url),
);

it.layer(NodeFileSystem.layer)('code prefix migration', (suite) => {
  suite.effect('creates the prefix index on exactly the expression the code prefix probe compares', () =>
    Effect.gen(function* codePrefixIndex() {
      const fileSystem = yield* FileSystem.FileSystem;
      const migration = yield* fileSystem.readFileString(codePrefixPath);
      // PostgreSQL uses an expression index only for the same expression, literals and collation included.
      expect(migration).toContain(`("tenant_id","scope_id",${STRUCTURED_CODE_FOLD_SQL('"code_value"')})`);
    }),
  );
});
