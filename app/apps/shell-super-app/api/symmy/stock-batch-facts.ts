import {
  SourceStockPositionResolutionApi,
  SourceStockPositionResolutionRequestSchema,
} from '@app/inventory/api/source-stock-position-resolution';
import type { SourceStockPositionRowResolution } from '@app/inventory/api/source-stock-position-resolution';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import type { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import type { SymmyStockPositionFacts, SymmyStockRows } from '@app/symmy-integration/symmy-internal-contracts';
import { symmyStockScopeKey, symmyStockUnit, symmyStockUnitFailure } from '@app/symmy-integration/symmy-stock-batch';
import { Array as EffectArray, Effect, Match, Redacted, Result, Schema } from 'effect';

import { SymmyStockInputProblemSchema, SymmyStockSourceUnavailableProblemSchema } from './contract.ts';
import type { SymmyIngressProblem, symmyUnavailableProblem } from './contract.ts';
import { acquireSymmyReadAssertion, mapSymmyOwnerReadProblem, requireRouteRead } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';
import type { SymmyRefusedRows, SymmyRowRefusal } from './unit-rows.ts';

const sourceUnavailable = (
  reason: typeof SymmyStockSourceUnavailableProblemSchema.Type.reason,
  row: SymmyStockRows[number],
) =>
  SymmyStockSourceUnavailableProblemSchema.make({
    detail: 'Inventory source authority could not be resolved. Check the source policy or retry after owner recovery.',
    itemKey: row.itemKey,
    locationKey: row.locationKey,
    reason,
    retryable: true,
    status: SymmyStockSourceUnavailableProblemSchema.fields.status.literal,
    title: 'Stock source unavailable',
    type: 'https://ontos.dev/problems/symmy-stock-source-unavailable',
  });

const invalidRow = (reason: typeof SymmyStockInputProblemSchema.Type.reason, row: SymmyStockRows[number]) =>
  SymmyStockInputProblemSchema.make({
    detail:
      reason === 'UNIT_NOT_ENROLLED'
        ? 'Use the stock unit enrolled for this integration.'
        : 'Use a location key enrolled for this integration.',
    itemKey: row.itemKey,
    locationKey: row.locationKey,
    reason,
    status: SymmyStockInputProblemSchema.fields.status.literal,
    title: 'Invalid stock row',
    type: 'https://ontos.dev/problems/symmy-stock-input',
  });

const decodeResolutionRequest = Schema.decodeUnknownEffect(SourceStockPositionResolutionRequestSchema);
/** How many rows one resolution read carries: the first row and Inventory's `furtherRows` beside it. */
const ROWS_PER_RESOLUTION = 500;

type UnresolvedReason = Extract<SourceStockPositionRowResolution, { readonly _tag: 'UNRESOLVED' }>['reason'];
/**
 * What each reason of Inventory means for the one row it answers. `unresolved`: the row names nothing Inventory holds
 * yet, and the same row applies once the product is provisioned. `ambiguous`: it names more than one item. `denied`:
 * Inventory knows what the row names and takes no stock for it. A missing policy is no row's: it is the request's.
 */
const rowRefusalStatus = {
  ITEM_CORRELATION_AMBIGUOUS: 'ambiguous',
  ITEM_NOT_PROVISIONED: 'unresolved',
  LOCATION_NOT_ALLOWED: 'denied',
  POSITION_CONFIGURATION_MISMATCH: 'denied',
  POSITION_NOT_CURRENT: 'denied',
  POSITION_NOT_FOUND: 'unresolved',
  STOCK_ITEM_RETIRED: 'denied',
  STOCK_UNIT_CHANGE_BLOCKED: 'denied',
} as const satisfies Record<Exclude<UnresolvedReason, 'POLICY_NOT_FOUND'>, SymmyRowRefusal['status']>;

/** What Inventory holds for the rows of a unit, and the rows it cannot take, each with its reason. */
export interface SymmyStockBatchFacts {
  readonly facts: SymmyStockPositionFacts;
  readonly refused: SymmyRefusedRows;
}

/**
 * Fresh stock admission resolves Inventory's current position; replays never enter this reader. A row Inventory cannot
 * take is refused alone. It fails for the whole request only: input its route does not enroll, before any owner call,
 * and an owner that is away, refuses the read, has no policy for the source or answers something else than was asked.
 */
export const readSymmyStockBatchFacts = Effect.fn('SymmyStockBatch.positionFacts')(function* facts(
  input: {
    readonly admission: SymmyIngressAdmission;
    readonly routeScope: typeof SymmyRouteContextResponseSchema.Type;
    readonly rows: SymmyStockRows;
  },
  newRequestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>,
): Effect.fn.Return<SymmyStockBatchFacts, SymmyIngressProblem> {
  const { admission, routeScope, rows } = input;
  yield* requireRouteRead(routeScope, 'commerce.inventory', 'commerce.inventory.api.source-stock-position-resolution');
  const source = routeScope.inventorySource;
  if (source === undefined) {
    return yield* Effect.fail(sourceUnavailable('POLICY_NOT_FOUND', rows[0]));
  }
  if (source.policyRef.tenantId !== routeScope.tenantId) {
    return yield* Effect.fail(sourceUnavailable('TENANT_SCOPE_MISMATCH', rows[0]));
  }
  const locations = new Map(source.locations.map((location) => [location.locationKey, location]));
  // Reject caller errors before acquiring owner authority for any row. A foreign tenant is not an input correction.
  for (const row of rows) {
    if (row.quantity.unitRef !== undefined && row.quantity.unitRef.tenantId !== source.policyRef.tenantId) {
      return yield* Effect.fail(sourceUnavailable('TENANT_SCOPE_MISMATCH', row));
    }
    if (!locations.has(row.locationKey)) {
      return yield* Effect.fail(invalidRow('LOCATION_NOT_ENROLLED', row));
    }
  }
  const enrolled = (row: SymmyStockRows[number]) => symmyStockUnit(source, row.quantity) !== undefined;
  const unique = new Map(rows.flatMap((row) => (enrolled(row) ? [[symmyStockScopeKey(row), row] as const] : [])));
  const qualification = {
    customerConfigurationId: source.customerConfigurationId,
    externalScope: source.externalScope,
    issuer: source.issuer,
    namespace: source.namespace,
  };
  /** What Inventory answered for one row, judged against the enrolled source exactly as a single-row read is. */
  const settleRow = Effect.fn('SymmyStockBatch.settleRow')(function* settleRow(
    row: SymmyStockRows[number],
    resolution: SourceStockPositionRowResolution,
  ) {
    const request = yield* decodeResolutionRequest({
      ...qualification,
      itemKey: row.itemKey,
      locationKey: row.locationKey,
    }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(sourceUnavailable('OWNER_RESOLUTION_MISMATCH', row))));
    return yield* Match.value(resolution).pipe(
      Match.tag('UNRESOLVED', ({ reason }) =>
        reason === 'POLICY_NOT_FOUND'
          ? Effect.fail(sourceUnavailable(reason, row))
          : Effect.succeed(Result.fail<SymmyRowRefusal>({ reason, status: rowRefusalStatus[reason] })),
      ),
      // An answer under another policy, tenant or location contradicts the enrolled source: none of it is taken.
      Match.tag('RESOLVED', (resolved) => {
        const location = locations.get(row.locationKey);
        return resolved.policyRef.resourceId === source.policyRef.resourceId &&
          [
            resolved.unitRef,
            resolved.policyRef,
            resolved.positionRef,
            resolved.stockItemRef,
            resolved.stockLocationRef,
          ].every(({ tenantId }) => tenantId === source.policyRef.tenantId) &&
          resolved.stockLocationRef.resourceId === location?.stockLocationRef.resourceId
          ? Effect.succeed(Result.succeed({ request, resolution: resolved }))
          : Effect.fail(sourceUnavailable('OWNER_RESOLUTION_MISMATCH', row));
      }),
      Match.exhaustive,
    );
  });
  // Inventory resolves a whole set of rows in the statements of one, so the rows travel together: one assertion and
  // one request for as many rows as one read takes, never one per row.
  const resolved = yield* Effect.forEach(
    EffectArray.chunksOf([...unique.values()], ROWS_PER_RESOLUTION),
    Effect.fn('SymmyStockBatch.resolvePositions')(function* resolvePositions(chunk) {
      const [first, ...further] = chunk;
      const payload = { ...qualification, itemKey: first.itemKey, locationKey: first.locationKey };
      if (further.length > 0) {
        Object.assign(payload, {
          furtherRows: further.map(({ itemKey, locationKey }) => ({ itemKey, locationKey })),
        });
      }
      const request = yield* decodeResolutionRequest(payload).pipe(
        Effect.catchTag('SchemaError', () => Effect.fail(sourceUnavailable('OWNER_RESOLUTION_MISMATCH', first))),
      );
      // Inventory is tenant-scoped even when Symmy's admitting route also names a company.
      const assertion = yield* acquireSymmyReadAssertion(admission, 'inventory');
      const answer = yield* makeGovernedEffectBffClient(
        {
          api: SourceStockPositionResolutionApi,
          credential: Redacted.make(`Bearer ${Redacted.value(assertion.assertion)}`),
          defaultApiPrefix: '/inventory-api',
          requestCorrelation: yield* newRequestIdentifier,
        },
        { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
      ).pipe(
        Effect.flatMap((client) => client.sourceStockPositionResolution.execute({ payload: request })),
        Effect.mapError((error) => {
          const problem = mapSymmyOwnerReadProblem(error);
          return problem.status === 503 ? sourceUnavailable('OWNER_UNAVAILABLE', first) : problem;
        }),
      );
      const { furtherResolutions = [], ...firstResolution } = answer;
      // An Inventory release that does not know `furtherRows` answers the first row alone: never take that for all.
      if (furtherResolutions.length !== further.length) {
        return yield* Effect.fail(sourceUnavailable('OWNER_RESOLUTION_MISMATCH', first));
      }
      return yield* Effect.forEach(
        chunk,
        (row, index) => {
          const resolution = index === 0 ? firstResolution : furtherResolutions[index - 1];
          return resolution === undefined
            ? Effect.fail(sourceUnavailable('OWNER_RESOLUTION_MISMATCH', row))
            : settleRow(row, resolution);
        },
        { concurrency: 1 },
      );
    }),
    { concurrency: 4 },
  );
  const settled = new Map(EffectArray.zip([...unique.keys()], resolved.flat()));
  return {
    facts: resolved.flat().flatMap((answer) => (Result.isSuccess(answer) ? [answer.success] : [])),
    refused: new Map(
      rows.flatMap((row, index) => {
        if (!enrolled(row)) {
          return [[index, { reason: 'UNIT_NOT_ENROLLED', status: 'denied' }] as const];
        }
        const answer = settled.get(symmyStockScopeKey(row));
        if (answer !== undefined && Result.isSuccess(answer)) {
          const reason = symmyStockUnitFailure(
            source,
            row,
            answer.success.resolution.pendingUnitRef ?? answer.success.resolution.unitRef,
          );
          if (reason !== undefined) {
            return [[index, { reason, status: 'denied' }] as const];
          }
        }
        return answer !== undefined && Result.isFailure(answer) ? [[index, answer.failure] as const] : [];
      }),
    ),
  };
});
