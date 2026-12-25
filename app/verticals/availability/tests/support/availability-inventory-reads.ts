import type { CallOutcome } from '@app/core-runtime/sdk';
import type {
  CatalogToStockBindingAnswer,
  CatalogToStockBindingResolutionRequest,
} from '@app/inventory/api/catalog-to-stock-binding-resolution';
import type {
  CurrentRelevantStockPositionSetAnswerSchema,
  CurrentRelevantStockPositionSetRequest,
} from '@app/inventory/api/current-relevant-stock-position-set';
import type {
  CurrentStockEvidenceForAvailabilityAnswer,
  CurrentStockEvidenceForAvailabilityRequest,
} from '@app/inventory/api/current-stock-evidence-for-availability';
import type {
  StockSharingEligibilityAnswer,
  StockSharingEligibilityResolutionRequest,
} from '@app/inventory/api/stock-sharing-eligibility-resolution';
import { Effect, Match } from 'effect';

import type { AvailabilityInventoryReads } from '../../src/services/availability-inventory-evidence.service.ts';
import { mapAnswer, ok } from '../../src/services/availability-owner-set-call.ts';

type Configured = Pick<CatalogToStockBindingResolutionRequest, 'customerConfigurationId'>;
type Asked<Request, Answer> = (request: Request) => Effect.Effect<CallOutcome<Answer>>;

/** What Inventory says of one item. A call that is not `Ok` is what the whole read says. */
export interface InventoryItemReads {
  readonly backendConfiguration: AvailabilityInventoryReads['backendConfiguration'];
  readonly binding: Asked<
    Configured & { readonly demand: CatalogToStockBindingResolutionRequest['demands'][number] },
    Configured & { readonly answer: CatalogToStockBindingAnswer }
  >;
  readonly positionSet: Asked<
    CurrentRelevantStockPositionSetRequest['questions'][number],
    typeof CurrentRelevantStockPositionSetAnswerSchema.Type
  >;
  readonly sharing: Asked<
    Pick<StockSharingEligibilityResolutionRequest, 'commerceContextEvidence'> & {
      readonly scope: StockSharingEligibilityResolutionRequest['scopes'][number];
    },
    StockSharingEligibilityAnswer
  >;
  readonly stockEvidence: Asked<
    { readonly positionRef: CurrentStockEvidenceForAvailabilityRequest['positionRefs'][number] },
    CurrentStockEvidenceForAvailabilityAnswer
  >;
}

const both = <Answer>(
  before: CallOutcome<readonly Answer[]>,
  next: CallOutcome<Answer>,
): CallOutcome<readonly Answer[]> =>
  Match.value(before).pipe(
    Match.tag('Ok', ({ value }) => mapAnswer(next, (answer) => [...value, answer])),
    Match.orElse((failure) => failure),
  );

const each = <Item, Answer>(
  items: readonly Item[],
  ask: (item: Item) => Effect.Effect<CallOutcome<Answer>>,
): Effect.Effect<CallOutcome<readonly Answer[]>> =>
  Effect.reduce(
    items,
    () => ok<readonly Answer[]>([]),
    (before, item) => ask(item).pipe(Effect.map((next) => both(before, next))),
  );

const asBinding = (
  asked: Configured,
  bound: readonly (Configured & { readonly answer: CatalogToStockBindingAnswer })[],
) => ({
  answers: bound.map(({ answer }) => answer),
  customerConfigurationId: bound[0]?.customerConfigurationId ?? asked.customerConfigurationId,
});

/** Inventory's reads of a set, answered item by item. */
export const inventoryReadsOf = (one: InventoryItemReads): AvailabilityInventoryReads => ({
  backendConfiguration: one.backendConfiguration,
  binding: ({ customerConfigurationId, demands }) =>
    each(demands, (demand) => one.binding({ customerConfigurationId, demand })).pipe(
      Effect.map((outcome) => mapAnswer(outcome, (bound) => asBinding({ customerConfigurationId }, bound))),
    ),
  positionSet: ({ questions }) =>
    each(questions, one.positionSet).pipe(Effect.map((outcome) => mapAnswer(outcome, (answers) => ({ answers })))),
  sharing: ({ commerceContextEvidence, scopes }) =>
    each(scopes, (scope) => one.sharing({ commerceContextEvidence, scope })).pipe(
      Effect.map((outcome) => mapAnswer(outcome, (answers) => ({ answers }))),
    ),
  stockEvidence: ({ positionRefs }) =>
    each(positionRefs, (positionRef) => one.stockEvidence({ positionRef })).pipe(
      Effect.map((outcome) => mapAnswer(outcome, (answers) => ({ answers }))),
    ),
});
