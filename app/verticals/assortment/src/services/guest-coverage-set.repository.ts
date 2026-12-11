import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { Context, Effect, Schema } from 'effect';

import {
  guestCoverageBuilds,
  guestCoverageMembers,
  guestCoveragePages,
  guestCoverageSeals,
} from '../database/schema.ts';

const unavailableFields = { cause: Schema.optionalKey(Schema.Unknown) };
const unavailableTag = 'GuestCoverageStoreUnavailable';
const Unavailable = Schema.TaggedStruct(unavailableTag, unavailableFields);
const GuestCoverageStoreUnavailable = Schema.TaggedError<typeof Unavailable.Type>()(unavailableTag, unavailableFields);

export type CoverageBuildRow = typeof guestCoverageBuilds.$inferSelect;
export type CoveragePageRow = typeof guestCoveragePages.$inferSelect;
export type CoverageMemberRow = typeof guestCoverageMembers.$inferSelect;
export type CoverageSealRow = typeof guestCoverageSeals.$inferSelect;
interface CoverageScope {
  readonly legalEntityId: string;
  readonly tenantId: string;
}
type SealIdentity = Pick<CoverageSealRow, 'setId' | 'digest'>;

const Builds = guestCoverageBuilds;
const Members = guestCoverageMembers;
const Pages = guestCoveragePages;
const Seals = guestCoverageSeals;

const memberKey = (scope: CoverageScope, id: string) =>
  and(eq(Members.tenantId, scope.tenantId), eq(Members.legalEntityId, scope.legalEntityId), eq(Members.buildId, id));

export const guestCoveragePageMemberPredicate = (
  scope: CoverageScope,
  id: string,
  ordinal: number,
  productIds: readonly string[],
) => and(memberKey(scope, id), inArray(Members.productRef, productIds), eq(Members.pageOrdinal, ordinal));

/** An empty member filter reads only the seal and build. */
export const guestCoverageSealJoin = (scope: CoverageScope, seal: SealIdentity, productIds: readonly string[]) => ({
  build: and(
    eq(Seals.tenantId, Builds.tenantId),
    eq(Seals.legalEntityId, Builds.legalEntityId),
    eq(Seals.buildId, Builds.buildId),
  ),
  member: and(
    eq(Seals.tenantId, Members.tenantId),
    eq(Seals.legalEntityId, Members.legalEntityId),
    eq(Seals.buildId, Members.buildId),
    productIds.length === 0 ? sql`false` : inArray(Members.productRef, productIds),
  ),
  seal: and(
    eq(Seals.tenantId, scope.tenantId),
    eq(Seals.legalEntityId, scope.legalEntityId),
    eq(Seals.setId, seal.setId),
    eq(Seals.digest, seal.digest),
  ),
});

const unavailable = (cause: unknown) => new GuestCoverageStoreUnavailable({ cause });
const first = <A, E, R>(query: Effect.Effect<readonly A[], E, R>) =>
  query.pipe(
    Effect.map((rows) => rows[0]),
    Effect.mapError(unavailable),
  );

/** Run all stage calls in the enclosing scoped transaction; a failed write must roll back. */
const scopedRepository = (tx: ScopedTransactionExecutor, scope: CoverageScope) => {
  const buildKey = (id: string) =>
    and(eq(Builds.tenantId, scope.tenantId), eq(Builds.legalEntityId, scope.legalEntityId), eq(Builds.buildId, id));
  const pageKey = (id: string) =>
    and(eq(Pages.tenantId, scope.tenantId), eq(Pages.legalEntityId, scope.legalEntityId), eq(Pages.buildId, id));
  return {
    build: (id: string) => first(tx.select().from(Builds).where(buildKey(id)).limit(1)),
    insertBuild: (value: Omit<typeof Builds.$inferInsert, keyof CoverageScope>) =>
      first(
        tx
          .insert(Builds)
          .values({ ...value, ...scope })
          .onConflictDoNothing()
          .returning(),
      ),
    insertMembers: (values: readonly Omit<typeof Members.$inferInsert, keyof CoverageScope>[]) =>
      Effect.forEach(
        Array.from({ length: Math.ceil(values.length / 1000) }, (_, index) =>
          values.slice(index * 1000, (index + 1) * 1000),
        ),
        (batch) =>
          tx
            .insert(Members)
            .values(batch.map((value) => ({ ...value, ...scope })))
            .pipe(Effect.mapError(unavailable)),
        { concurrency: 1, discard: true },
      ),
    insertPage: (value: Omit<typeof Pages.$inferInsert, keyof CoverageScope>) =>
      first(
        tx
          .insert(Pages)
          .values({ ...value, ...scope })
          .onConflictDoNothing()
          .returning(),
      ),
    insertSeal: (value: Omit<typeof Seals.$inferInsert, keyof CoverageScope>) =>
      first(
        tx
          .insert(Seals)
          .values({ ...value, ...scope })
          .onConflictDoNothing()
          .returning(),
      ),
    latestPage: (id: string) =>
      first(tx.select().from(Pages).where(pageKey(id)).orderBy(desc(Pages.pageOrdinal)).limit(1)),
    members: (id: string) => tx.select().from(Members).where(memberKey(scope, id)).pipe(Effect.mapError(unavailable)),
    page: (id: string, ordinal: number) =>
      first(
        tx
          .select()
          .from(Pages)
          .where(and(pageKey(id), eq(Pages.pageOrdinal, ordinal)))
          .limit(1),
      ),
    pageMembers: (id: string, ordinal: number, productIds: readonly string[]) =>
      productIds.length === 0
        ? Effect.succeed([])
        : tx
            .select()
            .from(Members)
            .where(guestCoveragePageMemberPredicate(scope, id, ordinal, productIds))
            .pipe(Effect.mapError(unavailable)),
    pages: (id: string) =>
      tx.select().from(Pages).where(pageKey(id)).orderBy(Pages.pageOrdinal).pipe(Effect.mapError(unavailable)),
    read: (seal: SealIdentity, productIds: readonly string[]) => {
      const joins = guestCoverageSealJoin(scope, seal, productIds);
      return tx
        .select({ build: Builds, member: Members, seal: Seals })
        .from(Seals)
        .innerJoin(Builds, joins.build)
        .leftJoin(Members, joins.member)
        .where(joins.seal)
        .pipe(Effect.mapError(unavailable));
    },
    scope,
    seal: (id: string) =>
      first(
        tx
          .select()
          .from(Seals)
          .where(
            and(
              eq(Seals.tenantId, scope.tenantId),
              eq(Seals.legalEntityId, scope.legalEntityId),
              eq(Seals.buildId, id),
            ),
          )
          .limit(1),
      ),
  };
};

export class GuestCoverageRepository extends Context.Service<
  GuestCoverageRepository,
  ReturnType<typeof scopedRepository>
>()('@app/assortment/services/guest-coverage-set.repository/GuestCoverageRepository') {}

export const guestCoverageRepositoryForTransaction = (tx: ScopedTransactionExecutor) => {
  const { legalEntityId, tenantId } = tx.scope;
  return legalEntityId === undefined
    ? Effect.fail(new GuestCoverageStoreUnavailable({}))
    : Effect.succeed(scopedRepository(tx, { legalEntityId, tenantId }));
};

/** Single scoped, indexed lookup; a left join preserves the seal for a zero-hit request. */
export const readGuestCoverageSeal = Effect.fn('GuestCoverageRepository.readSeal')(function* readGuestCoverageSeal(
  seal: SealIdentity,
  productIds: readonly string[],
) {
  if (productIds.length > 30) {
    return yield* new GuestCoverageStoreUnavailable({});
  }
  const repo = yield* GuestCoverageRepository;
  const rows = yield* repo.read(seal, productIds);
  const [head] = rows;
  return head === undefined
    ? undefined
    : {
        build: head.build,
        members: rows.flatMap(({ member }) => (member === null ? [] : [member])),
        seal: head.seal,
      };
});
