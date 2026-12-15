import { CORE_SEARCH_EMPTY_GENERATION_DIGEST, coreSearchGenerationDigest } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { Effect, Stream } from 'effect';
import { Statement } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';
import {
  discoveryStageStatement,
  observeDiscoveryStage,
  verifyDiscoveryResumed,
} from '../integration/support/commerce-search-discovery-stage.mts';

const unexpected = () => Effect.die('Unexpected statement');
const offline = (rows: readonly object[]) =>
  Statement.make(
    Effect.succeed({
      execute: () => Effect.succeed(rows),
      executeRaw: unexpected,
      executeStream: () => Stream.die('Unexpected stream'),
      executeUnprepared: unexpected,
      executeValues: unexpected,
      executeValuesUnprepared: unexpected,
    }),
    PgClient.makeCompiler(),
    [],
    (values) => values,
  );
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const first = 'a'.repeat(64);
const second = 'b'.repeat(64);
const pages = [first, second];
const stage = {
  deliveryId: id(1),
  digest: coreSearchGenerationDigest(coreSearchGenerationDigest(CORE_SEARCH_EMPTY_GENERATION_DIGEST, first), second),
  documentCount: 3,
  generationKey: id(2),
  previousGenerationKey: id(3),
  runId: id(4),
};
const row = { ...stage, pages };
const input = {
  admin: offline([row]),
  languageTag: 'cs-CZ',
  legalEntityId: id(6),
  marketId: 'cz',
  projectionRevision: `${id(7)}:1:2:0`,
  requestId: id(8),
  storefrontAppId: 'shop',
  tenantId: id(5),
};
const projectionRevision = `${id(7)}:2:3:0`;

it.effect('reads a single request-bound snapshot before and after the seal without depending on queue state', () =>
  Effect.gen(function* statements() {
    const [paused, initial] = discoveryStageStatement(input).compile();
    const [active, resumed] = discoveryStageStatement(input, { projectionRevision, stage }).compile();
    for (const [sql, params] of [
      [paused, initial],
      [active, resumed],
    ] as const) {
      const { stmts } = yield* Effect.tryPromise(() => parse(sql));
      expect(stmts).toHaveLength(1);
      expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
      expect(params).toContain(input.requestId);
      expect(params).toContain(input.projectionRevision);
      expect(sql).toContain('b.lease_owner = lpad(ev.tenant_sequence_no');
      expect(sql).not.toContain('runner.requested');
      expect(sql).not.toContain('d.status');
      expect(sql).toContain('i.structured_scope_id = p.scope_id');
      expect(sql).toContain("r.staging_json->'documentCount' = to_jsonb(receipts.total)");
    }
    expect(paused).toContain("b.status = 'RUNNING'");
    expect(paused).toContain('prior.generation_key::text = r.active_generation_key');
    expect(active).toContain("b.status = 'ACTIVATED'");
    expect(active).toContain('r.active_generation_key = b.generation_key::text');
    expect(resumed).toContain(projectionRevision);
  }),
);

it.effect('rejects missing, competing, empty, reused or inconsistent staged generations', () =>
  Effect.gen(function* observations() {
    expect(yield* observeDiscoveryStage(input)).toEqual(stage);
    for (const rows of [
      [],
      [row, row],
      [{ ...row, documentCount: 0 }],
      [{ ...row, pages: [] }],
      [{ ...row, pages: pages.toReversed() }],
      [{ ...row, generationKey: stage.previousGenerationKey }],
      [{ ...row, deliveryId: null }],
    ]) {
      yield* Effect.flip(observeDiscoveryStage({ ...input, admin: offline(rows) }));
    }
  }),
);

it.effect('rejects a replacement run, delivery, generation or manifest even after successful activation', () =>
  Effect.gen(function* activation() {
    yield* verifyDiscoveryResumed(input, stage, projectionRevision);
    for (const changed of [
      { runId: id(9) },
      { deliveryId: id(9) },
      { generationKey: id(9) },
      { previousGenerationKey: id(9) },
      { digest: 'c'.repeat(64) },
      { documentCount: 4 },
    ]) {
      yield* Effect.flip(verifyDiscoveryResumed(input, { ...stage, ...changed }, projectionRevision));
    }
  }),
);
