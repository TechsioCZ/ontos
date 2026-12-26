import { computeCanonicalValueHash } from '../../packages/core-runtime/src/actions/canonical-value-hash.ts';
import { DateTime, Effect, Result, Schema } from 'effect';
import type { EstablishStockSharingEligibilityPayload } from '../../verticals/inventory/shared/actions/establish-stock-sharing-eligibility.ts';
import { StockSharingPositionPageRequestSchema } from '../../verticals/inventory/shared/apis/stock-sharing-position-page.ts';
import type {
  StockSharingPosition,
  StockSharingPositionPageRequest,
  StockSharingPositionPageResponse,
} from '../../verticals/inventory/shared/apis/stock-sharing-position-page.ts';
import { StockSharingEligibilitySubjectSchema } from '../../verticals/inventory/shared/domain/stock-sharing-eligibility.ts';

import { SetupFailure } from './operator.mts';

export const setupTarget = (args: {
  readonly customerConfigurationId: string;
  readonly marketId: string;
  readonly sellerId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}) =>
  Schema.decodeUnknownEffect(StockSharingPositionPageRequestSchema)({
    customerConfigurationId: args.customerConfigurationId,
    subject: {
      channel: 'B2C',
      commerceMarketRef: {
        moduleId: 'commerce.market-catalog',
        resourceId: args.marketId,
        resourceType: 'commerce.market-catalog.market',
        tenantId: args.tenantId,
      },
      sellingLegalEntityRef: {
        moduleId: 'core.identity',
        resourceId: args.sellerId,
        resourceType: 'core.identity.legal-entity',
        tenantId: args.tenantId,
      },
      storefrontRef: { appId: args.storefrontAppId, tenantId: args.tenantId },
    },
  }).pipe(
    Effect.mapError(
      () => new SetupFailure({ reason: 'Invalid Inventory configuration, tenant, seller, market or storefront' }),
    ),
  );

export interface SharingOwner {
  readonly establish: (
    input: EstablishStockSharingEligibilityPayload,
    key: string,
  ) => Effect.Effect<void, SetupFailure>;
  readonly page: (
    input: StockSharingPositionPageRequest,
  ) => Effect.Effect<StockSharingPositionPageResponse, SetupFailure>;
}
const sameSubject = Schema.toEquivalence(StockSharingEligibilitySubjectSchema);
const invalid = () =>
  new SetupFailure({ reason: 'Inventory returned an inconsistent Position, subject or cursor; run a fresh dry run' });

const outsideTarget = (
  row: StockSharingPosition,
  target: StockSharingPositionPageRequest,
  after: string | undefined,
) => {
  const { customerConfigurationId, subject } = target;
  const { tenantId } = subject.sellingLegalEntityRef;
  const { currentRelationRef, scope, stockLocation, unitRef, variantRef } = row;
  return (
    scope.customerConfigurationId !== customerConfigurationId ||
    scope.positionRef.tenantId !== tenantId ||
    stockLocation.ref.tenantId !== tenantId ||
    unitRef.tenantId !== tenantId ||
    (variantRef !== undefined && variantRef.tenantId !== tenantId) ||
    (currentRelationRef !== undefined && currentRelationRef.tenantId !== tenantId) ||
    (after !== undefined && scope.positionRef.resourceId <= after)
  );
};
/** Finish checking every cursor and identity before proposing a single write. */
export const planSharing = Effect.fn('InventorySharingSetup.plan')(function* plan(
  target: StockSharingPositionPageRequest,
  owner: SharingOwner,
) {
  const { subject } = target;
  if (
    subject.channel !== 'B2C' ||
    subject.commerceMarketRef === undefined ||
    subject.storefrontRef === undefined ||
    target.afterPositionId !== undefined
  ) {
    return yield* invalid();
  }
  const missing: StockSharingPosition[] = [];
  let covered = 0;
  let after: string | undefined;
  let request = target;
  while (true) {
    const page = yield* owner.page(request);
    if (!sameSubject(page.subject, subject)) {
      return yield* invalid();
    }
    for (const row of page.items) {
      const { currentRelationRef, scope } = row;
      if (outsideTarget(row, target, after)) {
        return yield* invalid();
      }
      after = scope.positionRef.resourceId;
      if (currentRelationRef === undefined) {
        missing.push(row);
      } else {
        covered += 1;
      }
    }
    if (page.nextAfterPositionId === undefined) {
      break;
    }
    if (page.items.length === 0 || page.nextAfterPositionId !== after) {
      return yield* invalid();
    }
    request = { ...target, afterPositionId: page.nextAfterPositionId };
  }
  if (covered === 0 && missing.length === 0) {
    return yield* new SetupFailure({
      reason: 'No Current Positions found; verify the Inventory backend, configuration and source import',
    });
  }
  return { covered, missing };
});

export const missingReason = (row: StockSharingPosition) => {
  if (!row.stockLocation.active) {
    return 'INACTIVE_LOCATION';
  }
  return row.variantRef === undefined ? 'NO_PLAIN_VARIANT_BINDING' : 'MISSING_RELATION';
};

/** Never grant a wildcard or assume a successful transport committed a relation. Re-enumerate after any attempt. */
export const runSetup = Effect.fn('InventorySharingSetup.run')(function* run(
  target: StockSharingPositionPageRequest,
  owner: SharingOwner,
  apply = false,
) {
  const before = yield* planSharing(target, owner);
  let attempted = 0;
  let stopped: string | undefined;
  if (apply === true) {
    const effectiveFrom = DateTime.formatIso(yield* DateTime.now);
    for (const row of before.missing.filter((entry) => missingReason(entry) === 'MISSING_RELATION')) {
      const payload = { effectiveFrom, scope: row.scope, subject: target.subject };
      const key = `sharing-${computeCanonicalValueHash(payload)}`;
      attempted += 1;
      const result = yield* Effect.result(owner.establish(payload, key));
      if (Result.isFailure(result)) {
        stopped = `${row.scope.positionRef.resourceId}: ${result.failure.reason}`;
        break;
      }
      // A single outstanding Action, with at most two new grant attempts per second even on a local Shell.
      yield* Effect.sleep('500 millis');
    }
  }
  const after = attempted === 0 ? before : yield* planSharing(target, owner);
  return {
    attempted,
    covered: after.covered,
    missing: after.missing.map((row) => ({
      positionId: row.scope.positionRef.resourceId,
      reason: missingReason(row),
      variantId: row.variantRef?.resourceId,
      warehouseId: row.stockLocation.ref.resourceId,
    })),
    stopped,
  };
});
