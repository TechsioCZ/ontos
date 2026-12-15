import { randomUUID } from 'node:crypto';
import { PgClient } from '@effect/sql-pg';
import { Effect, Stream } from 'effect';
import { Statement } from 'effect/sql';
import { expect, it } from 'effect-rstest';
import { parse } from 'libpg-query';

import {
  discoveryServingStatement,
  startDiscoveryUnaffected,
  observeDiscoveryRecovered,
} from '../integration/support/commerce-search-discovery-unaffected.mts';
import { tenants } from './support/commerce-search-discovery-tenants.spec.mts';

const unexpected = () => Effect.die('Unexpected statement');
const offline = (read: () => readonly Record<string, string>[]) =>
  Statement.make(
    Effect.succeed({
      execute: () => Effect.sync(read),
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

const { second } = tenants;
const cs = {
  coverageDigest: 'digest',
  coverageSet: randomUUID(),
  fingerprint: 'fingerprint',
  generation: 'active',
  languageTag: 'cs-CZ',
  policyEpoch: randomUUID(),
  projectionRevision: second.projectionRevision,
  recoveryEpoch: '0',
};
const en = {
  ...cs,
  coverageSet: randomUUID(),
  languageTag: 'en-US',
  projectionRevision: second.englishProjectionRevision,
};

it.effect('binds both serving tuples to the second registration and seller in one read', () =>
  Effect.gen(function* statement() {
    const [sql, params] = discoveryServingStatement({ admin: offline(() => []), kind: 'unchanged', second }).compile();
    const { stmts } = yield* Effect.tryPromise(() => parse(sql));
    expect(stmts).toHaveLength(1);
    expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
    expect(params).toEqual([
      second.storefrontRegistrationId,
      second.tenantId,
      second.legalEntityId,
      second.storefrontAppId,
      second.marketId,
      second.projectionRevision,
      second.englishProjectionRevision,
    ]);
  }),
);

it.effect('reads again only when yielded and rejects missing, competing or changed serving state', () =>
  Effect.gen(function* compare() {
    let rows = [cs, en];
    let reads = 0;
    const input = {
      admin: offline(() => {
        reads += 1;
        return rows;
      }),
      second,
    };
    const verify = yield* startDiscoveryUnaffected(input);
    expect(reads).toBe(1);
    yield* verify;
    expect(reads).toBe(2);
    for (const changed of [
      [cs],
      [en, en],
      [cs, cs],
      [cs, en, en],
      [cs, { ...en, projectionRevision: cs.projectionRevision }],
      [cs, { ...en, generation: 'private-generation' }],
      [{ ...cs, coverageSet: randomUUID() }, en],
      [cs, { ...en, coverageDigest: 'changed' }],
      [{ ...cs, fingerprint: 'changed' }, en],
      rows.map((r) => ({ ...r, recoveryEpoch: '1' })),
      rows.map((r) => ({ ...r, policyEpoch: second.tenantId })),
    ]) {
      rows = changed;
      const error = yield* Effect.flip(verify);
      expect(error.message).toBe('Discovery did not prove unchanged second-tenant serving state');
    }
    rows = [cs, cs];
    yield* Effect.flip(startDiscoveryUnaffected(input));
  }),
);

it.effect('pins both replacement lanes to the authorized recovery and the observed Czech publication', () =>
  Effect.gen(function* recovered() {
    const requestId = randomUUID();
    const { first } = tenants;
    let rows = [cs, en].map((item) => ({ ...item, recoveryEpoch: '1' }));
    const input = { admin: offline(() => rows), first, projectionRevision: cs.projectionRevision, requestId };
    const [sql, params] = discoveryServingStatement({ ...input, kind: 'recovered' }).compile();
    const { stmts } = yield* Effect.tryPromise(() => parse(sql));
    expect(stmts).toHaveLength(1);
    expect(stmts?.[0]?.stmt).toHaveProperty('SelectStmt');
    expect(params).toEqual([
      first.storefrontRegistrationId,
      first.tenantId,
      first.legalEntityId,
      first.storefrontAppId,
      first.marketId,
      requestId,
    ]);
    expect(yield* observeDiscoveryRecovered(input)).toStrictEqual({
      recoveredEnglishRevision: en.projectionRevision,
      recoveredRevision: cs.projectionRevision,
    });
    yield* Effect.flip(observeDiscoveryRecovered({ ...input, projectionRevision: en.projectionRevision }));
    rows = [cs, en];
    yield* Effect.flip(observeDiscoveryRecovered(input));
  }),
);
