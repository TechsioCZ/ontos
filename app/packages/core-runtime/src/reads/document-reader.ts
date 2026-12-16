import { and, eq, inArray } from 'drizzle-orm';
import { Context, DateTime, Effect } from 'effect';

import { decodeAccessDeclarationOrThrow } from '../authorization/access-declaration.ts';
import { tenantModuleStates } from '../db/schema.ts';
import type { CoreTransaction } from '../db/types.ts';
import { assetDownloadRead } from '../generated-reads/asset-download.ts';
import { assetMetadataRead } from '../generated-reads/asset-metadata.ts';
import { mediaAssetNotFound, mediaUnavailable } from '../media/errors.ts';
import { CATALOG_DOCUMENT_READER } from '../media/linked-owner.ts';
import { CatalogDocumentReader } from '../media/owner-link.ts';
import { tenantStatesAllowingAccess } from '../modules/module-state-access.ts';
import type { BoundAccessGate } from '../operations/access-gate.ts';
import type { OperationalScope } from '../operations/context.ts';
import type { AnyReadRegistration } from './definition.ts';

const { accessDeclaration, entrypoint, legalEntityScope, schemaVersion } = CATALOG_DOCUMENT_READER;
const carrier = {
  accessDeclaration: decodeAccessDeclarationOrThrow(accessDeclaration, entrypoint),
  entrypoint,
  schemaVersion,
};
const readableStates = tenantStatesAllowingAccess('read');

/** A second, scope-wide owner decision, never a substitute for the primary, asset-specific one. */
const requireCatalogReader = Effect.fn('ReadRuntime.requireCatalogReader')(function* requireCatalogReader(
  gate: BoundAccessGate,
  transaction: CoreTransaction,
  scope: OperationalScope,
  operationAt: DateTime.Utc,
) {
  const installed = yield* transaction
    .select({ moduleKey: tenantModuleStates.moduleKey })
    .from(tenantModuleStates)
    .where(
      and(
        eq(tenantModuleStates.tenantId, scope.tenantId),
        eq(tenantModuleStates.moduleKey, entrypoint.moduleKey),
        inArray(tenantModuleStates.state, readableStates),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError((cause) => mediaUnavailable('The document owner state is unavailable', cause)));
  if (installed.length === 0) {
    return yield* mediaAssetNotFound();
  }
  const answer = yield* gate.decide(
    { carrier, legalEntityScope, now: DateTime.toDateUtc(operationAt), scope },
    transaction,
    operationAt,
  );
  if (answer.outcome === 'UNAVAILABLE') {
    return yield* mediaUnavailable('The document owner decision is unavailable');
  }
  if (answer.outcome !== 'ALLOWED') {
    return yield* mediaAssetNotFound();
  }
  return yield* Effect.void;
});

/** Only these two genuine registrations can ask, only after the hold and scoped lookup, and only for a linked asset. */
export const withDocumentReader =
  (
    registration: AnyReadRegistration,
    gate: BoundAccessGate | undefined,
    transaction: CoreTransaction,
    scope: OperationalScope,
    operationAt: DateTime.Utc,
  ) =>
  <A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    (registration === assetMetadataRead || registration === assetDownloadRead) && gate !== undefined
      ? Effect.provideContext(
          read,
          Context.make(CatalogDocumentReader, requireCatalogReader(gate, transaction, scope, operationAt)),
        )
      : read;
