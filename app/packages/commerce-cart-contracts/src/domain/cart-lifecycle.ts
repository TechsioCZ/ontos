/**
 * Cart continuity, inactivity closure and retention evaluation (E29 #1977, #1978).
 *
 * Four independent facts decide whether a customer gets a Cart back: the validity of the holder's access (a Guest
 * session or a protected session), the inactivity of the Cart, whether Core could answer at all, and whether the
 * content still exists. They are never merged: a live session does not revive an expired Cart, an expired session
 * does not close a Cart, an outage is not an absence, and a CLOSED Cart never reopens.
 *
 * Retention is evaluated, never assumed: Privacy decides, the Cart executes only measures over its own data, and a
 * decision that cannot be obtained leaves every record content scope protected and claims no erasure.
 */
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts';
import { DateTime, Effect, Schema } from 'effect';
import { CartRefSchema, CartSelectionIdSchema } from '../resources/cart.ts';
import { CartChoicesSchema } from './cart-choices.ts';
import type { CartChoices } from './cart-choices.ts';
import { CartCandidateReceiptSchema, CartChangeAuthoritySchema, CartCurrentReadSchema } from './cart-evaluation.ts';
import { CartRequestedQuantitySchema } from './cart-draft.ts';
import type { CartHeldSelection } from './cart-draft.ts';
import { CartScopeSchema } from './cart-scope.ts';
import type { CartHolder } from './cart-scope.ts';

export const CartInactivityClassSchema = Schema.Literals(['COUNTERPARTY', 'GUEST', 'RETAIL']);
export type CartInactivityClass = typeof CartInactivityClassSchema.Type;

/** Configurable defaults: 30 days Guest, 90 days Retail Customer and Counterparty Buyer (#1978). */
export interface CartInactivityPolicy {
  readonly COUNTERPARTY: number;
  readonly GUEST: number;
  readonly RETAIL: number;
}
export const DEFAULT_CART_INACTIVITY_POLICY: CartInactivityPolicy = { COUNTERPARTY: 90, GUEST: 30, RETAIL: 90 };

const MILLISECONDS_PER_DAY = 86_400_000;
const MAX_INSTANT_MILLISECONDS = 8_640_000_000_000_000;

export const cartInactivityClassOf = (holder: CartHolder): CartInactivityClass => {
  if (holder.kind === 'GUEST') {
    return 'GUEST';
  }
  return holder.purchasingSubject.kind === 'COUNTERPARTY' ? 'COUNTERPARTY' : 'RETAIL';
};

export type CartInactivityDecision =
  | { readonly expiresAt: DateTime.Utc; readonly state: 'ACTIVE' }
  | { readonly expiredAt: DateTime.Utc; readonly state: 'EXPIRED' };

/**
 * The boundary is inclusive: a Cart whose last successful change of purchase intent was exactly `days` ago is already
 * CLOSED. A configured period that is not a positive whole number of days is a configuration defect, so the Cart is
 * treated as ACTIVE until the defect is repaired rather than closed on a made-up period.
 */
export const decideCartInactivity = (input: {
  readonly class: CartInactivityClass;
  readonly lastIntentChangeAt: DateTime.Utc;
  readonly now: DateTime.Utc;
  readonly policy?: CartInactivityPolicy;
}): CartInactivityDecision => {
  const days = (input.policy ?? DEFAULT_CART_INACTIVITY_POLICY)[input.class];
  const start = DateTime.toEpochMillis(input.lastIntentChangeAt);
  const boundary = DateTime.makeUnsafe(
    Number.isSafeInteger(days) && days > 0 ? start + days * MILLISECONDS_PER_DAY : MAX_INSTANT_MILLISECONDS,
  );
  return DateTime.toEpochMillis(input.now) >= DateTime.toEpochMillis(boundary)
    ? { expiredAt: boundary, state: 'EXPIRED' }
    : { expiresAt: boundary, state: 'ACTIVE' };
};

/** One stored revision as the inactivity clock sees it: when it was written and what purchase intent it holds. */
export interface CartRevisionIntentSample {
  readonly intentFingerprint: string;
  readonly recordedAt: DateTime.Utc;
}

const intentFingerprintJson = Schema.Struct({
  quantity: CartRequestedQuantitySchema,
  selection: CatalogSelectionSchema,
  selectionId: CartSelectionIdSchema,
}).pipe(Schema.Array, Schema.fromJsonString);

const choicesFingerprintJson = Schema.fromJsonString(CartChoicesSchema);

/**
 * The fingerprint of purchase intent: the exact selections, quantities and identities, and the explicit choices (a
 * Voucher or a Payment Term) the customer holds, nothing derived. A successful change of a choice is a change of intent
 * (#1978), so it restarts the inactivity period; a Cart that holds none is fingerprinted by its selections alone.
 */
export const cartIntentFingerprint = Effect.fn('CartLifecycle.cartIntentFingerprint')(function* fingerprint(
  entries: readonly CartHeldSelection[],
  choices?: CartChoices,
) {
  const held = yield* Schema.encodeEffect(intentFingerprintJson)(
    entries.map(({ quantity, selection, selectionId }) => ({ quantity, selection, selectionId })),
  );
  return choices === undefined ? held : `${held}|${yield* Schema.encodeEffect(choicesFingerprintJson)(choices)}`;
});

/**
 * The time of the last successful change of purchase intent, from the newest-first history of an OPEN Cart. A
 * revision that holds the intent its predecessor held (a technical update, a replay, a re-pricing) does not move the
 * start of inactivity; the start is the oldest revision of the unchanged run at the head. When the loaded history
 * ends inside the run, its oldest member is used: the true start is not later than it, so a Cart is never closed on
 * a start that is too early.
 */
export const lastIntentChangeAt = (newestFirst: readonly CartRevisionIntentSample[]): DateTime.Utc | undefined => {
  const [head] = newestFirst;
  if (head === undefined) {
    return undefined;
  }
  let start = head;
  for (const sample of newestFirst.slice(1)) {
    if (sample.intentFingerprint !== head.intentFingerprint) {
      break;
    }
    start = sample;
  }
  return start.recordedAt;
};

/** Who is asking to get the Cart back, and what the owners say about that access. */
export type CartRestorationAccess =
  | { readonly continuity: 'EXPIRED' | 'LOST' | 'REVOKED' | 'UNVERIFIABLE' | 'VALID'; readonly kind: 'GUEST' }
  | {
      readonly grant: 'GRANTED' | 'REVOKED' | 'UNVERIFIABLE';
      readonly kind: 'PROTECTED';
      readonly session: 'INVALID' | 'UNVERIFIABLE' | 'VALID';
    };

export interface CartRestorationInput {
  readonly access: CartRestorationAccess;
  /** Whether Core could answer for the operation at all; an outage is never an absence. */
  readonly core: 'AVAILABLE' | 'UNAVAILABLE';
  /** What the Cart owner holds for the exact scope of the asker. */
  readonly stored:
    | { readonly state: 'NONE' }
    | {
        readonly content: 'PRESENT' | 'REMOVED' | 'UNAVAILABLE';
        readonly holder: CartHolder['kind'];
        readonly inactivity: CartInactivityDecision['state'];
        readonly state: 'FOUND';
        readonly status: 'CLOSED' | 'OPEN';
      };
}

export type CartRestoration =
  | { readonly outcome: 'RESTORED' }
  /**
   * `NOT_AVAILABLE` is every answer an unauthorized or foreign asker can get: it never says whether a Cart exists.
   * The remaining reasons are given only to an asker whose authority is current.
   */
  | {
      readonly outcome: 'NOT_RESTORABLE';
      readonly reason: 'CART_CLOSED' | 'CART_EXPIRED' | 'CONTENT_REMOVED' | 'NO_OPEN_CART' | 'NOT_AVAILABLE';
    }
  | {
      readonly outcome: 'UNVERIFIABLE';
      readonly reason: 'AUTHORITY_UNAVAILABLE' | 'CONTENT_UNAVAILABLE' | 'CORE_UNAVAILABLE';
    };

const accessVerdict = (access: CartRestorationAccess): 'CURRENT' | 'DENIED' | 'UNVERIFIABLE' => {
  if (access.kind === 'GUEST') {
    if (access.continuity === 'VALID') {
      return 'CURRENT';
    }
    return access.continuity === 'UNVERIFIABLE' ? 'UNVERIFIABLE' : 'DENIED';
  }
  if (access.session === 'INVALID' || access.grant === 'REVOKED') {
    return 'DENIED';
  }
  return access.session === 'VALID' && access.grant === 'GRANTED' ? 'CURRENT' : 'UNVERIFIABLE';
};

/**
 * Decides one restoration. The order is the protection order: no content or existence is disclosed before the access
 * is proven; a Core outage or an unverifiable access is reported as such, never as "no Cart".
 *
 * A protected (Retail, Buyer) session that is invalid is denied and is never turned into a Guest access, and a Guest
 * access never reaches a Cart held by a Principal: a holder mismatch is the same `NOT_AVAILABLE` as a foreign Cart.
 */
export const decideCartRestoration = (input: CartRestorationInput): CartRestoration => {
  if (input.core === 'UNAVAILABLE') {
    return { outcome: 'UNVERIFIABLE', reason: 'CORE_UNAVAILABLE' };
  }
  const verdict = accessVerdict(input.access);
  if (verdict === 'UNVERIFIABLE') {
    return { outcome: 'UNVERIFIABLE', reason: 'AUTHORITY_UNAVAILABLE' };
  }
  if (verdict === 'DENIED') {
    return { outcome: 'NOT_RESTORABLE', reason: 'NOT_AVAILABLE' };
  }
  const { stored } = input;
  if (stored.state === 'NONE') {
    return { outcome: 'NOT_RESTORABLE', reason: 'NO_OPEN_CART' };
  }
  if ((input.access.kind === 'GUEST') !== (stored.holder === 'GUEST')) {
    return { outcome: 'NOT_RESTORABLE', reason: 'NOT_AVAILABLE' };
  }
  if (stored.status === 'CLOSED') {
    return { outcome: 'NOT_RESTORABLE', reason: 'CART_CLOSED' };
  }
  if (stored.inactivity === 'EXPIRED') {
    return { outcome: 'NOT_RESTORABLE', reason: 'CART_EXPIRED' };
  }
  if (stored.content === 'REMOVED') {
    return { outcome: 'NOT_RESTORABLE', reason: 'CONTENT_REMOVED' };
  }
  return stored.content === 'UNAVAILABLE'
    ? { outcome: 'UNVERIFIABLE', reason: 'CONTENT_UNAVAILABLE' }
    : { outcome: 'RESTORED' };
};

/**
 * What a Cart may be asked to do with each record content scope of a CLOSED Cart (#1978). `STORED_RESPONSES` are
 * Core's (the Core replay window has its own purpose) and are never a Cart measure.
 */
export const CART_RECORD_CONTENT_SCOPES = [
  'ENCODED_CART',
  'SELECTION_HISTORY',
  'CATALOG_POPULATION_COPY',
  'QUANTITY_PREPARATIONS',
  'PRICE_CONFIRMATIONS',
  'REPEAT_RESULTS',
  'DIAGNOSTICS',
] as const;
export type CartRecordContentScope = (typeof CART_RECORD_CONTENT_SCOPES)[number];

export const CartRetentionMeasureSchema = Schema.Literals(['ANONYMIZE', 'DELETE', 'RESTRICT', 'RETAIN']);
export type CartRetentionMeasure = typeof CartRetentionMeasureSchema.Type;

/** Privacy's answer for the scopes it decided. A scope it did not decide stays unresolved. */
export type CartRetentionAnswer =
  | {
      readonly decisions: readonly {
        readonly legalHold: boolean;
        readonly measure: CartRetentionMeasure;
        /** The reason a `RETAIN` is recorded with; absent for a measure that does not need one. */
        readonly reason?: string | undefined;
        readonly scope: CartRecordContentScope;
      }[];
      readonly status: 'DECIDED';
    }
  | { readonly status: 'UNAVAILABLE' };

/** A scope whose minimal content must outlive the content evaluation: the links of a recoverable final candidate. */
export interface CartProtectedScope {
  readonly because: 'FINAL_CANDIDATE_RECOVERY';
  readonly scope: CartRecordContentScope;
}

export type CartScopeDisposition =
  | {
      readonly scope: CartRecordContentScope;
      readonly state: 'BLOCKED_UNRESOLVED';
      readonly why: 'DECISION_UNAVAILABLE' | 'RETAIN_WITHOUT_REASON' | 'NOT_DECIDED';
    }
  | { readonly scope: CartRecordContentScope; readonly state: 'HELD_BY_LEGAL_HOLD' }
  | { readonly scope: CartRecordContentScope; readonly state: 'MINIMAL_EVIDENCE_PROTECTED' }
  | { readonly reason: string; readonly scope: CartRecordContentScope; readonly state: 'RETAINED' }
  | {
      readonly measure: Exclude<CartRetentionMeasure, 'RETAIN'>;
      readonly scope: CartRecordContentScope;
      readonly state: 'MEASURE_ALLOWED';
    };

/**
 * The plan of a CLOSED Cart's content. It is a plan, not an execution: `erasureClaimed` is always false, because the
 * Cart reports an executed measure only from the owner's own proof of execution, which this evaluation does not hold.
 * Without Privacy's decision every scope is blocked and nothing destructive is allowed.
 */
export interface CartRetentionPlan {
  readonly dispositions: readonly CartScopeDisposition[];
  readonly erasureClaimed: false;
}

export const planCartRetention = (input: {
  readonly answer: CartRetentionAnswer;
  readonly protectedScopes: readonly CartProtectedScope[];
}): CartRetentionPlan => {
  const dispositions = CART_RECORD_CONTENT_SCOPES.map((scope): CartScopeDisposition => {
    if (input.answer.status === 'UNAVAILABLE') {
      return { scope, state: 'BLOCKED_UNRESOLVED', why: 'DECISION_UNAVAILABLE' };
    }
    const decision = input.answer.decisions.find((candidate) => candidate.scope === scope);
    if (decision === undefined) {
      return { scope, state: 'BLOCKED_UNRESOLVED', why: 'NOT_DECIDED' };
    }
    if (decision.measure === 'RETAIN') {
      return decision.reason === undefined || decision.reason.length === 0
        ? { scope, state: 'BLOCKED_UNRESOLVED', why: 'RETAIN_WITHOUT_REASON' }
        : { reason: decision.reason, scope, state: 'RETAINED' };
    }
    if (decision.legalHold) {
      return { scope, state: 'HELD_BY_LEGAL_HOLD' };
    }
    if (input.protectedScopes.some((protectedScope) => protectedScope.scope === scope)) {
      return { scope, state: 'MINIMAL_EVIDENCE_PROTECTED' };
    }
    return { measure: decision.measure, scope, state: 'MEASURE_ALLOWED' };
  });
  return { dispositions, erasureClaimed: false };
};

/**
 * Getting the Cart back on another device or after a lost session (#1977) is a Read of the holder's own Cart: the same
 * proof of the purchase-purpose context as any read, and a `cartRef` only a way to ask, never an authority.
 */
export const CartRestoreRequestSchema = Schema.Struct({
  candidateReceipt: Schema.optionalKey(CartCandidateReceiptSchema),
  cartRef: Schema.optionalKey(CartRefSchema),
  contextRef: CartChangeAuthoritySchema.fields.contextRef,
  scope: CartScopeSchema,
});

/** `RESTORED` carries the current view of the Cart; every other answer carries the one reason and no Cart content. */
export const CartRestorationAnswerSchema = Schema.Union([
  Schema.Struct({ cart: CartCurrentReadSchema, outcome: Schema.Literal('RESTORED') }),
  Schema.Struct({
    outcome: Schema.Literal('NOT_RESTORABLE'),
    reason: Schema.Literals(['CART_CLOSED', 'CART_EXPIRED', 'CONTENT_REMOVED', 'NO_OPEN_CART', 'NOT_AVAILABLE']),
  }),
  Schema.Struct({
    outcome: Schema.Literal('UNVERIFIABLE'),
    reason: Schema.Literals(['AUTHORITY_UNAVAILABLE', 'CONTENT_UNAVAILABLE', 'CORE_UNAVAILABLE']),
  }),
]);
