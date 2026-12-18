import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { getTableColumns } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { describe, expect, it } from 'effect-rstest';

import type {
  GovernDiscoveryAuthorityPayload,
  GovernDiscoveryAuthorityResult,
} from '../../shared/actions/govern-discovery-authority.ts';
import {
  DISCOVERY_FIELD_GRANT_CHANGE,
  DISCOVERY_LOCALIZED_LABEL_CHANGE,
  DISCOVERY_UNIT_BINDING_CHANGE,
  GovernDiscoveryAuthorityPayloadSchema,
} from '../../shared/actions/govern-discovery-authority.ts';
import {
  DISCOVERY_AUTHORITY_ACTION_KEY,
  discoveryAuthorityActionForScope,
} from '../../src/actions/discovery-authority-action-support.ts';
import { DiscoveryAuthorityInvalid } from '../../shared/domain/discovery-field-use.ts';
import type { CatalogPersistenceConflict } from '../../src/persistence/errors.ts';
import { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import {
  attributeDefinitions,
  configurationUnitRevisions,
  configurationUnits,
  discoveryFieldGrants,
  discoveryLocalizedLabels,
  discoveryUnitBindingRevisions,
  discoveryUnitBindings,
} from '../../src/database/schema.ts';
import { DiscoveryAuthorityStale } from '../../src/persistence/discovery-field-authority.ts';

const uuid = (suffix: number) => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const tenantId = uuid(1);
const principalId = uuid(2);
const invocationId = uuid(3);
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:discovery-authority-test:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'discovery-authority-test',
};
const brandId = uuid(4);
const definitionId = uuid(5);
const unitId = uuid(6);
const bindingId = uuid(7);
const grantId = uuid(8);
const labelId = uuid(9);
const effectiveFrom = '2026-01-01T00:00:00Z';
const beforeWriterRange = '-100000-01-01T00:00:00.000Z';
const brandType = 'commerce.catalog.brand';
const locale = 'cs';
const moduleId = 'commerce.catalog';
const grant = {
  decision: {
    effectiveFrom,
    revision: 1,
    state: 'GRANTED',
    target: {
      field: 'BRAND_LABEL',
      language: locale,
      resourceId: brandId,
      resourceType: brandType,
      scope: 'B2C_GUEST_DISCOVERY',
      tenantId,
    },
    use: 'DISPLAY',
  },
  evidenceRefs: ['catalog:review:brand'],
  expectedRevision: 0,
  kind: DISCOVERY_FIELD_GRANT_CHANGE,
} as const;
const label = {
  decision: {
    label: 'Výrobce',
    locale,
    resourceId: brandId,
    resourceType: brandType,
    revision: 1,
    state: 'APPROVED',
    tenantId,
  },
  expectedRevision: 0,
  kind: DISCOVERY_LOCALIZED_LABEL_CHANGE,
} as const;
const unit = {
  decision: {
    definitionRef: {
      moduleId,
      resourceId: definitionId,
      resourceType: 'commerce.catalog.attribute-definition',
      tenantId,
    },
    expectedRevision: 0,
    unit: { revision: 1, unitRef: { moduleId, resourceId: unitId, resourceType: 'commerce.catalog.unit', tenantId } },
    unitSymbol: 'kg',
  },
  kind: DISCOVERY_UNIT_BINDING_CHANGE,
} as const;
const changes = [grant, label, unit];
const reason = 'Approve Czech brand disclosure and a mass unit';
const strict = { onExcessProperty: 'error' } as const;
const decode = Schema.decodeUnknownSync(GovernDiscoveryAuthorityPayloadSchema);
const result = {
  changes: [
    { id: grantId, kind: grant.kind, revision: 1 },
    { id: labelId, kind: label.kind, revision: 1 },
    { id: bindingId, kind: unit.kind, revision: 1 },
  ],
};

const grantUpdate = { ...grant, decision: { ...grant.decision, grantId, revision: 2 }, expectedRevision: 1 };
const labelUpdate = { ...label, decision: { ...label.decision, labelId, revision: 2 }, expectedRevision: 1 };
const unitUpdate = { ...unit, decision: { ...unit.decision, expectedRevision: 1 } };
const updates = [unitUpdate, labelUpdate, grantUpdate];
const role = 'ontos_runtime';
const headTables = ['discovery_field_grants', 'discovery_localized_labels', 'discovery_unit_bindings'] as const;
const appendTables = [
  'discovery_field_grant_revisions',
  'discovery_localized_label_revisions',
  'discovery_unit_binding_revisions',
] as const;
const HeadTableSchema = Schema.Literals(headTables);
type HeadTable = typeof HeadTableSchema.Type;
const [grantTable, labelTable, bindingTable] = headTables;
const [grantAppend, labelAppend, bindingAppend] = appendTables;
const unitHistory = 'configuration_unit_revisions';
const brandTable = 'brands';
const definitionTable = 'attribute_definitions';
const variantTable = 'product_variants';
const packageTable = 'package_definitions';
const packageType = 'commerce.catalog.package-definition';
const snapshotTable = 'catalog_result_snapshots';
const unitTable = 'configuration_units';
const missingId = uuid(10);
const variantId = uuid(11);
const packageId = uuid(12);
const ownerVariantId = uuid(13);
const rollback = 'rollback';
const commit = 'commit';
const isInvalid = Schema.is(DiscoveryAuthorityInvalid);
const isUnavailable = Schema.is(CatalogPersistenceUnavailable);

const positional = (values: readonly unknown[]) => Object.fromEntries(values.map((value, index) => [index, value]));
const row = (
  table: PgTable,
  values: Readonly<Record<string, string | number | readonly string[] | ReturnType<typeof DateTime.toDateUtc>>>,
) => positional(Object.keys(getTableColumns(table)).map((key) => values[key] ?? null));
const headRow = (table: HeadTable, currentRevision: number, resourceId: string) => {
  if (table === grantTable) {
    return row(discoveryFieldGrants, { currentRevision, grantId, resourceId, tenantId });
  }
  if (table === labelTable) {
    return row(discoveryLocalizedLabels, {
      currentRevision,
      labelId: resourceId === brandId ? labelId : uuid(14),
      resourceId,
      tenantId,
    });
  }
  return row(discoveryUnitBindings, { bindingId, currentRevision, tenantId });
};
interface Statement {
  readonly op: string;
  readonly params: readonly unknown[];
  readonly sql: string;
  readonly table: string;
}
interface Script {
  readonly failTable?: string;
  readonly headRevisions?: Readonly<Partial<Record<HeadTable, number>>>;
  readonly loseCas?: { readonly actualRevision: number; readonly table: HeadTable };
  readonly snapshot?: unknown;
  readonly unconfirmed?: boolean;
}
const isHead = Schema.is(HeadTableSchema);
const scopedStatement = ({ sql }: Statement) => {
  if (sql.includes("set_config('ontos.tenant_id'")) {
    return [{ legal_entity_id: '', role, tenant_id: tenantId }];
  }
  if (sql.includes('current_user')) {
    return [{ role }];
  }
  return [];
};
const referenceRows = ({ params, sql, table }: Statement, script: Script): readonly object[] => {
  if (table === snapshotTable) {
    expect(params.slice(0, 2)).toEqual([tenantId, invocationId]);
    return [
      positional([
        tenantId,
        invocationId,
        principalId,
        DISCOVERY_AUTHORITY_ACTION_KEY,
        1,
        script.snapshot,
        effectiveFrom,
      ]),
    ];
  }
  if (table === definitionTable) {
    if (params.includes(missingId)) {
      return [];
    }
    return [
      sql.startsWith('select "attribute_definition_id" from')
        ? positional([definitionId])
        : row(attributeDefinitions, {
            attributeDefinitionId: definitionId,
            measuredQuantity: 'mass',
            tenantId,
            valueKind: 'MEASUREMENT',
          }),
    ];
  }
  if (table === unitTable) {
    return [row(configurationUnits, { tenantId, unitId })];
  }
  if (table === unitHistory) {
    return script.unconfirmed === true
      ? []
      : [
          row(configurationUnitRevisions, {
            dimension: 'mass',
            effectiveFrom: DateTime.toDateUtc(DateTime.makeUnsafe(effectiveFrom)),
            evidenceRefs: ['unit:confirmation'],
            lifecycleState: 'ACTIVE',
            revision: 1,
            tenantId,
            unitId,
          }),
        ];
  }
  if (table === bindingAppend) {
    return [
      row(discoveryUnitBindingRevisions, { bindingId, revision: 1, state: 'BOUND', tenantId, unitId, unitRevision: 1 }),
    ];
  }
  if (table === packageTable) {
    return params.includes(ownerVariantId) ? [positional([packageId])] : [];
  }
  return params.includes(missingId) ? [] : [positional([params[1]])];
};
const fixture = (script: Script = {}) => {
  const statements: Statement[] = [];
  const execute = (sql: string, params: readonly unknown[]) => {
    const normalized = sql.trim().toLowerCase();
    const op = normalized.split(/\s/u)[0] ?? '';
    const table = /"catalog"\."(?<table>[a-z_]+)"/u.exec(normalized)?.groups?.['table'] ?? '';
    const statement = { op, params, sql, table };
    const casAttempted = statements.some((entry) => entry.op === 'update' && entry.table === table);
    statements.push(statement);
    if (table === script.failTable) {
      return Effect.fail(new SqlError({ reason: new UnknownError({ cause: 'Injected persistence fault' }) }));
    }
    if (table === '') {
      return Effect.succeed(scopedStatement(statement));
    }
    if (isHead(table)) {
      const loss = script.loseCas?.table === table ? script.loseCas : undefined;
      const oldRevision = script.headRevisions?.[table] ?? 0;
      const resourceId = params.includes(variantId) ? variantId : brandId;
      if (op === 'select') {
        const revision = casAttempted ? (loss?.actualRevision ?? oldRevision) : oldRevision;
        return Effect.succeed(revision === 0 ? [] : [headRow(table, revision, resourceId)]);
      }
      return Effect.succeed(loss === undefined ? [headRow(table, oldRevision + 1, resourceId)] : []);
    }
    return Effect.succeed(op === 'select' ? referenceRows(statement, script) : []);
  };
  return {
    layer: scriptedPgClientLayer(Effect.succeed(testSqlConnection(execute))).pipe(Layer.provideMerge(Reactivity.layer)),
    statements,
  };
};

interface AuthorityPort {
  readonly apply: (
    payload: GovernDiscoveryAuthorityPayload,
  ) => Effect.Effect<
    GovernDiscoveryAuthorityResult,
    DiscoveryAuthorityInvalid | DiscoveryAuthorityStale | CatalogPersistenceUnavailable
  >;
  readonly captureResult: (
    result: GovernDiscoveryAuthorityResult,
  ) => Effect.Effect<void, CatalogPersistenceConflict | CatalogPersistenceUnavailable>;
  readonly readStoredResult: () => Effect.Effect<GovernDiscoveryAuthorityResult, CatalogPersistenceUnavailable>;
}
const scoped = <A, E>(run: (port: AuthorityPort) => Effect.Effect<A, E>) =>
  Effect.gen(function* transact() {
    const db = yield* makeWithDefaults();
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) =>
          run(discoveryAuthorityActionForScope(executor, scope, invocationId, DateTime.makeUnsafe(effectiveFrom))),
        ),
      ),
    );
  });
const apply = (input: readonly unknown[], script: ReturnType<typeof fixture>) =>
  scoped((port) => port.apply(decode({ changes: input, reason }, strict))).pipe(Effect.provide(script.layer));
const writes = (statements: readonly Statement[]) =>
  statements.filter(({ op, table }) => table !== '' && ['insert', 'update'].includes(op));
const assertAbortedPreflight = (statements: readonly Statement[]) => {
  expect(writes(statements)).toEqual([]);
  expect(statements.at(-1)?.op).toBe(rollback);
};
const protocol = (statements: readonly Statement[]) => statements.filter(({ table }) => table === labelTable);
const existing = { [bindingTable]: 1, [grantTable]: 1, [labelTable]: 1 };
const ids = [grantId, labelId, bindingId];

// The scripted client verifies the scoped SQL protocol, not execution of PostgreSQL constraints.
describe('govern discovery authority', () => {
  it.effect('inserts server-allocated heads and appends their revisions before committing', () =>
    Effect.gen(function* create() {
      const script = fixture();
      expect(yield* apply(changes, script)).toEqual(result);
      const written = writes(script.statements);
      expect(written.map(({ table }) => table)).toEqual([
        grantTable,
        grantAppend,
        labelTable,
        labelAppend,
        bindingTable,
        bindingAppend,
      ]);
      const revisionIds = [grantId, labelId, bindingId];
      yield* Effect.forEach(revisionIds.entries(), ([index, id]) =>
        Effect.sync(() => {
          expect(written[index * 2]?.params).not.toContain(id);
          expect(written[index * 2 + 1]?.params).toEqual(expect.arrayContaining([tenantId, id, 1, invocationId]));
        }),
      );
      expect(script.statements.at(-1)?.op).toBe(commit);
    }),
  );

  it.effect('updates existing heads with tenant, identity and expected revision predicates', () =>
    Effect.gen(function* revise() {
      const script = fixture({ headRevisions: existing });
      expect(yield* apply(updates, script)).toEqual({
        changes: result.changes.toReversed().map((item) => ({ ...item, revision: 2 })),
      });
      const written = writes(script.statements);
      expect(written.map(({ table }) => table)).toEqual([
        grantTable,
        grantAppend,
        labelTable,
        labelAppend,
        bindingTable,
        bindingAppend,
      ]);
      const idColumns = ['grant_id', 'label_id', 'binding_id'];
      yield* Effect.forEach(ids.entries(), ([index, id]) =>
        Effect.sync(() => {
          const update = written[index * 2];
          const where = update?.sql.split(' where ')[1]?.split(' returning ')[0] ?? '';
          expect(where).toMatch(/"tenant_id" = \$\d+/u);
          expect(where).toContain(`"${idColumns[index]}" =`);
          expect(where).toMatch(/"current_revision" = \$\d+/u);
          expect(update?.params[2]).toBe(tenantId);
          expect(update?.params.slice(-2)).toEqual([id, 1]);
          expect(written[index * 2 + 1]?.params).toEqual(expect.arrayContaining([tenantId, id, 2, invocationId]));
        }),
      );
      expect(script.statements.at(-1)?.op).toBe(commit);
    }),
  );

  for (const table of headTables) {
    it.effect(`rejects a stale ${table} before writing`, () =>
      Effect.gen(function* stale() {
        const script = fixture({ headRevisions: { ...existing, [table]: 3 } });
        expect(yield* Effect.flip(apply(updates, script))).toEqual(new DiscoveryAuthorityStale({ actualRevision: 3 }));
        assertAbortedPreflight(script.statements);
      }),
    );
    for (const actualRevision of [1, 4]) {
      it.effect(`rereads ${table} after empty UPDATE RETURNING (revision ${actualRevision})`, () =>
        Effect.gen(function* lateCas() {
          const script = fixture({ headRevisions: existing, loseCas: { actualRevision, table } });
          const error = yield* Effect.flip(apply(updates, script));
          if (actualRevision === 1) {
            expect(isInvalid(error)).toBe(true);
          } else {
            expect(error).toEqual(new DiscoveryAuthorityStale({ actualRevision }));
          }
          const head = script.statements.filter((entry) => entry.table === table);
          expect(head.map(({ op }) => op)).toEqual(['select', 'update', 'select']);
          expect(head[2]?.params).toEqual(head[0]?.params);
          expect(head[2]?.params[0]).toBe(tenantId);
          expect(script.statements.at(-1)?.op).toBe(rollback);
        }),
      );
    }
  }

  const { language: _language, ...nonlocalized } = grant.decision.target;
  const codeTarget = {
    ...nonlocalized,
    field: 'SKU',
    memberVariantId: missingId,
    resourceId: missingId,
    resourceType: 'commerce.catalog.variant',
  };
  const missingCases = [
    {
      change: {
        ...grant,
        decision: { ...grant.decision, target: { ...grant.decision.target, resourceId: missingId } },
      },
      params: [tenantId, missingId],
      table: brandTable,
    },
    {
      change: { ...label, decision: { ...label.decision, resourceId: missingId } },
      params: [tenantId, missingId],
      table: brandTable,
    },
    {
      change: {
        ...grant,
        decision: {
          ...grant.decision,
          target: {
            ...codeTarget,
            attributeDefinitionId: missingId,
            field: 'ATTRIBUTE_VALUE',
            memberVariantId: variantId,
            resourceId: variantId,
          },
        },
      },
      params: [tenantId, missingId],
      table: definitionTable,
    },
    {
      change: { ...grant, decision: { ...grant.decision, target: codeTarget } },
      params: [tenantId, missingId],
      table: variantTable,
    },
    {
      change: {
        ...grant,
        decision: {
          ...grant.decision,
          target: {
            ...codeTarget,
            memberVariantId: variantId,
            resourceId: packageId,
            resourceType: packageType,
          },
        },
      },
      params: [tenantId, packageId, variantId],
      table: packageTable,
    },
    {
      change: {
        ...grant,
        decision: {
          ...grant.decision,
          target: { ...codeTarget, resourceId: packageId, resourceType: packageType },
        },
      },
      params: [tenantId, packageId, missingId],
      table: packageTable,
    },
  ];
  for (const [index, { change, params, table }] of missingCases.entries()) {
    it.effect(`rejects a missing or mismatched reference (${table}, ${index}) before writing`, () =>
      Effect.gen(function* reject() {
        const script = fixture();
        expect(isInvalid(yield* Effect.flip(apply([grant, label, change], script)))).toBe(true);
        const lookup = script.statements.findLast((entry) => entry.table === table);
        expect(lookup?.params).toEqual(params);
        expect(lookup?.sql).toContain('for share');
        if (table === packageTable) {
          expect(lookup?.sql).toContain('"variant_id" =');
        }
        assertAbortedPreflight(script.statements);
      }),
    );
  }

  const wrongIds = [
    { ...grantUpdate, decision: { ...grantUpdate.decision, grantId: missingId } },
    { ...labelUpdate, decision: { ...labelUpdate.decision, labelId: missingId } },
  ];
  for (const change of wrongIds) {
    it.effect(`rejects a mismatched existing ${change.kind} ID`, () =>
      Effect.gen(function* reject() {
        const script = fixture({ headRevisions: existing });
        expect(isInvalid(yield* Effect.flip(apply([change], script)))).toBe(true);
        assertAbortedPreflight(script.statements);
      }),
    );
  }

  it.effect('can revoke and retire existing decisions without resolving the target again', () =>
    Effect.gen(function* retire() {
      const script = fixture({ failTable: brandTable, headRevisions: existing });
      const revoked = { ...grantUpdate, decision: { ...grantUpdate.decision, state: 'REVOKED' } };
      const retired = { ...labelUpdate, decision: { ...labelUpdate.decision, state: 'RETIRED' } };
      expect((yield* apply([revoked, retired], script)).changes.map(({ revision }) => revision)).toEqual([2, 2]);
      expect(script.statements.some(({ table }) => table === brandTable)).toBe(false);
      expect(script.statements.at(-1)?.op).toBe(commit);
    }),
  );

  it.effect('also checks decoded instants on the typed apply path', () =>
    Effect.gen(function* reject() {
      const script = fixture();
      const payload = decode({ changes: [grant], reason }, strict);
      const [change] = payload.changes;
      if (change.kind === DISCOVERY_FIELD_GRANT_CHANGE) {
        const invalidPayload: GovernDiscoveryAuthorityPayload = {
          ...payload,
          changes: [
            { ...change, decision: { ...change.decision, effectiveFrom: DateTime.makeUnsafe(beforeWriterRange) } },
          ],
        };
        const error = yield* scoped((port) => port.apply(invalidPayload)).pipe(
          Effect.provide(script.layer),
          Effect.flip,
        );
        expect(isInvalid(error)).toBe(true);
        assertAbortedPreflight(script.statements);
      }
      expect(change.kind).toBe(DISCOVERY_FIELD_GRANT_CHANGE);
    }),
  );

  it.effect('rejects binding to an unconfirmed unit', () =>
    Effect.gen(function* reject() {
      const script = fixture({ unconfirmed: true });
      expect(isInvalid(yield* Effect.flip(apply(changes, script)))).toBe(true);
      assertAbortedPreflight(script.statements);
    }),
  );

  it.effect('maps a private unit-read failure to unavailable', () =>
    Effect.gen(function* reject() {
      const script = fixture({ failTable: unitHistory });
      expect(isUnavailable(yield* Effect.flip(apply(changes, script)))).toBe(true);
      assertAbortedPreflight(script.statements);
    }),
  );

  it.effect('rolls back earlier writes if the final revision append fails', () =>
    Effect.gen(function* abort() {
      const script = fixture({ failTable: bindingAppend });
      expect(isUnavailable(yield* Effect.flip(apply(changes, script)))).toBe(true);
      expect(writes(script.statements).map(({ table }) => table)).toEqual([
        grantTable,
        grantAppend,
        labelTable,
        labelAppend,
        bindingTable,
        bindingAppend,
      ]);
      expect(script.statements.at(-1)?.op).toBe(rollback);
      expect(script.statements.some(({ op }) => op === commit)).toBe(false);
    }),
  );

  it.effect('orders acquisition and writes by natural head identity, not request position', () =>
    Effect.gen(function* order() {
      const otherLabel = {
        ...labelUpdate,
        decision: { ...labelUpdate.decision, labelId: uuid(14), resourceId: variantId },
      };
      const first = fixture({ headRevisions: existing });
      const second = fixture({ headRevisions: existing });
      const forward = yield* apply([labelUpdate, otherLabel], first);
      const reverse = yield* apply([otherLabel, labelUpdate], second);
      expect(protocol(first.statements)).toEqual(protocol(second.statements));
      expect(
        protocol(first.statements).map(({ op, params }) => [op, params.includes(brandId) ? brandId : variantId]),
      ).toEqual([
        ['select', brandId],
        ['select', variantId],
        ['update', brandId],
        ['update', variantId],
      ]);
      expect(forward.changes.map(({ id }) => id)).toEqual([labelId, uuid(14)]);
      expect(reverse.changes).toEqual(forward.changes.toReversed());
    }),
  );

  it.effect('does not confuse different ID-less creates with duplicate IDs', () =>
    Effect.gen(function* distinct() {
      const script = fixture();
      const otherLabel = { ...label, decision: { ...label.decision, resourceId: variantId } };
      expect((yield* apply([label, otherLabel], script)).changes.map(({ id }) => id)).toEqual([labelId, uuid(14)]);
      const duplicate = fixture();
      expect(isInvalid(yield* Effect.flip(apply([label, label], duplicate)))).toBe(true);
      assertAbortedPreflight(duplicate.statements);
    }),
  );

  it.effect('recovers the stored invocation result without reading current heads', () =>
    Effect.gen(function* recover() {
      const script = fixture({ snapshot: result });
      expect(yield* scoped((port) => port.readStoredResult()).pipe(Effect.provide(script.layer))).toEqual(result);
      expect(script.statements.map(({ table }) => table).filter(Boolean)).toEqual([snapshotTable]);
    }),
  );

  it.effect('treats a malformed stored result as unavailable', () =>
    Effect.gen(function* recover() {
      const script = fixture({ snapshot: { changes: [] } });
      const failure = yield* scoped((port) => port.readStoredResult()).pipe(Effect.provide(script.layer), Effect.flip);
      expect(isUnavailable(failure)).toBe(true);
    }),
  );

  const parse = Schema.decodeUnknownOption(GovernDiscoveryAuthorityPayloadSchema);
  const accepts = (input: readonly unknown[]) => Option.isSome(parse({ changes: input, reason }, strict));
  it('accepts 50 changes and rejects 51 or unknown properties', () => {
    const batch = (length: number) =>
      Array.from({ length }, (_, index) => ({
        ...label,
        decision: { ...label.decision, resourceId: uuid(200 + index) },
      }));
    expect(accepts(batch(50))).toBe(true);
    expect(accepts(batch(51))).toBe(false);
    expect(accepts([{ ...label, unexpected: true }])).toBe(false);
  });

  it('rejects caller IDs on create and requires them on revision', () => {
    expect(accepts([grant, label])).toBe(true);
    expect(accepts([grantUpdate, labelUpdate])).toBe(true);
    expect(accepts([{ ...grant, decision: { ...grant.decision, grantId } }])).toBe(false);
    expect(accepts([{ ...label, decision: { ...label.decision, labelId } }])).toBe(false);
    expect(accepts([{ ...grant, expectedRevision: 1 }])).toBe(false);
    expect(accepts([{ ...label, expectedRevision: 1 }])).toBe(false);
  });

  const invalidInstants = [
    'Sat, 31 Jan 2026 00:00:00 GMT Feb',
    '31 Jan 2026 00:00:00 GMT Feb',
    '2026-01-31T00:00:00Z Feb',
    '2026-01-31T00:00:00Z\n',
    '2026-02-29T23:00:00-02:00',
    'Sun, 29 Feb 2026 00:00:00 GMT',
    '29 Feb 2026 02:00:00 +0200',
    'Tue, 29 Feb 2028 00:00:00 GMT',
    'Tue,29 Feb 2028 00:00:00 GMT',
    '29 Feb 2028 02:00:00 +0200',
    '2026-01-31T24:00:00Z',
    '2026-01-31T00:60:00Z',
    '2026-01-31T00:00:60Z',
    '2026-01-31T00:00:00+24:00',
    '2026-01-31T00:00:00-02:60',
    '2026-01-31T00:00:00.0011Z',
  ];
  const validWindow = { effectiveFrom, effectiveTo: '2029-01-01T00:00:00Z' };
  for (const endpoint of ['effectiveFrom', 'effectiveTo'] as const) {
    it.effect.each(invalidInstants)(
      `rejects the entire batch for an invalid wire instant in ${endpoint}: %s`,
      (invalidInstant) =>
        Effect.gen(function* reject() {
          const script = fixture();
          const invalidGrant = {
            ...grant,
            decision: { ...grant.decision, ...validWindow, [endpoint]: invalidInstant },
          };
          const rejected = yield* Schema.decodeUnknownEffect(GovernDiscoveryAuthorityPayloadSchema)(
            { changes: [label, invalidGrant], reason },
            strict,
          ).pipe(
            Effect.flatMap((payload) => scoped((port) => port.apply(payload))),
            Effect.provide(script.layer),
            Effect.flip,
          );
          expect(Schema.isSchemaError(rejected)).toBe(true);
          expect(script.statements).toEqual([]);
        }),
    );
  }

  it.effect('persists the offset leap-day window identically to ISO UTC', () =>
    Effect.gen(function* accept() {
      const utc = fixture();
      const offset = fixture();
      const utcGrant = {
        ...grant,
        decision: { ...grant.decision, effectiveFrom: '2028-02-29T00:00:00Z', effectiveTo: '2028-02-29T01:00:00Z' },
      };
      const offsetGrant = {
        ...grant,
        decision: {
          ...grant.decision,
          effectiveFrom: '2028-02-29T02:00:00+02:00',
          effectiveTo: '2028-02-29T03:00:00+02:00',
        },
      };
      const utcResult = yield* apply([utcGrant], utc);
      expect(yield* apply([offsetGrant], offset)).toEqual(utcResult);
      expect(writes(offset.statements)).toEqual(writes(utc.statements));
      expect(offset.statements.at(-1)?.op).toBe(commit);
    }),
  );

  it('encodes millisecond-exact instants in canonical UTC form', () => {
    const decision = { ...grant.decision, effectiveFrom: '2028-02-29T02:00:00.123000+02:00' };
    const payload = Schema.decodeUnknownSync(GovernDiscoveryAuthorityPayloadSchema)({
      changes: [{ ...grant, decision }],
      reason,
    });
    const encoded = Schema.encodeSync(GovernDiscoveryAuthorityPayloadSchema)(payload);
    expect(encoded.changes[0].decision).toMatchObject({ effectiveFrom: '2028-02-29T00:00:00.123Z' });
  });

  it.effect('rejects an exclusive end equal to the start after offset conversion', () =>
    Effect.gen(function* reject() {
      const script = fixture();
      const emptyWindow = { ...grant, decision: { ...grant.decision, effectiveTo: '2026-01-01T01:00:00+01:00' } };
      expect(isInvalid(yield* Effect.flip(apply([label, emptyWindow], script)))).toBe(true);
      assertAbortedPreflight(script.statements);
    }),
  );

  it('rejects out-of-range UTC instants in either field', () => {
    const until = '2027-01-01T00:00:00Z';
    expect(accepts([{ ...grant, decision: { ...grant.decision, effectiveTo: until } }])).toBe(true);
    expect(
      accepts([
        { ...grant, decision: { ...grant.decision, effectiveFrom: '0001-01-01T00:00:00+00:01', effectiveTo: until } },
      ]),
    ).toBe(false);
    expect(
      accepts([
        {
          ...grant,
          decision: { ...grant.decision, effectiveTo: '9999-12-31T23:59:59-00:01' },
        },
      ]),
    ).toBe(false);
  });
});
