import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, desc, eq } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { packageDefinitions, packageOptionTaxCategoryRevisions } from '../database/schema.ts';
import { readEffectiveContentRevision } from './package-persistence.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

export class PackageOptionTaxCategoryUnavailable extends Schema.TaggedError<PackageOptionTaxCategoryUnavailable>()(
  'PackageOptionTaxCategoryUnavailable',
  { reason: Schema.String },
) {}

const unavailable = (cause: unknown) => {
  const failure = new PackageOptionTaxCategoryUnavailable({
    reason: 'The Package Option tax category is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

/** The latest statement about one Package Option, of one content revision or of any. */
const latestTaxCategory = (
  transaction: ScopedTransaction,
  { tenantId }: Pick<OperationalScope, 'tenantId'>,
  packageDefinitionId: string,
  contentRevision?: number,
) =>
  transaction
    .select({
      category: packageOptionTaxCategoryRevisions.category,
      revision: packageOptionTaxCategoryRevisions.revision,
    })
    .from(packageOptionTaxCategoryRevisions)
    .where(
      and(
        eq(packageOptionTaxCategoryRevisions.tenantId, tenantId),
        eq(packageOptionTaxCategoryRevisions.packageDefinitionId, packageDefinitionId),
        contentRevision === undefined
          ? undefined
          : eq(packageOptionTaxCategoryRevisions.contentRevision, contentRevision),
      ),
    )
    .orderBy(desc(packageOptionTaxCategoryRevisions.revision))
    .limit(1)
    .pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(unavailable),
    );

/**
 * The statement in force for one content revision of a Package Option: its latest, none until an operator states
 * one for that content.
 */
export const readPackageOptionTaxCategory = (
  transaction: ScopedTransaction,
  scope: Pick<OperationalScope, 'tenantId'>,
  packageDefinitionId: string,
  contentRevision: number,
) => latestTaxCategory(transaction, scope, packageDefinitionId, contentRevision);

export interface PackageOptionTaxCategoryStatement {
  readonly actionInvocationId: string;
  readonly category: string;
  readonly evidenceRefs: readonly string[];
  /** The content revision of the pack the operator is speaking about. */
  readonly expectedContentRevision: number;
  readonly expectedCurrentRevision?: number | undefined;
  readonly packageDefinitionId: string;
  readonly reason: string;
}

/** The Core-scoped transaction owns atomicity; the definition row lock orders concurrent statements. */
export const packageOptionTaxCategoryPersistenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
) => ({
  state: Effect.fn('PackageOptionTaxCategory.state')(function* state(input: PackageOptionTaxCategoryStatement) {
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
    const current = yield* readPackageOptionTaxCategory(transaction, scope, input.packageDefinitionId, effective);
    if (current?.revision !== input.expectedCurrentRevision) {
      return { _tag: 'stale' as const };
    }
    // Statement revisions count over every content revision, so each names one statement of the pack.
    const last = yield* latestTaxCategory(transaction, scope, input.packageDefinitionId);
    const revision = (last?.revision ?? 0) + 1;
    yield* transaction
      .insert(packageOptionTaxCategoryRevisions)
      .values({
        actingPrincipalId: scope.principalId,
        actionInvocationId: input.actionInvocationId,
        category: input.category,
        contentRevision: effective,
        evidenceRefs: [...input.evidenceRefs],
        packageDefinitionId: input.packageDefinitionId,
        reason: input.reason,
        revision,
        tenantId,
      })
      .pipe(Effect.mapError(unavailable));
    return { _tag: 'stated' as const, revision };
  }),
});

export type PackageOptionTaxCategoryPersistence = ReturnType<typeof packageOptionTaxCategoryPersistenceForScope>;
