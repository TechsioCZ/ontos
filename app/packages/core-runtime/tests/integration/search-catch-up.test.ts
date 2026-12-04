import { Context, Deferred, Effect, Fiber, Layer, Ref, Schema } from 'effect';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import {
  CoreSearchCatchUpStore,
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from '../../src/search/catch-up/contracts.ts';
import type { CoreSearchCatchUpStoreService } from '../../src/search/catch-up/contracts.ts';
import { makeCoreSearchCatchUpLive } from '../../src/search/catch-up/live.ts';
import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import {
  CoreSearchChangeKeySchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
  makeInMemoryCoreSearchProjectionStore,
} from '../../src/search/projection.ts';
import type { CoreSearchGenerationState } from '../../src/search/projection.ts';
import type { CoreSearchStructuredPage } from '../../src/search/structured/contracts.ts';
import { makeInMemoryCoreSearchStructuredSearch } from '../../src/search/structured/in-memory.ts';
import { makeCoreSearchStructuredStoreLive } from '../../src/search/structured/live.ts';
import { makeInMemoryCoreSearchCatchUp } from '../../src/testing/search-catch-up-in-memory.ts';
import { injectStatementFaults } from '../support/database-faults.ts';
import type { StatementFaultHook } from '../support/database-faults.ts';
import { makeTestDatabaseFromClient } from '../support/database.ts';
import { installSearchTestAuthority } from '../support/search-authority.ts';
import {
  generationOne,
  generationOps,
  generationThree,
  generationTwo,
  structuredFixture,
  structuredTestLayer,
} from '../support/structured-fixtures.ts';
import type { StructuredFixture } from '../support/structured-fixtures.ts';

/*
 * Real-PostgreSQL proof of Core Search covered change and staged catch-up: one snapshot per read,
 * promotion refused or fenced by a concurrent unpatched invalidation, crash and retry at the last
 * write of every catch-up command, retirement of an abandoned patched generation and activation of
 * empty generations. Sequential steps run against the in-memory oracle as well; interleavings are
 * made deterministic with a statement hook that pauses the observed fiber, or by observing the
 * native lock wait, never by timing.
 */

type Store = StructuredFixture['postgres'] & { readonly catchUpStore: CoreSearchCatchUpStoreService };
type Document = ReturnType<StructuredFixture['product']>;
interface Fence {
  readonly active: string;
  readonly invalidation: string;
}
interface Progress {
  readonly digest: string;
  readonly documentCount: number;
}

const compare =
  (live: Store, memory: Store) =>
  <A, E>(run: (store: Store) => Effect.Effect<A, E>) =>
    Effect.gen(function* compareResult() {
      const postgres = yield* run(live);
      expect(postgres).toEqual(yield* run(memory));
      return postgres;
    });
type Both = ReturnType<typeof compare>;

const proofFixture = Effect.fn('CatchUpProof.fixture')(function* proofFixture() {
  yield* installSearchTestAuthority();
  const live: CoreSearchCatchUpStoreService[] = [];
  const memory: Store[] = [];
  const fixture = yield* structuredFixture({
    makeCoreSearchProjectionStoreLive: (registrations) =>
      Layer.effectContext(
        Layer.build(
          Layer.merge(makeCoreSearchProjectionStoreLive(registrations), makeCoreSearchCatchUpLive(registrations)),
        ).pipe(Effect.tap((services) => Effect.sync(() => live.push(Context.get(services, CoreSearchCatchUpStore))))),
      ),
    makeCoreSearchStructuredStoreLive,
    makeInMemoryCoreSearchProjectionStore,
    makeInMemoryCoreSearchStructuredSearch: (registrations) =>
      makeInMemoryCoreSearchCatchUp(registrations).pipe(
        Effect.tap((stores) => Effect.sync(() => memory.push(stores))),
        Effect.orDie,
        Effect.andThen(makeInMemoryCoreSearchStructuredSearch(registrations)),
      ),
    makeTestDatabaseFromClient,
  });
  const liveStore: Store = { ...fixture.postgres, catchUpStore: yield* Effect.fromNullishOr(live.at(-1)) };
  const memoryStore = yield* Effect.fromNullishOr(memory.at(-1));
  return { both: compare(liveStore, memoryStore), fixture, live: liveStore, memory: memoryStore };
});
type Proof = Effect.Success<ReturnType<typeof proofFixture>>;

const changeKeyOf = Schema.decodeUnknownSync(CoreSearchChangeKeySchema);
const firstKey = changeKeyOf('catch-up-proof:first');
const secondKey = changeKeyOf('catch-up-proof:second');
const lateKey = changeKeyOf('catch-up-proof:late');
const coverage = { basis: 'owner-current' };
const initialRebuild = '1';
const stagedRebuild = '4';
const firstFence: Fence = { active: '1', invalidation: '0' };
const alphaId = 'alpha';
const bravoId = 'bravo';
const charlieId = 'charlie';
const deltaId = 'delta';
const echoId = 'echo';
const LOCK_OBSERVATIONS = 1000;
const RETIRE_BATCHES = 500;

const alpha = ({ product }: StructuredFixture) => product(alphaId, 'Alpha');
const bravo = ({ product }: StructuredFixture) => product(bravoId, 'Bravo');
const charlie = ({ product }: StructuredFixture, version: string) => product(charlieId, 'Charlie', {}, version);
const delta = ({ product }: StructuredFixture) => product(deltaId, 'Delta');
const echo = ({ product }: StructuredFixture, version: string) => product(echoId, 'Echo', {}, version);

// Scope IDs are allocated by each store, so only their local identity can be compared.
const comparable = ({ basis, next, ...page }: CoreSearchStructuredPage) => ({
  ...page,
  basis: { ...basis, scopeId: 'local' },
  next: next === undefined ? undefined : { ...next, scopeId: 'local' },
});
type ComparablePage = ReturnType<typeof comparable>;
const pageOf = (fixture: StructuredFixture) => (store: Store) =>
  store.structuredStore.queryPage(fixture.requestOf(), fixture.scope).pipe(Effect.map(comparable));
const generationOf = (fixture: StructuredFixture) => (store: Store) =>
  store.projectionStore.readGeneration(fixture.unit, fixture.scope);
const resourceIds = ({ hits }: ComparablePage) => hits.map(({ document }) => document.ref.resourceId);
const fenceOf = ({ activeRevision, invalidationRevision }: CoreSearchGenerationState): Fence => ({
  active: activeRevision,
  invalidation: invalidationRevision,
});

const coveredChange = ({ unit }: StructuredFixture, changeKey: string, document: Document, fence: Fence) =>
  Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
    changeKey,
    coverage,
    expectedActiveRevision: fence.active,
    expectedInvalidationRevision: fence.invalidation,
    mutation: { document, kind: 'upsert', projection: unit.projection },
  });
const stagingPatch = (
  { unit }: StructuredFixture,
  generationKey: string,
  changes: { readonly deletes: readonly Document['ref'][]; readonly documents: readonly Document[] },
) =>
  Schema.decodeUnknownEffect(CoreSearchStagingPatchSchema)({
    ...unit,
    changeKey: firstKey,
    deletes: changes.deletes,
    documents: changes.documents,
    generationKey,
    kind: 'patch',
  });
const coveredActivation = (
  { unit }: StructuredFixture,
  activation: { readonly covered: string; readonly fence: Fence; readonly progress: Progress },
) =>
  Schema.decodeUnknownEffect(CoreSearchCoveredActivationSchema)({
    ...unit,
    coverage,
    coveredChangeKeys: [firstKey],
    coveredInvalidationRevision: activation.covered,
    expectedActiveRevision: activation.fence.active,
    expectedDigest: activation.progress.digest,
    expectedDocumentCount: activation.progress.documentCount,
    expectedInvalidationRevision: activation.fence.invalidation,
    generationKey: generationTwo,
    kind: 'activate',
  });

/** G1 serves Alpha and Bravo; G2 is staged with Alpha and Delta under the fence G1 left. */
const stageRebuild = Effect.fn('CatchUpProof.stageRebuild')(function* stageRebuild(
  fixture: StructuredFixture,
  both: Both,
) {
  const initial = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationOne);
  yield* both((store) => initial(store).begin(initialRebuild));
  const staged = yield* both((store) => initial(store).stage([alpha(fixture), bravo(fixture)]));
  yield* both((store) => initial(store).activate(staged));
  const rebuild = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationTwo, firstFence);
  yield* both((store) => rebuild(store).begin(stagedRebuild));
  yield* both((store) => rebuild(store).stage([alpha(fixture), delta(fixture)]));
});

/**
 * Charlie arrives through a covered change on G1 and is patched into G2. Returns the covered
 * activation of G2; G1 then serves Alpha, Bravo and Charlie, G2 would serve Alpha, Charlie, Delta.
 */
const stageCoveredCatchUp = Effect.fn('CatchUpProof.stageCoveredCatchUp')(function* stageCoveredCatchUp(
  fixture: StructuredFixture,
  both: Both,
) {
  const { context } = fixture;
  yield* stageRebuild(fixture, both);
  const change = yield* coveredChange(fixture, firstKey, charlie(fixture, '5'), firstFence);
  const changed = yield* both(({ catchUpStore }) => catchUpStore.applyCoveredChange(change, context));
  const patch = yield* stagingPatch(fixture, generationTwo, { deletes: [], documents: [charlie(fixture, '5')] });
  const progress = yield* both(({ catchUpStore }) => catchUpStore.patchStaging(patch, context));
  return yield* coveredActivation(fixture, {
    covered: changed.invalidationRevision,
    fence: firstFence,
    progress,
  });
});

const SELECT = /^\s*select\b/iu;
const afterFirstSelect = (earlier: readonly string[]) => earlier.some((statement) => SELECT.test(statement));
const atFirstStatement = (earlier: readonly string[]) => earlier.length === 0;
const afterUnitLock = (earlier: readonly string[]) =>
  earlier.some((statement) => statement.includes('pg_advisory_xact_lock'));

/** Pauses the observed fiber once, before the first statement for which `due` holds. */
const statementPause = Effect.fn('CatchUpProof.statementPause')(function* statementPause(
  due: (earlier: readonly string[]) => boolean,
) {
  const paused = yield* Deferred.make<null>();
  const resume = yield* Deferred.make<null>();
  const seen = yield* Ref.make<readonly string[]>([]);
  const hook: StatementFaultHook = (statement) =>
    Ref.getAndUpdate(seen, (earlier) => [...earlier, statement]).pipe(
      Effect.flatMap((earlier) =>
        due(earlier)
          ? Deferred.succeed(paused, null).pipe(
              Effect.flatMap((first) => (first ? Deferred.await(resume) : Effect.void)),
            )
          : Effect.void,
      ),
    );
  return { hook, paused, resume };
});
type StatementPause = Effect.Success<ReturnType<typeof statementPause>>;
const awaitPause = ({ paused }: StatementPause) => Deferred.await(paused);
const release = ({ resume }: StatementPause) => Deferred.succeed(resume, null);

/** A page read of the live store paused after its first SELECT, when its snapshot is taken. */
const pausedRead = Effect.fn('CatchUpProof.pausedRead')(function* pausedRead(fixture: StructuredFixture, live: Store) {
  const pause = yield* statementPause(afterFirstSelect);
  const reading = yield* Effect.forkChild(pageOf(fixture)(live).pipe(injectStatementFaults(pause.hook)));
  yield* awaitPause(pause);
  return { pause, reading };
});

const proveOneCut = Effect.fn('CatchUpProof.oneCut')(function* proveOneCut({ both, fixture, live, memory }: Proof) {
  const { context } = fixture;
  const activation = yield* stageCoveredCatchUp(fixture, both);
  const served = yield* both(pageOf(fixture));
  expect(resourceIds(served)).toEqual([alphaId, bravoId, charlieId]);
  const promotion = yield* pausedRead(fixture, live);
  const promoted = yield* live.catchUpStore.activateCovered(activation, context);
  yield* release(promotion.pause);
  expect(yield* Fiber.join(promotion.reading)).toEqual(served);
  expect(yield* memory.catchUpStore.activateCovered(activation, context)).toEqual(promoted);
  const activated = yield* both(pageOf(fixture));
  expect(resourceIds(activated)).toEqual([alphaId, charlieId, deltaId]);

  const fence = fenceOf(yield* both(generationOf(fixture)));
  const change = yield* coveredChange(fixture, secondKey, echo(fixture, '6'), fence);
  const changing = yield* pausedRead(fixture, live);
  const changed = yield* live.catchUpStore.applyCoveredChange(change, context);
  yield* release(changing.pause);
  expect(yield* Fiber.join(changing.reading)).toEqual(activated);
  expect(yield* memory.catchUpStore.applyCoveredChange(change, context)).toEqual(changed);
  expect(resourceIds(yield* both(pageOf(fixture)))).toEqual([alphaId, charlieId, deltaId, echoId]);
});

/** The unpatched invalidation commits before the activation takes the unit lock. */
const proveRefusedPromotion = Effect.fn('CatchUpProof.refusedPromotion')(function* proveRefusedPromotion({
  both,
  fixture,
  live,
}: Proof) {
  const { context, unit } = fixture;
  const activation = yield* stageCoveredCatchUp(fixture, both);
  const served = yield* both(pageOf(fixture));
  const pause = yield* statementPause(atFirstStatement);
  const promoting = yield* Effect.forkChild(
    live.catchUpStore.activateCovered(activation, context).pipe(injectStatementFaults(pause.hook)),
  );
  yield* awaitPause(pause);
  yield* live.projectionStore.invalidate({ ...unit, changeKey: lateKey }, context);
  const invalidated = yield* generationOf(fixture)(live);
  yield* release(pause);
  expect(yield* Effect.flip(Fiber.join(promoting))).toBeInstanceOf(CoreSearchProjectionInvalid);
  expect(yield* generationOf(fixture)(live)).toEqual(invalidated);
  expect(invalidated.activeGenerationKey).toBe(generationOne);
  expect(yield* Effect.flip(pageOf(fixture)(live))).toBeInstanceOf(CoreSearchProjectionUnavailable);
  // Re-covering the late invalidation reopens G1, not the refused G2.
  yield* generationOps(fixture, live.projectionStore, generationOne, fenceOf(invalidated)).checkpoint();
  const reopened = yield* pageOf(fixture)(live);
  expect({ hits: reopened.hits, total: reopened.total }).toEqual({ hits: served.hits, total: served.total });
});

const UnitLockKeySchema = Schema.fromJsonString(Schema.Array(Schema.String));
/** The advisory lock key every writer, invalidation and retirement of the unit takes. */
const unitLockKey = ({ moduleId, projection, resourceType, tenantId }: StructuredFixture['unit']) =>
  Schema.encodeSync(UnitLockKeySchema)([
    tenantId,
    moduleId,
    resourceType,
    projection.writerModuleKey,
    projection.projectionKey,
    projection.sliceKey,
  ]);
const UNIT_LOCK_WAITER = `select exists (
  select 1 from pg_locks
  where locktype = 'advisory' and not granted and objsubid = 1
    and ((classid::bigint << 32) | objid::bigint) = hashtextextended($1::text, 0)
) as waiting`;
/** Observes the native lock table until a session waits on the unit lock, at most `remaining` times. */
const observeUnitLockWaiter = (
  fixture: Pick<StructuredFixture, 'admin' | 'unit'>,
  remaining: number,
): Effect.Effect<boolean, Effect.Error<ReturnType<StructuredFixture['admin']['unsafe']>>> =>
  fixture.admin
    .unsafe<{ readonly waiting: boolean }>(UNIT_LOCK_WAITER, [unitLockKey(fixture.unit)])
    .pipe(
      Effect.flatMap(([row]) =>
        row?.waiting === true || remaining === 0
          ? Effect.succeed(row?.waiting === true)
          : observeUnitLockWaiter(fixture, remaining - 1),
      ),
    );

/** The invalidation queues behind the activation that holds the unit lock. */
const proveQueuedInvalidation = Effect.fn('CatchUpProof.queuedInvalidation')(function* proveQueuedInvalidation({
  both,
  fixture,
  live,
}: Proof) {
  const { context, unit } = fixture;
  const activation = yield* stageCoveredCatchUp(fixture, both);
  const pause = yield* statementPause(afterUnitLock);
  const promoting = yield* Effect.forkChild(
    live.catchUpStore.activateCovered(activation, context).pipe(injectStatementFaults(pause.hook)),
  );
  yield* awaitPause(pause);
  const invalidating = yield* Effect.forkChild(
    live.projectionStore.invalidate({ ...unit, changeKey: lateKey }, context),
  );
  expect(yield* observeUnitLockWaiter(fixture, LOCK_OBSERVATIONS)).toBe(true);
  expect(invalidating.pollUnsafe()).toBeUndefined();
  yield* release(pause);
  expect(yield* Fiber.join(promoting)).toMatchObject({ generationKey: generationTwo, status: 'active' });
  const late = yield* Fiber.join(invalidating);
  const closed = yield* generationOf(fixture)(live);
  expect(closed).toMatchObject({
    activeGenerationKey: generationTwo,
    coveredInvalidationRevision: activation.coveredInvalidationRevision,
    invalidationRevision: late.invalidationRevision,
  });
  expect(late.invalidationRevision).not.toBe(activation.coveredInvalidationRevision);
  expect(yield* Effect.flip(pageOf(fixture)(live))).toBeInstanceOf(CoreSearchProjectionUnavailable);
  // No covered change can start from an open interval; the fence stays closed.
  const refused = yield* coveredChange(fixture, secondKey, echo(fixture, '7'), fenceOf(closed));
  expect(yield* Effect.flip(live.catchUpStore.applyCoveredChange(refused, context))).toBeInstanceOf(
    CoreSearchProjectionInvalid,
  );
  expect(yield* Effect.flip(pageOf(fixture)(live))).toBeInstanceOf(CoreSearchProjectionUnavailable);
  // The owner applies the late change and covers it; only then G2 serves again.
  yield* live.projectionStore.applyChange(
    { changeKey: lateKey, mutation: { document: echo(fixture, '7'), kind: 'upsert', projection: unit.projection } },
    context,
  );
  const applied = yield* generationOf(fixture)(live);
  yield* generationOps(fixture, live.projectionStore, generationTwo, fenceOf(applied)).checkpoint();
  expect(resourceIds(yield* pageOf(fixture)(live))).toEqual([alphaId, charlieId, deltaId, echoId]);
});

const LEDGER = `select change_key as "changeKey", revision::text as revision, covered_advanced as "coveredAdvanced",
    covered_fingerprint as "coveredFingerprint"
  from core.search_projection_invalidations where tenant_id = $1 and change_key = $2 order by revision`;
const RECEIPTS = `select staging_json -> 'patchReceipts' as receipts
  from core.search_projection_rebuilds where tenant_id = $1`;
interface LedgerRow {
  readonly changeKey: string;
  readonly coveredAdvanced: boolean | null;
  readonly coveredFingerprint: string | null;
  readonly revision: string;
}
interface ReceiptRow {
  readonly receipts: readonly { readonly changeKey: string; readonly fingerprint: string; readonly revision: string }[];
}

/** Durable catch-up state of the key: the generation state, its ledger rows and the stage receipts. */
const durableState = Effect.fn('CatchUpProof.durableState')(function* durableState(
  fixture: StructuredFixture,
  live: Store,
  changeKey: string,
) {
  const { admin, unit } = fixture;
  const generation = yield* generationOf(fixture)(live);
  const ledger = yield* admin.unsafe<LedgerRow>(LEDGER, [unit.tenantId, changeKey]);
  const receipts = yield* admin.unsafe<ReceiptRow>(RECEIPTS, [unit.tenantId]);
  return { generation, ledger, receipts };
});

const REBUILD_UPDATE = /^\s*update\s+"core"\."search_projection_rebuilds"\s/u;
const finalRebuildUpdate = (statement: string) => REBUILD_UPDATE.test(statement);
const stagingProgressUpdate = (statement: string) =>
  REBUILD_UPDATE.test(statement) && statement.includes("'documentCount'");
const injectedCrash = () =>
  new SqlError({
    reason: new UnknownError({ cause: new Error('Injected crash'), message: 'Injected crash at the last write' }),
  });
const crashAt =
  (lastWrite: (statement: string) => boolean, crashes: Ref.Ref<number>): StatementFaultHook =>
  (statement) =>
    lastWrite(statement)
      ? Ref.update(crashes, (count) => count + 1).pipe(Effect.andThen(Effect.fail(injectedCrash())))
      : Effect.void;

/**
 * Crashes the live command at its last write, then retries it twice in both stores: the crash
 * leaves the durable state as it was, the first retry commits, the second replays it unchanged.
 */
const crashAndRetry = <A, E>(
  { both, fixture, live }: Proof,
  lastWrite: (statement: string) => boolean,
  command: (store: Store) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* crashAndRetryCommand() {
    const before = yield* durableState(fixture, live, firstKey);
    const crashes = yield* Ref.make(0);
    const crashed = yield* Effect.flip(command(live).pipe(injectStatementFaults(crashAt(lastWrite, crashes))));
    expect(crashed).toBeInstanceOf(CoreSearchProjectionUnavailable);
    expect(yield* Ref.get(crashes)).toBe(1);
    expect(yield* durableState(fixture, live, firstKey)).toEqual(before);
    const retried = yield* both(command);
    const committed = yield* durableState(fixture, live, firstKey);
    expect(yield* both(command)).toEqual(retried);
    expect(yield* durableState(fixture, live, firstKey)).toEqual(committed);
    return { committed, retried };
  });

const proveCrashRetry = Effect.fn('CatchUpProof.crashRetry')(function* proveCrashRetry(proof: Proof) {
  const { both, fixture } = proof;
  const { context } = fixture;
  yield* stageRebuild(fixture, both);
  const change = yield* coveredChange(fixture, firstKey, charlie(fixture, '5'), firstFence);
  const changed = yield* crashAndRetry(proof, finalRebuildUpdate, ({ catchUpStore }) =>
    catchUpStore.applyCoveredChange(change, context),
  );
  expect(changed.committed.ledger).toHaveLength(1);
  const patch = yield* stagingPatch(fixture, generationTwo, { deletes: [], documents: [charlie(fixture, '5')] });
  const patched = yield* crashAndRetry(proof, stagingProgressUpdate, ({ catchUpStore }) =>
    catchUpStore.patchStaging(patch, context),
  );
  expect(patched.committed.receipts[0]?.receipts).toHaveLength(1);
  const activation = yield* coveredActivation(fixture, {
    covered: changed.retried.invalidationRevision,
    fence: firstFence,
    progress: patched.retried,
  });
  const promoted = yield* crashAndRetry(proof, finalRebuildUpdate, ({ catchUpStore }) =>
    catchUpStore.activateCovered(activation, context),
  );
  expect(promoted.committed.generation.activeGenerationKey).toBe(generationTwo);
  expect(promoted.committed.ledger).toEqual(changed.committed.ledger);
  yield* both(generationOf(fixture));
  expect(resourceIds(yield* both(pageOf(fixture)))).toEqual([alphaId, charlieId, deltaId]);
});

const SCOPE =
  'select scope_id::text as "scopeId" from core.search_structured_scopes where tenant_id = $1 and generation_key = $2';
const GENERATION_ROWS = `select
  (select count(*) from core.search_index_entries where tenant_id = $1 and generation_key = $2)::integer as "indexRows",
  (select count(*) from core.search_structured_scopes where tenant_id = $1 and generation_key = $2)::integer as scopes,
  (select count(*) from core.search_structured_entries where tenant_id = $1 and scope_id = $3::bigint)::integer as entries,
  (select count(*) from core.search_structured_members where tenant_id = $1 and scope_id = $3::bigint)::integer as members,
  (select count(*) from core.search_structured_keys where tenant_id = $1 and scope_id = $3::bigint)::integer as keys,
  (select count(*) from core.search_structured_codes where tenant_id = $1 and scope_id = $3::bigint)::integer as codes,
  (select count(*) from core.search_structured_typo_terms where tenant_id = $1 and scope_id = $3::bigint)::integer as "typoTerms"`;
interface GenerationRows {
  readonly codes: number;
  readonly entries: number;
  readonly indexRows: number;
  readonly keys: number;
  readonly members: number;
  readonly scopes: number;
  readonly typoTerms: number;
}

/** Retires one row per call until done; the active page never changes in between. */
const drain = Effect.fn('CatchUpProof.drain')(function* drain(
  fixture: StructuredFixture,
  store: Store,
  page: ComparablePage,
) {
  const batch = (remaining: number): Effect.Effect<boolean, Effect.Error<ReturnType<ReturnType<typeof pageOf>>>> =>
    Effect.gen(function* retireBatch() {
      const retired = yield* store.structuredStore.retireGenerations(
        { maxRows: 1, unit: fixture.unit },
        fixture.context,
      );
      expect(retired.deletedRows).toBeLessThanOrEqual(1);
      expect(yield* pageOf(fixture)(store)).toEqual(page);
      return retired.done || remaining === 0 ? retired.done : yield* batch(remaining - 1);
    });
  expect(yield* batch(RETIRE_BATCHES)).toBe(true);
});

const proveAbandonedRetired = Effect.fn('CatchUpProof.abandonedRetired')(function* proveAbandonedRetired({
  both,
  fixture,
  live,
  memory,
}: Proof) {
  const { admin, context, unit } = fixture;
  const initial = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationOne);
  yield* both((store) => initial(store).begin(initialRebuild));
  const staged = yield* both((store) => initial(store).stage([alpha(fixture)]));
  yield* both((store) => initial(store).activate(staged));
  const abandoned = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationTwo, firstFence);
  yield* both((store) => abandoned(store).begin('2'));
  yield* both((store) => abandoned(store).stage([bravo(fixture)]));
  yield* both(({ projectionStore }) => projectionStore.invalidate({ ...unit, changeKey: firstKey }, context));
  const patch = yield* stagingPatch(fixture, generationTwo, { deletes: [], documents: [charlie(fixture, '3')] });
  const receipt = yield* both(({ catchUpStore }) => catchUpStore.patchStaging(patch, context));
  expect(receipt.documentCount).toBe(2);
  const fence = fenceOf(yield* both(generationOf(fixture)));
  const superseding = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationThree, fence);
  yield* both((store) => superseding(store).begin(stagedRebuild));
  const ready = yield* both((store) => superseding(store).stage([alpha(fixture), delta(fixture)]));
  yield* both((store) => superseding(store).activate(ready));
  const page = yield* both(pageOf(fixture));
  expect(resourceIds(page)).toEqual([alphaId, deltaId]);

  const [scope] = yield* admin.unsafe<{ readonly scopeId: string }>(SCOPE, [unit.tenantId, generationTwo]);
  const scopeId = yield* Effect.fromNullishOr(scope?.scopeId);
  const rowsOfAbandoned = admin.unsafe<GenerationRows>(GENERATION_ROWS, [unit.tenantId, generationTwo, scopeId]);
  expect((yield* rowsOfAbandoned)[0]).toMatchObject({ entries: 2, indexRows: 2, scopes: 1 });
  yield* drain(fixture, live, page);
  yield* drain(fixture, memory, page);
  expect(yield* rowsOfAbandoned).toEqual([
    { codes: 0, entries: 0, indexRows: 0, keys: 0, members: 0, scopes: 0, typoTerms: 0 },
  ]);
  expect(yield* both(pageOf(fixture))).toEqual(page);
});

const proveEmptyActivation = Effect.fn('CatchUpProof.emptyActivation')(function* proveEmptyActivation({
  both,
  fixture,
}: Proof) {
  const { context, unit } = fixture;
  const empty = { hits: [], total: 0 };
  const initial = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationOne);
  const begun = yield* both((store) => initial(store).begin(initialRebuild));
  expect(begun.documentCount).toBe(0);
  yield* both((store) => initial(store).activate(begun));
  expect(yield* both(pageOf(fixture))).toMatchObject(empty);

  const fence = fenceOf(yield* both(generationOf(fixture)));
  const emptied = ({ projectionStore }: Store) => generationOps(fixture, projectionStore, generationTwo, fence);
  yield* both((store) => emptied(store).begin('2'));
  yield* both((store) => emptied(store).stage([alpha(fixture)]));
  const invalidated = yield* both(({ projectionStore }) =>
    projectionStore.invalidate({ ...unit, changeKey: firstKey }, context),
  );
  const patch = yield* stagingPatch(fixture, generationTwo, { deletes: [alpha(fixture).ref], documents: [] });
  const progress = yield* both(({ catchUpStore }) => catchUpStore.patchStaging(patch, context));
  expect(progress.documentCount).toBe(0);
  const activation = yield* coveredActivation(fixture, {
    covered: invalidated.invalidationRevision,
    fence,
    progress,
  });
  const promoted = yield* both(({ catchUpStore }) => catchUpStore.activateCovered(activation, context));
  expect(promoted).toMatchObject({ documentCount: 0, generationKey: generationTwo, status: 'active' });
  expect(yield* both(pageOf(fixture))).toMatchObject(empty);
});

it.layer(structuredTestLayer, { excludeTestServices: true })('catch-up PostgreSQL proof', (suite) => {
  suite.effect('a REPEATABLE READ page sees one cut across a covered activation and a covered change', () =>
    proofFixture().pipe(Effect.flatMap(proveOneCut)),
  );
  suite.effect('an unpatched invalidation committed before the unit lock refuses the covered activation', () =>
    proofFixture().pipe(Effect.flatMap(proveRefusedPromotion)),
  );
  suite.effect('an invalidation queued behind the activation closes the read fence until it is covered', () =>
    proofFixture().pipe(Effect.flatMap(proveQueuedInvalidation)),
  );
  suite.effect('a crash at the last write of each catch-up command rolls back and its retries are idempotent', () =>
    proofFixture().pipe(Effect.flatMap(proveCrashRetry)),
  );
  suite.effect('retires an abandoned patched staging generation in single-row batches', () =>
    proofFixture().pipe(Effect.flatMap(proveAbandonedRetired)),
  );
  suite.effect('activates an empty generation plainly and through a covered patch that deleted its only document', () =>
    proofFixture().pipe(Effect.flatMap(proveEmptyActivation)),
  );
});
