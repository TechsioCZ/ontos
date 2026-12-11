import { PgDialect } from 'drizzle-orm/pg-core';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CORE_SEARCH_MAX_COVERED_CHANGE_KEYS } from '../../src/search/catch-up/contracts.ts';
import {
  catchUpCoverageCheckStatement,
  catchUpPatchReceiptStatement,
  catchUpStagingProgressStatement,
  CatchUpStoredPatchReceiptSchema,
} from '../../src/search/catch-up/sql.ts';
import { CoreSearchGenerationKeySchema } from '../../src/search/projection.ts';
import { CoreSearchProjectionUnitSchema } from '../../src/search/structured/contracts.ts';

const dialect = new PgDialect();
const parseOptions = { onExcessProperty: 'error' } as const;
const unit = Schema.decodeUnknownSync(
  CoreSearchProjectionUnitSchema,
  parseOptions,
)({
  moduleId: 'catalog',
  projection: {
    projectionKey: 'commerce-discovery',
    sliceKey: 'storefront-cs-cz',
    writerModuleKey: 'commerce-search',
  },
  resourceType: 'product',
  tenantId: '49dae482-e3e8-48a5-bcdf-ed2ac66a47b6',
});
const target = {
  ...unit,
  generationKey: Schema.decodeUnknownSync(CoreSearchGenerationKeySchema)('3b00bdb6-28fb-43e8-849c-61c735296319'),
};
const digest = 'abcdef01'.repeat(8);
const receipt = Schema.decodeUnknownSync(
  CatchUpStoredPatchReceiptSchema,
  parseOptions,
)({
  changeKey: "catalog.product-updated:source's-event",
  fingerprint: digest,
  revision: '12',
});

const expectUnitBindings = ({ params, sql }: ReturnType<PgDialect['sqlToQuery']>) => {
  const expected = {
    projection_key: unit.projection.projectionKey,
    slice_key: unit.projection.sliceKey,
    source_module_key: unit.moduleId,
    source_resource_type: unit.resourceType,
    tenant_id: unit.tenantId,
    writer_module_key: unit.projection.writerModuleKey,
  };
  for (const [column, value] of Object.entries(expected)) {
    const binding = new RegExp(`"${column}" = \\$(?<parameter>\\d+)`, 'u').exec(sql)?.groups?.['parameter'];
    expect(binding).toBeDefined();
    expect(params[Number(binding) - 1]).toBe(value);
  }
};

const expectInactiveStage = ({ params, sql }: ReturnType<PgDialect['sqlToQuery']>) => {
  expect(sql).toContain('update "core"."search_projection_rebuilds"');
  const staging = /"staging_json"->>'generationKey' = \$(?<parameter>\d+)/u.exec(sql)?.groups?.['parameter'];
  const active = /"active_generation_key" <> \$(?<parameter>\d+)/u.exec(sql)?.groups?.['parameter'];
  expect(params[Number(staging) - 1]).toBe(target.generationKey);
  expect(params[Number(active) - 1]).toBe(target.generationKey);
};

describe('Core Search catch-up SQL', () => {
  it('appends a bounded, unique receipt to staging metadata for one inactive generation', () => {
    const query = dialect.sqlToQuery(catchUpPatchReceiptStatement(target, receipt));
    expectUnitBindings(query);
    expectInactiveStage(query);
    const append =
      /set staging_json = jsonb_set\([^,]+\."staging_json", '\{patchReceipts\}', coalesce\([^,]+\."staging_json"->'patchReceipts', '\[\]'::jsonb\) \|\| jsonb_build_array\(\s*jsonb_build_object\('changeKey', \$(?<changeKey>\d+)::text, 'fingerprint', \$(?<fingerprint>\d+)::text,\s*'revision', \$(?<revision>\d+)::text\)\s*\)\)/u.exec(
        query.sql,
      )?.groups;
    expect(append).toBeDefined();
    expect(query.params[Number(append?.['changeKey']) - 1]).toBe(receipt.changeKey);
    expect(query.params[Number(append?.['fingerprint']) - 1]).toBe(receipt.fingerprint);
    expect(query.params[Number(append?.['revision']) - 1]).toBe(receipt.revision);

    expect(query.sql).toMatch(/jsonb_array_length\(.+\) < \$\d+::integer/u);
    const guard =
      /not exists \(\s*select 1 from jsonb_array_elements\([^\n]+\) as existing\(receipt\)\s+where existing\.receipt->>'changeKey' = \$(?<changeKey>\d+)\s+or existing\.receipt->>'revision' = \$(?<revision>\d+)\s*\)/u.exec(
        query.sql,
      )?.groups;
    expect(guard).toBeDefined();
    expect(query.params[Number(guard?.['changeKey']) - 1]).toBe(receipt.changeKey);
    expect(query.params[Number(guard?.['revision']) - 1]).toBe(receipt.revision);
    expect(query.params).toContain(CORE_SEARCH_MAX_COVERED_CHANGE_KEYS);
    expect(query.sql).not.toContain(receipt.changeKey);
  });

  it('merges count and digest without replacing the staged receipts or begin fences', () => {
    const query = dialect.sqlToQuery(catchUpStagingProgressStatement(target, { digest, documentCount: 0 }));
    expectUnitBindings(query);
    expectInactiveStage(query);
    expect(query.sql).toMatch(/set staging_json = .+\."staging_json" \|\| jsonb_build_object\(/u);
    expect(query.sql).toContain("'digest', $1::text, 'documentCount', $2::bigint");
    expect(query.params.slice(0, 2)).toEqual([digest, 0]);
  });

  it('reads all ledger keys in the bounded open-closed revision interval, not just declared keys', () => {
    const query = dialect.sqlToQuery(
      catchUpCoverageCheckStatement({
        ...unit,
        coveredInvalidationRevision: '12',
        expectedInvalidationRevision: '10',
      }),
    );
    expectUnitBindings(query);
    expect(query.sql).toContain('from "core"."search_projection_invalidations"');
    expect(query.sql).toContain('"change_key" as "changeKey"');
    expect(query.sql).toMatch(/"revision" > \$7::bigint\s+and .+\."revision" <= \$8::bigint/u);
    expect(query.sql).not.toMatch(/"change_key"\s*(?:=|in\s*\()/iu);
    expect(query.params.slice(6)).toEqual(['10', '12', CORE_SEARCH_MAX_COVERED_CHANGE_KEYS + 1]);
  });
});
