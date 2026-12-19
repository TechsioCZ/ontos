import { PgClient } from '@effect/sql-pg';
import { Effect } from 'effect';
import { Statement } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';

import {
  checkDiscoveryOmissionRows,
  checkDiscoveryVisibilityRows,
  discoveryVisibilityStatement,
  readDiscoveryVisibilitySeal,
  discoveryOmissionStatement,
  readDiscoveryOmissionSeal,
} from '../integration/support/commerce-search-discovery-seal.mts';

const limitProductIds = Array.from({ length: 6 }, (_, i) => `aaaaaaaa-0000-4000-8000-00000000000${i}`);
const input = {
  admin: Statement.make(Effect.die('offline statement only'), PgClient.makeCompiler(), [], (rows) => rows),
  languageTag: 'cs-CZ',
  legalEntityId: 'seller',
  limitProductIds,
  marketId: 'cz',
  projectionRevision: 'lane:7:8:9',
  storefrontAppId: 'shop',
  storefrontRegistrationId: 'registration',
  tenantId: 'tenant',
};

it.effect('pins the paused serving seal and six original positives in one read', () =>
  Effect.gen(function* statement() {
    const [sql, parameters] = discoveryOmissionStatement(input).compile();
    const { stmts } = yield* Effect.tryPromise(() => parse(sql));
    expect(stmts).toHaveLength(1);
    expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
    expect(parameters).toEqual([
      'registration',
      'tenant',
      'seller',
      'shop',
      'cz',
      'cs-CZ',
      'lane:7:8:9',
      ...limitProductIds,
      6,
    ]);
    expect(sql).toContain('l.lane_id = s.serving_lane_id');
    expect(sql).toContain("(l.successor->>'sealRevision')::bigint <= l.seal_revision");
    expect(sql).toContain("candidate.slice_id = s.slice_id and b.status = 'RUNNING'");
    expect(sql).toContain('g.set_id = l.coverage_set_id and g.digest = l.coverage_digest');
    expect(sql).toContain('a.storefront_application_id = $1');
    expect(sql).toContain('m.build_id = g.build_id');
    expect(sql).toContain('count(distinct m.product_ref)');
    expect(sql).toContain('f.generation::text as "policyEpoch"');
    for (const ids of [
      limitProductIds.slice(1),
      [...limitProductIds.slice(1), limitProductIds.at(-1) ?? ''],
      [...limitProductIds.slice(1), 'invalid'],
    ]) {
      yield* Effect.flip(readDiscoveryOmissionSeal({ ...input, limitProductIds: ids }));
    }
  }),
);

it.effect('only returns an unchanged basis and a new canonical fence epoch', () =>
  Effect.gen(function* rows() {
    const current = { basisKey: 'basis|unchanged', policyEpoch: 'aaaaaaaa-0000-4000-8000-000000000010' };
    const laneCatalogBasis = {
      incarnation: 'bbbbbbbb-0000-4000-8000-000000000012',
      inventoryEpoch: '3',
      locale: 'cs-CZ',
      schemaVersion: '1',
      sourceEpoch: '4',
      tenantId: 'aaaaaaaa-0000-4000-8000-000000000013',
    };
    const row = {
      ...current,
      laneCatalogBasis,
      sealedCatalogBasis: `v1|${laneCatalogBasis.tenantId}|${laneCatalogBasis.incarnation}|3|4|-|cs-CZ`,
      sealedEpoch: 'bbbbbbbb-0000-4000-8000-000000000011',
    };
    expect(yield* checkDiscoveryOmissionRows([row])).toEqual(current);
    const live = { ...row, sealedEpoch: current.policyEpoch };
    expect(yield* checkDiscoveryVisibilityRows([live])).toEqual(current);
    for (const invalid of [[row], [live, live], [{ ...live, sealedCatalogBasis: 'changed' }]]) {
      yield* Effect.flip(checkDiscoveryVisibilityRows(invalid));
    }
    for (const invalid of [
      [],
      [row, row],
      [null],
      [current],
      [{ ...row, laneCatalogBasis: { ...laneCatalogBasis, sourceEpoch: '5' } }],
      [{ ...row, laneCatalogBasis: { ...laneCatalogBasis, schemaVersion: '2' } }],
      [{ ...row, basisKey: ' ' }],
      [{ ...row, policyEpoch: 42 }],
      [{ ...row, policyEpoch: row.policyEpoch.toUpperCase() }],
      [{ ...row, policyEpoch: row.sealedEpoch }],
    ]) {
      const error = yield* Effect.flip(checkDiscoveryOmissionRows(invalid));
      expect(error.message).toBe('Discovery did not prove the paused Guest coverage seal');
    }
  }),
);

it.effect('pins all eligible members and excludes denied members of the same sealed build', () =>
  Effect.gen(function* visibility() {
    const one = limitProductIds.slice(0, 1);
    const two = limitProductIds.slice(1, 3);
    for (const [eligibleProductIds, deniedProductIds] of [
      [one, two],
      [two, []],
    ] as const) {
      const [sql, parameters] = discoveryVisibilityStatement({
        ...input,
        deniedProductIds,
        eligibleProductIds,
      }).compile();
      expect((yield* Effect.tryPromise(() => parse(sql))).stmts).toHaveLength(1);
      expect(parameters.slice(7)).toEqual([...eligibleProductIds, eligibleProductIds.length, ...deniedProductIds]);
      expect(sql.includes('from assortment.guest_coverage_members d')).toBe(deniedProductIds.length > 0);
      if (deniedProductIds.length) {
        expect(sql).toContain('d.tenant_id = g.tenant_id and d.legal_entity_id = g.legal_entity_id');
        expect(sql).toContain('d.build_id = g.build_id and d.product_ref in');
      }
    }
    for (const [eligibleProductIds, deniedProductIds] of [
      [one, []],
      [two, one],
      [one, [...one, ...one]],
      [one, [...one, ...two.slice(0, 1)]],
      [two.map((id) => id.toUpperCase()), []],
      [one, [...one.map(() => 'invalid'), ...two.slice(0, 1)]],
    ] as const) {
      yield* Effect.flip(readDiscoveryVisibilitySeal({ ...input, deniedProductIds, eligibleProductIds }));
    }
  }),
);
