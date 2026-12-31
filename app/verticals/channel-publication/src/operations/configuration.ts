import type { ActionCollectorMethods, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DateTime, Effect, Equal } from 'effect';
import type { Schema } from 'effect';

import { ConfigurationVersionConflict } from '../../shared/operator-errors.ts';
import { configurationEntries, configurationVersions, invalidations, publicationTargets } from '../database/schema.ts';
import { ConfigurationVersionSchema, canonicalKey } from '../domain/identifiers.ts';
import type { ConfigurationEntryRow } from '../feeds/configuration.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import type { refreshRequestedDomainEvents } from './refresh-request.ts';
import { requestRefresh } from './refresh-request.ts';
import type { TargetRow } from './target-store.ts';

/*
 * One change of a target's configuration (#1732, #1743): a new immutable version, the entries it introduced and the
 * ones it retired. Nothing is rewritten, so what an earlier revision was built with stays readable. A change that adds a
 * restriction (an exclusion, a deselected Product Configuration) is known to make the published file wrong, so it is
 * recorded as an invalidation and the file is not served again before a rebuild (#1738 rule 7). Removing a restriction
 * only lets the standard eligibility rules judge the offer again.
 */

type EntryKind = ConfigurationEntryRow['kind'];

/** What one subject of one kind is to be: a value, or nothing. */
export interface EntryChange {
  readonly kind: EntryKind;
  readonly subjectKey: string;
  readonly value: Schema.JsonObject | null;
}

export interface ConfigurationChange {
  readonly displayName?: string | null | undefined;
  readonly entries: readonly EntryChange[];
  /** A change the version records although no entry differs, such as a registration taken now. */
  readonly otherwiseChanged?: boolean;
}

/** Whether this change takes something out of what the file may list. */
const restricts = ({ kind, value }: EntryChange): boolean =>
  (kind === 'EXCLUSION' && value !== null) || (kind === 'PRODUCT_CONFIGURATION_SELECTION' && value === null);

export const requireConfigurationVersion = (target: TargetRow, expected: number) =>
  target.currentConfigurationVersion === expected
    ? Effect.void
    : Effect.fail(new ConfigurationVersionConflict({ code: 'configuration_version_conflict' }));

const recordConfigurationInvalidation = Effect.fn('Configuration.invalidate')(function* invalidate(
  transaction: ScopedTransactionExecutor,
  target: TargetRow,
  version: number,
) {
  const observedAt = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie));
  yield* transaction
    .insert(invalidations)
    .values({
      businessIntentKey: canonicalKey('configuration-invalidation', target.id, String(version)),
      observedAt,
      reason: 'CONFIGURATION_CHANGED',
      // The target is locked, so this is the next sequence the database accepts.
      sequence: target.invalidationSequence + 1,
      targetId: target.id,
      tenantId: transaction.scope.tenantId,
    })
    .pipe(withLifecyclePersistenceFailure);
});

export const changeConfiguration = Effect.fn('Configuration.change')(function* changeConfiguration(
  transaction: ScopedTransactionExecutor,
  collector: ActionCollectorMethods<typeof refreshRequestedDomainEvents>,
  target: TargetRow,
  change: ConfigurationChange,
  principalId: string,
) {
  const { tenantId } = transaction.scope;
  const currentVersion = target.currentConfigurationVersion;
  const [active, [current]] = yield* Effect.all(
    [
      transaction
        .select()
        .from(configurationEntries)
        .where(
          and(
            eq(configurationEntries.tenantId, tenantId),
            eq(configurationEntries.targetId, target.id),
            isNull(configurationEntries.retiredVersion),
          ),
        ),
      transaction
        .select()
        .from(configurationVersions)
        .where(
          and(
            eq(configurationVersions.tenantId, tenantId),
            eq(configurationVersions.targetId, target.id),
            eq(configurationVersions.version, currentVersion),
          ),
        ),
    ],
    { concurrency: 1 },
  ).pipe(withLifecyclePersistenceFailure);
  const effective = change.entries.flatMap((entry) => {
    const held = active.find((row) => row.kind === entry.kind && row.subjectKey === entry.subjectKey);
    const unchanged =
      entry.value === null ? held === undefined : held !== undefined && Equal.equals(held.value, entry.value);
    return unchanged ? [] : [{ ...entry, held }];
  });
  const displayName = change.displayName === undefined ? (current?.displayName ?? null) : change.displayName;
  if (effective.length === 0 && displayName === (current?.displayName ?? null) && change.otherwiseChanged !== true) {
    return {
      configurationVersion: ConfigurationVersionSchema.make(currentVersion),
      invalidated: false,
      outcome: 'UNCHANGED' as const,
    };
  }
  const version = currentVersion + 1;
  yield* transaction
    .insert(configurationVersions)
    .values({ createdByPrincipalId: principalId, displayName, targetId: target.id, tenantId, version })
    .pipe(withLifecyclePersistenceFailure);
  const retired = effective.flatMap(({ held }) => (held === undefined ? [] : [held.id]));
  if (retired.length > 0) {
    yield* transaction
      .update(configurationEntries)
      .set({ retiredVersion: version })
      .where(and(eq(configurationEntries.tenantId, tenantId), inArray(configurationEntries.id, retired)))
      .pipe(withLifecyclePersistenceFailure);
  }
  const introduced = effective.flatMap(({ kind, subjectKey, value }) =>
    value === null ? [] : [{ introducedVersion: version, kind, subjectKey, targetId: target.id, tenantId, value }],
  );
  if (introduced.length > 0) {
    yield* transaction.insert(configurationEntries).values(introduced).pipe(withLifecyclePersistenceFailure);
  }
  yield* transaction
    .update(publicationTargets)
    .set({ currentConfigurationVersion: version, version: sql`${publicationTargets.version} + 1` })
    .where(and(eq(publicationTargets.tenantId, tenantId), eq(publicationTargets.id, target.id)))
    .pipe(withLifecyclePersistenceFailure);
  const outcome = { configurationVersion: ConfigurationVersionSchema.make(version), outcome: 'UPDATED' as const };
  // A new name changes no document, and a target that is not active has nothing to build.
  const rebuilds = effective.length > 0 || change.otherwiseChanged === true;
  if (!rebuilds || target.intentState !== 'ACTIVE') {
    return { ...outcome, invalidated: false };
  }
  const invalidated = effective.some(restricts);
  if (invalidated) {
    yield* recordConfigurationInvalidation(transaction, target, version);
  }
  const refreshIntentId = yield* requestRefresh(transaction, collector, {
    activationEpoch: target.activationEpoch,
    businessIntentKey: canonicalKey('configuration-refresh', target.id, String(version)),
    kind: invalidated ? 'INVALIDATION' : 'CONFIGURATION',
    principalId,
    targetId: target.id,
  });
  return { ...outcome, invalidated, refreshIntentId };
});
