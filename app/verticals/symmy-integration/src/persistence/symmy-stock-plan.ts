import type { SourceStockPositionResolutionResponse } from '@app/inventory/api/source-stock-position-resolution';
import { DateTime, Effect, Match, Option, Schema } from 'effect';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { symmyStockScopeKey } from '../../shared/domain/symmy-stock-batch.ts';
import type {
  SymmyStockRow,
  SymmyStockRows,
  SymmyInventorySource,
  SymmyStockPositionFacts,
} from '../../shared/domain/symmy-stock-batch.ts';
import { uuidFromDigest } from './derived-identity.ts';

export const stockOperation = {
  entrypointKey: 'commerce.inventory.import-source-assertion',
  moduleId: 'commerce.inventory',
  schemaVersion: '1',
} as const;

interface SymmyStockItemInput<Failure> {
  /** A stable hex digest. Replays of one Idempotency-Key must reproduce every derived identity. */
  readonly digest: (value: string) => Effect.Effect<string, Failure>;
  readonly entry: SymmyInventorySource;
  readonly idempotencyKey: string;
  readonly index: number;
  readonly receivedAt: DateTime.Utc;
  readonly resolution: Extract<SourceStockPositionResolutionResponse, { readonly _tag: 'RESOLVED' }>;
  readonly row: SymmyStockRow;
  readonly source: SymmyFixtureExecutionPlan['items'][number]['source'];
}

/**
 * The answers that refuse one row alone. Every other unresolved answer is about the route and yields no plan.
 * `StockProvisioningHint` tells the caller to send the row again after the product import; `StockTargetHint` says the
 * row will never apply as sent.
 */
const rowRefusals = new Map<string, 'StockProvisioningHint' | 'StockTargetHint'>([
  ['ITEM_NOT_PROVISIONED', 'StockProvisioningHint'],
  ['POSITION_NOT_FOUND', 'StockProvisioningHint'],
  ['POSITION_NOT_CURRENT', 'StockTargetHint'],
  ['POSITION_CONFIGURATION_MISMATCH', 'StockTargetHint'],
  ['STOCK_ITEM_RETIRED', 'StockTargetHint'],
]);

const refused = (kind: 'StockProvisioningHint' | 'StockTargetHint') => ({ kind, row: 'refused' }) as const;

export interface SymmyStockPlanInput<Failure> {
  readonly digest: SymmyStockItemInput<Failure>['digest'];
  readonly facts: SymmyStockPositionFacts | undefined;
  readonly idempotencyKey: string;
  /** The instant of the first admission. A replay never reaches this builder, it reads the saved plan. */
  readonly receivedAt: DateTime.Utc;
  readonly rows: SymmyStockRows;
  readonly template: SymmyFixtureExecutionPlan;
}

/**
 * Inventory orders the figures of a position by revision, so evidence the ERP did not send is derived from the
 * first admission: a later observation is a numerically newer revision.
 */
const orderingEvidence = (row: SymmyStockRow, receivedAt: DateTime.Utc) => {
  const businessObservedAt = row.businessObservedAt ?? DateTime.formatIso(receivedAt);
  const revision = row.revision ?? String(DateTime.toEpochMillis(DateTime.makeUnsafe(businessObservedAt)));
  return { businessObservedAt, revision };
};

const stockItemIdentity = Effect.fn('SymmyStockPlan.identity')(function* stockItemIdentity<Failure>({
  digest,
  idempotencyKey,
  index,
  row,
  source,
}: Pick<SymmyStockItemInput<Failure>, 'digest' | 'idempotencyKey' | 'index' | 'row' | 'source'>) {
  const [occurrence, record] = yield* Effect.all(
    [digest(`occurrence\u0000${idempotencyKey}\u0000${index}`), digest(`record\u0000${symmyStockScopeKey(row)}`)],
    { concurrency: 2 },
  );
  return {
    itemKey: `stock-${index}`,
    source: {
      entityKind: 'STOCK',
      issuerId: source.issuerId,
      sourceNamespace: source.sourceNamespace,
      sourceRecordId: `symmy-stock:${record}`,
    },
    sourceOccurrenceId: uuidFromDigest(occurrence),
  };
});

const buildStockItem = Effect.fn('SymmyStockPlan.item')(function* buildStockItem<Failure>(
  input: SymmyStockItemInput<Failure>,
) {
  const { digest, entry, idempotencyKey, index, receivedAt, resolution, row } = input;
  const { businessObservedAt, revision } = orderingEvidence(row, receivedAt);
  const referenceSeed = `reference\u0000${symmyStockScopeKey(row)}${revision}`;
  const sourceReference = row.sourceReference ?? `symmy-stock:${yield* digest(referenceSeed)}`;
  const [assertion, evidence, identity] = yield* Effect.all(
    [
      digest(`assertion\u0000${idempotencyKey}\u0000${index}`),
      digest(`evidence\u0000${revision.length}:${revision}${sourceReference}`),
      stockItemIdentity(input),
    ],
    { concurrency: 3 },
  );
  const key = {
    customerConfigurationId: entry.customerConfigurationId,
    externalScope: entry.externalScope,
    issuer: entry.issuer,
    namespace: entry.namespace,
    tenantId: entry.policyRef.tenantId,
  };
  return {
    ...identity,
    effects: [
      {
        effectKey: 'inventory-absolute-on-hand',
        intent: {
          _tag: 'InventoryImport',
          payload: {
            authorizationTargetRef: resolution.positionRef,
            items: [
              {
                assertionId: uuidFromDigest(assertion),
                businessObservedAt,
                coverage: [],
                customerConfigurationId: entry.customerConfigurationId,
                factMeaning: 'ABSOLUTE_PHYSICAL_ON_HAND',
                issuer: entry.issuer,
                itemExternalKey: { ...key, externalValue: row.itemKey, identifierKind: 'ITEM' },
                locationExternalKey: { ...key, externalValue: row.locationKey, identifierKind: 'LOCATION' },
                orderingEvidence: { _tag: 'SOURCE_REVISION', revision },
                ownerEvidenceRef: `symmy-stock:${evidence}`,
                positionRef: resolution.positionRef,
                quantity: { amount: row.quantity, unitRef: entry.unitRef },
                receivedAt: DateTime.formatIso(receivedAt),
                sourceReference,
              },
            ],
            // Without an observation time the evidence is new on every send, so only the quantity shows a resend.
            skipUnchangedQuantity: row.businessObservedAt === undefined,
          },
        },
        operation: stockOperation,
        originalTarget: resolution.positionRef,
      },
    ],
  };
});

/**
 * Maps the public stock rows to one item per row, in request order. Only the fixed location and unit are enrolled.
 * ITEM keys are resolved through Inventory’s public port before admission, after product provisioning. A row whose
 * location is not enrolled, or whose stock item or position Inventory cannot name, gets an item with no owner effect
 * and one unsupported branch: it is refused alone and the other rows run. A missing, ambiguous or
 * out-of-policy owner answer yields no plan, so nothing is admitted and no owner call is made for any row.
 */
export const buildSymmyStockPlan = Effect.fn('SymmyStockPlan.build')(function* buildSymmyStockPlan<Failure>(
  input: SymmyStockPlanInput<Failure>,
) {
  const { digest, facts, idempotencyKey, receivedAt, rows, template } = input;
  const [{ source }] = template.items;
  const { inventoryBackendId, inventorySource } = template;
  if (facts === undefined || inventorySource === undefined || inventoryBackendId !== inventorySource.issuer.backendId) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  const answers = rows.map((row) => {
    const location = inventorySource.locations.find(({ locationKey }) => locationKey === row.locationKey);
    if (location === undefined) {
      return Option.some(refused('StockTargetHint'));
    }
    const matches = facts.filter(
      ({ request }) =>
        request.itemKey === row.itemKey &&
        request.locationKey === row.locationKey &&
        request.customerConfigurationId === inventorySource.customerConfigurationId &&
        request.externalScope === inventorySource.externalScope &&
        request.namespace === inventorySource.namespace &&
        request.issuer.backendId === inventorySource.issuer.backendId &&
        request.issuer.backendKind === inventorySource.issuer.backendKind,
    );
    const [fact] = matches;
    if (matches.length !== 1 || fact === undefined) {
      return Option.none();
    }
    return Match.value(fact.resolution).pipe(
      Match.tag('UNRESOLVED', ({ reason }) => Option.map(Option.fromUndefinedOr(rowRefusals.get(reason)), refused)),
      Match.tag('RESOLVED', (resolution) =>
        resolution.positionRef.tenantId === inventorySource.policyRef.tenantId &&
        resolution.policyRef.tenantId === inventorySource.policyRef.tenantId &&
        resolution.policyRef.resourceId === inventorySource.policyRef.resourceId &&
        resolution.stockLocationRef.resourceId === location.stockLocationRef.resourceId &&
        resolution.stockLocationRef.tenantId === location.stockLocationRef.tenantId
          ? Option.some({ resolution, row: 'resolved' as const })
          : Option.none(),
      ),
      Match.exhaustive,
    );
  });
  const usable = Option.all(answers);
  if (Option.isNone(usable)) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  const items = yield* Effect.forEach(
    rows,
    Effect.fn('SymmyStockPlan.row')(function* planRow(row, index) {
      const answer = usable.value[index];
      if (answer?.row === 'resolved') {
        return yield* buildStockItem({
          digest,
          entry: inventorySource,
          idempotencyKey,
          index,
          receivedAt,
          resolution: answer.resolution,
          row,
          source,
        });
      }
      return {
        ...(yield* stockItemIdentity({ digest, idempotencyKey, index, row, source })),
        effects: [],
        // Every row without a resolved position was answered with its refusal above.
        unsupportedBranches: [{ branchKey: 'stock', kind: answer?.kind }],
      };
    }),
    { concurrency: 1 },
  );
  return Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)({ items });
});
