import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Hex } from 'effect/encoding';

import { coreSearchStableJson } from '../structured/contracts.ts';
import { representationIdentityKey } from './contracts.ts';
import type { RepresentationIdentity, RepresentationScope, RepresentationSourceBasis } from './contracts.ts';
import { createRepresentation } from './lifecycle.ts';
import type { RepresentationAttemptLimit, RepresentationState } from './lifecycle.ts';
import { createRepresentationSource, representationSourceStateKey } from './source.ts';
import { toStoredRepresentationSource } from './store.ts';
import type { StoredRepresentationSource } from './store.ts';

type Source = Pick<StoredRepresentationSource, 'basis' | 'scope'>;

const sources = sql`core.search_representation_sources`;
const representations = sql`core.search_representations`;
// Keep JSON escapes intact in text: jsonb rejects extracted strings containing U+0000.
const snapshotParam = (value: StoredRepresentationSource | RepresentationState) =>
  sql`${coreSearchStableJson(value)}::text`;
const storedAdmission = (
  admission: StoredRepresentationSource['admission'],
): StoredRepresentationSource['admission'] => {
  const { kind } = admission;
  if (kind === 'restricted') {
    return { decisionDigest: admission.decisionDigest, kind };
  }
  if (kind === 'current') {
    return { kind, ownerEvidenceRef: admission.ownerEvidenceRef };
  }
  return { kind };
};
const sourceSnapshotParam = ({ admission, basis, fence, scope }: StoredRepresentationSource) =>
  snapshotParam({ admission: storedAdmission(admission), basis, fence, scope });
const sourceOf = (identity: RepresentationIdentity): Source => ({ basis: identity.source, scope: identity.scope });
// Keep indexed keys bounded even when an owner supplies many dependency revisions.
const indexedKey = (canonicalKey: string) => sql`${Hex.encode(sha256(utf8ToBytes(canonicalKey)))}::text`;
const sourceKey = (source: Source) => indexedKey(representationSourceStateKey(source));
const identityKey = (identity: RepresentationIdentity) => indexedKey(representationIdentityKey(identity));
const tenant = (source: Source) => sql`${source.scope.tenantId}::uuid`;

/**
 * SQL CAS primitives for the live adapter. Decode both records strictly, evaluate the same pure
 * transitions as the memory store, then CAS using the exact records read. Zero written rows means
 * conflict, never success. A stale owner observation must not be retried at a newer fence.
 *
 * Lock the source before mutating a representation. Checking it without a row lock would let a
 * concurrent restriction commit between the check and the write. The identity key binds the full
 * source revision, kind and generation; the expected state binds status and attempt number.
 */
export const representationStoreStatements = {
  compareAndSetRepresentation: (
    source: StoredRepresentationSource,
    expected: RepresentationState,
    next: Pick<RepresentationState, 'attempts' | 'processing'>,
  ): SQL => {
    const owner = sourceOf(expected.identity);
    const sourceSnapshot = sourceSnapshotParam(source);
    const expectedSnapshot = snapshotParam(expected);
    const nextSnapshot = snapshotParam({ ...expected, attempts: next.attempts, processing: next.processing });
    return sql`
      with locked_source as materialized (
        select source_key from ${sources}
        where tenant_id = ${tenant(owner)} and source_key = ${sourceKey(owner)}
          and fence = ${source.fence}::bigint and snapshot = ${sourceSnapshot}
        for update
      )
      update ${representations} as r
      set status = ${next.processing.kind}, snapshot = ${nextSnapshot}
      from locked_source as s
      where r.tenant_id = ${tenant(owner)} and r.source_key = s.source_key
        and r.identity_key = ${identityKey(expected.identity)} and r.snapshot = ${expectedSnapshot}
      returning r.identity_key`;
  },
  compareAndSetSource: (expected: StoredRepresentationSource, next: StoredRepresentationSource): SQL => sql`
    update ${sources}
    set admission = ${next.admission.kind}, fence = ${next.fence}::bigint, snapshot = ${sourceSnapshotParam(next)}
    where tenant_id = ${tenant(expected)} and source_key = ${sourceKey(expected)}
      and fence = ${expected.fence}::bigint and snapshot = ${sourceSnapshotParam(expected)}
      and ${sourceKey(expected)} = ${sourceKey(next)}
      and (admission <> 'restricted' or ${next.admission.kind} = 'restricted')
    returning source_key`,
  insertRepresentation: (identity: RepresentationIdentity, limit: RepresentationAttemptLimit): SQL => {
    const initial = createRepresentation(identity, limit);
    const owner = sourceOf(initial.identity);
    return sql`
      insert into ${representations} (tenant_id, source_key, identity_key, status, snapshot)
      select tenant_id, source_key, ${identityKey(initial.identity)}, ${initial.processing.kind}, ${snapshotParam(initial)}
      from ${sources} where tenant_id = ${tenant(owner)} and source_key = ${sourceKey(owner)}
      on conflict (tenant_id, identity_key) do nothing
      returning identity_key`;
  },
  insertSource: (scope: RepresentationScope, basis: RepresentationSourceBasis): SQL => {
    const source = toStoredRepresentationSource(createRepresentationSource(scope, basis));
    return sql`
    insert into ${sources} (tenant_id, legal_entity_id, source_key, admission, fence, snapshot)
    values (${tenant(source)}, ${source.scope.legalEntityId ?? null}::uuid, ${sourceKey(source)}, ${source.admission.kind}, ${source.fence}::bigint, ${sourceSnapshotParam(source)})
    on conflict (tenant_id, source_key) do nothing
    returning source_key`;
  },
  readRepresentation: (identity: RepresentationIdentity): SQL => {
    const owner = sourceOf(identity);
    return sql`
      select r.snapshot as representation, s.snapshot as source
      from ${representations} as r join ${sources} as s using (tenant_id, source_key)
      where r.tenant_id = ${tenant(owner)} and r.source_key = ${sourceKey(owner)}
        and r.identity_key = ${identityKey(identity)}`;
  },
  readSource: (source: Source): SQL => sql`
    select snapshot as source from ${sources}
    where tenant_id = ${tenant(source)} and source_key = ${sourceKey(source)}`,
};
