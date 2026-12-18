import { Schema } from 'effect';

import type { TrustedPrincipalContext } from '../../actions/principal-context.ts';
import type { PrincipalKind } from '../../db/schema.ts';

/*
 * Who really changed an access row. The legacy columns of the access tables (`created_by`, `assigned_by`,
 * `recorded_by`) name the person a row is attributed to, which for work a machine does is not the actor.
 * Core therefore keeps the executor of each change beside the row, append-only and in the same transaction
 * (`core.access_write_provenance`). A row with no provenance has an unknown executor; none is inferred.
 * Provenance is evidence only: it grants nothing and is never an approval or a consent.
 */

export const AccessProvenanceRecordKindSchema = Schema.Literals(['assignment', 'membership', 'role', 'role_revision']);
export type AccessProvenanceRecordKind = typeof AccessProvenanceRecordKindSchema.Type;
export const AccessProvenanceChangeSchema = Schema.Literals(['created', 'ended']);
export type AccessProvenanceChange = typeof AccessProvenanceChangeSchema.Type;
/** `unknown` is an acting principal id that is not a principal of the tenant. */
export type AccessProvenanceExecutorKind = PrincipalKind | 'unknown';

export interface AccessWriteProvenance {
  readonly change: AccessProvenanceChange;
  /** How the executor was authenticated; never a credential. */
  readonly executorAuthMethod: TrustedPrincipalContext['authMethod'];
  readonly executorKind: AccessProvenanceExecutorKind;
  readonly executorPrincipalId: string;
  /** The person behind a support impersonation, whose effective principal is the executor above. */
  readonly impersonatorPrincipalId?: string;
  readonly recordedAt: Date;
  readonly recordId: string;
  readonly recordKind: AccessProvenanceRecordKind;
  /**
   * The person or client that asked for the change, when the write carried one. A fact of its own: it is
   * neither the executor who ran the write nor the subject it is about, and none is inferred from them.
   */
  readonly requesterPrincipalId?: string;
  readonly sourceModuleKey: string;
  /** The owner grant the change stands for, as the owner keys it. */
  readonly sourceRef: string;
  /** The person the change is about, never evidence that this person acted. */
  readonly subjectPrincipalId: string;
}
