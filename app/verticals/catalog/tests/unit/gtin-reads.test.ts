import { TrustedPrincipalContextSchema, defineDatabaseIdentityEnrollment } from '@app/core-runtime';
import { getTableColumns } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { GtinCurrentRequestSchema, GtinCurrentResponseSchema } from '../../shared/apis/gtin-current.ts';
import { GtinHistoryRequestSchema, GtinHistoryResponseSchema } from '../../shared/apis/gtin-history.ts';
import { gtinCurrentEntrypoint } from '../../src/api/gtin-current.read.ts';
import { gtinHistoryEntrypoint } from '../../src/api/gtin-history.read.ts';
import { gtinResultPermissionTarget } from '../../src/api/gtin-read-support.ts';
import { commercialGtinAssignmentRevisions, commercialGtinAssignments } from '../../src/database/schema.ts';
import { gtinReadsForScope, gtinTargetFromRow } from '../../src/persistence/gtin-reads.ts';
import { GtinPersistenceUnavailable } from '../../src/persistence/gtin-persistence.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const productId = '33333333-3333-4333-8333-333333333333';
const variantId = '44444444-4444-4444-8444-444444444444';
const packageDefinitionId = '55555555-5555-4555-8555-555555555555';
const code = '4006381333931';
const now = new Date('2026-09-17T00:00:00.000Z');
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:gtin-reads-test:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }),
  correlationId: 'gtin-reads-test',
};
const assignment = {
  currentRevision: 2,
  gtin: code,
  packageDefinitionId,
  productId,
  state: 'UNRESOLVED',
  tenantId,
  updatedAt: now,
  variantId,
};
const revision = (number: number, packageId: string | null, state: string) => ({
  actingPrincipalId: principalId,
  actionInvocationId: number === 1 ? '77777777-7777-4777-8777-777777777777' : '88888888-8888-4888-8888-888888888888',
  attributionEvidenceRef: `provider-record:${number}`,
  effectiveAt: now,
  gtin: code,
  packageDefinitionId: packageId,
  productId,
  reason: 'Documented GTIN attribution',
  recordedAt: now,
  revision: number,
  state,
  tenantId,
  variantId,
});
type Row = Readonly<Record<string, string | number | Date | null>>;
const activeTarget = {
  packageLifecycle: 'ACTIVE',
  packageProductId: productId,
  packageVariantId: variantId,
  productLifecycle: 'ACTIVE',
  variantLifecycle: 'ACTIVE',
  variantProductId: productId,
};
type TargetSnapshot = { readonly [K in keyof typeof activeTarget]: string | null };
const wireEntries = (
  table: typeof commercialGtinAssignments | typeof commercialGtinAssignmentRevisions,
  row: Row | undefined,
  prefix = '',
) =>
  Object.keys(getTableColumns(table)).map((key) => {
    const value = row?.[key] ?? null;
    return [`${prefix}${key}`, Schema.is(Schema.Date)(value) ? value.toISOString() : value];
  });

/** Real Drizzle selection/left-join decoding over Core's scripted PostgreSQL connection. */
const fixture = (current: Row | undefined, history: readonly Row[], target: TargetSnapshot = activeTarget) =>
  Effect.gen(function* scriptedReads() {
    const queries: string[] = [];
    const database = yield* makeTestDatabase((statement) => {
      if (statement.includes('current_setting')) {
        return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: tenantId }]);
      }
      if (
        statement ===
        "select current_user::text as role, set_config('ontos.tenant_id', $1, true) as tenant_id, set_config('ontos.legal_entity_id', $2, true) as legal_entity_id"
      ) {
        return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: tenantId }]);
      }
      queries.push(statement);
      if (statement.includes('from "catalog"."commercial_gtin_assignments"')) {
        if (current === undefined) {
          return Effect.succeed([]);
        }
        if (statement.includes('left join')) {
          const { currentRevision } = current;
          const head = history.find(({ revision: candidateRevision }) => candidateRevision === currentRevision);
          return Effect.succeed([
            Object.fromEntries([
              ...wireEntries(commercialGtinAssignments, current, 'assignment_'),
              ...wireEntries(commercialGtinAssignmentRevisions, head, 'head_'),
              ...Object.entries(target),
            ]),
          ]);
        }
        return Effect.succeed([Object.fromEntries(wireEntries(commercialGtinAssignments, current))]);
      }
      if (statement.includes('from "catalog"."commercial_gtin_assignment_revisions"')) {
        return Effect.succeed(
          history.map((row) => Object.fromEntries(wireEntries(commercialGtinAssignmentRevisions, row))),
        );
      }
      return Effect.die(`Unexpected GTIN query: ${statement}`);
    });
    const transaction = yield* installOperationalScope(database, scope, defineDatabaseIdentityEnrollment([]));
    return { queries, reads: gtinReadsForScope(transaction, scope) };
  });

const expectOneCurrentSnapshot = (queries: readonly string[]) => {
  expect(queries).toHaveLength(1);
  expect(queries[0]).toContain('left join "catalog"."commercial_gtin_assignment_revisions"');
  expect(queries[0]).toContain('left join "catalog"."product_variants"');
  expect(queries[0]).toContain('left join "catalog"."products"');
  expect(queries[0]).toContain('left join "catalog"."package_definitions"');
  expect(queries[0]?.split(' from ')[1]).not.toContain('"lifecycle_state"');
};

describe('governed GTIN Current and history reads', () => {
  it('publishes code-only governed reads and checks the exact result resource', () => {
    expect(Option.isSome(Schema.decodeUnknownOption(GtinCurrentRequestSchema)({ code }))).toBe(true);
    expect(Option.isSome(Schema.decodeUnknownOption(GtinHistoryRequestSchema)({ code }))).toBe(true);
    expect(gtinCurrentEntrypoint.access).toBe('read');
    expect(gtinHistoryEntrypoint.access).toBe('historical_read');
    expect(gtinResultPermissionTarget(gtinTargetFromRow({ packageDefinitionId, variantId }, tenantId))).toEqual({
      moduleId: 'commerce.catalog',
      resourceId: packageDefinitionId,
      resourceType: 'commerce.catalog.package-definition',
      tenantId,
    });
  });

  it('requires a positive current assignment revision even for an eligible confirmed target', () => {
    const response = {
      attributionEvidenceRef: 'confirmed-attribution',
      code,
      state: 'CONFIRMED',
      target: gtinTargetFromRow({ packageDefinitionId: null, variantId }, tenantId),
      targetEligible: true,
    };
    expect(Schema.is(GtinCurrentResponseSchema)({ ...response, revision: 1 })).toBe(true);
    for (const invalidRevision of [0, -1, 0.5]) {
      expect(Schema.is(GtinCurrentResponseSchema)({ ...response, revision: invalidRevision })).toBe(false);
    }
  });

  it.effect('retains unresolved Current without presenting it as confirmed and preserves earlier exact targets', () =>
    Effect.gen(function* readsHistory() {
      const rows = [revision(1, null, 'CONFIRMED'), revision(2, packageDefinitionId, 'UNRESOLVED')];
      const { queries, reads } = yield* fixture(assignment, rows);
      const current = yield* reads.current(code);
      expectOneCurrentSnapshot(queries);
      expect(Option.isSome(current)).toBe(true);
      if (Option.isSome(current)) {
        expect(current.value.assignment.state).toBe('UNRESOLVED');
        expect(gtinTargetFromRow(current.value.assignment, tenantId)).toEqual({
          kind: 'PACKAGE_LEVEL',
          packageDefinitionId,
          tenantId,
        });
        expect(
          Option.isSome(
            Schema.decodeUnknownOption(GtinCurrentResponseSchema)({
              attributionEvidenceRef: current.value.head.attributionEvidenceRef,
              code,
              revision: 2,
              state: current.value.assignment.state,
              target: gtinTargetFromRow(current.value.assignment, tenantId),
              targetEligible: current.value.targetEligible,
            }),
          ),
        ).toBe(true);
      }
      const history = yield* reads.history(code);
      expect(history.map((row) => gtinTargetFromRow(row, tenantId).kind)).toEqual(['VARIANT', 'PACKAGE_LEVEL']);
      expect(
        Option.isSome(
          Schema.decodeUnknownOption(GtinHistoryResponseSchema)({
            revisions: history.map((row) => ({
              attributionEvidenceRef: row.attributionEvidenceRef,
              effectiveAt: row.effectiveAt.toISOString(),
              reason: row.reason,
              recordedAt: row.recordedAt.toISOString(),
              revision: row.revision,
              state: row.state,
              target: gtinTargetFromRow(row, tenantId),
            })),
          }),
        ),
      ).toBe(true);
    }),
  );

  it.effect('reports lifecycle eligibility from one snapshot without hiding an existing assignment', () =>
    Effect.gen(function* checksLifecycle() {
      for (const states of [
        { eligible: false, pack: 'ACTIVE', product: 'DRAFT', variant: 'ACTIVE', variantEligible: false },
        { eligible: false, pack: 'ACTIVE', product: 'ACTIVE', variant: 'RETIRED', variantEligible: false },
        { eligible: false, pack: 'RETIRED', product: 'ACTIVE', variant: 'ACTIVE', variantEligible: true },
        { eligible: true, pack: 'ACTIVE', product: 'ACTIVE', variant: 'ACTIVE', variantEligible: true },
      ]) {
        for (const variantOnly of [false, true]) {
          const retained = variantOnly
            ? { ...assignment, currentRevision: 1, packageDefinitionId: null, state: 'CONFIRMED' }
            : assignment;
          const head = revision(retained.currentRevision, retained.packageDefinitionId, retained.state);
          const { queries, reads } = yield* fixture(retained, [head], {
            ...activeTarget,
            packageLifecycle: variantOnly ? null : states.pack,
            packageProductId: variantOnly ? null : productId,
            packageVariantId: variantOnly ? null : variantId,
            productLifecycle: states.product,
            variantLifecycle: states.variant,
          });
          const current = yield* reads.current(code);
          expectOneCurrentSnapshot(queries);
          expect(Option.isSome(current)).toBe(true);
          if (Option.isSome(current)) {
            expect(current.value.assignment.state).toBe(retained.state);
            expect(gtinTargetFromRow(current.value.assignment, tenantId)).toEqual(
              variantOnly
                ? { kind: 'VARIANT', tenantId, variantId }
                : { kind: 'PACKAGE_LEVEL', packageDefinitionId, tenantId },
            );
            expect(current.value.targetEligible).toBe(variantOnly ? states.variantEligible : states.eligible);
          } else {
            expect.fail('Expected the retained assignment');
          }
        }
      }
    }),
  );

  it.effect('distinguishes missing or broken target lineage from ordinary inactive targets', () =>
    Effect.gen(function* rejectsBrokenLineage() {
      const head = revision(2, packageDefinitionId, 'UNRESOLVED');
      for (const target of [
        { ...activeTarget, variantLifecycle: null, variantProductId: null },
        { ...activeTarget, variantProductId: principalId },
        { ...activeTarget, productLifecycle: null },
        { ...activeTarget, packageLifecycle: null, packageProductId: null, packageVariantId: null },
        { ...activeTarget, packageProductId: principalId },
        { ...activeTarget, packageVariantId: principalId },
      ]) {
        const { queries, reads } = yield* fixture(assignment, [head], target);
        expect(Schema.is(GtinPersistenceUnavailable)(yield* Effect.flip(reads.current(code)))).toBe(true);
        expectOneCurrentSnapshot(queries);
      }
    }),
  );

  it.effect('fails closed on missing revision, incomplete history, or cross-tenant rows', () =>
    Effect.gen(function* rejectsCorruption() {
      const one = revision(1, null, 'CONFIRMED');
      const { reads: missingHead } = yield* fixture(assignment, [one]);
      expect(Schema.is(GtinPersistenceUnavailable)(yield* Effect.flip(missingHead.current(code)))).toBe(true);
      expect(Schema.is(GtinPersistenceUnavailable)(yield* Effect.flip(missingHead.history(code)))).toBe(true);
      const { reads: foreign } = yield* fixture({ ...assignment, tenantId: principalId }, [
        { ...revision(2, packageDefinitionId, 'UNRESOLVED'), tenantId: principalId },
      ]);
      expect(Schema.is(GtinPersistenceUnavailable)(yield* Effect.flip(foreign.current(code)))).toBe(true);
      const differentCode = '96385074';
      const { reads: wrongCode } = yield* fixture({ ...assignment, gtin: differentCode }, [
        { ...revision(2, packageDefinitionId, 'UNRESOLVED'), gtin: differentCode },
      ]);
      expect(Option.isSome(yield* wrongCode.current(differentCode))).toBe(true);
      expect(Schema.is(GtinPersistenceUnavailable)(yield* Effect.flip(wrongCode.current(code)))).toBe(true);
      const { reads: mismatchedHead } = yield* fixture(assignment, [revision(2, null, 'UNRESOLVED')]);
      expect(Schema.is(GtinPersistenceUnavailable)(yield* Effect.flip(mismatchedHead.current(code)))).toBe(true);
      const { reads: absent } = yield* fixture(undefined, []);
      expect(Option.isNone(yield* absent.current(code))).toBe(true);
      expect(yield* absent.history(code)).toEqual([]);
    }),
  );
});
