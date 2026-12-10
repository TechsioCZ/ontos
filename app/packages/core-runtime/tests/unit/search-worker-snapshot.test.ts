import { Deferred, Effect, Exit, Fiber, Schema, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { attestOutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import { CoreSearchProjectionUnavailable } from '../../src/search/projection.ts';
import type { CoreSearchProjectionUnavailableError } from '../../src/search/projection.ts';
import {
  CoreSearchSnapshotGenerationConflict,
  makeCoreSearchWorkerSnapshot,
  retryCoreSearchSnapshot,
} from '../../src/search/worker-snapshot.ts';
import type {
  CoreSearchSnapshotBackend,
  CoreSearchSnapshotReadExecutor,
  CoreSearchWorkerSnapshotView,
} from '../../src/search/worker-snapshot.ts';
import { defineCoreSearchIngestionRegistrations } from '../../src/search/ingestion-registry.ts';

const registrations = defineCoreSearchIngestionRegistrations(
  ['party-updated', 'official-identifier-updated'].map((event) => ({
    consumerModuleKey: 'party.registry',
    producerModuleKey: 'party.registry',
    topic: `party.registry.${event}.v1`,
    workerKey: `party.registry.project-${event}-to-search`,
  })),
);

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const context = {
  attemptNumber: 1,
  claimId: 'claim-1',
  compositionRevision: 'a'.repeat(64),
  consumerModuleKey: 'party.registry',
  correlationId: 'correlation-1',
  deliveryId: 'delivery-1',
  domainEventId: 'event-1',
  messageId: 'message-1',
  producerModuleKey: 'party.registry',
  tenantId,
  tenantSequenceNo: 2n,
  topic: 'party.registry.party-updated.v1',
  workerKey: 'party.registry.project-party-updated-to-search',
} as const;

const executor: CoreSearchSnapshotReadExecutor = {
  select: () => {
    throw new Error('This fixture observes the capability without querying.');
  },
};

class SnapshotRetryFailure extends Schema.TaggedError<SnapshotRetryFailure>()('SnapshotRetryFailure', {
  cause: Schema.optional(Schema.Unknown),
  code: Schema.optional(Schema.String),
  message: Schema.String,
}) {}

const readParty = (readExecutor: CoreSearchSnapshotReadExecutor) => {
  expect(Object.keys(readExecutor)).toEqual(['select']);
  return Effect.succeed('party');
};

const readCounterparty = (readExecutor: CoreSearchSnapshotReadExecutor) => {
  expect(Object.keys(readExecutor)).toEqual(['select']);
  return Effect.succeed('counterparty');
};

const readerWithInstall = (install: (scope?: string) => Effect.Effect<void, CoreSearchProjectionUnavailableError>) =>
  makeCoreSearchWorkerSnapshot({
    run: (_context, readSnapshot) =>
      readSnapshot(
        {
          eventWatermark: '3',
          legalEntityIds: [legalEntityId],
          projectionVersion: '1',
          tenantId,
        },
        executor,
        install,
      ),
  });

it.effect('worker snapshot rejects caller-created and unregistered contexts before opening persistence', () => {
  let calls = 0;
  const backend: CoreSearchSnapshotBackend = {
    run: () => {
      calls += 1;
      return Effect.die(new Error('unreachable'));
    },
  };
  const snapshot = makeCoreSearchWorkerSnapshot(backend, registrations);
  return Effect.gen(function* rejectInvalidWorkerContexts() {
    const failures = yield* Effect.forEach(
      [
        context,
        attestOutboxWorkerHandlerContext({
          ...context,
          workerKey: 'party.registry.unregistered',
        }),
        attestOutboxWorkerHandlerContext({
          ...context,
          producerModuleKey: 'foreign.module',
        }),
      ],
      (candidate) => Effect.flip(snapshot.read(candidate, () => Effect.succeed('unreachable'))),
      {
        concurrency: 'unbounded',
      },
    );
    expect(failures.length).toBe(3);
    for (const failure of failures) {
      expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
    }
    expect(calls).toBe(0);
  });
});

it.effect('identifier-update worker receives the verified Core snapshot capability', () => {
  const reader = makeCoreSearchWorkerSnapshot(
    {
      run: (_context, readSnapshot) =>
        readSnapshot(
          {
            eventWatermark: '3',
            legalEntityIds: [],
            projectionVersion: '1',
            tenantId,
          },
          executor,
          () => Effect.void,
        ),
    },
    registrations,
  );
  return Effect.gen(function* readVerifiedWorkerSnapshot() {
    const version = yield* reader.read(
      attestOutboxWorkerHandlerContext({
        ...context,
        topic: 'party.registry.official-identifier-updated.v1',
        workerKey: 'party.registry.project-official-identifier-updated-to-search',
      }),
      (snapshot) => Effect.succeed(snapshot.projectionVersion),
    );
    expect(version).toBe('1');
  });
});

it.effect('worker snapshot exposes select-only owner reads at one current watermark and restores scope', () => {
  const installedScopes: (string | undefined)[] = [];
  const backend: CoreSearchSnapshotBackend = {
    run: (_context, readSnapshot) =>
      readSnapshot(
        {
          eventWatermark: '100',
          legalEntityIds: [legalEntityId],
          projectionVersion: '42',
          tenantId,
        },
        executor,
        (scope) => {
          installedScopes.push(scope);
          return Effect.void;
        },
      ),
  };
  const snapshot = makeCoreSearchWorkerSnapshot(backend, registrations);
  return Effect.gen(function* readCurrentOwnerSnapshot() {
    const result = yield* snapshot.read(attestOutboxWorkerHandlerContext(context), (view) =>
      Effect.gen(function* readOwnerProjection() {
        expect(view.projectionVersion).toBe('42');
        expect(view.eventWatermark).toBe('100');
        expect(view.tenantId).toBe(tenantId);
        expect(view.legalEntityIds).toEqual([legalEntityId]);
        const party = yield* view.tenant(readParty);
        const counterparty = yield* view.forLegalEntity(legalEntityId, readCounterparty);
        return {
          counterparty,
          party,
          projectionVersion: view.projectionVersion,
        };
      }),
    );
    expect(result).toEqual({
      counterparty: 'counterparty',
      party: 'party',
      projectionVersion: '42',
    });
    expect(installedScopes).toEqual([undefined, undefined, legalEntityId, undefined]);
  });
});

it.effect('worker snapshot rejects a Legal Entity outside its tenant enumeration and preserves owner failures', () => {
  const installedScopes: (string | undefined)[] = [];
  const backend: CoreSearchSnapshotBackend = {
    run: (_context, readSnapshot) =>
      readSnapshot(
        {
          eventWatermark: '100',
          legalEntityIds: [legalEntityId],
          projectionVersion: '42',
          tenantId,
        },
        executor,
        (scope) => {
          installedScopes.push(scope);
          return Effect.void;
        },
      ),
  };
  const snapshot = makeCoreSearchWorkerSnapshot(backend, registrations);
  const verified = attestOutboxWorkerHandlerContext(context);
  return Effect.gen(function* rejectInvalidAndPreserveOwnerFailure() {
    const invalidScope = yield* Effect.flip(
      snapshot.read(verified, (view) =>
        view.forLegalEntity('20000000-0000-4000-8000-000000000002', () => Effect.succeed('no')),
      ),
    );
    expect(Predicate.isTagged(invalidScope, 'CoreSearchProjectionInvalid')).toBe(true);
    expect(installedScopes).toEqual([]);
    const failure = yield* Effect.flip(
      snapshot.read(verified, (view) => view.forLegalEntity(legalEntityId, () => Effect.fail('owner-unavailable'))),
    );
    expect(failure).toBe('owner-unavailable');
    expect(installedScopes).toEqual([legalEntityId, undefined]);
  });
});

it.effect('worker snapshot maps persistence failure to a sanitized unavailable error', () => {
  const snapshot = makeCoreSearchWorkerSnapshot(
    {
      run: () =>
        Effect.fail(
          new CoreSearchProjectionUnavailable({
            cause: new Error('private database details'),
            code: 'core_search_projection_unavailable',
            reason: 'Core Search worker snapshot is temporarily unavailable',
          }),
        ),
    },
    registrations,
  );
  return Effect.gen(function* mapPersistenceFailure() {
    const failure = yield* Effect.flip(
      snapshot.read(attestOutboxWorkerHandlerContext(context), () => Effect.succeed('no')),
    );
    expect(Predicate.isTagged(failure, 'CoreSearchProjectionUnavailable')).toBe(true);
    expect(failure.reason).not.toMatch(/private database/u);
  });
});

it.effect('snapshot generation retries serialization conflicts only and bounds repeated contention', () => {
  let attempts = 0;
  return Effect.gen(function* retrySerializationFailures() {
    const snapshot = yield* Effect.suspend(() => {
      attempts += 1;
      return attempts < 3
        ? Effect.fail(
            new SnapshotRetryFailure({
              cause: {
                code: '40001',
              },
              message: 'wrapped serialization',
            }),
          )
        : Effect.succeed('fresh snapshot');
    }).pipe(retryCoreSearchSnapshot);
    expect(snapshot).toBe('fresh snapshot');
    expect(attempts).toBe(3);

    attempts = 0;
    const contention = yield* Effect.flip(
      Effect.suspend(() => {
        attempts += 1;
        return Effect.fail(
          new SnapshotRetryFailure({
            code: '40001',
            message: 'contention',
          }),
        );
      }).pipe(retryCoreSearchSnapshot),
    );
    expect(contention.message).toMatch(/contention/u);
    expect(attempts).toBe(4);

    attempts = 0;
    const nonSerialization = yield* Effect.flip(
      Effect.suspend(() => {
        attempts += 1;
        return Effect.fail(
          new SnapshotRetryFailure({
            message: 'not serialization',
          }),
        );
      }).pipe(retryCoreSearchSnapshot),
    );
    expect(nonSerialization.message).toMatch(/not serialization/u);
    expect(attempts).toBe(1);
  });
});

it.effect('a lost generation claim retries the complete coherent snapshot within the same bound', () => {
  let attempts = 0;
  return Effect.gen(function* retryGenerationCompareAndSwap() {
    const snapshot = yield* Effect.suspend(() => {
      attempts += 1;
      return attempts < 3
        ? Effect.fail(new CoreSearchSnapshotGenerationConflict())
        : Effect.succeed('fresh owner read');
    }).pipe(retryCoreSearchSnapshot);
    expect(snapshot).toBe('fresh owner read');
    expect(attempts).toBe(3);
    attempts = 0;
    yield* Effect.flip(
      Effect.suspend(() => {
        attempts += 1;
        return Effect.fail(new CoreSearchSnapshotGenerationConflict());
      }).pipe(retryCoreSearchSnapshot),
    );
    expect(attempts).toBe(4);
  });
});

it.effect('snapshot revokes escaped scope capabilities when the owner callback finishes', () => {
  const reader = makeCoreSearchWorkerSnapshot(
    {
      run: (_context, readSnapshot) =>
        readSnapshot(
          {
            eventWatermark: '3',
            legalEntityIds: [legalEntityId],
            projectionVersion: '1',
            tenantId,
          },
          executor,
          () => Effect.void,
        ),
    },
    registrations,
  );
  return Effect.gen(function* rejectEscapedCapability() {
    const escaped: CoreSearchWorkerSnapshotView = yield* reader.read(
      attestOutboxWorkerHandlerContext(context),
      Effect.succeed,
    );
    const failure = yield* Effect.flip(escaped.tenant(() => Effect.succeed('stale')));
    expect(Predicate.isTagged(failure, 'CoreSearchProjectionInvalid')).toBe(true);
  });
});

it.effect('nested scope rejection does not unlock the active owner read', () => {
  const installedScopes: (string | undefined)[] = [];
  let nestedCallbacks = 0;
  const reader = readerWithInstall((scope) =>
    Effect.sync(() => {
      installedScopes.push(scope);
    }),
  );
  const nestedRead = () => {
    nestedCallbacks += 1;
    return Effect.void;
  };
  return Effect.gen(function* rejectNestedOwnerReads() {
    yield* reader.read(attestOutboxWorkerHandlerContext(context), (snapshot) =>
      snapshot.tenant(() =>
        Effect.gen(function* nestedReads() {
          const first = yield* Effect.flip(snapshot.forLegalEntity(legalEntityId, nestedRead));
          const second = yield* Effect.flip(snapshot.tenant(nestedRead));
          expect(Predicate.isTagged(first, 'CoreSearchProjectionInvalid')).toBe(true);
          expect(Predicate.isTagged(second, 'CoreSearchProjectionInvalid')).toBe(true);
          expect(installedScopes).toEqual([undefined]);
        }),
      ),
    );
    expect(nestedCallbacks).toBe(0);
    expect(installedScopes).toEqual([undefined, undefined]);
  });
});

it.effect('owner callback construction waits for successful scope installation', () => {
  let installedScope: string | undefined;
  let callbackCalls = 0;
  const reader = readerWithInstall((scope) =>
    Effect.sync(() => {
      installedScope = scope;
    }),
  );
  return Effect.gen(function* deferOwnerCallback() {
    const result = yield* reader.read(attestOutboxWorkerHandlerContext(context), (snapshot) => {
      const read = snapshot.forLegalEntity(legalEntityId, () => {
        callbackCalls += 1;
        expect(installedScope).toBe(legalEntityId);
        return Effect.succeed('installed owner scope');
      });
      expect(callbackCalls).toBe(0);
      return read;
    });
    expect(result).toBe('installed owner scope');
    expect(callbackCalls).toBe(1);
    expect(installedScope).toBe(undefined);
  });
});

it.effect('snapshot callback construction is deferred until the owned view is acquired', () => {
  let callbackCalls = 0;
  const reader = readerWithInstall(() => Effect.void);
  const program = reader.read(attestOutboxWorkerHandlerContext(context), (snapshot) => {
    callbackCalls += 1;
    return Effect.succeed(snapshot.projectionVersion);
  });
  expect(callbackCalls).toBe(0);
  return Effect.gen(function* deferSnapshotCallback() {
    expect(yield* program).toBe('1');
    expect(callbackCalls).toBe(1);
  });
});

it.effect('a snapshot callback construction defect still revokes the escaped view', () => {
  let escaped: CoreSearchWorkerSnapshotView | undefined;
  const reader = readerWithInstall(() => Effect.void);
  const defect = new Error('Snapshot callback construction defect');
  const read = (snapshot: CoreSearchWorkerSnapshotView): Effect.Effect<never> => {
    escaped = snapshot;
    throw defect;
  };
  return Effect.gen(function* revokeDefectiveSnapshotCallback() {
    const failed = yield* Effect.exit(reader.read(attestOutboxWorkerHandlerContext(context), read));
    expect(Exit.hasDies(failed)).toBe(true);
    expect(escaped).toBeDefined();
    if (escaped !== undefined) {
      const rejected = yield* Effect.flip(escaped.tenant(readParty));
      expect(Predicate.isTagged(rejected, 'CoreSearchProjectionInvalid')).toBe(true);
    }
  });
});

it.effect('an owner callback construction defect resets tenant scope and releases admission', () => {
  let installedScope: string | undefined;
  const reader = readerWithInstall((scope) =>
    Effect.sync(() => {
      installedScope = scope;
    }),
  );
  const defect = new Error('Owner callback construction defect');
  return reader.read(attestOutboxWorkerHandlerContext(context), (snapshot) =>
    Effect.gen(function* restoreAfterDefectiveOwnerCallback() {
      const failed = yield* Effect.exit(
        snapshot.forLegalEntity(legalEntityId, (): Effect.Effect<never> => {
          expect(installedScope).toBe(legalEntityId);
          throw defect;
        }),
      );
      expect(Exit.hasDies(failed)).toBe(true);
      expect(installedScope).toBe(undefined);
      expect(yield* snapshot.tenant(readParty)).toBe('party');
    }),
  );
});

it.effect('failed scope installation restores tenant scope without constructing the owner callback', () => {
  const installedScopes: (string | undefined)[] = [];
  let callbackCalls = 0;
  const failure = new CoreSearchProjectionUnavailable({
    code: 'core_search_projection_unavailable',
    reason: 'Scope installation failed',
  });
  const reader = readerWithInstall((scope) =>
    Effect.suspend(() => {
      installedScopes.push(scope);
      return scope === undefined ? Effect.void : Effect.fail(failure);
    }),
  );
  return Effect.gen(function* rejectUninstalledScopeCallback() {
    yield* reader.read(attestOutboxWorkerHandlerContext(context), (snapshot) =>
      Effect.gen(function* recoverFailedInstallation() {
        const rejected = yield* Effect.flip(
          snapshot.forLegalEntity(legalEntityId, () => {
            callbackCalls += 1;
            return Effect.void;
          }),
        );
        expect(rejected).toBe(failure);
        expect(installedScopes).toEqual([legalEntityId, undefined]);
        expect(callbackCalls).toBe(0);
        expect(yield* snapshot.tenant(readParty)).toBe('party');
      }),
    );
    expect(installedScopes).toEqual([legalEntityId, undefined, undefined, undefined]);
  });
});

for (const resetFailure of ['failure', 'defect']) {
  it.effect(`a scope reset ${resetFailure} permanently revokes the live snapshot view`, () => {
    const installedScopes: (string | undefined)[] = [];
    let callbackCalls = 0;
    const failure = new CoreSearchProjectionUnavailable({
      code: 'core_search_projection_unavailable',
      reason: 'Tenant scope reset failed',
    });
    const reader = readerWithInstall((scope) =>
      Effect.suspend(() => {
        installedScopes.push(scope);
        if (scope !== undefined) {
          return Effect.void;
        }
        return resetFailure === 'failure' ? Effect.fail(failure) : Effect.die(failure);
      }),
    );
    const read = () => {
      callbackCalls += 1;
      return Effect.succeed('owner result');
    };
    return reader.read(attestOutboxWorkerHandlerContext(context), (snapshot) =>
      Effect.gen(function* revokeAfterFailedReset() {
        const failed = yield* Effect.exit(snapshot.forLegalEntity(legalEntityId, read));
        expect(Exit.hasFails(failed)).toBe(resetFailure === 'failure');
        expect(Exit.hasDies(failed)).toBe(resetFailure === 'defect');
        const tenant = yield* Effect.flip(snapshot.tenant(read));
        const entity = yield* Effect.flip(snapshot.forLegalEntity(legalEntityId, read));
        expect(Predicate.isTagged(tenant, 'CoreSearchProjectionInvalid')).toBe(true);
        expect(Predicate.isTagged(entity, 'CoreSearchProjectionInvalid')).toBe(true);
        expect(callbackCalls).toBe(1);
        expect(installedScopes).toEqual([legalEntityId, undefined]);
      }),
    );
  });
}

it.effect('interruption during scope installation resets scope without constructing the owner callback', () =>
  Effect.gen(function* interruptScopeInstallation() {
    const started = yield* Deferred.make<null>();
    let installedScope: string | undefined;
    let callbackCalls = 0;
    const reader = readerWithInstall((scope) =>
      Effect.gen(function* installScope() {
        installedScope = scope;
        if (scope !== undefined) {
          yield* Deferred.succeed(started, null);
          return yield* Effect.never;
        }
        return yield* Effect.void;
      }),
    );
    yield* reader.read(attestOutboxWorkerHandlerContext(context), (snapshot) =>
      Effect.gen(function* interruptInstallingOwnerScope() {
        const running = yield* snapshot
          .forLegalEntity(legalEntityId, () => {
            callbackCalls += 1;
            return Effect.void;
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        expect(installedScope).toBe(legalEntityId);
        yield* Fiber.interrupt(running);
        expect(Exit.hasInterrupts(yield* Fiber.await(running))).toBe(true);
        expect(installedScope).toBe(undefined);
        expect(callbackCalls).toBe(0);
        expect(yield* snapshot.tenant(readParty)).toBe('party');
      }),
    );
  }),
);

it.effect('interruption waits for tenant scope reset before releasing owner admission', () =>
  Effect.gen(function* interruptOwnerRead() {
    const started = yield* Deferred.make<null>();
    const resetting = yield* Deferred.make<null>();
    const releaseReset = yield* Deferred.make<null>();
    let installedScope: string | undefined;
    let callbackCalls = 0;
    const reader = readerWithInstall((scope) =>
      Effect.gen(function* installAndResetScope() {
        if (scope === undefined && installedScope !== undefined) {
          yield* Deferred.succeed(resetting, null);
          yield* Deferred.await(releaseReset);
        }
        installedScope = scope;
      }),
    );
    yield* reader.read(attestOutboxWorkerHandlerContext(context), (snapshot) =>
      Effect.gen(function* waitForUninterruptibleReset() {
        const running = yield* snapshot
          .forLegalEntity(legalEntityId, () => Deferred.succeed(started, null).pipe(Effect.andThen(Effect.never)))
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const interruption = yield* Fiber.interrupt(running).pipe(Effect.forkChild);
        yield* Deferred.await(resetting);
        expect(running.pollUnsafe()).toBe(undefined);
        const rejected = yield* Effect.flip(
          snapshot.tenant(() => {
            callbackCalls += 1;
            return Effect.void;
          }),
        );
        expect(Predicate.isTagged(rejected, 'CoreSearchProjectionInvalid')).toBe(true);
        expect(callbackCalls).toBe(0);
        const secondInterruption = yield* Fiber.interrupt(running).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        expect(running.pollUnsafe()).toBe(undefined);
        expect(installedScope).toBe(legalEntityId);
        yield* Deferred.succeed(releaseReset, null);
        yield* Fiber.join(interruption);
        yield* Fiber.join(secondInterruption);
        expect(Exit.hasInterrupts(yield* Fiber.await(running))).toBe(true);
        expect(installedScope).toBe(undefined);
        expect(yield* snapshot.tenant(readParty)).toBe('party');
      }),
    );
  }),
);
