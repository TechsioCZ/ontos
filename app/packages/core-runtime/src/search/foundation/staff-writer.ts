import { Context } from 'effect';
import type { Effect } from 'effect';

import type { OperationalScope } from '../../operations/context.ts';
import type {
  CoreSearchStaffAliasWriteInput,
  CoreSearchStaffAliasWriteResult,
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochCommandInput,
  CoreSearchStaffEpochState,
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriteResult,
} from './contracts.ts';

/**
 * The staff corpus write port of one owner. A writer service is bound at composition to exactly
 * one writer module key that no caller can put in a payload; it refuses with
 * `CoreSearchProjectionInvalid` every write, tombstone, `begin` and `flip` whose
 * `unit.writerModuleKey` differs from the bound key, and with `CoreSearchStaffNotProvisioned`
 * every one for a unit the corpus has not provisioned under the registration fingerprint the writer
 * was deployed with (the provisioned set is the admitted set; the fingerprint is compared on the
 * locked unit before anything is read or written).
 * An upsert whose legal entity presence contradicts its unit's company scope
 * (`coreSearchStaffLegalEntityFits`) is `CoreSearchProjectionInvalid`. The legal entity is the
 * scope's, never the payload's authority: under a company-scoped scope an upsert must name the
 * scope's legal entity or none, and every live entry a write or tombstone replaces in any target
 * epoch must belong to it or to none; `begin` and `flip` affect every legal entity of the unit and
 * need a tenant-wide scope. Every target is checked before any epoch changes; a tenant-wide scope
 * may reassign an entry to another legal entity. `begin` is serialized against the unit's owner
 * writes: a write is either wholly before the epoch opens (the backfill then reads it from the
 * owner) or lands in both epochs.
 */
export interface CoreSearchStaffWriterService {
  /**
   * Writes alias keys of the unit's records (`CoreSearchStaffAliasWriteSchema`), under the same writer and registration
   * admission as an entry write; aliases are the unit's, not an epoch's, and any scope of the tenant may write them.
   */
  readonly alias: (
    input: CoreSearchStaffAliasWriteInput,
    scope: OperationalScope,
  ) => Effect.Effect<CoreSearchStaffAliasWriteResult, CoreSearchStaffWriteFailure>;
  readonly changeEpoch: (
    command: CoreSearchStaffEpochCommandInput,
    scope: OperationalScope,
  ) => Effect.Effect<CoreSearchStaffEpochState, CoreSearchStaffWriteFailure>;
  readonly write: (
    input: CoreSearchStaffEntryWriteInput,
    scope: OperationalScope,
  ) => Effect.Effect<CoreSearchStaffWriteResult, CoreSearchStaffWriteFailure>;
}

export class CoreSearchStaffWriter extends Context.Service<CoreSearchStaffWriter, CoreSearchStaffWriterService>()(
  '@app/core-runtime/search/foundation/staff-writer/CoreSearchStaffWriter',
) {}
