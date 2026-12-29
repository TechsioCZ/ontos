/**
 * The typed consumer ports of Commerce Cart (E29 #1946, #1947, #1950, #1952, #1954, #898).
 *
 * A Cart accepts or continues a purchase only on what the owners state. Each port is one owner's public operation,
 * seen from the Cart: the Cart asks, the owner answers about the exact occurrence or candidate, and the Cart never
 * reads a foreign table, keeps a second registry of the owner's facts or decides in the owner's place.
 *
 * A port answers with a value, never with a failure of its own: `UNAVAILABLE` is the owner that gave no usable answer
 * (outage, missing or stale evidence) and is a different fact from a known refusal. The default of every port whose
 * owner operation or admission is not installed is `UNAVAILABLE`; it is never `CURRENT`, `ELIGIBLE` or `AVAILABLE`.
 * A port is replaced only by a layer that calls the owner's real public operation.
 */
import type {
  CatalogResourceRefSchema,
  CatalogSelectionRevisionSchema,
  ProductUnitRefSchema,
} from '@app/catalog-selection-contracts';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import type { CartChoices } from '@app/commerce-cart-contracts/domain/cart-choices';
import type {
  CartOwnerVerdict,
  CartTaxStatement,
  CartVoucherResult,
} from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CartScope } from '@app/commerce-cart-contracts/domain/cart-scope';
import type { PricingMaterialChangeClassification } from '@app/pricing-contracts/domain/material-change';
import type { PricingProposedTermsSnapshot } from '@app/pricing-contracts/domain/price-reconfirmation';
import { Context, Effect } from 'effect';

type ProductUnitRef = typeof ProductUnitRefSchema.Type;

/** One occurrence of the exact candidate as the owners must judge it. `material` marks a new or changed occurrence. */
export interface CandidateOccurrence {
  readonly material: boolean;
  readonly occurrenceId: string;
  readonly requested: { readonly amount: string; readonly unitRef: ProductUnitRef };
  /** The Catalog-prepared amount every later check and the Pricing use; equals `requested` when none is held. */
  readonly resulting: { readonly amount: string; readonly unitRef: ProductUnitRef };
  readonly selection: CatalogSelection;
}

/** The exact purchase candidate a Cart check is about, with the verified context it was authorized in. */
export interface CandidateRequest {
  /** The canonical JSON text of the candidate; an owner binds its answer to exactly this text (or its SHA-256). */
  readonly candidateMaterial: string;
  /** The explicit Voucher and Payment Term choices the candidate holds; absent when it holds none. */
  readonly choices?: CartChoices | undefined;
  readonly contextRef: string;
  readonly occurrences: readonly CandidateOccurrence[];
  readonly scope: CartScope;
}

export type PurchasingContextAnswer =
  | { readonly disclosure: 'ACKNOWLEDGEMENT_ONLY' | 'CONTENT'; readonly status: 'VERIFIED' }
  | { readonly status: 'MISMATCH' | 'NOT_AUTHORIZED' | 'UNAVAILABLE' };

type CatalogResourceReference = typeof CatalogResourceRefSchema.Type;
type CatalogRevisionReference = typeof CatalogSelectionRevisionSchema.Type;

/**
 * What the Cart reads of a Catalog Quantity Preparation, and nothing more: a `READY` answer for exactly the
 * selection, unit and amount asked about, with the Catalog-owned resulting quantity and the exact package and Set
 * revisions it was prepared on. The live port adapts the public Catalog handoff to this; a failure or an outage
 * carries no quantity.
 */
export type CatalogPreparationAnswer =
  | {
      readonly equivalentSelectionKey: string;
      readonly ownerRevision: string;
      readonly packageRevision?:
        | {
            readonly reference: CatalogRevisionReference;
            readonly setComposition?: CatalogRevisionReference | undefined;
          }
        | undefined;
      readonly quantity: {
        readonly changed: boolean;
        readonly notice: 'ROUNDED' | null;
        readonly requested: string;
        readonly resulting: string;
        readonly rounding: 'DOWN' | 'HALF_UP' | 'UP';
        readonly step: string;
        readonly tenantId: string;
        readonly unitRuleRevision: number;
      };
      readonly selection: CatalogSelection;
      readonly status: 'READY';
      readonly unitRef: CatalogResourceReference;
    }
  | { readonly status: 'INVALID' | 'STALE' | 'UNAVAILABLE' | 'UNVERIFIABLE' };

export type OccurrenceVerdictsAnswer =
  | {
      /**
       * Availability only (E33 #2148): present when every occurrence is positive on evidence the owner verified now for
       * exactly `CHECKOUT_SUBMISSION`, for the exact scope, candidate and summed demand. Absent on any other answer: a
       * Cart preparation's evidence never stands for a submission, and no default or replay states it.
       */
      readonly checkoutSubmission?: true;
      readonly status: 'ANSWERED';
      readonly verdicts: readonly CartOwnerVerdict[];
    }
  | { readonly status: 'UNAVAILABLE' };

/**
 * One verdict about the whole candidate from an owner that states one answer for it (a held choice's own resolution):
 * a verdict of exactly that owner without an occurrence, or no answer at all.
 */
export type WholeCandidateVerdictAnswer =
  | {
      /** The Purchase Currency the owner resolved, so the Cart compares it with the currency Pricing priced in. */
      readonly currencyCode?: string | undefined;
      readonly status: 'ANSWERED';
      readonly verdict: CartOwnerVerdict;
    }
  | { readonly status: 'UNAVAILABLE' };

export type WholeCandidatePricingAnswer =
  | {
      readonly coveredOccurrenceIds: readonly string[];
      readonly currencyCode: string;
      /** Present when a held Price Confirmation was compared with the current terms (#898). */
      readonly materialChange?: PricingMaterialChangeClassification | undefined;
      /** The merchandise Tax the Pricing result rests on is owner-verified (#1958), not merely evaluated. */
      readonly merchandiseTax: 'NOT_ESTABLISHED' | 'VERIFIED';
      readonly status: 'PRICED';
      /** The display mode and Tax TAX verified for these terms; absent whenever `merchandiseTax` is not verified. */
      readonly taxStatement?: CartTaxStatement | undefined;
      /** The proposed terms of the whole candidate; absent when Pricing issued none, which no later comparison can use. */
      readonly terms?: PricingProposedTermsSnapshot | undefined;
      /** The current Cart slot outcome, separate from the terms retained as the next comparison baseline. */
      readonly voucher?: CartVoucherResult;
    }
  | { readonly reason: 'CONTEXT_MISMATCH' | 'CURRENCY_UNSUPPORTED' | 'NOT_PURCHASABLE'; readonly status: 'REJECTED' }
  | { readonly status: 'UNAVAILABLE' };

/**
 * Every owner port a Cart judgement needs, provided to the Cart services as one service. Each member is one owner's
 * public operation: Customer Context verifies the purchase-purpose context (#1930), Catalog prepares the Quantity
 * for CART_VALIDATION (#1947), Customer Commerce Policy resolves the Commerce Quantity (#1950), Assortment decides
 * PURCHASE for every occurrence and constituent (#1952, #1953), Availability assesses CART_PREPARATION over the
 * independent occurrences together (#1954) and Pricing with Promotion and TAX prices the whole candidate at once,
 * never as a sum of held line prices (#898).
 */
export class CartOwnerPorts extends Context.Service<
  CartOwnerPorts,
  {
    readonly assortment: { readonly decide: (request: CandidateRequest) => Effect.Effect<OccurrenceVerdictsAnswer> };
    readonly availability: { readonly assess: (request: CandidateRequest) => Effect.Effect<OccurrenceVerdictsAnswer> };
    readonly catalog: {
      readonly prepare: (input: {
        readonly amount: string;
        readonly selection: CatalogSelection;
      }) => Effect.Effect<CatalogPreparationAnswer>;
    };
    /** The owner's resolution of the Payment Term the candidate holds; asked only when it holds one. */
    readonly paymentTerms: {
      readonly verify: (request: CandidateRequest) => Effect.Effect<WholeCandidateVerdictAnswer>;
    };
    readonly pricing: {
      readonly evaluate: (
        request: CandidateRequest & { readonly previousTerms?: PricingProposedTermsSnapshot },
      ) => Effect.Effect<WholeCandidatePricingAnswer>;
    };
    readonly purchaseCurrency: {
      /** The owner's resolution of the purchase currency; asked only when the candidate holds an explicit choice. */
      readonly verify: (request: CandidateRequest) => Effect.Effect<WholeCandidateVerdictAnswer>;
    };
    readonly purchasingContext: {
      readonly verify: (input: {
        /** The canonical candidate text; the adapter hashes it (SHA-256) into the `candidateDigest` the owner binds to. */
        readonly candidateMaterial: string;
        readonly contextRef: string;
        readonly operation: 'PREPARE' | 'READ';
        readonly scope: CartScope;
      }) => Effect.Effect<PurchasingContextAnswer>;
    };
    readonly quantityResolution: {
      readonly resolve: (request: CandidateRequest) => Effect.Effect<OccurrenceVerdictsAnswer>;
    };
  }
>()('@app/commerce-cart/services/cart-owner-ports/CartOwnerPorts') {}

export type CartOwnerPortSet = typeof CartOwnerPorts.Service;
export type PurchasingContextPort = CartOwnerPortSet['purchasingContext'];
export type CatalogQuantityPort = CartOwnerPortSet['catalog'];

const unavailable = Effect.succeed({ status: 'UNAVAILABLE' } as const);

/**
 * The purchasing-context port production installs, shared by the Cart services and the replay overlay so they switch
 * together. It stays unavailable until Customer Context publishes the purchase-purpose operation.
 */
export const productionPurchasingContextPort: PurchasingContextPort = { verify: () => unavailable };
/**
 * The fail-closed default of the ports whose owner has no installed production operation for the Cart purpose.
 * None of them passes a check; each is replaced only by a layer over the owner's real public operation.
 */
export const unavailableCatalogQuantityPort: CatalogQuantityPort = { prepare: () => unavailable };

/** The ports that have no production owner operation yet: every one of them answers `UNAVAILABLE`. */
export const unavailableOwnerPorts: CartOwnerPortSet = {
  assortment: { decide: () => unavailable },
  availability: { assess: () => unavailable },
  catalog: unavailableCatalogQuantityPort,
  paymentTerms: { verify: () => unavailable },
  pricing: { evaluate: () => unavailable },
  purchaseCurrency: { verify: () => unavailable },
  purchasingContext: productionPurchasingContextPort,
  quantityResolution: { resolve: () => unavailable },
};
