import { Cause, Data, Effect, Exit, Option, Predicate, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  IoInsideDatabaseTransaction,
  OpenDatabaseTransaction,
  declaredEvidenceCallInsideTransaction,
  insideDatabaseTransaction,
  refuseInsideDatabaseTransaction,
} from '../../src/db/transaction-io-guard.ts';

const POOL_ACQUISITION = 'pool-acquisition';
const MODULE_TRANSPORT = 'module-transport';
const CONNECTION_POOL = 'PostgreSQL connection pool';
const PROOF_URL = 'https://owner.test/proof';
const evidence = declaredEvidenceCallInsideTransaction({ evidence: 'test.owner-proof', owner: 'test.owner' });
class ProofFetchFailed extends Data.TaggedError('ProofFetchFailed')<{ readonly cause: unknown }> {}
const callFetch = (url: string) =>
  FetchHttpClient.Fetch.pipe(
    Effect.service,
    Effect.flatMap((fetch) =>
      Effect.tryPromise({ catch: (cause) => new ProofFetchFailed({ cause }), try: () => fetch(url) }),
    ),
  );
const isRequest = Schema.is(Schema.instanceOf(Request));
const requestedUrl = (input: Request | URL | string): string => {
  if (Predicate.isString(input)) {
    return input;
  }
  return isRequest(input) ? input.url : input.href;
};
const withStubFetch = <Value, Failure, Requirements>(
  effect: (calls: string[]) => Effect.Effect<Value, Failure, Requirements>,
) => {
  const calls: string[] = [];
  const stub: typeof globalThis.fetch = (input) => {
    calls.push(requestedUrl(input));
    return Promise.resolve(new Response());
  };
  return effect(calls).pipe(Effect.provideService(FetchHttpClient.Fetch, stub));
};
const defectOf = <Value, Failure>(exit: Exit.Exit<Value, Failure>) =>
  Exit.isFailure(exit) ? exit.cause.pipe(Cause.findDefect, Result.getOrUndefined) : undefined;

it.effect('still refuses an undeclared fetch inside a marked transaction', () =>
  withStubFetch((calls) =>
    Effect.gen(function* undeclaredFetch() {
      const exit = yield* callFetch(PROOF_URL).pipe(insideDatabaseTransaction('test.undeclared'), Effect.exit);
      expect(defectOf(exit)).toBeInstanceOf(IoInsideDatabaseTransaction);
      expect(defectOf(exit)).toMatchObject({ io: 'outbound-fetch', operationKey: 'test.undeclared' });
      expect(calls).toEqual([]);
    }),
  ),
);

it.effect('lets a declared evidence call reach the fetch the mark replaced, then restores the mark', () =>
  withStubFetch((calls) =>
    Effect.gen(function* declaredFetch() {
      const original = yield* FetchHttpClient.Fetch;
      yield* Effect.gen(function* insideMark() {
        const mark = yield* OpenDatabaseTransaction;
        const refusing = yield* FetchHttpClient.Fetch;
        const response = yield* callFetch(PROOF_URL).pipe(evidence);
        expect(response.status).toBe(200);
        expect(calls).toEqual([PROOF_URL]);
        expect(yield* OpenDatabaseTransaction).toBe(mark);
        expect(yield* FetchHttpClient.Fetch).toBe(refusing);
        expect(refusing).not.toBe(original);
      }).pipe(insideDatabaseTransaction('test.declared'));
    }),
  ),
);

it.effect('lifts SpiceDB and module-transport refusals only inside the declared effect', () =>
  Effect.gen(function* transportRefusals() {
    const before = defectOf(yield* Effect.exit(refuseInsideDatabaseTransaction('spicedb', 'CheckPermission')));
    expect(before).toBeInstanceOf(IoInsideDatabaseTransaction);
    expect(before).toMatchObject({ io: 'spicedb', operationKey: 'test.transports' });
    yield* Effect.all([
      refuseInsideDatabaseTransaction('spicedb', 'CheckPermission'),
      refuseInsideDatabaseTransaction(MODULE_TRANSPORT, 'test.module'),
    ]).pipe(evidence);
    const after = defectOf(yield* Effect.exit(refuseInsideDatabaseTransaction(MODULE_TRANSPORT, 'test.module')));
    expect(after).toBeInstanceOf(IoInsideDatabaseTransaction);
    expect(after).toMatchObject({ io: MODULE_TRANSPORT, operationKey: 'test.transports' });
  }).pipe(insideDatabaseTransaction('test.transports')),
);

it.effect('keeps refusing a second pool acquisition inside a declared evidence call', () =>
  Effect.gen(function* poolStillGuarded() {
    const exit = yield* refuseInsideDatabaseTransaction(POOL_ACQUISITION, CONNECTION_POOL).pipe(
      evidence,
      insideDatabaseTransaction('test.pool'),
      Effect.exit,
    );
    expect(defectOf(exit)).toBeInstanceOf(IoInsideDatabaseTransaction);
    expect(defectOf(exit)).toMatchObject({ io: POOL_ACQUISITION, operationKey: 'test.pool' });
  }),
);

it.effect('gives a declared call inside nested marks the outermost original fetch', () =>
  withStubFetch((calls) =>
    Effect.gen(function* nestedMarks() {
      yield* callFetch('https://owner.test/nested').pipe(
        evidence,
        insideDatabaseTransaction('test.inner'),
        insideDatabaseTransaction('test.outer'),
      );
      expect(calls).toEqual(['https://owner.test/nested']);
      const inner = yield* Effect.service(OpenDatabaseTransaction).pipe(
        insideDatabaseTransaction('test.inner-after'),
        evidence,
        insideDatabaseTransaction('test.outer-after'),
      );
      expect(inner.pipe(Option.map((mark) => mark.operationKey))).toEqual(Option.some('test.inner-after'));
    }),
  ),
);

it.effect('is the identity outside any marked transaction', () =>
  withStubFetch((calls) =>
    Effect.gen(function* identity() {
      const fetch = yield* FetchHttpClient.Fetch;
      expect(Option.isNone(yield* Effect.service(OpenDatabaseTransaction).pipe(evidence))).toBe(true);
      expect(yield* Effect.service(FetchHttpClient.Fetch).pipe(evidence)).toBe(fetch);
      yield* callFetch('https://owner.test/outside').pipe(evidence);
      yield* refuseInsideDatabaseTransaction(POOL_ACQUISITION, CONNECTION_POOL).pipe(evidence);
      expect(calls).toEqual(['https://owner.test/outside']);
    }),
  ),
);
