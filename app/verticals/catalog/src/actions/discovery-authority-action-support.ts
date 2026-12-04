import { CATALOG_SEARCH_PARSE_OPTIONS } from '@app/catalog-selection-contracts/catalog-search-member';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type { DateTime } from 'effect';
import { Effect, Match, Schema } from 'effect';

import type {
  GovernDiscoveryAuthorityPayload,
  GovernDiscoveryAuthorityResult,
} from '../../shared/actions/govern-discovery-authority.ts';
import {
  DISCOVERY_FIELD_GRANT_CHANGE,
  DISCOVERY_LOCALIZED_LABEL_CHANGE,
  DISCOVERY_UNIT_BINDING_CHANGE,
  GovernDiscoveryAuthorityPayloadSchema,
  GovernDiscoveryAuthorityResultSchema,
} from '../../shared/actions/govern-discovery-authority.ts';
import { DiscoveryAuthorityInvalid } from '../../shared/domain/discovery-field-use.ts';
import { catalogActionResultSnapshotForScope } from '../persistence/catalog-action-result-snapshot.ts';
import type {
  DiscoveryAuthorityChange,
  DiscoveryAuthorityChangeError,
  PreparedDiscoveryAuthorityChange,
} from '../persistence/discovery-authority-changes.ts';
import { discoveryAuthorityChangesForScope } from '../persistence/discovery-authority-changes.ts';
import type { CatalogPersistenceConflict } from '../persistence/errors.ts';
import { CatalogPersistenceUnavailable } from '../persistence/errors.ts';

export const DISCOVERY_AUTHORITY_ACTION_KEY = 'commerce.catalog.govern-discovery-authority';
const strict = CATALOG_SEARCH_PARSE_OPTIONS;
const invalid = (reason: string) => new DiscoveryAuthorityInvalid({ reason });
const unavailable = (cause: unknown) =>
  Object.assign(
    new CatalogPersistenceUnavailable({
      code: 'catalog_persistence_unavailable',
      reason: 'Catalog discovery authority storage is unavailable',
    }),
    { cause },
  );
const invalidIdentity = 'Discovery authority head identity does not match the request';
const payloadType = Schema.toType(GovernDiscoveryAuthorityPayloadSchema);

const identityParts = (change: DiscoveryAuthorityChange): readonly string[] =>
  Match.value(change).pipe(
    Match.discriminatorsExhaustive('kind')({
      [DISCOVERY_FIELD_GRANT_CHANGE]: ({ decision: { target, use } }) => [
        target.tenantId,
        target.scope,
        target.field,
        target.resourceType,
        target.resourceId,
        target.attributeDefinitionId ?? '',
        target.memberVariantId ?? '',
        target.language ?? '',
        use,
      ],
      [DISCOVERY_LOCALIZED_LABEL_CHANGE]: ({ decision: { locale, resourceId, resourceType, tenantId } }) => [
        tenantId,
        resourceType,
        resourceId,
        locale,
      ],
      [DISCOVERY_UNIT_BINDING_CHANGE]: ({ decision: { definitionRef, unitSymbol } }) => [
        definitionRef.tenantId,
        definitionRef.resourceId,
        unitSymbol,
      ],
    }),
  );

/** Preflight all decisions before writing. Run both phases in the same governed Action transaction. */
export const applyDiscoveryAuthorityChanges = Effect.fn('Catalog.applyDiscoveryAuthorityChanges')(
  function* applyChanges(
    payload: GovernDiscoveryAuthorityPayload,
    tenantId: string,
    prepare: (
      change: DiscoveryAuthorityChange,
      reason: string,
    ) => Effect.Effect<PreparedDiscoveryAuthorityChange, DiscoveryAuthorityChangeError>,
  ) {
    const { changes, reason } = yield* Schema.decodeUnknownEffect(payloadType)(payload, strict).pipe(
      Effect.mapError((cause) => new DiscoveryAuthorityInvalid({ cause, reason: 'Invalid discovery authority batch' })),
    );
    const ordered = changes.map((change, index) => ({
      change,
      head: [change.kind, ...identityParts(change)].join('/'),
      index,
    }));
    const heads = ordered.map(({ head }) => head);
    const suppliedIds = changes.flatMap((change) => {
      if (change.kind === DISCOVERY_UNIT_BINDING_CHANGE) {
        return [];
      }
      const id = change.kind === DISCOVERY_FIELD_GRANT_CHANGE ? change.decision.grantId : change.decision.labelId;
      return id === undefined ? [] : [`${change.kind}/${id}`];
    });
    if (new Set(heads).size !== heads.length || new Set(suppliedIds).size !== suppliedIds.length) {
      return yield* invalid('Each discovery authority head may be changed only once per invocation');
    }
    if (changes.some((change) => identityParts(change)[0] !== tenantId)) {
      return yield* invalid(invalidIdentity);
    }
    const sorted = ordered.toSorted((left, right) => {
      if (left.head === right.head) {
        return 0;
      }
      return left.head < right.head ? -1 : 1;
    });
    const pending = yield* Effect.forEach(
      sorted,
      ({ change, index }) => prepare(change, reason).pipe(Effect.map(({ write }) => ({ index, write }))),
      { concurrency: 1 },
    );
    const results = yield* Effect.forEach(
      pending,
      ({ index, write }) => write.pipe(Effect.map((result) => ({ index, result }))),
      { concurrency: 1 },
    );
    const inRequestOrder = results.toSorted((left, right) => left.index - right.index).map(({ result }) => result);
    return yield* Schema.decodeUnknownEffect(GovernDiscoveryAuthorityResultSchema)(
      { changes: inRequestOrder },
      strict,
    ).pipe(Effect.mapError(unavailable));
  },
);

interface DiscoveryAuthorityActionSupport {
  readonly apply: (
    payload: GovernDiscoveryAuthorityPayload,
  ) => Effect.Effect<GovernDiscoveryAuthorityResult, DiscoveryAuthorityChangeError>;
  readonly captureResult: (
    result: GovernDiscoveryAuthorityResult,
  ) => Effect.Effect<void, CatalogPersistenceConflict | CatalogPersistenceUnavailable>;
  readonly readStoredResult: () => Effect.Effect<GovernDiscoveryAuthorityResult, CatalogPersistenceUnavailable>;
}

export const discoveryAuthorityActionForScope = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  actionInvocationId: string,
  evaluatedAt: DateTime.Utc,
): DiscoveryAuthorityActionSupport => {
  const { tenantId } = transaction.scope;
  const snapshot = catalogActionResultSnapshotForScope(transaction, scope, {
    decode: (encoded) => Schema.decodeUnknownEffect(GovernDiscoveryAuthorityResultSchema)(encoded, strict),
    encode: (result: GovernDiscoveryAuthorityResult) =>
      Schema.encodeEffect(GovernDiscoveryAuthorityResultSchema)(result, strict),
  });
  const snapshotIdentity = { actionInvocationId, actionKey: DISCOVERY_AUTHORITY_ACTION_KEY, schemaVersion: 1 };
  const { prepare } = discoveryAuthorityChangesForScope(transaction, scope, actionInvocationId, evaluatedAt);
  return {
    apply: (payload: GovernDiscoveryAuthorityPayload) => applyDiscoveryAuthorityChanges(payload, tenantId, prepare),
    captureResult: (result: GovernDiscoveryAuthorityResult) =>
      snapshot.insert(snapshotIdentity, result).pipe(Effect.asVoid),
    readStoredResult: () => snapshot.read(snapshotIdentity),
  };
};
