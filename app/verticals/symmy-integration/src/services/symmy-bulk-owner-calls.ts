import { AssignSkusBulkPayloadSchema } from '@app/catalog/actions/assign-skus-bulk';
import { CompleteSourceProductsBulkPayloadSchema } from '@app/catalog/actions/complete-source-products-bulk';
import { CreateProductsBulkPayloadSchema } from '@app/catalog/actions/create-products-bulk';
import { PrepareSourceProductsBulkPayloadSchema } from '@app/catalog/actions/prepare-source-products-bulk';
import { SetProductLocalizedFactsBulkPayloadSchema } from '@app/catalog/actions/set-product-localized-facts-bulk';
import { SetVariantLocalizedFactsBulkPayloadSchema } from '@app/catalog/actions/set-variant-localized-facts-bulk';
import {
  executeAssignSkusBulkWithAuthorization,
  executeCompleteSourceProductsBulkWithAuthorization,
  executeCreateProductsBulkWithAuthorization,
  executePrepareSourceProductsBulkWithAuthorization,
  executeSetProductLocalizedFactsBulkWithAuthorization,
  executeSetVariantLocalizedFactsBulkWithAuthorization,
} from '@app/catalog/api/client';
import { ProvisionSourceStockItemsBulkPayloadSchema } from '@app/inventory/actions/provision-source-stock-items-bulk';
import { executeProvisionSourceStockItemsBulkWithAuthorization } from '@app/inventory/api/client';
import { CreateCounterpartyPurchasingProfilesBulkPayloadSchema } from '@app/commerce-customer-context/actions/create-counterparty-purchasing-profiles-bulk';
import type { CreateCounterpartyPurchasingProfilesBulkResult } from '@app/commerce-customer-context/actions/create-counterparty-purchasing-profiles-bulk';
import { EnsureRetailCustomerProfilesBulkPayloadSchema } from '@app/commerce-customer-context/actions/ensure-retail-customer-profiles-bulk';
import type { EnsureRetailCustomerProfilesBulkResult } from '@app/commerce-customer-context/actions/ensure-retail-customer-profiles-bulk';
import { executeCreateCounterpartyPurchasingProfilesBulkWithAuthorization } from '@app/commerce-customer-context/api/create-counterparty-purchasing-profiles-bulk-action/client';
import { executeEnsureRetailCustomerProfilesBulkWithAuthorization } from '@app/commerce-customer-context/api/ensure-retail-customer-profiles-bulk-action/client';
import { AddContactPointsBulkPayloadSchema } from '@app/party-registry/actions/add-contact-points-bulk';
import type { AddContactPointsBulkResult } from '@app/party-registry/actions/add-contact-points-bulk';
import { CreatePartiesBulkPayloadSchema } from '@app/party-registry/actions/create-parties-bulk';
import type { CreatePartiesBulkResult } from '@app/party-registry/actions/create-parties-bulk';
import { OnboardCounterpartyCustomersBulkPayloadSchema } from '@app/party-registry/actions/onboard-counterparty-customers-bulk';
import type { OnboardCounterpartyCustomersBulkResult } from '@app/party-registry/actions/onboard-counterparty-customers-bulk';
import { UpdatePartiesBulkPayloadSchema } from '@app/party-registry/actions/update-parties-bulk';
import type { UpdatePartiesBulkResult } from '@app/party-registry/actions/update-parties-bulk';
import {
  addContactPointsBulkWithAuthorization,
  createPartiesBulkWithAuthorization,
  onboardCounterpartyCustomersBulkWithAuthorization,
  updatePartiesBulkWithAuthorization,
} from '@app/party-registry/api/client';
import { DefinePricesBulkPayloadSchema } from '@app/pricing/actions/define-prices-bulk';
import type { DefinePricesBulkResult } from '@app/pricing/actions/define-prices-bulk';
import { executeDefinePricesBulkWithAuthorization } from '@app/pricing/api/client';
import type { SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import { Effect, Match, Option, Redacted, Schema } from 'effect';

import type { SymmyBulkOwnerOperation } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import type { SymmyBulkOwnerItem } from '../../shared/domain/symmy-bulk-owner-request.ts';
import type { SymmyCatalogPricingInventoryReceipt } from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import type { SymmyPartyCommerceOwnerReceiptSchema } from '../../shared/domain/symmy-party-commerce-intents.ts';
import {
  assignedSkuAnswer,
  completedProductAnswer,
  createdProductAnswer,
  localizedFactsAnswer,
  provisionedStockItemAnswer,
  readinessStepAnswer,
} from './symmy-catalog-inventory-bulk-answers.ts';
import type { SymmyBulkCreatedProduct } from './symmy-catalog-inventory-bulk-answers.ts';
import { symmyJobWorkerUnavailable } from './symmy-job-worker-error.ts';

/** What one owner answer of a command settles an effect as, whether it was asked alone or in a bulk call. */
export type SymmyOwnerStatus = Exclude<
  (typeof SymmyEffectOutcomeSchema.Type)['status'],
  'duplicate' | 'unsupported' | 'unavailable'
>;
type OwnerReceipt = typeof SymmyPartyCommerceOwnerReceiptSchema.Encoded;

export const changedStatus = (changed: boolean): SymmyOwnerStatus =>
  changed ? 'accepted_change' : 'accepted_no_change';
export const createdPartyStatus = (value: 'CREATED' | 'MATCHED_EXISTING' | 'AMBIGUOUS'): SymmyOwnerStatus =>
  Match.value(value).pipe(
    Match.when('CREATED', () => 'accepted_change' as const),
    Match.when('MATCHED_EXISTING', () => 'accepted_no_change' as const),
    Match.when('AMBIGUOUS', () => 'ambiguous' as const),
    Match.exhaustive,
  );

export type SymmyBulkOwnerItemAnswer =
  | {
      /** The owner completed the command; false for one it refused, which wrote nothing. */
      readonly completed: boolean;
      readonly itemKey: string;
      readonly receipt: Option.Option<OwnerReceipt | SymmyCatalogPricingInventoryReceipt>;
      readonly refusalCode?: string;
      readonly settledAs: SymmyOwnerStatus;
      readonly status: 'settled';
    }
  /** A creation settles by whose it is, which the invocation of the call and the plan of the job decide. */
  | { readonly created: SymmyBulkCreatedProduct; readonly itemKey: string; readonly status: 'created' }
  | { readonly itemKey: string; readonly status: 'unavailable' };
type ItemKey = SymmyBulkOwnerItemAnswer['itemKey'];

const completed = (
  itemKey: ItemKey,
  settledAs: SymmyOwnerStatus,
  receipt: Option.Option<OwnerReceipt>,
): SymmyBulkOwnerItemAnswer => ({ completed: true, itemKey, receipt, settledAs, status: 'settled' });
const refused = (itemKey: ItemKey, settledAs: SymmyOwnerStatus, refusalCode: string): SymmyBulkOwnerItemAnswer => ({
  completed: false,
  itemKey,
  receipt: Option.none(),
  refusalCode,
  settledAs,
  status: 'settled',
});
const unavailable = (itemKey: ItemKey): SymmyBulkOwnerItemAnswer => ({ itemKey, status: 'unavailable' });

type PartyRefusal =
  | Extract<AddContactPointsBulkResult['items'][number], { readonly outcome: 'REFUSED' }>['refusal']
  | Extract<UpdatePartiesBulkResult['items'][number], { readonly outcome: 'REFUSED' }>['refusal']
  | Extract<CreatePartiesBulkResult['items'][number], { readonly outcome: 'REFUSED' }>['refusal']
  | Extract<OnboardCounterpartyCustomersBulkResult['items'][number], { readonly outcome: 'REFUSED' }>['refusal'];
/** Party states a single command's refusal as a Problem: 409 is a conflict, 404 unresolved, 403 and 422 a denial. */
const partyRefusalStatus = (refusal: PartyRefusal): SymmyOwnerStatus =>
  Match.value(refusal).pipe(
    Match.tags({
      ClaimOwnedByDifferentParty: () => 'conflict' as const,
      CounterpartyEvidenceInsufficient: () => 'denied' as const,
      CounterpartyNotFound: () => 'unresolved' as const,
      CounterpartyPartyArchived: () => 'conflict' as const,
      CounterpartyPartyNotFound: () => 'unresolved' as const,
      CounterpartyRoleOverlap: () => 'conflict' as const,
      CounterpartyScopeMismatch: () => 'denied' as const,
      CounterpartyTemporalConflict: () => 'conflict' as const,
      DuplicateCandidateConflict: () => 'conflict' as const,
      PartyAliasWriteRejected: () => 'conflict' as const,
      PartyContactPointAlreadyExists: () => 'conflict' as const,
      PartyContactPointInvalid: () => 'denied' as const,
      PartyContactPointLifecycleConflict: () => 'conflict' as const,
      PartyContactPointPartyNotFound: () => 'unresolved' as const,
      PartyEvidenceInsufficient: ({ reason }) =>
        reason === 'client_source_effect_identity_conflict' ? ('conflict' as const) : ('denied' as const),
      PartyLifecycleConflict: () => 'conflict' as const,
      PartyNotFound: () => 'unresolved' as const,
    }),
    Match.exhaustive,
  );

type ProfileRefusal =
  | Extract<EnsureRetailCustomerProfilesBulkResult['items'][number], { readonly outcome: 'REFUSED' }>['refusal']
  | Extract<
      CreateCounterpartyPurchasingProfilesBulkResult['items'][number],
      { readonly outcome: 'REFUSED' }
    >['refusal'];
const isProfileConflict = Schema.is(
  Schema.Literals(['CURRENT_STATE_CONFLICT', 'PROFILE_KIND_OR_SUBJECT_CONFLICT', 'SOURCE_CONFLICT']),
);
/** Commerce answers the conflicts of a single command with 409 and its other refusals with 422. */
const profileRefusalStatus = ({ code }: ProfileRefusal): SymmyOwnerStatus => {
  if (code === 'SOURCE_STALE') {
    return 'stale';
  }
  return isProfileConflict(code) ? 'conflict' : 'denied';
};

const partyRefused = (itemKey: ItemKey, refusal: PartyRefusal): SymmyBulkOwnerItemAnswer =>
  refused(
    itemKey,
    partyRefusalStatus(refusal),
    Match.value(refusal).pipe(
      Match.tag('PartyEvidenceInsufficient', ({ reason }) => reason),
      Match.orElse(({ code }) => code),
    ),
  );
const createdParty = (item: CreatePartiesBulkResult['items'][number]): SymmyBulkOwnerItemAnswer => {
  if (item.outcome === 'UNAVAILABLE') {
    return unavailable(item.itemKey);
  }
  if (item.outcome === 'REFUSED') {
    return partyRefused(item.itemKey, item.refusal);
  }
  const { result } = item;
  const receipt = Match.value(result).pipe(
    Match.when({ outcome: 'CREATED' }, ({ partyRef }) => Option.some<OwnerReceipt>({ _tag: 'PartyCreated', partyRef })),
    Match.when({ outcome: 'MATCHED_EXISTING' }, ({ partyRef }) =>
      Option.some<OwnerReceipt>({ _tag: 'PartyMatched', partyRef }),
    ),
    Match.orElse(() => Option.none<OwnerReceipt>()),
  );
  return completed(item.itemKey, createdPartyStatus(result.outcome), receipt);
};
const onboardedCustomer = (item: OnboardCounterpartyCustomersBulkResult['items'][number]): SymmyBulkOwnerItemAnswer => {
  if (item.outcome === 'UNAVAILABLE') {
    return unavailable(item.itemKey);
  }
  if (item.outcome === 'REFUSED') {
    return partyRefused(item.itemKey, item.refusal);
  }
  const { counterpartyCreated, counterpartyRef, legalEntityRef, partyRef, rolePeriodCreated, rolePeriodRef } =
    item.result;
  return completed(
    item.itemKey,
    changedStatus(counterpartyCreated || rolePeriodCreated),
    Option.some({ _tag: 'CounterpartyCustomerOnboarded', counterpartyRef, legalEntityRef, partyRef, rolePeriodRef }),
  );
};
const addedContact = (item: AddContactPointsBulkResult['items'][number]): SymmyBulkOwnerItemAnswer => {
  if (item.outcome === 'UNAVAILABLE') {
    return unavailable(item.itemKey);
  }
  if (item.outcome === 'REFUSED') {
    return partyRefused(item.itemKey, item.refusal);
  }
  const { contactPointRef, partyRef, revision, sourceChanged } = item.result;
  // The owner says so for every contact of a source record, and the import sends no other.
  return completed(
    item.itemKey,
    changedStatus(sourceChanged !== false),
    Option.some({ _tag: 'PartyContactPointAdded', contactPointRef, partyRef, revision }),
  );
};

/** How a call reaches its owner: the delegated credential and where the owner answers. */
export interface SymmyBulkOwnerTransport {
  readonly authorization: Redacted.Redacted;
  readonly baseUrl: string;
  readonly compositionRevision: string;
  readonly idempotencyKey: string;
  readonly requestCorrelation: string;
}

const sendCreateParties = Effect.fn('SymmyBulkOwnerCalls.createParties')(function* createParties(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(CreatePartiesBulkPayloadSchema)({ items });
  const reply = yield* createPartiesBulkWithAuthorization(payload, Redacted.value(authorization), {
    ...options,
    correlationId: requestCorrelation,
  });
  return Option.some(reply.items.map(createdParty));
});
const sendAddContacts = Effect.fn('SymmyBulkOwnerCalls.addContacts')(function* addContacts(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(AddContactPointsBulkPayloadSchema)({ items });
  const reply = yield* addContactPointsBulkWithAuthorization(payload, Redacted.value(authorization), {
    ...options,
    correlationId: requestCorrelation,
  });
  return Option.some(reply.items.map(addedContact));
});
const sendUpdateParties = Effect.fn('SymmyBulkOwnerCalls.updateParties')(function* updateParties(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(UpdatePartiesBulkPayloadSchema)({ items });
  const reply = yield* updatePartiesBulkWithAuthorization(payload, Redacted.value(authorization), {
    ...options,
    correlationId: requestCorrelation,
  });
  const revisions = new Map(payload.items.map((item) => [item.itemKey, item.payload.expectedRevision]));
  return Option.some(
    reply.items.map((item): SymmyBulkOwnerItemAnswer => {
      if (item.outcome === 'UNAVAILABLE') {
        return unavailable(item.itemKey);
      }
      if (item.outcome === 'REFUSED') {
        return partyRefused(item.itemKey, item.refusal);
      }
      const changed = item.result.revision !== revisions.get(item.itemKey);
      return completed(item.itemKey, changedStatus(changed), Option.none());
    }),
  );
});
const sendOnboardCustomers = Effect.fn('SymmyBulkOwnerCalls.onboardCustomers')(function* onboardCustomers(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(OnboardCounterpartyCustomersBulkPayloadSchema)({ items });
  const reply = yield* onboardCounterpartyCustomersBulkWithAuthorization(payload, Redacted.value(authorization), {
    ...options,
    correlationId: requestCorrelation,
  });
  return Option.some(reply.items.map(onboardedCustomer));
});
const sendEnsureRetailProfiles = Effect.fn('SymmyBulkOwnerCalls.ensureRetailProfiles')(function* ensureRetailProfiles(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(EnsureRetailCustomerProfilesBulkPayloadSchema)({ items });
  const reply = yield* executeEnsureRetailCustomerProfilesBulkWithAuthorization(
    payload,
    Redacted.value(authorization),
    requestCorrelation,
    options,
  );
  if (!('items' in reply)) {
    return Option.none();
  }
  const subjects = new Map(payload.items.map((item) => [item.itemKey, item.payload.subject]));
  return Option.some(
    reply.items.map((item): SymmyBulkOwnerItemAnswer => {
      if (item.outcome === 'UNAVAILABLE') {
        return unavailable(item.itemKey);
      }
      if (item.outcome === 'REFUSED') {
        return refused(item.itemKey, profileRefusalStatus(item.refusal), item.refusal.code);
      }
      const { outcome, profileRef } = item.result;
      const receipt = Option.fromUndefinedOr(subjects.get(item.itemKey)).pipe(
        Option.map(({ partyRef }): OwnerReceipt => ({ _tag: 'RetailProfileEnsured', partyRef, profileRef })),
      );
      return completed(item.itemKey, changedStatus(outcome === 'PROFILE_CREATED'), receipt);
    }),
  );
});
const sendCreateCounterpartyProfiles = Effect.fn('SymmyBulkOwnerCalls.createCounterpartyProfiles')(
  function* createCounterpartyProfiles(
    items: readonly SymmyBulkOwnerItem[],
    { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
  ) {
    const payload = yield* Schema.decodeUnknownEffect(CreateCounterpartyPurchasingProfilesBulkPayloadSchema)({ items });
    const reply = yield* executeCreateCounterpartyPurchasingProfilesBulkWithAuthorization(
      payload,
      Redacted.value(authorization),
      requestCorrelation,
      options,
    );
    if (!('items' in reply)) {
      return Option.none();
    }
    const subjects = new Map(payload.items.map((item) => [item.itemKey, item.payload.subject]));
    return Option.some(
      reply.items.map((item): SymmyBulkOwnerItemAnswer => {
        if (item.outcome === 'UNAVAILABLE') {
          return unavailable(item.itemKey);
        }
        if (item.outcome === 'REFUSED') {
          return refused(item.itemKey, profileRefusalStatus(item.refusal), item.refusal.code);
        }
        const { outcome, profileRef, revision } = item.result;
        const receipt = Option.fromUndefinedOr(subjects.get(item.itemKey)).pipe(
          Option.map(({ counterpartyRef }): OwnerReceipt => ({
            _tag: 'CounterpartyProfileCreated',
            counterpartyRef,
            profileRef,
            revision,
          })),
        );
        return completed(item.itemKey, changedStatus(outcome === 'PROFILE_CREATED'), receipt);
      }),
    );
  },
);

/** An assessment is Pricing's own answer to the one Price, a held or invalid one too; only an outage is none. */
const definedPrice = (item: DefinePricesBulkResult['items'][number]): SymmyBulkOwnerItemAnswer => {
  if (item.outcome === 'UNAVAILABLE') {
    return unavailable(item.itemKey);
  }
  if (item.outcome === 'REFUSED') {
    return refused(item.itemKey, 'denied', item.refusal.code);
  }
  return Match.value(item.result).pipe(
    Match.discriminatorsExhaustive('outcome')({
      PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED: ({ change }) =>
        completed(item.itemKey, changedStatus(change !== 'REUSED'), Option.none()),
      PRICE_SOURCE_ASSERTION_DEPENDENCY_UNAVAILABLE: () => unavailable(item.itemKey),
      PRICE_SOURCE_ASSERTION_KNOWN_INVALID: () => completed(item.itemKey, 'invalid', Option.none()),
      PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD: () => completed(item.itemKey, 'unresolved', Option.none()),
    }),
  );
};
const sendDefinePrices = Effect.fn('SymmyBulkOwnerCalls.definePrices')(function* definePrices(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(DefinePricesBulkPayloadSchema)({ items });
  const reply = yield* executeDefinePricesBulkWithAuthorization(
    payload,
    Redacted.value(authorization),
    requestCorrelation,
    options,
  );
  return 'items' in reply ? Option.some(reply.items.map(definedPrice)) : Option.none();
});

const sendCreateProducts = Effect.fn('SymmyBulkOwnerCalls.createProducts')(function* createProducts(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(CreateProductsBulkPayloadSchema)({ items });
  const reply = yield* executeCreateProductsBulkWithAuthorization(
    payload,
    Redacted.value(authorization),
    requestCorrelation,
    options,
  );
  return 'items' in reply ? Option.some(reply.items.map(createdProductAnswer)) : Option.none();
});
const sendAssignSkus = Effect.fn('SymmyBulkOwnerCalls.assignSkus')(function* assignSkus(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(AssignSkusBulkPayloadSchema)({ items });
  const reply = yield* executeAssignSkusBulkWithAuthorization(
    payload,
    Redacted.value(authorization),
    requestCorrelation,
    options,
  );
  return 'items' in reply ? Option.some(reply.items.map(assignedSkuAnswer)) : Option.none();
});
const sendSetProductFacts = Effect.fn('SymmyBulkOwnerCalls.setProductFacts')(function* setProductFacts(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(SetProductLocalizedFactsBulkPayloadSchema)({ items });
  const reply = yield* executeSetProductLocalizedFactsBulkWithAuthorization(
    payload,
    Redacted.value(authorization),
    requestCorrelation,
    options,
  );
  return 'items' in reply ? Option.some(reply.items.map(localizedFactsAnswer)) : Option.none();
});
const sendSetVariantFacts = Effect.fn('SymmyBulkOwnerCalls.setVariantFacts')(function* setVariantFacts(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(SetVariantLocalizedFactsBulkPayloadSchema)({ items });
  const reply = yield* executeSetVariantLocalizedFactsBulkWithAuthorization(
    payload,
    Redacted.value(authorization),
    requestCorrelation,
    options,
  );
  return 'items' in reply ? Option.some(reply.items.map(localizedFactsAnswer)) : Option.none();
});
const sendPrepareProducts = Effect.fn('SymmyBulkOwnerCalls.prepareProducts')(function* prepareProducts(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(PrepareSourceProductsBulkPayloadSchema)({ items });
  const reply = yield* executePrepareSourceProductsBulkWithAuthorization(
    payload,
    Redacted.value(authorization),
    requestCorrelation,
    options,
  );
  if (!('items' in reply)) {
    return Option.none();
  }
  const steps = new Map(payload.items.map((item) => [item.itemKey, item.payload.step]));
  // An answer to a step that was not sent settles nothing and leaves the call open.
  const answers = Option.all(
    reply.items.map((item) =>
      Option.fromUndefinedOr(steps.get(item.itemKey)).pipe(Option.flatMap((step) => readinessStepAnswer(item, step))),
    ),
  );
  return Option.isSome(answers) ? answers : yield* symmyJobWorkerUnavailable();
});
const sendCompleteProducts = Effect.fn('SymmyBulkOwnerCalls.completeProducts')(function* completeProducts(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(CompleteSourceProductsBulkPayloadSchema)({ items });
  const reply = yield* executeCompleteSourceProductsBulkWithAuthorization(
    payload,
    Redacted.value(authorization),
    requestCorrelation,
    options,
  );
  return 'items' in reply ? Option.some(reply.items.map(completedProductAnswer)) : Option.none();
});
const sendProvisionStockItems = Effect.fn('SymmyBulkOwnerCalls.provisionStockItems')(function* provisionStockItems(
  items: readonly SymmyBulkOwnerItem[],
  { authorization, requestCorrelation, ...options }: SymmyBulkOwnerTransport,
) {
  const payload = yield* Schema.decodeUnknownEffect(ProvisionSourceStockItemsBulkPayloadSchema)({ items });
  const reply = yield* executeProvisionSourceStockItemsBulkWithAuthorization(
    payload,
    Redacted.value(authorization),
    requestCorrelation,
    options,
  );
  return 'items' in reply ? Option.some(reply.items.map(provisionedStockItemAnswer)) : Option.none();
});

/**
 * Sends one bulk call and reads its answers, each as the single command of the item would be read. None is a reply that
 * holds no answers: Core parked the call as a proposal, which this worker never asks for.
 */
export const sendSymmyBulkOwnerCall = (
  { intentTag }: SymmyBulkOwnerOperation,
  items: readonly SymmyBulkOwnerItem[],
  transport: SymmyBulkOwnerTransport,
) =>
  Match.value(intentTag).pipe(
    Match.when('PartyCreate', () => sendCreateParties(items, transport)),
    Match.when('PartyUpdate', () => sendUpdateParties(items, transport)),
    Match.when('AddPartyContactPoint', () => sendAddContacts(items, transport)),
    Match.when('OnboardCounterpartyCustomer', () => sendOnboardCustomers(items, transport)),
    Match.when('EnsureRetailProfile', () => sendEnsureRetailProfiles(items, transport)),
    Match.when('CreateCounterpartyProfile', () => sendCreateCounterpartyProfiles(items, transport)),
    Match.when('PriceDefine', () => sendDefinePrices(items, transport)),
    Match.when('CatalogCreateProduct', () => sendCreateProducts(items, transport)),
    Match.when('CatalogAssignVariantSku', () => sendAssignSkus(items, transport)),
    Match.when('CatalogSetProductLocalizedFacts', () => sendSetProductFacts(items, transport)),
    Match.when('CatalogSetVariantLocalizedFacts', () => sendSetVariantFacts(items, transport)),
    Match.whenOr(
      'CatalogReadinessAxes',
      'CatalogReadinessConfirm',
      'CatalogReadinessUnit',
      'CatalogReadinessUntyped',
      'CatalogUpdateProduct',
      () => sendPrepareProducts(items, transport),
    ),
    Match.when('CatalogReadinessComplete', () => sendCompleteProducts(items, transport)),
    Match.when('InventoryProvision', () => sendProvisionStockItems(items, transport)),
    Match.exhaustive,
  );
