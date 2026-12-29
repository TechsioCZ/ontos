import type {
  CurrentSitemapTargetsRequest,
  CurrentSitemapTargetsResponse,
} from '@app/channel-publication-contracts/current-sitemap-targets';
import { PublicDocumentUrlSchema } from '@app/channel-publication-contracts/public-document';
import type { PublicDocumentKey } from '@app/channel-publication-contracts/public-document';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import type { ListAccessCondition, ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { and, asc, count, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { DateTime, Effect, Match, Option, Redacted, Schema } from 'effect';

import { MAX_TARGET_PAGE_SIZE } from '../../shared/diagnostic-contracts.ts';
import type { ListTargetsRequestContract } from '../../shared/diagnostic-contracts.ts';
import { PublicKeyUnavailable } from '../../shared/operator-errors.ts';
import {
  configurationEntries,
  configurationVersions,
  contextEvidence,
  publicationTargets,
  publishedRevisions,
  refreshSchedules,
} from '../database/schema.ts';
import {
  CommerceMarketIdSchema,
  PublicationTargetIdSchema,
  RecipientAccountKeySchema,
  RecipientSourceKeySchema,
  SellingLegalEntityIdSchema,
} from '../domain/identifiers.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { publicBaseUrlConfig, publicDocumentUrl } from '../serving/public-address.ts';
import { PublicKeyPort, publicKeyDigestOf } from './public-key.ts';
import { SubjectKeySchema } from './item-key.ts';
import { claimsOfTarget } from './target-store.ts';
import { onEffectiveConfiguration, readTarget, summaryOf } from './target-summary.ts';

/* The list of a Tenant's targets and one target with its settings (#1742, #1743). */

/** The most entries and evidence rows a target's detail lists. */
const DETAIL_LIST_LIMIT = 500;
const EVIDENCE_LIMIT = 50;

/** A target has no assignee, entrustee, team or amount, so a condition on one of those matches no row. */
const conditionOf = (condition: ListAccessCondition) =>
  Match.value(condition).pipe(
    Match.tag('AllInScope', () => sql`true`),
    Match.tag('RecordKeyIn', ({ recordKeys }) => inArray(sql`${publicationTargets.id}::text`, [...recordKeys])),
    Match.orElse(() => sql`false`),
  );

/** Core's row filter as a condition of the owner query: every group, any clause of a group, all of a clause. */
const listAccessCondition = ({ groups }: ListAccessPredicate) =>
  and(...groups.map(({ clauses }) => or(...clauses.map(({ conditions }) => and(...conditions.map(conditionOf))))));

export const listTargets = Effect.fn('TargetReads.list')(function* listTargets(
  transaction: ScopedTransactionExecutor,
  { after, pageSize = MAX_TARGET_PAGE_SIZE }: typeof ListTargetsRequestContract.Type,
  listAccess: ListAccessPredicate | undefined,
) {
  // Core always resolves a filter for a list Read it admits; without one no row is described.
  if (listAccess === undefined) {
    return yield* Effect.die('a list of publication targets was asked without its access filter');
  }
  const visible = and(eq(publicationTargets.tenantId, transaction.scope.tenantId), listAccessCondition(listAccess));
  const rows = yield* transaction
    .select({
      displayName: configurationVersions.displayName,
      publishedRevisionId: publishedRevisions.revisionId,
      target: publicationTargets,
    })
    .from(publicationTargets)
    .innerJoin(configurationVersions, onEffectiveConfiguration)
    .leftJoin(
      publishedRevisions,
      and(
        eq(publishedRevisions.tenantId, publicationTargets.tenantId),
        eq(publishedRevisions.targetId, publicationTargets.id),
      ),
    )
    .where(after === undefined ? visible : and(visible, gt(publicationTargets.id, after)))
    .orderBy(asc(publicationTargets.id))
    .limit(pageSize + 1)
    .pipe(withLifecyclePersistenceFailure);
  const page = rows.slice(0, pageSize);
  const items = yield* Effect.forEach(
    page,
    ({ displayName, publishedRevisionId, target }) =>
      summaryOf(target, displayName).pipe(
        Effect.map((summary) => ({ ...summary, published: publishedRevisionId !== null })),
      ),
    { concurrency: 1 },
  );
  const last = page.at(-1);
  return rows.length > page.length && last !== undefined
    ? { items, next: PublicationTargetIdSchema.make(last.target.id) }
    : { items };
});

/** The address of the target, only when the deployment derives exactly the one whose digest is stored. */
const addressOf = Effect.fn('TargetReads.address')(function* addressOf(
  tenantId: string,
  targetId: string,
  storedDigest: Buffer,
) {
  const key = yield* (yield* PublicKeyPort).keyFor(tenantId, targetId);
  if (Option.isNone(key)) {
    return Option.none<PublicDocumentKey>();
  }
  return (yield* publicKeyDigestOf(key.value)).equals(storedDigest) ? key : Option.none<PublicDocumentKey>();
});

type SitemapBinding = Extract<CurrentSitemapTargetsResponse, { readonly _tag: 'CURRENT' }>;
type SitemapArea = Pick<SitemapBinding, 'host'> & Pick<SitemapBinding['targets'][number], 'pathPrefix'>;

/** A relay statement is needed before the first revision. Issuance is deliberately independent of this lookup. */
export const sitemapCandidates = (
  transaction: ScopedTransactionExecutor,
  application: SitemapBinding['application'],
  { channel, host }: CurrentSitemapTargetsRequest,
) =>
  transaction
    .select({
      digest: publicationTargets.publicKeyDigest,
      id: publicationTargets.id,
      prefix: publicationTargets.sitePathPrefix,
    })
    .from(publicationTargets)
    .where(
      and(
        eq(publicationTargets.tenantId, transaction.scope.tenantId),
        eq(publicationTargets.storefrontAppId, application.storefrontAppId),
        eq(publicationTargets.storefrontApplicationId, application.storefrontApplicationId),
        eq(publicationTargets.channel, channel),
        eq(publicationTargets.output, 'SITEMAP'),
        eq(publicationTargets.intentState, 'ACTIVE'),
        eq(publicationTargets.siteHost, host),
      ),
    )
    .orderBy(asc(publicationTargets.sitePathPrefix))
    .pipe(withLifecyclePersistenceFailure);

const keyUnavailable = () => new PublicKeyUnavailable({ code: 'public_key_unavailable' });

/** Ignore obsolete targets even if they are still active. Never report a partial list on a derivation failure. */
export const sitemapAddresses = Effect.fn('TargetReads.sitemapAddresses')(function* sitemapAddresses(
  tenantId: string,
  host: CurrentSitemapTargetsRequest['host'],
  areas: readonly SitemapArea[],
  candidates: Effect.Success<ReturnType<typeof sitemapCandidates>>,
) {
  const prefixes = new Map<string, SitemapArea['pathPrefix']>();
  for (const area of areas) {
    if (area.host === host) {
      prefixes.set(area.pathPrefix, area.pathPrefix);
    }
  }
  const matches = candidates.flatMap(({ digest, id, prefix }) => {
    const pathPrefix = prefix === null ? undefined : prefixes.get(prefix);
    return pathPrefix === undefined ? [] : [{ digest, id, pathPrefix }];
  });
  if (matches.length === 0) {
    return [];
  }
  const base = yield* publicBaseUrlConfig.pipe(Effect.catchTag('ConfigError', () => Effect.fail(keyUnavailable())));
  if (Option.isNone(base)) {
    return yield* keyUnavailable();
  }
  return yield* Effect.forEach(
    matches,
    Effect.fnUntraced(function* address({ digest, id, pathPrefix }) {
      const key = yield* addressOf(tenantId, id, digest);
      if (Option.isNone(key)) {
        return yield* keyUnavailable();
      }
      const url = publicDocumentUrl(base.value, key.value);
      if (!Schema.is(PublicDocumentUrlSchema)(url)) {
        return yield* keyUnavailable();
      }
      return { documentUrl: Redacted.make(url), pathPrefix };
    }),
    { concurrency: 1 },
  );
});

export const targetDetail = Effect.fn('TargetReads.detail')(function* targetDetail(
  transaction: ScopedTransactionExecutor,
  targetId: string,
) {
  const { tenantId } = transaction.scope;
  const { summary, target } = yield* readTarget(transaction, targetId);
  const activeEntries = and(
    eq(configurationEntries.tenantId, tenantId),
    eq(configurationEntries.targetId, targetId),
    isNull(configurationEntries.retiredVersion),
  );
  const [entries, [entryCount], evidence, [schedule]] = yield* Effect.all(
    [
      transaction
        .select({
          kind: configurationEntries.kind,
          subjectKey: configurationEntries.subjectKey,
          value: configurationEntries.value,
        })
        .from(configurationEntries)
        .where(activeEntries)
        .orderBy(asc(configurationEntries.kind), asc(configurationEntries.subjectKey))
        .limit(DETAIL_LIST_LIMIT),
      transaction.select({ total: count() }).from(configurationEntries).where(activeEntries),
      transaction
        .select()
        .from(contextEvidence)
        .where(and(eq(contextEvidence.tenantId, tenantId), eq(contextEvidence.targetId, targetId)))
        .orderBy(desc(contextEvidence.recordedAt), asc(contextEvidence.dimension))
        .limit(EVIDENCE_LIMIT),
      transaction
        .select()
        .from(refreshSchedules)
        .where(and(eq(refreshSchedules.tenantId, tenantId), eq(refreshSchedules.targetId, targetId))),
    ],
    { concurrency: 1 },
  ).pipe(withLifecyclePersistenceFailure);
  if (schedule === undefined) {
    return yield* Effect.die('a publication target has no refresh schedule');
  }
  const claims = yield* claimsOfTarget(transaction, targetId);
  const claim = claims.find(({ state }) => state === 'HELD') ?? claims.at(-1);
  const address = yield* addressOf(tenantId, targetId, target.publicKeyDigest);
  const detail = {
    contextEvidence: evidence.map(({ contractVersion, dimension, owner, recordedAt, reference }) => ({
      contractVersion,
      dimension,
      owner,
      recordedAt: DateTime.fromDateUnsafe(recordedAt),
      reference,
    })),
    entries: entries.map(({ kind, subjectKey, value }) => ({
      kind,
      subjectKey: SubjectKeySchema.make(subjectKey),
      value,
    })),
    entriesOmitted: Math.max(0, (entryCount?.total ?? 0) - entries.length),
    refreshSchedule: {
      intervalSeconds: schedule.intervalSeconds,
      nextDueAt: DateTime.fromDateUnsafe(schedule.nextDueAt),
      version: schedule.version,
    },
    target: summary,
  };
  const addressed = Option.match(address, {
    onNone: () => detail,
    onSome: (publicDocumentKey) => ({ ...detail, publicDocumentKey }),
  });
  const commercial =
    target.currency === null || target.marketId === null || target.sellingLegalEntityId === null
      ? addressed
      : {
          ...addressed,
          commercial: {
            currency: target.currency,
            marketId: CommerceMarketIdSchema.make(target.marketId),
            sellingLegalEntityId: SellingLegalEntityIdSchema.make(target.sellingLegalEntityId),
          },
        };
  if (claim === undefined) {
    return commercial;
  }
  const registration = {
    accountKey: RecipientAccountKeySchema.make(claim.accountKey),
    sourceKey: RecipientSourceKeySchema.make(claim.sourceKey),
    state: claim.state === 'HELD' ? ('HELD' as const) : ('RELEASED' as const),
    targetCountry: claim.targetCountry,
  };
  return {
    ...commercial,
    registration: claim.feedLabel === null ? registration : { ...registration, feedLabel: claim.feedLabel },
  };
});
