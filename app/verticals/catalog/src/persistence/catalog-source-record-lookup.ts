import { and, eq, inArray } from 'drizzle-orm';

import type { CatalogSourceCorrelation } from '../../shared/domain/catalog-source-correlation.ts';
import { catalogSourceCorrelations } from '../database/schema.ts';

type SourceRecord = Pick<CatalogSourceCorrelation, 'issuerId' | 'recordId' | 'recordNamespace' | 'routeScope'>;

/** The whole qualified identity of a source record of one kind. PostgreSQL text holds no NUL, so no two share a key. */
export const sourceRecordKey = ({ issuerId, recordId, recordNamespace, routeScope }: SourceRecord): string =>
  [issuerId, routeScope, recordNamespace, recordId].join('\0');

/**
 * Finds the records of these sources along the primary key. Sources of several routes may also find a record that mixes
 * their parts, so a caller takes a row only by its `sourceRecordKey`.
 */
export const sourceRecordsWhere = (
  tenantId: string,
  entityKind: 'PRODUCT' | 'VARIANT',
  sources: readonly SourceRecord[],
) => {
  const distinct = (part: keyof SourceRecord) => [...new Set(sources.map((source) => source[part]))];
  return and(
    eq(catalogSourceCorrelations.tenantId, tenantId),
    inArray(catalogSourceCorrelations.issuerId, distinct('issuerId')),
    inArray(catalogSourceCorrelations.routeScope, distinct('routeScope')),
    inArray(catalogSourceCorrelations.recordNamespace, distinct('recordNamespace')),
    eq(catalogSourceCorrelations.entityKind, entityKind),
    inArray(catalogSourceCorrelations.recordId, distinct('recordId')),
  );
};
