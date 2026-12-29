/**
 * Diagnostics of Cart operations without sensitive content (E29 #1980, Cart part).
 *
 * A diagnostic record states what a technical worker needs to tell an accepted change from a rejection, a conflict, a
 * partial read, a replay and an effect that cannot be confirmed yet: the Tenant, the scope reference, the trusted
 * time, the effect identity, the Cart reference with the revisions, the owner and a closed-vocabulary reason. It has
 * no field that can hold a token, session, voucher code, price, selection, free text or any part of a request or
 * response, so none can leak through it. Knowing a correlation id gives no access; the record is read only by a
 * caller with the diagnostics right, which is not a Cart right.
 */
import type { DateTime } from 'effect';
import { Schema } from 'effect';
import { CartRefSchema, CartTenantIdSchema } from '../resources/cart.ts';
import type { CartChangeRejected } from './cart-evaluation.ts';
import { CartOwnerKeySchema } from './cart-evaluation.ts';
import type { CartRecordContentScope } from './cart-lifecycle.ts';

export const CartDiagnosticOperationSchema = Schema.Literals([
  'ADD',
  'CHANGE',
  'CHOICE',
  'CLOSE_INACTIVE',
  'CONFIRM_PRICE',
  'READ',
  'REMOVE',
  'REPEAT_ORDER',
  'TRANSFER',
]);

export const CartDiagnosticClassificationSchema = Schema.Literals([
  'ACCEPTED',
  'CONFLICT',
  'PARTIAL_READ',
  'REJECTED',
  'REPLAY',
  'UNCONFIRMED',
]);
export type CartDiagnosticClassification = typeof CartDiagnosticClassificationSchema.Type;

export const CartDiagnosticReasonSchema = Schema.Literals([
  'AUTHORITY_DENIED',
  'AUTHORITY_UNAVAILABLE',
  'CART_CLOSED',
  'CART_NOT_FOUND',
  'INPUT_INVALID',
  'NONE',
  'OWNER_REJECTED',
  'OWNER_UNAVAILABLE',
  'PRICE_TERMS_CHANGED',
  'REVISION_CONFLICT',
  'STORAGE_UNAVAILABLE',
]);
export type CartDiagnosticReason = typeof CartDiagnosticReasonSchema.Type;

export const CartDiagnosticReferenceSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[A-Za-z0-9._:-]+$/u),
);
const revision = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 1 }));

export const CartDiagnosticRecordSchema = Schema.Struct({
  actorKind: Schema.Literals(['BUYER', 'GUEST', 'RETAIL', 'SYSTEM']),
  cartRef: Schema.optionalKey(CartRefSchema),
  classification: CartDiagnosticClassificationSchema,
  /** The effect identity: the Action invocation; absent before any invocation existed. */
  effectIdentity: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
  expectedRevision: Schema.optionalKey(revision),
  observedAt: Schema.DateTimeUtcFromString,
  operation: CartDiagnosticOperationSchema,
  owner: Schema.optionalKey(CartOwnerKeySchema),
  reason: CartDiagnosticReasonSchema,
  /** A request reference; two different ones may name one effect, and a count of them is not a count of changes. */
  requestRef: CartDiagnosticReferenceSchema,
  resultingRevision: Schema.optionalKey(revision),
  tenantId: CartTenantIdSchema,
});
export type CartDiagnosticRecord = typeof CartDiagnosticRecordSchema.Type;

const failureReason = {
  cart_authority_denied: { classification: 'REJECTED', reason: 'AUTHORITY_DENIED' },
  cart_authority_unavailable: { classification: 'UNCONFIRMED', reason: 'AUTHORITY_UNAVAILABLE' },
  cart_change_rejected: { classification: 'REJECTED', reason: 'OWNER_REJECTED' },
  cart_change_unverifiable: { classification: 'UNCONFIRMED', reason: 'OWNER_UNAVAILABLE' },
  cart_closed: { classification: 'REJECTED', reason: 'CART_CLOSED' },
  cart_input_invalid: { classification: 'REJECTED', reason: 'INPUT_INVALID' },
  cart_not_found: { classification: 'REJECTED', reason: 'CART_NOT_FOUND' },
  cart_population_unavailable: { classification: 'UNCONFIRMED', reason: 'STORAGE_UNAVAILABLE' },
  cart_price_terms_changed: { classification: 'REJECTED', reason: 'PRICE_TERMS_CHANGED' },
  cart_revision_conflict: { classification: 'CONFLICT', reason: 'REVISION_CONFLICT' },
} as const satisfies Record<
  CartChangeRejected['code'],
  { classification: CartDiagnosticClassification; reason: CartDiagnosticReason }
>;

type MutableRecord = { -readonly [Key in keyof CartDiagnosticRecord]: CartDiagnosticRecord[Key] };

/** What every diagnostic of one operation states about it, before the outcome is known. */
export interface CartDiagnosticBase {
  readonly actorKind: CartDiagnosticRecord['actorKind'];
  readonly cartRef?: CartDiagnosticRecord['cartRef'];
  readonly effectIdentity?: string;
  readonly expectedRevision?: number;
  readonly observedAt: DateTime.Utc;
  readonly operation: CartDiagnosticRecord['operation'];
  readonly requestRef: string;
  readonly tenantId: string;
}

/** Builds the record with each optional field present only when it is known: an absent fact stays absent. */
const recordOf = (
  base: CartDiagnosticBase,
  outcome: Pick<CartDiagnosticRecord, 'classification' | 'reason'> &
    Partial<Pick<CartDiagnosticRecord, 'owner' | 'resultingRevision'>>,
): CartDiagnosticRecord => {
  const record: MutableRecord = {
    actorKind: base.actorKind,
    classification: outcome.classification,
    observedAt: base.observedAt,
    operation: base.operation,
    reason: outcome.reason,
    requestRef: base.requestRef,
    tenantId: base.tenantId,
  };
  if (base.cartRef !== undefined) {
    record.cartRef = base.cartRef;
  }
  if (base.effectIdentity !== undefined) {
    record.effectIdentity = base.effectIdentity;
  }
  if (base.expectedRevision !== undefined) {
    record.expectedRevision = base.expectedRevision;
  }
  if (outcome.owner !== undefined) {
    record.owner = outcome.owner;
  }
  if (outcome.resultingRevision !== undefined) {
    record.resultingRevision = outcome.resultingRevision;
  }
  return record;
};

/** A refused change: a known rejection, a conflict (no new revision) or an effect that cannot be confirmed yet. */
export const diagnosticOfFailure = (
  base: CartDiagnosticBase,
  failure: Pick<CartChangeRejected, 'code' | 'verdicts'>,
): CartDiagnosticRecord => {
  const { classification, reason } = failureReason[failure.code];
  const verdict = failure.verdicts.find(({ outcome }) => outcome !== 'CURRENT');
  return verdict === undefined
    ? recordOf(base, { classification, reason })
    : recordOf(base, { classification, owner: verdict.owner, reason });
};

/** An accepted change, or the replay of one already accepted; both carry the one revision the effect produced. */
export const diagnosticOfAcceptance = (
  base: CartDiagnosticBase,
  result: {
    /** The Cart the effect produced or changed; stated when the request named none, as the first addition does. */
    readonly cartRef?: CartDiagnosticRecord['cartRef'];
    readonly replayed: boolean;
    readonly revision: number;
  },
): CartDiagnosticRecord =>
  recordOf(base.cartRef === undefined && result.cartRef !== undefined ? { ...base, cartRef: result.cartRef } : base, {
    classification: result.replayed ? 'REPLAY' : 'ACCEPTED',
    reason: 'NONE',
    resultingRevision: result.revision,
  });

/** A read some owner could not answer: the owner and the safe reason, never a verdict about the business conditions. */
export const diagnosticOfPartialRead = (
  base: CartDiagnosticBase,
  unavailableOwner: typeof CartOwnerKeySchema.Type,
): CartDiagnosticRecord =>
  recordOf(base, { classification: 'PARTIAL_READ', owner: unavailableOwner, reason: 'OWNER_UNAVAILABLE' });

/**
 * How many distinct effects a set of records evidences. Two requests with different references and one effect
 * identity are one effect; a record without an identity (a refusal before any invocation) evidences no effect.
 */
export const countDistinctEffects = (records: readonly CartDiagnosticRecord[]): number => {
  const effects = new Set<string>();
  for (const { classification, effectIdentity } of records) {
    if ((classification === 'ACCEPTED' || classification === 'REPLAY') && effectIdentity !== undefined) {
      effects.add(effectIdentity);
    }
  }
  return effects.size;
};

/**
 * The identity a stored diagnostic is recorded once under. An accepted effect is recorded once per effect identity, so two
 * requests with different correlation ids that evidence one effect leave one acceptance (a later request for it is a
 * replay, recorded once per request). Every other record is recorded once per request, operation, outcome and effect.
 */
export const diagnosticRecordIdentityOf = (
  record: Pick<
    CartDiagnosticRecord,
    'classification' | 'effectIdentity' | 'operation' | 'owner' | 'reason' | 'requestRef'
  >,
): string =>
  record.classification === 'ACCEPTED' && record.effectIdentity !== undefined
    ? `effect:${record.effectIdentity}`
    : [
        record.classification,
        record.operation,
        record.requestRef,
        record.effectIdentity ?? '-',
        record.reason,
        record.owner ?? '-',
      ].join('|');

/**
 * Retention of the stored diagnostics (#1978, #1781). Each evidence type belongs to one Privacy Cart Record Content Scope
 * by name; Privacy states the scope's reference in its published scope map, and a Retention Rule bound to it is Privacy's
 * to supply. The Cart invents no period, default or timer: until Privacy decides, retention is undecided and no record is
 * deleted or exposed for longer than it is today.
 */
export const CartDiagnosticEvidenceTypeSchema = Schema.Literals(['CART_OPERATION_DIAGNOSTIC']);
export type CartDiagnosticEvidenceType = typeof CartDiagnosticEvidenceTypeSchema.Type;

export const CART_DIAGNOSTIC_EVIDENCE_SCOPE = {
  CART_OPERATION_DIAGNOSTIC: 'DIAGNOSTICS',
} as const satisfies Record<CartDiagnosticEvidenceType, CartRecordContentScope>;

/** The largest page the operator Read returns, whatever limit is asked for. */
export const CART_DIAGNOSTIC_PAGE_MAX = 100;

/** A correlation id a customer may hand to support; it names a request and grants nothing. */
export const CartCorrelationIdSchema = CartDiagnosticReferenceSchema.pipe(Schema.brand('CartCorrelationId'));

/** Opaque to the caller: the time and identity of the last record of a page. */
export const CartDiagnosticsCursorSchema = Schema.String.check(
  Schema.isMaxLength(700),
  Schema.isPattern(/^[A-Za-z0-9.:|+_-]+$/u),
);
