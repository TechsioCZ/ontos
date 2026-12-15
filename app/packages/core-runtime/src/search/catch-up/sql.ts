import { and, eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Schema } from 'effect';

import { searchProjectionInvalidations, searchProjectionRebuilds } from '../../db/schema.ts';
import { CoreSearchChangeKeySchema } from '../projection.ts';
import type { CoreSearchProjectionUnit, CoreSearchGenerationProgressSchema } from '../projection.ts';
import { CoreSearchDigestSchema, CoreSearchRevisionSchema, coreSearchStableJson } from '../structured/contracts.ts';
import { CORE_SEARCH_MAX_COVERED_CHANGE_KEYS } from './contracts.ts';
import type { FacetManifest } from '../structured/facet-manifest.ts';
import type { CoreSearchCoveredActivation, CoreSearchStagingPatch } from './contracts.ts';

type StagingTarget = Pick<CoreSearchStagingPatch, 'generationKey'> & CoreSearchProjectionUnit;
type CoverageInterval = Pick<
  CoreSearchCoveredActivation,
  'coveredInvalidationRevision' | 'expectedInvalidationRevision'
> &
  CoreSearchProjectionUnit;

/** Unit and generation are inherited from the enclosing rebuild row and staging object. */
export const CatchUpStoredPatchReceiptSchema = Schema.Struct({
  changeKey: CoreSearchChangeKeySchema,
  fingerprint: CoreSearchDigestSchema,
  revision: CoreSearchRevisionSchema,
});
export type CatchUpStoredPatchReceipt = typeof CatchUpStoredPatchReceiptSchema.Type;

type StagingProgress = Pick<typeof CoreSearchGenerationProgressSchema.Type, 'digest' | 'documentCount'> & {
  readonly facetManifest?: FacetManifest;
};

const unitPredicate = (
  table: typeof searchProjectionInvalidations | typeof searchProjectionRebuilds,
  unit: CoreSearchProjectionUnit,
): SQL | undefined =>
  and(
    eq(table.tenantId, unit.tenantId),
    eq(table.sourceModuleKey, unit.moduleId),
    eq(table.sourceResourceType, unit.resourceType),
    eq(table.writerModuleKey, unit.projection.writerModuleKey),
    eq(table.projectionKey, unit.projection.projectionKey),
    eq(table.sliceKey, unit.projection.sliceKey),
  );

const staging = searchProjectionRebuilds.stagingJson;
const stagingPredicate = (target: StagingTarget): SQL =>
  sql`${unitPredicate(searchProjectionRebuilds, target)}
      and ${staging}->>'generationKey' = ${target.generationKey}
      and ${searchProjectionRebuilds.activeGenerationKey} <> ${target.generationKey}`;
const receipts = sql`coalesce(${staging}->'patchReceipts', '[]'::jsonb)`;

/**
 * Under the unit lock, verify the ledger row and resolve replays before mutating documents.
 * Execute this and the progress update in the same transaction; either returning no rows
 * must abort the mutation. Neither statement changes the active fence. These builders only
 * render SQL; C6-04-live must integrate patchReceipts into the typed stage state so other
 * staging writers preserve the receipts.
 */
export const catchUpPatchReceiptStatement = (target: StagingTarget, receipt: CatchUpStoredPatchReceipt): SQL =>
  sql`update ${searchProjectionRebuilds}
      set staging_json = jsonb_set(${staging}, '{patchReceipts}', ${receipts} || jsonb_build_array(
        jsonb_build_object('changeKey', ${receipt.changeKey}::text, 'fingerprint', ${receipt.fingerprint}::text,
                           'revision', ${receipt.revision}::text)
      ))
      where ${stagingPredicate(target)}
        and jsonb_array_length(${receipts}) < ${CORE_SEARCH_MAX_COVERED_CHANGE_KEYS}::integer
        and not exists (
          select 1 from jsonb_array_elements(${receipts}) as existing(receipt)
          where existing.receipt->>'changeKey' = ${receipt.changeKey}
             or existing.receipt->>'revision' = ${receipt.revision}
        )
      returning ${staging}`;

/** Update count, digest and staged live terms together, preserving receipts, page progress and the begin fences. */
export const catchUpStagingProgressStatement = (target: StagingTarget, progress: StagingProgress): SQL =>
  sql`update ${searchProjectionRebuilds}
      set staging_json = ${staging} || jsonb_build_object(
        'digest', ${progress.digest}::text, 'documentCount', ${progress.documentCount}::bigint
      )${progress.facetManifest === undefined ? sql`` : sql` || ${coreSearchStableJson({ facetManifest: progress.facetManifest })}::jsonb`}
      where ${stagingPredicate(target)}
      returning ${staging}`;

/**
 * Read ledger evidence under the unit lock for validatePatchedCoverage, without filtering
 * by the declared change keys. One extra row lets the validator detect overflow.
 */
export const catchUpCoverageCheckStatement = (interval: CoverageInterval): SQL => {
  const ledger = searchProjectionInvalidations;
  return sql`select ${ledger.changeKey} as "changeKey", ${ledger.revision}::text as revision
      from ${ledger}
      where ${unitPredicate(ledger, interval)}
        and ${ledger.revision} > ${interval.expectedInvalidationRevision}::bigint
        and ${ledger.revision} <= ${interval.coveredInvalidationRevision}::bigint
      order by ${ledger.revision}
      limit ${CORE_SEARCH_MAX_COVERED_CHANGE_KEYS + 1}::integer`;
};
