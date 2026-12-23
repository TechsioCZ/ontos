import { CATALOG_PUBLIC_CATEGORY_HITS_FUNCTION } from '@app/catalog-selection-contracts/public-category-documents';
import { CONTENT_PUBLISHED_PAGE_HITS_FUNCTION } from '@app/content-contracts/published-search-documents';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { discoveryGroupUnits } from '../database/schema.ts';
import type { GroupHitChecks, GroupHitObservation, GroupHitQuestion } from './group-readers.ts';

/**
 * The owners' keyed check statement of the open Search transaction (the storefront fast path's fence transaction, or
 * the full path's recheck): ONE statement with keyed probes only (at most 24 + 1 per owner and 2 unit rows), where the
 * owners decide visibility now. Content confirms each page at its own target for the asking storefront's page choice. Each owner's check fails the request if its unit is not serving, under another
 * profile, or changed more than five minutes ago; a hit the owner does not confirm is dropped.
 */
export const makeGroupHitChecks = (tx: Pick<ScopedTransactionExecutor, 'scope' | 'select'>): GroupHitChecks => {
  const unitRow = (unitId: string) =>
    sql<unknown>`(select jsonb_build_object('nextEdgeMs', floor(extract(epoch from ${discoveryGroupUnits.nextEdge}) * 1000)::bigint, 'profileFingerprint', ${discoveryGroupUnits.profileFingerprint}) from ${discoveryGroupUnits} where ${discoveryGroupUnits.tenantId} = ${tx.scope.tenantId}::uuid and ${discoveryGroupUnits.unitId} = ${unitId}::uuid and ${discoveryGroupUnits.state} = 'SERVING')`;
  const covered = (unitId: string) =>
    sql<unknown>`(select ${discoveryGroupUnits.coveredPosition} from ${discoveryGroupUnits} where ${discoveryGroupUnits.tenantId} = ${tx.scope.tenantId}::uuid and ${discoveryGroupUnits.unitId} = ${unitId}::uuid and ${discoveryGroupUnits.state} = 'SERVING')`;
  const absent = sql<unknown>`null::jsonb`;
  const columns = (question: GroupHitQuestion) => ({
    categories:
      question.categories === undefined
        ? absent
        : sql<unknown>`${sql.raw(CATALOG_PUBLIC_CATEGORY_HITS_FUNCTION)}(${question.languageTag}, ${sql.param(question.categories.ids)}::uuid[], ${sql.param(question.categories.labelRevisions)}::integer[], ${covered(question.categories.unitId)})`,
    categoryUnit: question.categories === undefined ? absent : unitRow(question.categories.unitId),
    content:
      question.content === undefined
        ? absent
        : sql<unknown>`${sql.raw(CONTENT_PUBLISHED_PAGE_HITS_FUNCTION)}(${question.languageTag}, ${sql.param(question.content.publicationScopes)}::text[], ${sql.param(question.content.useKeys)}::text[], ${sql.param(question.content.variantIds)}::uuid[], ${sql.param(question.content.revisionIds)}::uuid[], ${covered(question.content.unitId)}, ${question.content.storefrontAppId}::text, ${question.content.pageChoice.channel}::text, ${question.content.pageChoice.storefrontApplicationId}::uuid)`,
    contentUnit: question.content === undefined ? absent : unitRow(question.content.unitId),
  });
  return {
    observe: (question) =>
      tx
        .select(columns(question))
        .from(sql`(select 1) as group_instant`)
        .pipe(
          Effect.map((rows): GroupHitObservation => {
            const [row] = rows;
            return {
              categories: row?.categories ?? null,
              categoryUnit: row?.categoryUnit ?? null,
              content: row?.content ?? null,
              contentUnit: row?.contentUnit ?? null,
            };
          }),
        ),
  };
};
