import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, desc, eq } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { packageDefinitions, packageOptionNameRevisions } from '../database/schema.ts';
import { readEffectiveContentRevision } from './package-persistence.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

export class PackageOptionNameUnavailable extends Schema.TaggedError<PackageOptionNameUnavailable>()(
  'PackageOptionNameUnavailable',
  { reason: Schema.String },
) {}

const unavailable = (cause: unknown) => {
  const failure = new PackageOptionNameUnavailable({
    reason: 'The Package Option name is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

/** The latest statement about one Package Option in one language, of one content revision or of any. */
const latestName = (
  transaction: ScopedTransaction,
  { tenantId }: Pick<OperationalScope, 'tenantId'>,
  packageDefinitionId: string,
  locale: string,
  contentRevision?: number,
) =>
  transaction
    .select({
      name: packageOptionNameRevisions.name,
      revision: packageOptionNameRevisions.revision,
    })
    .from(packageOptionNameRevisions)
    .where(
      and(
        eq(packageOptionNameRevisions.tenantId, tenantId),
        eq(packageOptionNameRevisions.packageDefinitionId, packageDefinitionId),
        eq(packageOptionNameRevisions.locale, locale),
        contentRevision === undefined ? undefined : eq(packageOptionNameRevisions.contentRevision, contentRevision),
      ),
    )
    .orderBy(desc(packageOptionNameRevisions.revision))
    .limit(1)
    .pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(unavailable),
    );

/**
 * The statement in force for one content revision of a Package Option in one language: its latest, none until an operator states
 * one for that content.
 */
export const readPackageOptionName = (
  transaction: ScopedTransaction,
  scope: Pick<OperationalScope, 'tenantId'>,
  packageDefinitionId: string,
  contentRevision: number,
  locale: string,
) => latestName(transaction, scope, packageDefinitionId, locale, contentRevision);

export interface PackageOptionNameStatement {
  readonly actionInvocationId: string;
  readonly evidenceRefs: readonly string[];
  /** The content revision of the pack the operator is speaking about. */
  readonly expectedContentRevision: number;
  readonly expectedCurrentRevision?: number | undefined;
  readonly locale: string;
  readonly name: string;
  readonly packageDefinitionId: string;
  readonly reason: string;
}

/** The Core-scoped transaction owns atomicity; the definition row lock orders concurrent statements. */
export const packageOptionNamePersistenceForScope = (transaction: ScopedTransaction, scope: OperationalScope) => ({
  state: Effect.fn('PackageOptionName.state')(function* state(input: PackageOptionNameStatement) {
    const { tenantId } = scope;
    const [definition] = yield* transaction
      .select({ packageDefinitionId: packageDefinitions.packageDefinitionId })
      .from(packageDefinitions)
      .where(
        and(
          eq(packageDefinitions.tenantId, tenantId),
          eq(packageDefinitions.packageDefinitionId, input.packageDefinitionId),
        ),
      )
      .for('update')
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (definition === undefined) {
      return { _tag: 'not_found' as const };
    }
    const effective = yield* readEffectiveContentRevision(transaction, tenantId, input.packageDefinitionId).pipe(
      Effect.mapError(unavailable),
    );
    if (effective !== input.expectedContentRevision) {
      return { _tag: 'stale' as const };
    }
    const current = yield* readPackageOptionName(
      transaction,
      scope,
      input.packageDefinitionId,
      effective,
      input.locale,
    );
    if (current?.revision !== input.expectedCurrentRevision) {
      return { _tag: 'stale' as const };
    }
    // Statement revisions count over every content revision, so each names one statement of the pack.
    const last = yield* latestName(transaction, scope, input.packageDefinitionId, input.locale);
    const revision = (last?.revision ?? 0) + 1;
    yield* transaction
      .insert(packageOptionNameRevisions)
      .values({
        actingPrincipalId: scope.principalId,
        actionInvocationId: input.actionInvocationId,
        contentRevision: effective,
        evidenceRefs: [...input.evidenceRefs],
        locale: input.locale,
        name: input.name,
        packageDefinitionId: input.packageDefinitionId,
        reason: input.reason,
        revision,
        tenantId,
      })
      .pipe(Effect.mapError(unavailable));
    return { _tag: 'stated' as const, revision };
  }),
});

export type PackageOptionNamePersistence = ReturnType<typeof packageOptionNamePersistenceForScope>;
