import type { AccessProvenanceChange, AccessWriteProvenance } from '@app/core-runtime/access/intent/write-provenance';

import type { AccessProvenanceSchema } from '../../shared/access-admin-api.ts';

/*
 * The wire form of one access row's provenance, shared by "Lidé" and "Proč?". Callers show it only under
 * the authority-metadata capability. The owner's source key stays in Core: it names a record, which neither
 * surface may.
 */

/** One access row a surface shows: what it is, and whom its legacy column attributes it to. */
export interface AccessProvenanceRow {
  readonly attributedToPrincipalId: string;
  readonly ended: boolean;
  readonly recordId: string;
  readonly recordKind: 'assignment' | 'membership';
}

const executorOf = (
  records: readonly AccessWriteProvenance[],
  row: AccessProvenanceRow,
  change: AccessProvenanceChange,
) => {
  const record = records.find(
    (candidate) =>
      candidate.change === change && candidate.recordKind === row.recordKind && candidate.recordId === row.recordId,
  );
  // A change Core recorded nothing for was made by someone unknown; the attributed person is no substitute.
  if (record === undefined) {
    return { state: 'unknown' as const };
  }
  const recorded = {
    authMethod: record.executorAuthMethod,
    executorKind: record.executorKind,
    executorPrincipalId: record.executorPrincipalId,
    recordedAt: record.recordedAt.toISOString(),
    sourceModuleKey: record.sourceModuleKey,
    state: 'recorded' as const,
  };
  const asked =
    record.requesterPrincipalId === undefined
      ? recorded
      : { ...recorded, requesterPrincipalId: record.requesterPrincipalId };
  return record.impersonatorPrincipalId === undefined
    ? asked
    : { ...asked, impersonatorPrincipalId: record.impersonatorPrincipalId };
};

export const accessProvenanceOf = (
  records: readonly AccessWriteProvenance[],
  row: AccessProvenanceRow,
): typeof AccessProvenanceSchema.Encoded => {
  const provenance = {
    attributedToPrincipalId: row.attributedToPrincipalId,
    created: executorOf(records, row, 'created'),
  };
  return row.ended ? { ...provenance, ended: executorOf(records, row, 'ended') } : provenance;
};
