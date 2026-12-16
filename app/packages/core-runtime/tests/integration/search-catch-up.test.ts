import { Clock, Context, Deferred, Effect, Fiber, Layer, Ref, Schema, Struct } from 'effect';
import { SqlError, UnknownError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import {
  CoreSearchCatchUpStore,
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from '../../src/search/catch-up/contracts.ts';
import type { CoreSearchCatchUpStoreService, CoreSearchCoveredChange } from '../../src/search/catch-up/contracts.ts';
import { makeCoreSearchCatchUpLive } from '../../src/search/catch-up/live.ts';
import { makeCoreSearchProjectionStoreLive } from '../../src/search/persistence.ts';
import {
  CoreSearchChangeKeySchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionUnavailable,
  makeInMemoryCoreSearchProjectionStore,
} from '../../src/search/projection.ts';
import type { CoreSearchGenerationState, CoreSearchProjectionRegistration } from '../../src/search/projection.ts';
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
 * native lock wait, never by timing. A paused activation holds the unit advisory lock that
 * lockProjectionUnit takes, not the shared composition-authority lock every worker transaction
 * takes first. Every forked command is scope-owned, so a failed expectation interrupts it before
 * the connection pools close.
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

const expectInvalid = <A, E>(command: Effect.Effect<A, E>) =>
  Effect.gen(function* assertInvalid() {
    expect(yield* Effect.flip(command)).toBeInstanceOf(CoreSearchProjectionInvalid);
  });

const recordCheckpoint = (
  counts: number[],
  evidence: Parameters<CoreSearchProjectionRegistration['validateCoverage']>[0],
) =>
  Effect.sync(() => {
    if (evidence.kind === 'checkpoint') {
      counts.push(evidence.documentCount);
    }
  });

const observeCheckpoints = (counts: number[], registrations: readonly CoreSearchProjectionRegistration[]) =>
  registrations.map((registration): CoreSearchProjectionRegistration => ({
    ...registration,
    validateCoverage: (evidence, context) =>
      registration.validateCoverage(evidence, context).pipe(Effect.tap(() => recordCheckpoint(counts, evidence))),
  }));

const proofFixture = Effect.fn('CatchUpProof.fixture')(function* proofFixture() {
  yield* installSearchTestAuthority();
  const live: CoreSearchCatchUpStoreService[] = [];
  const liveCheckpoints: number[] = [];
  const memoryCheckpoints: number[] = [];
  const memory: Store[] = [];
  const fixture = yield* structuredFixture({
    makeCoreSearchProjectionStoreLive: (registrations) =>
      Layer.effectContext(
        Layer.build(
          Layer.merge(
            makeCoreSearchProjectionStoreLive(observeCheckpoints(liveCheckpoints, registrations)),
            makeCoreSearchCatchUpLive(observeCheckpoints(liveCheckpoints, registrations)),
          ),
        ).pipe(Effect.tap((services) => Effect.sync(() => live.push(Context.get(services, CoreSearchCatchUpStore))))),
      ),
    makeCoreSearchStructuredStoreLive,
    makeInMemoryCoreSearchProjectionStore: (registrations) =>
      makeInMemoryCoreSearchProjectionStore(observeCheckpoints(memoryCheckpoints, registrations ?? [])),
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
  return {
    both: compare(liveStore, memoryStore),
    fixture,
    live: liveStore,
    liveCheckpoints,
    memory: memoryStore,
    memoryCheckpoints,
  };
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

// Scope IDs and row handles are allocated by each store, so only their local identity can be compared.
const comparable = ({ basis, hits, next, ...page }: CoreSearchStructuredPage) => ({
  ...page,
  basis: { ...basis, scopeId: 'local' },
  hits: hits.map((hit) => Struct.omit(hit, ['key'])),
  next: next === undefined ? undefined : { ...Struct.omit(next, ['key']), scopeId: 'local' },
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

const upsert = ({ unit }: StructuredFixture, document: Document) =>
  ({ document, kind: 'upsert', projection: unit.projection }) as const;
const remove = ({ unit }: StructuredFixture, ref: Document['ref'], projectionVersion: string) =>
  ({ kind: 'delete', projection: unit.projection, projectionVersion, ref }) as const;
const coveredChange = (
  changeKey: string,
  mutations: readonly (ReturnType<typeof upsert> | ReturnType<typeof remove>)[],
  fence: Fence,
) => ({
  changeKey,
  coverage,
  expectedActiveRevision: fence.active,
  expectedInvalidationRevision: fence.invalidation,
  mutations,
});
const decodeCoveredChange = Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema);
const firstChange = (fixture: StructuredFixture) =>
  decodeCoveredChange(
    coveredChange(
      firstKey,
      [remove(fixture, bravo(fixture).ref, '6'), upsert(fixture, charlie(fixture, '5'))],
      firstFence,
    ),
  );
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
const firstPatch = (fixture: StructuredFixture) =>
  stagingPatch(fixture, generationTwo, { deletes: [bravo(fixture).ref], documents: [charlie(fixture, '5')] });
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

/** G1 serves Alpha and Bravo; G2 is staged with Alpha, Bravo and Delta under the fence G1 left. */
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
  yield* both((store) => rebuild(store).stage([alpha(fixture), bravo(fixture), delta(fixture)]));
});

/**
 * Charlie replaces Bravo through one covered change on G1 and one patch on G2. Returns the
 * covered activation of G2; G1 serves Alpha and Charlie, G2 would serve Alpha, Charlie, Delta.
 */
const stageCoveredCatchUp = Effect.fn('CatchUpProof.stageCoveredCatchUp')(function* stageCoveredCatchUp(
  fixture: StructuredFixture,
  both: Both,
) {
  const { context } = fixture;
  yield* stageRebuild(fixture, both);
  const change = yield* firstChange(fixture);
  const changed = yield* both(({ catchUpStore }) => catchUpStore.applyCoveredChange(change, context));
  const patch = yield* firstPatch(fixture);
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
/** The unit lock call of lockProjectionUnit as the statement hook sees it; its key is always a parameter. */
const UNIT_LOCK_CALL = 'pg_advisory_xact_lock(hashtextextended($1, 0))';
const isUnitLock = (statement: string) => statement.includes(UNIT_LOCK_CALL);
/** Due after the unit lock of lockProjectionUnit was taken, while the transaction still holds it. */
const afterUnitLock = (earlier: readonly string[]) => earlier.some(isUnitLock);
/** Due at the unit lock statement of lockProjectionUnit, before it is sent. */
const atUnitLock = (_earlier: readonly string[], statement: string) => isUnitLock(statement);

/** Pauses the observed fiber once, before the first statement for which `due` holds. */
const statementPause = Effect.fn('CatchUpProof.statementPause')(function* statementPause(
  due: (earlier: readonly string[], statement: string) => boolean,
) {
  const paused = yield* Deferred.make<null>();
  const resume = yield* Deferred.make<null>();
  const seen = yield* Ref.make<readonly string[]>([]);
  const hook: StatementFaultHook = (statement) =>
    Ref.getAndUpdate(seen, (earlier) => [...earlier, statement]).pipe(
      Effect.flatMap((earlier) =>
        due(earlier, statement)
          ? Deferred.succeed(paused, null).pipe(
              Effect.flatMap((first) => (first ? Deferred.await(resume) : Effect.void)),
            )
          : Effect.void,
      ),
    );
  return { hook, paused, resume };
});
type StatementPause = Effect.Success<ReturnType<typeof statementPause>>;
/** Waits until the observed fiber reaches its pause; fails the proof at once if the fiber ends first. */
const awaitPause = Effect.fn('CatchUpProof.awaitPause')(function* awaitPause(
  { paused }: StatementPause,
  observed: Fiber.Fiber<unknown, unknown>,
) {
  const reached = yield* Effect.raceFirst(
    Deferred.await(paused).pipe(Effect.as(true)),
    Fiber.await(observed).pipe(Effect.as(false)),
  );
  expect(reached).toBe(true);
});
const release = ({ resume }: StatementPause) => Deferred.succeed(resume, null);

/** A page read of the live store paused after its first SELECT, when its snapshot is taken. */
const pausedRead = Effect.fn('CatchUpProof.pausedRead')(function* pausedRead(fixture: StructuredFixture, live: Store) {
  const pause = yield* statementPause(afterFirstSelect);
  const reading = yield* Effect.forkScoped(pageOf(fixture)(live).pipe(injectStatementFaults(pause.hook)));
  yield* awaitPause(pause, reading);
  return { pause, reading };
});

const proveOneCut = Effect.fn('CatchUpProof.oneCut')(function* proveOneCut({ both, fixture, live, memory }: Proof) {
  const { context } = fixture;
  const activation = yield* stageCoveredCatchUp(fixture, both);
  const served = yield* both(pageOf(fixture));
  expect(resourceIds(served)).toEqual([alphaId, charlieId]);
  const promotion = yield* pausedRead(fixture, live);
  const promoted = yield* live.catchUpStore.activateCovered(activation, context);
  yield* release(promotion.pause);
  expect(yield* Fiber.join(promotion.reading)).toEqual(served);
  expect(yield* memory.catchUpStore.activateCovered(activation, context)).toEqual(promoted);
  const activated = yield* both(pageOf(fixture));
  expect(resourceIds(activated)).toEqual([alphaId, charlieId, deltaId]);

  const fence = fenceOf(yield* both(generationOf(fixture)));
  const change = yield* decodeCoveredChange(
    coveredChange(secondKey, [remove(fixture, delta(fixture).ref, '7'), upsert(fixture, echo(fixture, '7'))], fence),
  );
  const changing = yield* pausedRead(fixture, live);
  const changed = yield* live.catchUpStore.applyCoveredChange(change, context);
  yield* release(changing.pause);
  expect(yield* Fiber.join(changing.reading)).toEqual(activated);
  expect(yield* memory.catchUpStore.applyCoveredChange(change, context)).toEqual(changed);
  expect(resourceIds(yield* both(pageOf(fixture)))).toEqual([alphaId, charlieId, echoId]);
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
  const promoting = yield* Effect.forkScoped(
    live.catchUpStore.activateCovered(activation, context).pipe(injectStatementFaults(pause.hook)),
  );
  yield* awaitPause(pause, promoting);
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

/**
 * The invalidation queues behind the activation paused after the unit lock of lockProjectionUnit.
 * The invalidation itself is paused at its own unit lock statement first, so the lock observation
 * covers one statement, not a connection handshake.
 */
const proveQueuedInvalidation = Effect.fn('CatchUpProof.queuedInvalidation')(function* proveQueuedInvalidation({
  both,
  fixture,
  live,
}: Proof) {
  const { context, unit } = fixture;
  const activation = yield* stageCoveredCatchUp(fixture, both);
  const pause = yield* statementPause(afterUnitLock);
  const promoting = yield* Effect.forkScoped(
    live.catchUpStore.activateCovered(activation, context).pipe(injectStatementFaults(pause.hook)),
  );
  yield* awaitPause(pause, promoting);
  const queued = yield* statementPause(atUnitLock);
  const invalidating = yield* Effect.forkScoped(
    live.projectionStore.invalidate({ ...unit, changeKey: lateKey }, context).pipe(injectStatementFaults(queued.hook)),
  );
  yield* awaitPause(queued, invalidating);
  yield* release(queued);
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
  // applyCoveredChange rejects the already-open invalidation interval.
  const refused = yield* decodeCoveredChange(
    coveredChange(secondKey, [upsert(fixture, echo(fixture, '7'))], fenceOf(closed)),
  );
  expect(yield* Effect.flip(live.catchUpStore.applyCoveredChange(refused, context))).toBeInstanceOf(
    CoreSearchProjectionInvalid,
  );
  expect(yield* Effect.flip(pageOf(fixture)(live))).toBeInstanceOf(CoreSearchProjectionUnavailable);
  // Ordinary applyChange commits the mutation without reopening the read fence.
  yield* live.projectionStore.applyChange(
    { changeKey: lateKey, mutation: { document: echo(fixture, '7'), kind: 'upsert', projection: unit.projection } },
    context,
  );
  expect(yield* Effect.flip(pageOf(fixture)(live))).toBeInstanceOf(CoreSearchProjectionUnavailable);

  // An independent owner checkpoint reopens G2, now including Echo.
  const applied = yield* generationOf(fixture)(live);
  yield* generationOps(fixture, live.projectionStore, generationTwo, fenceOf(applied)).checkpoint();
  expect(resourceIds(yield* pageOf(fixture)(live))).toEqual([alphaId, charlieId, deltaId, echoId]);
});

const LEDGER = `select change_key as "changeKey", revision::text as revision, covered_advanced as "coveredAdvanced",
    covered_fingerprint as "coveredFingerprint"
  from core.search_projection_invalidations where tenant_id = $1 order by revision`;
const REBUILDS = `select to_jsonb(rebuild) as state, staging_json -> 'patchReceipts' as receipts
  from core.search_projection_rebuilds as rebuild where tenant_id = $1`;
const DOCUMENTS = `select to_jsonb(entry) as state from core.search_index_entries as entry
  where tenant_id = $1 order by generation_key, source_resource_id`;
interface LedgerRow {
  readonly changeKey: string;
  readonly coveredAdvanced: boolean | null;
  readonly coveredFingerprint: string | null;
  readonly revision: string;
}
interface RebuildRow {
  readonly receipts: readonly { readonly changeKey: string; readonly fingerprint: string; readonly revision: string }[];
  readonly state: unknown;
}

/** Snapshot both generations, their documents, the ledger and the complete read page. */
const durableState = Effect.fn('CatchUpProof.durableState')(function* durableState(
  fixture: StructuredFixture,
  live: Store,
) {
  const { admin, unit } = fixture;
  const generation = yield* generationOf(fixture)(live);
  const ledger = yield* admin.unsafe<LedgerRow>(LEDGER, [unit.tenantId]);
  const rebuilds = yield* admin.unsafe<RebuildRow>(REBUILDS, [unit.tenantId]);
  const documents = yield* admin.unsafe<{ readonly state: unknown }>(DOCUMENTS, [unit.tenantId]);
  const page = yield* pageOf(fixture)(live);
  return { documents, generation, ledger, page, rebuilds };
});

const proveMixedReplay = Effect.fn('CatchUpProof.mixedReplay')(function* proveMixedReplay({
  both,
  fixture,
  live,
  liveCheckpoints,
  memoryCheckpoints,
}: Proof) {
  const { context } = fixture;
  yield* stageRebuild(fixture, both);
  const before = yield* durableState(fixture, live);
  expect(yield* both(pageOf(fixture))).toEqual(before.page);
  expect(resourceIds(before.page)).toEqual([alphaId, bravoId]);
  expect(before.page.total).toBe(2);

  const change = yield* firstChange(fixture);
  const apply =
    (input: CoreSearchCoveredChange) =>
    ({ catchUpStore }: Store) =>
      catchUpStore.applyCoveredChange(input, context);
  const changed = yield* both(apply(change));
  const committed = yield* durableState(fixture, live);
  const revision = (BigInt(before.generation.invalidationRevision) + 1n).toString();
  expect(changed).toMatchObject({
    activeRevision: (BigInt(before.generation.activeRevision) + 1n).toString(),
    coveredInvalidationRevision: revision,
    invalidationRevision: revision,
    latestProjectionVersion: '6',
  });
  expect(committed.ledger).toEqual([
    ...before.ledger,
    { changeKey: firstKey, coveredAdvanced: true, coveredFingerprint: expect.any(String), revision },
  ]);
  expect(yield* both(pageOf(fixture))).toEqual(committed.page);
  expect(resourceIds(committed.page)).toEqual([alphaId, charlieId]);
  expect(committed.page.total).toBe(2);
  expect(yield* both(apply(change))).toEqual(changed);
  expect(yield* durableState(fixture, live)).toEqual(committed);

  const conflicts = [
    change.mutations.toReversed(),
    [change.mutations[0], upsert(fixture, echo(fixture, '5'))],
    [change.mutations[0], upsert(fixture, charlie(fixture, '6'))],
    [change.mutations[0]],
  ];
  yield* Effect.forEach(
    conflicts,
    (mutations) =>
      Effect.gen(function* rejectReplayConflict() {
        const conflict = yield* decodeCoveredChange({ ...change, mutations });
        expect(yield* both((store) => Effect.flip(apply(conflict)(store)))).toBeInstanceOf(CoreSearchProjectionInvalid);
        expect(yield* both(generationOf(fixture))).toEqual(committed.generation);
        expect(yield* both(pageOf(fixture))).toEqual(committed.page);
        expect(yield* durableState(fixture, live)).toEqual(committed);
      }),
    { discard: true },
  );
  expect(liveCheckpoints).toEqual([2]);
  expect(memoryCheckpoints).toEqual([2]);

  const patch = yield* firstPatch(fixture);
  const progress = yield* both(({ catchUpStore }) => catchUpStore.patchStaging(patch, context));
  expect(progress.documentCount).toBe(3);
  const activation = yield* coveredActivation(fixture, { covered: revision, fence: firstFence, progress });
  expect(yield* both(({ catchUpStore }) => catchUpStore.activateCovered(activation, context))).toMatchObject({
    documentCount: 3,
    generationKey: generationTwo,
    status: 'active',
  });
  expect(resourceIds(yield* both(pageOf(fixture)))).toEqual([alphaId, charlieId, deltaId]);
  expect((yield* durableState(fixture, live)).ledger).toEqual(committed.ledger);
});

const expectUnchanged = Effect.fn('CatchUpProof.expectUnchanged')(function* expectUnchanged(
  { both, fixture, live, liveCheckpoints, memoryCheckpoints }: Proof,
  baseline: Effect.Success<ReturnType<typeof durableState>>,
  checkpoints: readonly number[],
) {
  expect(yield* durableState(fixture, live)).toEqual(baseline);
  expect(yield* both(generationOf(fixture))).toEqual(baseline.generation);
  expect(yield* both(pageOf(fixture))).toEqual(baseline.page);
  expect(liveCheckpoints).toEqual(checkpoints);
  expect(memoryCheckpoints).toEqual(checkpoints);
});

const proveUnchangedProgress = Effect.fn('CatchUpProof.unchangedProgress')(function* proveUnchangedProgress(
  proof: Proof,
) {
  const { both, fixture, live, liveCheckpoints, memoryCheckpoints } = proof;
  const { context, unit } = fixture;
  yield* stageRebuild(fixture, both);
  const change = yield* firstChange(fixture);
  yield* both(({ catchUpStore }) => catchUpStore.applyCoveredChange(change, context));
  const before = yield* durableState(fixture, live);
  expect(liveCheckpoints).toEqual([2]);
  expect(memoryCheckpoints).toEqual([2]);

  // A fresh key covers the identical upsert and tombstone without advancing either resource.
  const unchanged = yield* decodeCoveredChange({
    ...change,
    changeKey: secondKey,
    expectedActiveRevision: before.generation.activeRevision,
    expectedInvalidationRevision: before.generation.invalidationRevision,
  });
  const applied = yield* both(({ catchUpStore }) => catchUpStore.applyCoveredChange(unchanged, context));
  const revision = (BigInt(before.generation.invalidationRevision) + 1n).toString();
  expect(applied).toEqual({
    ...before.generation,
    coveredInvalidationRevision: revision,
    invalidationRevision: revision,
  });
  expect(yield* both(generationOf(fixture))).toEqual(applied);
  const committed = yield* durableState(fixture, live);
  expect(committed.ledger).toEqual([
    ...before.ledger,
    { changeKey: secondKey, coveredAdvanced: false, coveredFingerprint: expect.any(String), revision },
  ]);
  expect(committed.documents).toEqual(before.documents);
  expect(committed.page).toEqual({
    ...before.page,
    basis: { ...before.page.basis, invalidationRevision: revision },
  });
  expect(yield* both(pageOf(fixture))).toEqual(committed.page);
  expect(yield* both(({ catchUpStore }) => catchUpStore.applyCoveredChange(unchanged, context))).toEqual(applied);
  yield* expectUnchanged(proof, committed, [2, 2]);

  // Even a covered key whose ledger flag is false cannot be reused by an ordinary writer.
  const ordinaryMutation = upsert(fixture, echo(fixture, '7'));
  yield* both(({ projectionStore }) =>
    expectInvalid(projectionStore.invalidate({ ...unit, changeKey: secondKey }, context)),
  );
  yield* expectUnchanged(proof, committed, [2, 2]);
  yield* both(({ projectionStore }) =>
    expectInvalid(projectionStore.applyChange({ changeKey: secondKey, mutation: ordinaryMutation }, context)),
  );
  yield* expectUnchanged(proof, committed, [2, 2]);

  // The first member advances; the last is a no-op with a lower version.
  const partial = yield* decodeCoveredChange(
    coveredChange(lateKey, [ordinaryMutation, upsert(fixture, charlie(fixture, '5'))], fenceOf(applied)),
  );
  const advanced = yield* both(({ catchUpStore }) => catchUpStore.applyCoveredChange(partial, context));
  const advancedRevision = (BigInt(applied.invalidationRevision) + 1n).toString();
  const advancedActive = (BigInt(applied.activeRevision) + 1n).toString();
  expect(advanced).toEqual({
    ...applied,
    activeRevision: advancedActive,
    coveredInvalidationRevision: advancedRevision,
    invalidationRevision: advancedRevision,
    latestProjectionVersion: '7',
    stage: { ...applied.stage, activeRevision: advancedActive },
  });
  const later = yield* durableState(fixture, live);
  expect(later.ledger).toEqual([
    ...committed.ledger,
    { changeKey: lateKey, coveredAdvanced: true, coveredFingerprint: expect.any(String), revision: advancedRevision },
  ]);
  const page = yield* both(pageOf(fixture));
  expect(page).toEqual(later.page);
  expect(advanced.activeGenerationKey).toBe(generationOne);
  expect(resourceIds(page)).toEqual([alphaId, charlieId, echoId]);
  expect(page.total).toBe(3);
  const laterCheckpoints = [2, 2, 3];
  expect(liveCheckpoints).toEqual(laterCheckpoints);
  expect(memoryCheckpoints).toEqual(laterCheckpoints);

  expect(yield* both(({ catchUpStore }) => catchUpStore.applyCoveredChange(change, context))).toEqual(advanced);
  yield* expectUnchanged(proof, later, laterCheckpoints);
  const conflictingFence = yield* decodeCoveredChange({ ...change, expectedActiveRevision: advanced.activeRevision });
  yield* both(({ catchUpStore }) => expectInvalid(catchUpStore.applyCoveredChange(conflictingFence, context)));
  yield* expectUnchanged(proof, later, laterCheckpoints);

  const ordinaryKey = changeKeyOf('catch-up-proof:ordinary');
  yield* both(({ projectionStore }) => projectionStore.invalidate({ ...unit, changeKey: ordinaryKey }, context));
  const open = yield* both(generationOf(fixture));
  yield* both(({ projectionStore }) =>
    generationOps(fixture, projectionStore, generationOne, fenceOf(open)).checkpoint(),
  );
  const closed = yield* durableState(fixture, live);
  expect(closed.generation.coveredInvalidationRevision).toBe(closed.generation.invalidationRevision);
  expect(closed.ledger).toEqual([
    ...later.ledger,
    {
      changeKey: ordinaryKey,
      coveredAdvanced: null,
      coveredFingerprint: null,
      revision: closed.generation.invalidationRevision,
    },
  ]);
  const closedCheckpoints = [...laterCheckpoints, 3];
  yield* expectUnchanged(proof, closed, closedCheckpoints);
  const collision = yield* decodeCoveredChange(
    coveredChange(
      ordinaryKey,
      [upsert(fixture, { ...delta(fixture), projectionVersion: '8' })],
      fenceOf(closed.generation),
    ),
  );
  yield* both(({ catchUpStore }) => expectInvalid(catchUpStore.applyCoveredChange(collision, context)));
  yield* expectUnchanged(proof, closed, closedCheckpoints);
});

const proveCoveredBounds = Effect.fn('CatchUpProof.coveredBounds')(function* proveCoveredBounds({
  both,
  fixture,
  live,
  liveCheckpoints,
  memoryCheckpoints,
}: Proof) {
  const { context, product } = fixture;
  yield* stageRebuild(fixture, both);
  const before = yield* durableState(fixture, live);
  const targetCount = 1000;
  const targets = Array.from({ length: targetCount }, (_, index) =>
    upsert(fixture, product(`bulk-${index}`, 'Bulk product', {}, '5')),
  );
  const change = yield* decodeCoveredChange(coveredChange(firstKey, targets, firstFence));
  const mixed = yield* firstChange(fixture);
  const [deletion] = mixed.mutations;
  const bravoUpsert = yield* decodeCoveredChange(
    coveredChange(firstKey, [upsert(fixture, { ...bravo(fixture), projectionVersion: '5' })], firstFence),
  );
  const invalidSets = [
    [...change.mutations, deletion],
    [bravoUpsert.mutations[0], deletion],
  ] as const;
  yield* Effect.forEach(
    invalidSets,
    (mutations) =>
      Effect.gen(function* rejectAtAdmission() {
        const malformed = { ...change, mutations };
        yield* Effect.flip(decodeCoveredChange(malformed));
        // Submit the same value independently to both stores, without decoding it first.
        expect(
          yield* both(({ catchUpStore }) => Effect.flip(catchUpStore.applyCoveredChange(malformed, context))),
        ).toBeInstanceOf(CoreSearchProjectionInvalid);
        expect(yield* both(generationOf(fixture))).toEqual(before.generation);
        expect(yield* both(pageOf(fixture))).toEqual(before.page);
        expect(yield* durableState(fixture, live)).toEqual(before);
      }),
    { discard: true },
  );
  expect(liveCheckpoints).toEqual([]);
  expect(memoryCheckpoints).toEqual([]);

  const changed = yield* both(({ catchUpStore }) => catchUpStore.applyCoveredChange(change, context));
  expect(changed).toMatchObject({
    activeRevision: '2',
    coveredInvalidationRevision: '1',
    invalidationRevision: '1',
    latestProjectionVersion: '5',
  });
  expect((yield* both(pageOf(fixture))).total).toBe(targetCount + 2);
  expect(liveCheckpoints).toEqual([targetCount + 2]);
  expect(memoryCheckpoints).toEqual(liveCheckpoints);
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
  { both, fixture, live, memory }: Proof,
  lastWrite: (statement: string) => boolean,
  command: (store: Store) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* crashAndRetryCommand() {
    const before = yield* durableState(fixture, live);
    const crashes = yield* Ref.make(0);
    const crashed = yield* Effect.flip(command(live).pipe(injectStatementFaults(crashAt(lastWrite, crashes))));
    expect(crashed).toBeInstanceOf(CoreSearchProjectionUnavailable);
    expect(yield* Ref.get(crashes)).toBe(1);
    expect(yield* durableState(fixture, live)).toEqual(before);
    const retried = yield* both(command);
    const committed = yield* durableState(fixture, live);
    expect(committed.page).toEqual(yield* pageOf(fixture)(memory));
    expect(yield* both(command)).toEqual(retried);
    expect(yield* durableState(fixture, live)).toEqual(committed);
    return { committed, retried };
  });

const proveCrashRetry = Effect.fn('CatchUpProof.crashRetry')(function* proveCrashRetry(proof: Proof) {
  const { both, fixture } = proof;
  const { context } = fixture;
  yield* stageRebuild(fixture, both);
  const change = yield* firstChange(fixture);
  const changed = yield* crashAndRetry(proof, finalRebuildUpdate, ({ catchUpStore }) =>
    catchUpStore.applyCoveredChange(change, context),
  );
  expect(changed.committed.generation.activeGenerationKey).toBe(generationOne);
  expect(resourceIds(changed.committed.page)).toEqual([alphaId, charlieId]);
  expect(changed.committed.page.total).toBe(2);
  expect(changed.committed.ledger).toEqual([
    {
      changeKey: firstKey,
      coveredAdvanced: true,
      coveredFingerprint: expect.any(String),
      revision: changed.retried.invalidationRevision,
    },
  ]);
  const patch = yield* firstPatch(fixture);
  const patched = yield* crashAndRetry(proof, stagingProgressUpdate, ({ catchUpStore }) =>
    catchUpStore.patchStaging(patch, context),
  );
  expect(patched.committed.rebuilds[0]?.receipts).toHaveLength(1);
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
  const state = yield* both(generationOf(fixture));
  expect(state.latestProjectionVersion).toBe(state.rebuildVersion);
  const request = {
    expectedActiveRevision: state.activeRevision,
    expectedInvalidationRevision: state.invalidationRevision,
    limit: 1,
    offset: 0,
    unit,
  };
  yield* both(({ projectionStore }) =>
    Effect.gen(function* assertUnavailable() {
      const failure = yield* Effect.flip(projectionStore.readRebuildPageForWorker(request, context));
      expect(failure).toBeInstanceOf(CoreSearchProjectionUnavailable);
    }),
  );
});

const proveWithdrawals = Effect.fn('CatchUpProof.withdrawals')(function* proveWithdrawals({ fixture, live }: Proof) {
  const { context, unit } = fixture;
  const { catchUpStore, projectionStore } = live;
  const read = pageOf(fixture)(live);
  const initial = generationOps(fixture, projectionStore, generationOne);
  yield* initial.begin(initialRebuild);
  const previous = yield* initial.stage([alpha(fixture), bravo(fixture), delta(fixture)]);
  yield* initial.activate(previous);
  const served = yield* read;
  expect(resourceIds(served)).toEqual([alphaId, bravoId, deltaId]);
  expect(served.total).toBe(3);

  // The owner omits Alpha at enumeration, then withdraws Bravo after staging.
  const rebuild = generationOps(fixture, projectionStore, generationTwo, firstFence);
  yield* rebuild.begin(stagedRebuild);
  yield* rebuild.stage([bravo(fixture), delta(fixture)]);
  const invalidated = yield* projectionStore.invalidate({ ...unit, changeKey: firstKey }, context);
  const invalidatedAt = yield* Clock.monotonicTimeNanos;
  expect(yield* Effect.flip(read)).toBeInstanceOf(CoreSearchProjectionUnavailable);
  const patch = yield* stagingPatch(fixture, generationTwo, { deletes: [bravo(fixture).ref], documents: [] });
  const progress = yield* catchUpStore.patchStaging(patch, context);
  expect(progress.documentCount).toBe(1);
  const activation = yield* coveredActivation(fixture, {
    covered: invalidated.invalidationRevision,
    fence: firstFence,
    progress,
  });
  const promote = catchUpStore.activateCovered(activation, context);
  const crashes = yield* Ref.make(0);
  const failed = yield* Effect.flip(promote.pipe(injectStatementFaults(crashAt(finalRebuildUpdate, crashes))));
  expect(failed).toBeInstanceOf(CoreSearchProjectionUnavailable);
  expect(yield* Ref.get(crashes)).toBe(1);
  expect(yield* Effect.flip(read)).toBeInstanceOf(CoreSearchProjectionUnavailable);

  const promoted = yield* promote;
  const firstStart = yield* Clock.monotonicTimeNanos;
  const first = yield* read;
  const repeatedStart = yield* Clock.monotonicTimeNanos;
  const repeated = yield* read;
  const end = yield* Clock.monotonicTimeNanos;
  expect(promoted).toMatchObject({ documentCount: 1, generationKey: generationTwo, status: 'active' });
  expect(resourceIds(first)).toEqual([deltaId]);
  expect(first.total).toBe(1);
  expect(repeated).toEqual(first);

  expect(yield* promote).toEqual(promoted);
  expect(yield* read).toEqual(first);
  yield* expectInvalid(initial.activate(previous));
  expect(yield* read).toEqual(first);
  yield* Effect.logInfo({
    event: 'search.catch-up.withdrawals',
    firstReadNanos: Number(repeatedStart - firstStart),
    recoveryNanos: Number(repeatedStart - invalidatedAt),
    repeatedReadNanos: Number(end - repeatedStart),
  });
});

it.layer(structuredTestLayer, { excludeTestServices: true })('catch-up PostgreSQL proof', (suite) => {
  suite.effect('a REPEATABLE READ page sees one cut across a covered activation and a covered change', () =>
    proofFixture().pipe(Effect.flatMap(proveOneCut)),
  );
  suite.effect('one mixed change covers, replays and promotes one ledger key for the whole interval', () =>
    proofFixture().pipe(Effect.flatMap(proveMixedReplay)),
  );
  suite.effect('covered progress tracks any advance, replays at the current cut and rejects key collisions', () =>
    proofFixture().pipe(Effect.flatMap(proveUnchangedProgress)),
  );
  suite.effect('admits one thousand distinct targets but rejects overflow and cross-kind duplicates', () =>
    proofFixture().pipe(Effect.flatMap(proveCoveredBounds)),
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
  suite.effect('activation recovery and old activation replay preserve owner omissions and withdrawals', () =>
    proofFixture().pipe(Effect.flatMap(proveWithdrawals)),
  );
  suite.effect('retires an abandoned patched staging generation in single-row batches', () =>
    proofFixture().pipe(Effect.flatMap(proveAbandonedRetired)),
  );
  suite.effect('activates an empty generation plainly and through a covered patch that deleted its only document', () =>
    proofFixture().pipe(Effect.flatMap(proveEmptyActivation)),
  );
});
